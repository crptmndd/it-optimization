import type { TaskPriority } from "@prisma/client";
import { ONLY_AUDIO, ONLY_FILES } from "../crm/tasks/attachment-dto.js";
import { SUBTASK_ORDER } from "../crm/tasks/dto.js";
import { isClosed } from "../crm/tasks/service.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { escapeHtml, type Keyboard, type LinkButton } from "./telegram.js";
import { formatDate } from "./zone.js";

/**
 * Из чего складывается сообщение о задаче: название, заметки, исполнитель, срок, подзадачи
 * и кнопки. Строки одни и те же для обычного сообщения и для того, в котором стоят сами
 * файлы и голосовое (`task-screen.ts`), и для всех видов: карточки, уведомления, задачи из
 * списка.
 */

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

/** Сколько места в сообщении у заметок и подзадач. */
export interface TextLimits {
  /** Одна заметка и одна расшифровка голосового. */
  note: number;
  voice: number;
  /** Они же, когда заметок несколько: место делится на всех. */
  noteInList: number;
  voiceInList: number;
  /** Все заметки вместе и все подзадачи вместе. */
  notes: number;
  subtasks: number;
}

/**
 * Обычный текст: телеграм не примет сообщение длиннее 4096. Расшифровку голосового
 * показываем почти целиком: это запись сказанного, а не пересказ, и обрезанная на 280
 * символах она теряла вторую половину поручения — исполнителя, сроки, «изучить, а не
 * делать». Минута речи — около 700 знаков, полторы тысячи — пара минут.
 */
export const PLAIN_LIMITS: TextLimits = {
  note: 500,
  voice: 1500,
  noteInList: 400,
  voiceInList: 900,
  notes: 1500,
  subtasks: 2000,
};

/** Сообщение с файлами вмещает 32 768 знаков: заметки и подзадачи стоят в нём целиком. */
export const RICH_LIMITS: TextLimits = {
  note: 20_000,
  voice: 20_000,
  noteInList: 20_000,
  voiceInList: 20_000,
  notes: 20_000,
  subtasks: 8_000,
};

/** Метка дословной расшифровки голосового в заметке задачи (`withTranscript` в intake). */
export const VOICE_NOTE_MARK = "🎙 Голосом, дословно:";
/** Та же расшифровка, в которой человек поправил слова (`note-edit.ts`). */
export const VOICE_NOTE_FIXED_MARK = "🎙 Голосом, исправлено:";

