import type { Lead, TaskPriority } from "@prisma/client";
import { prisma } from "../db.js";
import { canNotify, env } from "../env.js";
import { ONLY_AUDIO, ONLY_FILES } from "../crm/tasks/attachment-dto.js";
import { SUBTASK_ORDER, TASK_RELATIONS } from "../crm/tasks/dto.js";
import { isClosed } from "../crm/tasks/service.js";
import {
  escapeHtml,
  trySendMessage,
  type Keyboard,
  type LinkButton,
  type Markup,
} from "./telegram.js";
import { formatDate } from "./zone.js";

interface Log {
  warn: (obj: unknown, msg: string) => void;
}

/** У групп идентификатор отрицательный, в них нельзя писать адресованное человеку. */
export function isPrivateChat(chatId: string): boolean {
  return /^\d+$/.test(chatId);
}

/** Один заблокировавший бота админ не должен оставить без сообщения остальных. */
export async function sendPrivate(
  chatId: string,
  text: string,
  log: Log,
  button?: Markup,
): Promise<void> {
  try {
    await trySendMessage(chatId, text, log, 3, button);
  } catch (cause) {
    log.warn({ err: cause, chatId }, "личное сообщение не доставлено");
  }
}

/**
 * Лично каждому действующему админу, подключившему бота. Запасного пути в общий чат нет
 * намеренно: там сидят сотрудники, а в этих сообщениях деньги и контакты клиентов.
 */
export async function notifyAdmins(
  text: string,
  log: Log,
  button?: LinkButton,
): Promise<void> {
  if (!canNotify) return;

  const admins = await prisma.user.findMany({
    where: { role: "admin", disabledAt: null, telegramChatId: { not: null } },
    select: { telegramChatId: true },
  });
  const chats = admins.flatMap(({ telegramChatId: chatId }) =>
    chatId && isPrivateChat(chatId) ? [chatId] : [],
  );

  if (chats.length === 0) {
    log.warn({}, "ни один админ не подключил бота, сообщение не отправлено");
    return;
  }
  for (const chatId of chats) await sendPrivate(chatId, text, log, button);
}

/**
 * Люди из списка с действующей учёткой: админ ли он и его личный чат, если бот подключён.
 * Человек без учётки сюда не попадает: писать ему лично некуда, остаётся тэг в чате.
 */
export async function accountChatsOf(
  people: string[],
): Promise<Map<string, { admin: boolean; chatId: string | null }>> {
  const rows = await prisma.teamMember.findMany({
    where: {
      name: { in: people },
      user: { role: { in: ["admin", "employee"] }, disabledAt: null },
    },
    select: { name: true, user: { select: { role: true, telegramChatId: true } } },
  });
  return new Map(
    rows.map((row) => [
      row.name,
      { admin: row.user?.role === "admin", chatId: row.user?.telegramChatId ?? null },
    ]),
  );
}

/** Сообщение о новом лиде. Лиды закрыты для сотрудника, а в сообщении контакт человека. */
export async function notifyNewLead(lead: Lead, log: Log): Promise<void> {
  const lines = [
    "🆕 <b>Новый лид</b>",
    "",
    `<b>${escapeHtml(lead.name?.trim() || lead.contact)}</b>`,
  ];
  if (lead.name?.trim()) lines.push(escapeHtml(lead.contact));
  if (lead.message?.trim()) lines.push("", escapeHtml(lead.message.trim()));
  if (!lead.ownerId) lines.push("", "Никто не назначен.");

  await notifyAdmins(lines.join("\n"), log);
}

/**
 * Уведомление не должно ни задерживать ответ API, ни тем более его ронять:
 * лид уже сохранён, а телеграм может лежать.
 */
export function notifyNewLeadInBackground(lead: Lead, log: Log): void {
  void notifyNewLead(lead, log).catch((cause: unknown) => {
    log.warn({ err: cause }, "уведомление о новом лиде не отправлено");
  });
}

/**
 * Как отметить человека. Ник даёт настоящее упоминание, и уведомление придёт, даже
 * если чат приглушён. Ника нет, но человек подключил бота: телеграм позволяет
 * упомянуть по идентификатору, личный чат с ботом и есть идентификатор человека.
 * Нет ни того ни другого — остаётся имя: задачу всё равно увидят.
 */
export function mention(
  name: string,
  handle: string | null | undefined,
  telegramId: string | null | undefined,
): string {
  if (handle) return `@${escapeHtml(handle)}`;
  // У групп идентификатор отрицательный, упомянуть можно только человека.
  if (telegramId && isPrivateChat(telegramId)) {
    return `<a href="tg://user?id=${telegramId}">${escapeHtml(name)}</a>`;
  }
  return escapeHtml(name);
}

/** Как отметить каждого из этих людей: имя → готовая разметка. */
async function taskTags(people: string[]): Promise<Map<string, string>> {
  const members = await prisma.teamMember.findMany({
    where: { name: { in: people } },
    select: {
      name: true,
      telegramUsername: true,
      user: { select: { telegramChatId: true, disabledAt: true } },
    },
  });
  const byName = new Map(members.map((row) => [row.name, row]));
  return new Map(
    people.map((name) => {
      const member = byName.get(name);
      // Чат отключённой учётки не отмечаем: человек ушёл, а ссылка вела бы на него.
      const chat = member?.user?.disabledAt ? null : member?.user?.telegramChatId;
      return [name, mention(name, member?.telegramUsername, chat)];
    }),
  );
}

export interface TaskNotice {
  id: string;
  title: string;
  /** Решает, какие кнопки под сообщением: закрытой задаче нечего «взять в работу». */
  status: string;
  description: string | null;
  priority: TaskPriority;
  dueAt: Date | null;
  developers: string[];
  /** Есть у подзадачи: сообщение называет родителя, кнопка ведёт к нему. */
  parent?: { id: string; title: string } | null;
}

/** Заметка в задаче: в чате её показывают целиком, пока она не длиннее этого. */
export interface TaskNote {
  body: string;
  /** Имя автора. Почты тут нет: сообщение видит и общий чат. */
  author: string | null;
  createdAt: Date | null;
}

/** Длиннее в чате не читают: целиком заметка — по кнопке «💬 Все заметки». */
const NOTE_LIMIT = 500;

/** Когда заметок несколько, место делится на всех. */
const NOTE_LIST_LIMIT = 400;
const VOICE_NOTE_LIST_LIMIT = 900;

/**
 * Сколько знаков отдаём заметкам вместе. Под ними ещё список подзадач на две тысячи, и
 * телеграм не примет сообщение длиннее 4096.
 */
const NOTES_BUDGET = 1500;

/** Метка дословной расшифровки голосового в заметке задачи (`withTranscript` в intake). */
export const VOICE_NOTE_MARK = "🎙 Голосом, дословно:";
/** Та же расшифровка, в которой человек поправил слова (`note-edit.ts`). */
export const VOICE_NOTE_FIXED_MARK = "🎙 Голосом, исправлено:";

export function isVoiceNote(body: string): boolean {
  return body.includes(VOICE_NOTE_MARK) || body.includes(VOICE_NOTE_FIXED_MARK);
}

/**
 * Расшифровку голосового показываем почти целиком: это запись сказанного, а не пересказ, и
 * обрезанная на 280 символах она теряла вторую половину поручения — исполнителя, сроки,
 * «изучить, а не делать». Минута речи — около 700 знаков, полторы тысячи — пара минут, и
 * сообщение остаётся далеко от предела телеграма в 4096. Дальше — в задаче CRM.
 */
const VOICE_NOTE_LIMIT = 1500;