export function isVoiceNote(body: string): boolean {
  return body.includes(VOICE_NOTE_MARK) || body.includes(VOICE_NOTE_FIXED_MARK);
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

interface TextBlock {
  lines: string[];
  /** Что-то показано не целиком. */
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
export function noteBlock(notes: TaskNote[], limits: TextLimits): TextBlock {
  const filled = notes
    .map((note) => ({ ...note, body: note.body.trim() }))
    .filter((note) => note.body);
  if (filled.length === 0) return { lines: [], trimmed: false };
  if (filled.length === 1) {
    const body = filled[0]!.body;
    const text = cutTo(body, isVoiceNote(body) ? limits.voice : limits.note);
    return { lines: [`💬 ${escapeHtml(text)}`], trimmed: text !== body };
  }

  const lines = [`💬 <b>Заметки</b> (${filled.length}):`];
  let used = 0;
  let hidden = 0;
  let trimmed = false;
  for (const note of filled) {
    const day = note.createdAt
      ? formatDate(note.createdAt, env.TIMEZONE).slice(0, 5)
      : null;
    const who = [note.author, day].filter(Boolean).join(", ");
    const head = who ? `${who}: ` : "• ";
    const limit = isVoiceNote(note.body) ? limits.voiceInList : limits.noteInList;
    const room = limits.notes - used - head.length;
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

/** Подпись в мужском роде, а не как в форме: здесь она стоит после слова «Приоритет». */
const PRIORITY_LINES: Record<TaskPriority, string> = {
  low: "🟢 Приоритет: Низкий",
  normal: "🟡 Приоритет: Обычный",
  important: "🟠 Приоритет: Высокий",
  high: "🔴 Приоритет: Срочно",
};

export function assigneeLine(people: string[]): string {
  return `Исполнитель: ${people.length > 0 ? people.join(", ") : "не назначен"}`;
}

export function dueLine(date: Date): string {
  return `📅 Срок: ${formatDate(date, env.TIMEZONE)}`;
}

/** Строки вокруг задачи: что случилось до и после неё. */
export interface Around {
  /** Заголовок над задачей: «Выполнено — проверьте». */
  intro?: string | null;
  /** Статус, при котором он верен: «проверьте» — не про задачу, которую вернули в работу. */
  introStatus?: string | null;
  /** Что в задаче изменилось, по строке на правку. */
  changes?: string[];
  footer?: string | null;
}

/**
 * Заголовок и пометки о правках под ним. `usual` — заголовок, который стоит, пока задачу
 * не правили: у карточки это «Поставил задачу».
 */
export function headline(
  around: Around,
  task: { status: string; archivedAt: Date | null },
  usual: string | null,
): string | null {
  const holds = task.status === around.introStatus && !task.archivedAt;
  const changes = around.changes ?? [];
  const title =
    (holds && around.intro) ||
    (changes.length > 0 ? "🔄 <b>Задача обновлена</b>" : usual);
  return [title, ...changes].filter(Boolean).join("\n") || null;
}

/**
 * Верх сообщения — что за задача. Название идёт первым: на телефоне в уведомлении видно
 * только начало, а человеку важнее, что за задача.
 */
export function taskHead(task: TaskNotice, notes: string[]): string[] {
  return [
    `📌 <b>${escapeHtml(task.title)}</b>`,
    ...notes,
    ...(task.parent ? [`🧩 В задаче: ${escapeHtml(task.parent.title)}`] : []),
  ];
}

/**
 * Кто, насколько срочно и когда. `people` — готовая разметка: в общем чате там отметки, в
 * личке просто имена. Проект назван не везде: в уведомлении его нет по шаблону владельца.
 */
export function taskFacts(
  task: TaskNotice,
  people: string[],
  project?: string,
): string[] {
  return [
    assigneeLine(people),
    "",
    PRIORITY_LINES[task.priority],
    ...(task.dueAt ? [dueLine(task.dueAt)] : []),
    ...(project ? [`📁 Проект: ${escapeHtml(project)}`] : []),
  ];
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

/** Что в сообщении не видно и открывается кнопками. */
export interface HiddenCounts {
  /** Сколько файлов у задачи (у подзадачи — у родителя): есть — есть и «🗂 Файлы». */
  files?: number;
  /** Сколько голосовых, там же: есть — есть и «🎙 Прослушать». */
  voices?: number;
  /** Сколько заметок, если какая-то показана не целиком: «💬 Все заметки». */
  notes?: number;
}

export interface KeyboardTask extends HiddenCounts {
  id: string;
  status: string;
  parent?: { id: string } | null;
  /** Убрана в архив руками: «Проверено» уже нажали, второй раз кнопка не нужна. */
  archivedAt?: Date | null;
}

/**
 * Действия с задачей без открытия CRM: закрыть, взять в работу, сменить срок, прикрепить
 * файл. Нажимает кто угодно из чата, а право проверяется при нажатии тем же правилом, что
 * и правка в CRM (`notify/task-actions.ts`). Закрытой задаче вместо «Готово» —
 * «Вернуть в работу»: случайное нажатие должно отменяться там же, где сделано.
 *
 * Файлы, голосовое и заметки целиком стоят в самом сообщении, и кнопок к ним нет. Они
 * появляются, только когда показать всё сразу нельзя: в общем чате, в обычном тексте или
 * если файлов слишком много.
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

/** «📎 Файлов: 3» под задачей — когда самих файлов в сообщении нет. */
export function filesLine(count: number): string[] {
  return count > 0 ? [`📎 Файлов: ${count}`] : [];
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

const SUBTASK_MARKS: Record<string, string> = { done: "☑️", cancelled: "✖️" };

/**
 * Подзадачи списком, названия целиком: это и есть пункты поручения, и исполнитель должен
 * видеть их, не открывая CRM. Отметки людей тут нет: будит только сама задача.
 */
export function subtaskBlock(list: SubtaskLine[], limits: TextLimits): TextBlock {
  if (list.length === 0) return { lines: [], trimmed: false };
  const done = list.filter((sub) => sub.status === "done").length;
  const lines = [`🧩 <b>Подзадачи</b>: ${done} из ${list.length}`];
  let used = 0;
  for (const [index, sub] of list.entries()) {
    const who =
      sub.developers.length > 0 ? ` — ${escapeHtml(sub.developers.join(", "))}` : "";
    const line = `${SUBTASK_MARKS[sub.status] ?? "▫️"} ${escapeHtml(sub.title)}${who}`;
    if (used + line.length > limits.subtasks) {
      lines.push(`…и ещё ${list.length - index} — в CRM`);
      return { lines, trimmed: true };
    }
    used += line.length + 1;
    lines.push(line);
  }
  return { lines, trimmed: false };
}

/** Действия и ссылка в карточку CRM последним рядом. */
export function taskKeyboard(task: KeyboardTask): Keyboard {
  const rows = taskActionRows(task);
  // Своей карточки у подзадачи нет, открывается родитель.
  const link = taskButton(task.parent?.id ?? task.id, env.CRM_ORIGIN);
  if (link) rows.push([link]);
  return rows;
}