function shorten(text: string): string {
  const clean = text.trim();
  const limit = isVoiceNote(clean) ? VOICE_NOTE_LIMIT : NOTE_LIMIT;
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit).trimEnd()}…`;
}

/**
 * Заметки задачи, сверху свежие: последняя — то, что человек первым увидит на карточке.
 * Без заметок остаётся `description`: он есть только у старой вкладки.
 */
export async function notesOf(task: {
  id: string;
  description: string | null;
}): Promise<TaskNote[]> {
  const notes = await prisma.note.findMany({
    where: { entity: "task", entityId: task.id },
    orderBy: { createdAt: "desc" },
    select: { body: true, createdAt: true, author: { select: { name: true } } },
  });
  if (notes.length === 0) {
    return task.description?.trim()
      ? [{ body: task.description, author: null, createdAt: null }]
      : [];
  }
  return notes.map((note) => ({
    body: note.body,
    author: note.author?.name?.trim() || null,
    createdAt: note.createdAt,
  }));
}

interface NoteBlock {
  lines: string[];
  /** Что-то показано не целиком: тогда под сообщением есть «💬 Все заметки». */
  trimmed: boolean;
}

/** Пустое место короче этого начинать текст не стоит: получится одно слово с многоточием. */
const NOTE_TAIL_ROOM = 80;

/** Обрезает до предела, на случай если не влезло; сам текст не меняется. */
function cutTo(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit).trimEnd()}…`;
}

/**
 * Одна заметка — как в шаблоне владельца, одной строкой. Несколько — с автором и днём,
 * сверху свежие. Место делится на всех: голосовое в полторы тысячи знаков не должно
 * вытеснять короткие заметки рядом, поэтому в списке у него меньше, чем в одиночку, а не
 * поместившееся не мешает более коротким после него.
 */
function noteBlock(notes: TaskNote[], timeZone: string): NoteBlock {
  const filled = notes
    .map((note) => ({ ...note, body: note.body.trim() }))
    .filter((note) => note.body);
  if (filled.length === 0) return { lines: [], trimmed: false };
  if (filled.length === 1) {
    const body = filled[0]!.body;
    const text = shorten(body);
    return { lines: [`💬 ${escapeHtml(text)}`], trimmed: text !== body };
  }

  const lines = [`💬 <b>Заметки</b> (${filled.length}):`];
  let used = 0;
  let hidden = 0;
  let trimmed = false;
  for (const note of filled) {
    const day = note.createdAt ? formatDate(note.createdAt, timeZone).slice(0, 5) : null;
    const who = [note.author, day].filter(Boolean).join(", ");
    const head = who ? `${who}: ` : "• ";
    const limit = isVoiceNote(note.body) ? VOICE_NOTE_LIST_LIMIT : NOTE_LIST_LIMIT;
    const room = NOTES_BUDGET - used - head.length;
    if (room < Math.min(NOTE_TAIL_ROOM, note.body.length)) {
      hidden += 1;
      continue;
    }
    const text = cutTo(note.body, Math.min(limit, room));
    if (text !== note.body) trimmed = true;
    used += head.length + text.length + 1;
    lines.push(
      who
        ? `<i>${escapeHtml(who)}</i>: ${escapeHtml(text)}`
        : `${head}${escapeHtml(text)}`,
    );
  }
  if (hidden > 0) lines.push(`…и ещё ${hidden}`);
  return { lines, trimmed: trimmed || hidden > 0 };
}

/** Сколько заметок за кнопкой «Все заметки»: 0 — все и так показаны целиком. */
export function notesBehindButton(notes: TaskNote[], timeZone: string): number {
  return noteBlock(notes, timeZone).trimmed ? notes.length : 0;
}

/** Подпись в мужском роде, а не как в форме: здесь она стоит после слова «Приоритет». */
const PRIORITY_LINES: Record<TaskPriority, string> = {
  low: "🟢 Приоритет: Низкий",
  normal: "🟡 Приоритет: Обычный",
  important: "🟠 Приоритет: Высокий",
  high: "🔴 Приоритет: Срочно",
};

function assigneeLine(people: string[]): string {
  return `Исполнитель: ${people.length > 0 ? people.join(", ") : "не назначен"}`;
}

function dueLine(date: Date, timeZone: string): string {
  return `📅 Срок: ${formatDate(date, timeZone)}`;
}

/**
 * Один вид для чата и лички, для новой задачи и для назначенной. Название идёт первым:
 * на телефоне в уведомлении видно только начало, а человеку важнее, что за задача.
 * `people` — готовая разметка: в чате там отметки, в личке просто имена.
 */
export function taskMessage(input: {
  task: TaskNotice;
  notes: TaskNote[];
  people: string[];
  timeZone: string;
}): string {
  const { task, notes, people, timeZone } = input;

  const lines = [`📌 <b>${escapeHtml(task.title)}</b>`];
  lines.push(...noteBlock(notes, timeZone).lines);
  if (task.parent) lines.push(`🧩 В задаче: ${escapeHtml(task.parent.title)}`);

  lines.push("", assigneeLine(people), "", PRIORITY_LINES[task.priority]);
  if (task.dueAt) lines.push(dueLine(task.dueAt, timeZone));

  return lines.join("\n");
}

/**
 * Кнопка в карточку. Телеграм принимает в ней только настоящий адрес и отвергает всё
 * сообщение за localhost, поэтому без боевого https кнопки просто нет.
 */
export function taskButton(
  id: string,
  origin: string | undefined,
): LinkButton | undefined {
  if (!origin?.startsWith("https://")) return undefined;
  return { text: "Открыть задачу", url: `${origin}/#/tasks?open=${id}` };
}

interface KeyboardTask {
  id: string;
  status: string;
  parent?: { id: string } | null;
  /** Убрана в архив руками: «Проверено» уже нажали, второй раз кнопка не нужна. */
  archivedAt?: Date | null;
  /** Сколько файлов у задачи (у подзадачи — у родителя): есть — есть и «🗂 Файлы». */
  files?: number;
  /** Сколько голосовых, там же: есть — есть и «🎙 Прослушать». */
  voices?: number;
  /** Сколько заметок не показано целиком: есть — есть и «💬 Все заметки». */
  notes?: number;
}

/**
 * Действия с задачей без открытия CRM: закрыть, взять в работу, сменить срок, прикрепить
 * файл, посмотреть приложенные. Нажимает кто угодно из чата, а право проверяется при нажатии тем же правилом, что
 * и правка в CRM (`notify/task-actions.ts`). Закрытой задаче вместо «Готово» —
 * «Вернуть в работу»: случайное нажатие должно отменяться там же, где сделано.
 *
 * Срок и файл просят ответа текстом или файлом (`notify/pending.ts`), поэтому это не
 * мгновенные кнопки: «На завтра» умел только одно, а срок бывает любым.
 */
export function taskActionRows(task: KeyboardTask): Keyboard {
  const closed = isClosed(task.status);
  const status = closed
    ? { text: "↩️ Вернуть в работу", callback_data: `s:back:${task.id}` }
    : { text: "✅ Готово", callback_data: `s:done:${task.id}` };
  // Смотреть файлы — не правка, поэтому кнопка есть и у подзадачи: её файлы лежат у
  // родителя, и строка «📎 Файлов» под ней о них.
  const show = task.files
    ? { text: `🗂 Файлы (${task.files})`, callback_data: `s:show:${task.id}` }
    : null;
  // Голосовое — своим рядом: это само поручение, и искать его среди файлов не должны.
  const listen = task.voices
    ? [
        [
          {
            text: task.voices > 1 ? `🎙 Прослушать (${task.voices})` : "🎙 Прослушать",
            callback_data: `s:voice:${task.id}`,
          },
        ],
      ]
    : [];
  // У подзадачи в CRM только «сделано» и «не сделано», срока и файлов у неё не видно:
  // ей одна кнопка, иначе нажатие меняло бы то, чего в карточке нет.
  if (task.parent) return [show ? [status, show] : [status], ...listen];

  const first = [status];
  if (!closed && task.status !== "in_progress") {
    first.push({ text: "▶️ В работу", callback_data: `s:work:${task.id}` });
  }
  // Сделанную задачу проверяют и убирают с доски одним нажатием. Отменённую проверять
  // нечего, а уже убранную — незачем.
  if (task.status === "done" && !task.archivedAt) {
    first.push({ text: "☑️ Проверено", callback_data: `s:chk:${task.id}` });
  }
  const file = { text: "📎 Прикрепить файл", callback_data: `s:file:${task.id}` };
  const edit = { text: "✏️ Редактировать", callback_data: `e:menu:${task.id}` };
  // «Файлы» встают рядом с одной из кнопок, а не третьей в ряд: на телефоне три кнопки
  // в ряду обрезают подписи.
  // Заметок всего одна строка кнопки: рядом с другими на телефоне подпись не влезет.
  const all = task.notes
    ? [[{ text: `💬 Все заметки (${task.notes})`, callback_data: `s:note:${task.id}` }]]
    : [];
  if (closed) {
    return [
      ...(show ? [first, [file, show], [edit]] : [first, [file, edit]]),
      ...listen,
      ...all,
    ];
  }
  return [
    first,
    [{ text: "📅 Изменить срок", callback_data: `s:due:${task.id}` }, file],
    show ? [edit, show] : [edit],
    ...listen,
    ...all,
  ];
}

/** Сколько файлов у задачи. Файлы подзадачи лежат у родителя, поэтому `taskId` — его. */
export function countFiles(taskId: string): Promise<number> {
  return prisma.taskAttachment.count({ where: { taskId, ...ONLY_FILES } });
}

export function countVoices(taskId: string): Promise<number> {
  return prisma.taskAttachment.count({ where: { taskId, ...ONLY_AUDIO } });
}

/** Файлы и голосовые задачи разом — для кнопок под её сообщением. */
export async function mediaOf(
  taskId: string,
): Promise<{ files: number; voices: number }> {
  const [files, voices] = await Promise.all([countFiles(taskId), countVoices(taskId)]);
  return { files, voices };
}

/** «📎 Файлов: 3» под задачей — чтобы было видно, что скриншот доехал. */
export function filesLine(count: number): string | null {
  return count > 0 ? `📎 Файлов: ${count}` : null;
}

/** Подзадача строкой в сообщении о задаче. */
export interface SubtaskLine {
  title: string;
  status: string;
  developers: string[];
}

/** Подзадачи задачи в том же порядке, что в окне CRM. У подзадачи своих нет. */
export function subtasksOf(taskId: string): Promise<SubtaskLine[]> {
  return prisma.task.findMany({
    where: { parentId: taskId, deletedAt: null },
    orderBy: SUBTASK_ORDER,
    select: { title: true, status: true, developers: true },
  });
}

/**
 * Сколько знаков отдаём списку подзадач. Заметка с расшифровкой голосового бывает
 * в полторы тысячи, а телеграм не примет сообщение длиннее 4096: остальное — в CRM.
 */
const SUBTASKS_BUDGET = 2000;

const SUBTASK_MARKS: Record<string, string> = { done: "☑️", cancelled: "✖️" };

/**
 * Подзадачи списком, названия целиком: это и есть пункты поручения, и исполнитель должен
 * видеть их, не открывая CRM. Отметки людей тут нет: будит только сама задача.
 */
export function subtaskLines(list: SubtaskLine[]): string[] {
  if (list.length === 0) return [];
  const done = list.filter((sub) => sub.status === "done").length;
  const lines = ["", `🧩 <b>Подзадачи</b>: ${done} из ${list.length}`];
  let used = 0;
  for (const [index, sub] of list.entries()) {
    const who =
      sub.developers.length > 0 ? ` — ${escapeHtml(sub.developers.join(", "))}` : "";
    const line = `${SUBTASK_MARKS[sub.status] ?? "▫️"} ${escapeHtml(sub.title)}${who}`;
    if (used + line.length > SUBTASKS_BUDGET) {
      lines.push(`…и ещё ${list.length - index} — в CRM`);
      break;
    }
    used += line.length + 1;
    lines.push(line);
  }
  return lines;
}

/** Хвост сообщения о задаче: сколько файлов и подзадачи. */
export function taskTail(files: number, subtasks: SubtaskLine[]): string[] {
  const line = filesLine(files);
  return [...(line ? [line] : []), ...subtaskLines(subtasks)];
}

/** Действия и ссылка в карточку CRM последним рядом. */
export function taskKeyboard(task: KeyboardTask): Keyboard {
  const rows = taskActionRows(task);
  // Своей карточки у подзадачи нет, открывается родитель.
  const link = taskButton(task.parent?.id ?? task.id, env.CRM_ORIGIN);
  if (link) rows.push([link]);
  return rows;
}

/**
 * Каждому, на кого поставили задачу, — лично, если он подключил бота, и админу, и
 * сотруднику: тэг в общем чате теряется среди чужих сообщений, а личное видно сразу.
 * Сотрудники вдобавок отмечены в общем чате, как раньше. Работу админа в чате не
 * показываем, поэтому задача только на админов туда не идёт. Задача без исполнителя
 * остаётся в чате: там её кто-то возьмёт.
 *
 * `teamChat: false` — галочка «Уведомление в общий чат» снята при постановке: задачу
 * обсудили лично, и тэг в чате только шумит. Выключает только чат: лично бот пишет
 * по-прежнему, это собственная работа человека, а не оповещение команды.
 *
 * `skip` — кто поставил задачу. Лично ему не пишем: он её только что видел. Тэг в общем
 * чате остаётся как был.
 */
export interface TaskNotifyOptions {
  teamChat?: boolean;
  skip?: string | null;
}

export async function notifyTask(
  task: TaskNotice,
  people: string[],
  log: Log,
  options: TaskNotifyOptions = {},
): Promise<void> {
  if (!canNotify) return;

  const accounts = await accountChatsOf(people);
  const others = people.filter((name) => !accounts.get(name)?.admin);
  const notes = await notesOf(task);
  const media = await mediaOf(task.parent?.id ?? task.id);
  const subtasks = task.parent ? [] : await subtasksOf(task.id);
  const button = taskKeyboard({
    ...task,
    ...media,
    notes: notesBehindButton(notes, env.TIMEZONE),
  });
  // Скриншоты и пункты-подзадачи чаще всего и есть суть поручения: исполнитель должен
  // видеть их ещё до того, как откроет задачу.
  const withFiles = (text: string) =>
    [text, ...taskTail(media.files, subtasks)].join("\n");

  const privateText = withFiles(
    taskMessage({
      task,
      notes,
      people: task.developers.map(escapeHtml),
      timeZone: env.TIMEZONE,
    }),
  );
  for (const [name, account] of accounts) {
    if (name === options.skip) continue;
    if (!account.chatId || !isPrivateChat(account.chatId)) {
      // Админу больше ничего не придёт: в общий чат его работа не идёт. Сотрудника
      // разбудит тэг в чате, поэтому о нём не пишем.
      if (account.admin) {
        log.warn({ name }, "админ не подключил бота, задача ему не отправлена");
      }
      continue;
    }
    await sendPrivate(account.chatId, privateText, log, button);
  }

  const chatId = env.TELEGRAM_TEAM_CHAT_ID;
  if (!chatId) return;
  if (options.teamChat === false) return;
  if (people.length > 0 && others.length === 0) return;

  // Задачу без исполнителя показывают всем, чтобы её кто-то взял. Подзадачу без него
  // никто не ждёт: это строка чек-листа внутри чужой карточки, а не работа без хозяина.
  if (task.parent && people.length === 0) return;

  // Исполнители названы все, а отмечены только те, кого надо разбудить: админу бот уже
  // написал лично, а прежних исполнителей правка задачи не касается.
  const tags = await taskTags(others);
  const text = withFiles(
    taskMessage({
      task,
      notes,
      people: task.developers.map((name) => tags.get(name) ?? escapeHtml(name)),
      timeZone: env.TIMEZONE,
    }),
  );

  await trySendMessage(chatId, text, log, 3, button);
}

/**
 * Подзадачи, заведённые вместе с задачей. Тем, кто стоит на самой задаче, хватает её
 * сообщения: подзадачи перечислены в нём с людьми. Отдельно пишем только тем, кто есть
 * лишь в подзадаче, — о самой задаче им ничего не пришло.
 */
async function notifyNewSubtasks(
  parent: { id: string; developers: string[] },
  log: Log,
  options: TaskNotifyOptions,
): Promise<void> {
  const subtasks = await prisma.task.findMany({
    where: { parentId: parent.id, deletedAt: null },
    orderBy: SUBTASK_ORDER,
    include: TASK_RELATIONS,
  });
  for (const sub of subtasks) {
    if (isClosed(sub.status)) continue;
    const people = sub.developers.filter((name) => !parent.developers.includes(name));
    if (people.length > 0) await notifyTask(sub, people, log, options);
  }
}

export function notifyNewSubtasksInBackground(
  parent: { id: string; developers: string[] },
  log: Log,
  options: TaskNotifyOptions = {},
): void {
  void notifyNewSubtasks(parent, log, options).catch((cause: unknown) => {
    log.warn({ err: cause }, "уведомление о подзадачах не отправлено");
  });
}

/**
 * Задача уже сохранена, а телеграм может лежать или отвечать десятки секунд, поэтому
 * ответ API его не ждёт. `trySendMessage` бросает, когда бота выгнали из чата: это
 * ловится здесь же, иначе вышел бы необработанный отказ промиса и упал весь процесс.
 */
export function notifyTaskInBackground(
  task: TaskNotice,
  people: string[],
  log: Log,
  options: TaskNotifyOptions = {},
): void {
  void notifyTask(task, people, log, options).catch((cause: unknown) => {
    log.warn({ err: cause }, "уведомление о задаче не отправлено");
  });
}

/** Кто сделал правку — для подписи в сообщении: имя из команды, иначе из учётки. */
export function actorName(user: {
  memberName: string | null;
  name?: string | null;
  email?: string;
}): string {
  return user.memberName ?? user.name ?? user.email ?? "кто-то из команды";
}

export interface ProjectNotice {
  id: string;
  title: string;
  deadline: Date | null;
  developers: string[];
  client: { name: string } | null;
}

/** Тот же вид, что у задачи, только вместо важности клиент. */
export function projectMessage(project: ProjectNotice, timeZone: string): string {
  const lines = [`📁 <b>${escapeHtml(project.title)}</b>`, ""];
  if (project.client) lines.push(`Клиент: ${escapeHtml(project.client.name)}`);
  lines.push(assigneeLine(project.developers.map(escapeHtml)));
  if (project.deadline) lines.push("", dueLine(project.deadline, timeZone));
  return lines.join("\n");
}

function projectButton(id: string, origin: string | undefined): LinkButton | undefined {
  if (!origin?.startsWith("https://")) return undefined;
  return { text: "Открыть проект", url: `${origin}/#/projects?open=${id}` };
}

/** Новый проект видят все админы: в общий чат проекты не идут. */
export function notifyNewProjectInBackground(project: ProjectNotice, log: Log): void {
  const text = projectMessage(project, env.TIMEZONE);
  void notifyAdmins(text, log, projectButton(project.id, env.CRM_ORIGIN)).catch(
    (cause: unknown) => {
      log.warn({ err: cause }, "уведомление о проекте не отправлено");
    },
  );
}

async function notifyProjectAssigned(
  project: ProjectNotice,
  people: string[],
  log: Log,
): Promise<void> {
  if (!canNotify) return;

  const text = projectMessage(project, env.TIMEZONE);
  const button = projectButton(project.id, env.CRM_ORIGIN);
  // Проект — только админам: в его сообщении клиент, а деньги рядом.
  for (const [, account] of await accountChatsOf(people)) {
    if (!account.admin || !account.chatId || !isPrivateChat(account.chatId)) continue;
    await sendPrivate(account.chatId, text, log, button);
  }
}

/** Админ, добавленный в уже заведённый проект. Сотрудников это не касается. */
export function notifyProjectAssignedInBackground(
  project: ProjectNotice,
  people: string[],
  log: Log,
): void {
  void notifyProjectAssigned(project, people, log).catch((cause: unknown) => {
    log.warn({ err: cause }, "уведомление о проекте не отправлено");
  });
}
