import type { TaskMessage } from "@prisma/client";
import { liveTask } from "../crm/access.js";
import { isClosed, reachableTask } from "../crm/tasks/service.js";
import { prisma } from "../db.js";
import { canNotify } from "../env.js";
import { mergeChanges } from "./changes.js";
import { accountChatsOf, isPrivateChat } from "./notifications.js";
import { moveQuestion } from "./questions.js";
import { postScreen, showScreen, type Screen } from "./task-screen.js";
import type { Around } from "./task-text.js";
import { renderView, viewKindOf, type ViewKind } from "./task-view.js";
import { teamUserOf, type TeamUser } from "./team-user.js";
import { deleteMessage, editMessage, escapeHtml, TelegramError } from "./telegram.js";

/**
 * Одно живое сообщение на задачу в каждом чате. Правка самой задачи — срок, текст, файлы,
 * люди — присылает её заново, вниз чата, с пометкой, что изменилось, а прежнее сообщение
 * убирает: владелец просил, чтобы за обновлённой задачей не приходилось листать вверх и
 * чтобы старых её копий в чате не оставалось. Ход дела — «в работе», галочка подзадачи,
 * архив — исправляет сообщение на месте и молча: оно и так под рукой у того, кто нажал.
 *
 * Показывается то, что человек может видеть в CRM прямо сейчас: снятому с задачи новый
 * текст и файлы не приходят.
 */

interface Log {
  warn: (obj: unknown, msg: string) => void;
}

export interface Message {
  chatId: string;
  messageId: number;
}

interface State extends Around {
  view: ViewKind;
}

const queues = new Map<string, Promise<unknown>>();

/**
 * Сообщения одной задачи в одном чате меняются по очереди. Нажатие кнопки и правка из CRM
 * приходят одновременно, и без очереди задача пришла бы дважды, а отставшая на полсекунды
 * старая версия легла бы поверх новой.
 */
export function inOrder<T>(
  chatId: string,
  taskId: string,
  job: () => Promise<T>,
): Promise<T> {
  const key = `${chatId}:${taskId}`;
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(job);
  queues.set(key, next);
  const clean = () => {
    if (queues.get(key) === next) queues.delete(key);
  };
  next.then(clean, clean);
  return next;
}

/**
 * Запомнить, что в этом сообщении стоит задача. `shownAt` — когда её начали читать из базы,
 * а не когда дошло сообщение: правка, случившаяся между ними, в нём ещё не видна.
 */
export async function rememberMessage(
  taskId: string,
  message: Message,
  state: State,
  shownAt: Date,
  log: Log,
): Promise<void> {
  if (!isPrivateChat(message.chatId)) return;
  const { chatId, messageId } = message;
  const data = {
    taskId,
    view: state.view,
    intro: state.intro ?? null,
    introStatus: state.introStatus ?? null,
    changes: state.changes?.join("\n") || null,
    footer: state.footer ?? null,
    shownAt,
  };
  await prisma.taskMessage
    .upsert({
      where: { chatId_messageId: { chatId, messageId } },
      create: { chatId, messageId, ...data },
      update: data,
    })
    .catch((cause: unknown) =>
      log.warn({ err: cause }, "сообщение о задаче не запомнилось"),
    );
}

/** На месте задачи теперь список: правка задачи не должна его затереть. */
export async function forgetMessage({ chatId, messageId }: Message): Promise<void> {
  await prisma.taskMessage.deleteMany({ where: { chatId, messageId } });
}

/** В сообщении открыли меню уже после правки: оно свежее, и закрывать его нельзя. */
export async function markShown({ chatId, messageId }: Message): Promise<void> {
  await prisma.taskMessage.updateMany({
    where: { chatId, messageId },
    data: { shownAt: new Date() },
  });
}

/** Задача, которая стоит в этом сообщении, когда по его кнопкам её не узнать. */
export async function taskOfMessage({
  chatId,
  messageId,
}: Message): Promise<string | null> {
  const row = await prisma.taskMessage.findUnique({
    where: { chatId_messageId: { chatId, messageId } },
    select: { taskId: true },
  });
  return row?.taskId ?? null;
}

/**
 * Задачи, о которых исполнителям ещё не написали: бот ждёт минуту, вдруг автор отменит, а
 * CRM догружает файлы. Правка за это время ничего им не шлёт: уведомление само прочтёт
 * задачу уже исправленной.
 */
const heldNotices = new Set<string>();

export function holdNotice(taskId: string): void {
  heldNotices.add(taskId);
}

/** Вызывается до чтения задачи для уведомления: дальше о правке сообщают как обычно. */
export function releaseNotice(taskId: string): void {
  heldNotices.delete(taskId);
}

export function isNoticeHeld(taskId: string): boolean {
  return heldNotices.has(taskId);
}

const ATTEMPTS = 3;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isGone = (cause: unknown) => cause instanceof TelegramError && cause.isGone;

/** Сообщения, которые бот прислал о задаче сам. Открытое из списка — не такое. */
const OWN_VIEWS = ["c", "n"];

/**
 * Правки подряд — один разговор о задаче: пометки копятся, пока между правками меньше
 * получаса. Исполнитель, открывший чат после трёх правок, видит все три.
 */
const SESSION_MS = 30 * 60_000;

function changesOf(row: TaskMessage | undefined): string[] {
  if (!row?.changes || Date.now() - row.createdAt.getTime() > SESSION_MS) return [];
  return row.changes.split("\n");
}

type Update = Partial<State> & {
  /** Сообщение, под которым нажали: убирается, даже если бот его не помнит. */
  replaces?: number;
  silent?: boolean;
};

/** Задача заново внизу чата, прежние сообщения о ней убираются. Вызывать в `inOrder`. */
async function resend(
  chatId: string,
  taskId: string,
  update: Update,
  log: Log,
): Promise<void> {
  const at = new Date();
  const rows = await prisma.taskMessage.findMany({
    where: { chatId, taskId },
    orderBy: { shownAt: "desc" },
  });
  const own = rows.find((row) => OWN_VIEWS.includes(row.view));
  const previous =
    rows.find((row) => row.messageId === update.replaces) ?? own ?? rows[0];

  let view = update.view ?? viewKindOf(previous?.view);
  // У автора была карточка с «Отменить» — пусть она и останется, чем бы ни пришла задача.
  if (view === "n" && rows.some((row) => row.view === "c")) view = "c";
  const state: State = {
    view,
    intro: update.intro ?? previous?.intro,
    introStatus: update.intro ? update.introStatus : previous?.introStatus,
    changes: mergeChanges(changesOf(previous), update.changes ?? []),
    // Новый заголовок — новое событие, прежняя строка «В работе» под ним уже неправда.
    footer: update.footer ?? (update.intro ? null : previous?.footer),
  };
  const screen = await renderView(taskId, view, state);
  if (!screen) return;

  const messageId = await postScreen(chatId, screen, log, { silent: update.silent });
  await rememberMessage(taskId, { chatId, messageId }, state, at, log);
  if (view === "q" && previous) moveQuestion(chatId, previous.messageId, messageId);

  // Сначала новое, потом убираем старое: сорвись отправка, задача осталась бы в чате.
  const old = new Set(rows.map((row) => row.messageId));
  if (update.replaces) old.add(update.replaces);
  old.delete(messageId);
  await Promise.all(
    [...old].map((id) => removeMessage({ chatId, messageId: id }, taskId, log)),
  );
}

/**
 * Убрать прежнее сообщение. Старше двух суток телеграм удалить не даёт, и оно сжимается в
 * строку без файлов и кнопок: две действующие копии одной задачи путали бы.
 */
async function removeMessage(message: Message, taskId: string, log: Log): Promise<void> {
  await forgetMessage(message);
  const { chatId, messageId } = message;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await deleteMessage(chatId, messageId);
      return;
    } catch (cause) {
      if (cause instanceof TelegramError) {
        if (/not found|MESSAGE_ID_INVALID/i.test(cause.message)) return;
        break;
      }
      if (attempt >= ATTEMPTS) {
        log.warn({ err: cause }, "прежнее сообщение о задаче не убралось");
        return;
      }
      await pause(attempt * 2000);
    }
  }
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { title: true },
  });
  const text = `📌 ${escapeHtml(task?.title ?? "Задача")}\n\n⬇️ Обновлена, новая версия ниже.`;
  await editMessage(chatId, messageId, text).catch((cause: unknown) => {
    if (!isGone(cause)) {
      log.warn({ err: cause }, "прежнее сообщение о задаче не сжалось");
    }
  });
}

/**
 * Задача заново тому, кто её поправил: он только что ответил боту, и обновлённая задача
 * встаёт сразу под ответом. Без звука: о своей правке человек знает.
 */
export function resendTask(
  chatId: string,
  taskId: string,
  update: Update,
  log: Log,
): Promise<void> {
  return inOrder(chatId, taskId, () =>
    resend(chatId, taskId, { silent: true, ...update }, log),
  );
}

/**
 * Написать человеку о задаче: поставили, выполнили, вернули. Со звуком. Повторы — из-за
 * связи: телеграм через туннель бывает недоступен секунды, и без них задача терялась бы.
 * Заблокировал бота — повторять нечего.
 */
export async function sendTaskMessage(
  chatId: string,
  taskId: string,
  state: State,
  log: Log,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await inOrder(chatId, taskId, () => resend(chatId, taskId, state, log));
      return;
    } catch (cause) {
      if (isGone(cause) || attempt >= ATTEMPTS) {
        log.warn({ err: cause, chatId }, "личное сообщение о задаче не доставлено");
        return;
      }
      await pause(attempt * 2000);
    }
  }
}

/**
 * Исправить сообщение на месте: сменился статус, закрыли меню, открыли задачу из списка.
 * Строка о действии встаёт вниз; без новой остаётся прежняя.
 */
export function refreshTaskMessage(
  input: Message & { view: ViewKind; taskId: string; footer?: string },
  log: Log,
): Promise<void> {
  const { chatId, messageId, view, taskId } = input;
  return inOrder(chatId, taskId, async () => {
    const at = new Date();
    const row = await prisma.taskMessage.findUnique({
      where: { chatId_messageId: { chatId, messageId } },
    });
    const known = row?.taskId === taskId ? row : undefined;
    const state: State = {
      view,
      intro: known?.intro,
      introStatus: known?.introStatus,
      changes: known?.changes?.split("\n"),
      footer: input.footer ?? known?.footer,
    };
    const screen = await renderView(taskId, view, state);
    if (!screen) return;
    try {
      await showScreen(chatId, messageId, screen, log);
    } catch (cause) {
      // Пока нажатие шло, задачу поправили и она переехала вниз: отвечаем там.
      if (!isGone(cause) || !isPrivateChat(chatId)) throw cause;
      await resend(chatId, taskId, { view, footer: input.footer, silent: true }, log);
      return;
    }
    await rememberMessage(taskId, input, state, at, log);
  });
}

/** Правки подряд — одним сообщением: окно CRM сохраняет задачу, заметку и файлы порознь. */
const QUIET_MS = 1_500;
/** Но не позже этого после первой: файлы могут грузиться один за другим минуту. */
const MAX_WAIT_MS = 8_000;
/** Телеграм не ответил — ещё раз через столько. */
const RETRY_MS = 10_000;
/** Правка вдогонку: человека только что позвали к этой задаче, второй раз не звеним. */
const JUST_CALLED_MS = 2 * 60_000;

interface Edit {
  /** Ход дела, строкой под задачей: «▶️ В работе · Вадим». */
  footer?: string;
  /** Правка самой задачи: с ней задача приходит заново. */
  changes?: string[];
  /** Чья правка: ему самому — без звука. */
  by?: string;
  /** Кому о задаче уже пишут отдельно: новым исполнителям. */
  skip?: string[];
}

interface Touch {
  /** Когда правили в последний раз: что нарисовано позже, в нём правка уже есть. */
  at: Date;
  firstAt: number;
  footers: string[];
  changes: string[];
  by: Set<string | undefined>;
  skip: Set<string>;
  attempt: number;
  timer: NodeJS.Timeout;
  log: Log;
}

const touched = new Map<string, Touch>();

/**
 * Задачу изменили: показать это всем, у кого она в чате, и исполнителям. Вызывается после
 * записи в базу и до показа у самого автора правки, если он нажал кнопку: нарисованное
 * позже этого вызова второй раз не трогают.
 */
export function touchTask(taskId: string, log: Log, edit: Edit = {}): void {
  if (!canNotify) return;
  const now = Date.now();
  const previous = touched.get(taskId);
  clearTimeout(previous?.timer);
  const firstAt = previous?.firstAt ?? now;
  const footers = previous?.footers ?? [];
  if (edit.footer && !footers.includes(edit.footer)) footers.push(edit.footer);
  const wait = Math.max(0, Math.min(QUIET_MS, firstAt + MAX_WAIT_MS - now));
  touched.set(taskId, {
    at: new Date(now),
    firstAt,
    footers,
    changes: mergeChanges(previous?.changes ?? [], edit.changes ?? []),
    by: new Set([...(previous?.by ?? []), edit.by]),
    skip: new Set([...(previous?.skip ?? []), ...(edit.skip ?? [])]),
    attempt: 1,
    timer: setTimeout(() => void redrawAll(taskId), wait),
    log,
  });
}

/** Проект удалили или вернули — вместе с его задачами. */
export async function touchProjectTasks(projectId: string, log: Log): Promise<void> {
  if (!canNotify) return;
  const rows = await prisma.taskMessage.findMany({
    where: { task: { projectId } },
    distinct: ["taskId"],
    select: { taskId: true },
  });
  for (const row of rows) touchTask(row.taskId, log);
}

async function redrawAll(taskId: string): Promise<void> {
  const touch = touched.get(taskId);
  if (!touch) return;
  clearTimeout(touch.timer);
  touched.delete(taskId);
  const { log, attempt } = touch;

  let failed = false;
  try {
    const rows = await prisma.taskMessage.findMany({
      where: { taskId },
      select: { chatId: true },
    });
    const chats = new Set(rows.map((row) => row.chatId));
    if (touch.changes.length > 0) {
      for (const chatId of await uninformed(taskId, touch, chats)) chats.add(chatId);
    }
    // По очереди: первое загружает новые файлы, остальным они уходят уже номерами.
    for (const chatId of chats) {
      await inOrder(chatId, taskId, () => redrawChat(chatId, taskId, touch)).catch(
        async (cause: unknown) => {
          log.warn({ err: cause, attempt }, "сообщение о задаче не исправилось");
          // Заблокировал бота: повторять нечего, и помнить его сообщения незачем.
          if (isGone(cause)) {
            await prisma.taskMessage.deleteMany({ where: { chatId, taskId } });
          } else failed = true;
        },
      );
    }
  } catch (cause) {
    failed = true;
    log.warn({ err: cause }, "сообщения о задаче не нашлись");
  }

  // Новая правка за это время уже ждёт своей очереди и возьмёт отставшие сообщения с собой.
  if (!failed || attempt >= ATTEMPTS || touched.has(taskId)) return;
  const timer = setTimeout(() => void redrawAll(taskId), RETRY_MS * attempt);
  timer.unref();
  touched.set(taskId, { ...touch, attempt: attempt + 1, timer });
}

/**
 * Исполнители открытой задачи, у которых её сообщения нет: поставлена до того, как бот
 * начал их помнить, или очень давно. О правке они должны узнать так же, как остальные.
 */
async function uninformed(
  taskId: string,
  touch: Touch,
  known: Set<string>,
): Promise<string[]> {
  if (isNoticeHeld(taskId)) return [];
  const task = await prisma.task.findFirst({
    where: { id: taskId, archivedAt: null, AND: [liveTask] },
    select: { status: true, developers: true },
  });
  if (!task || isClosed(task.status)) return [];
  const people = task.developers.filter((name) => !touch.skip.has(name));
  const chats: string[] = [];
  for (const [, { chatId }] of await accountChatsOf(people)) {
    if (!chatId || !isPrivateChat(chatId) || known.has(chatId)) continue;
    // Автору правки, у которого сообщения о ней нет, бот не навязывается.
    const reader = await teamUserOf(chatId);
    if (reader && !touch.by.has(reader.viewer.id)) chats.push(chatId);
  }
  return chats;
}

async function redrawChat(chatId: string, taskId: string, touch: Touch): Promise<void> {
  const { at, changes, log } = touch;
  const rows = await prisma.taskMessage.findMany({
    where: { chatId, taskId },
    orderBy: { shownAt: "desc" },
  });
  const stale = rows.filter((row) => row.shownAt < at);
  if (rows.length > 0 && stale.length === 0) return;

  const reader = await teamUserOf(chatId);
  const access = reader ? await accessTo(taskId, reader) : "lost";
  // Строк о ходе дела — не больше трёх последних: сообщение о задаче, а не её журнал.
  const footer = touch.footers.slice(-3).join("\n") || undefined;

  const called = rows.find((row) => OWN_VIEWS.includes(row.view));
  // Задачу, которую человек просто открыл из списка, правка на него не навешивает: она
  // исправится там, где открыта.
  const deliver = rows.length === 0 || (called && stale.length === rows.length);
  if (access === "open" && changes.length > 0 && deliver) {
    const own = touch.by.size === 1 && touch.by.has(reader!.viewer.id);
    const recent = called && Date.now() - called.createdAt.getTime() < JUST_CALLED_MS;
    const silent = own || Boolean(recent);
    await resend(chatId, taskId, { changes, footer, silent }, log);
    return;
  }
  for (const row of stale) await redraw(row, access, footer, changes, log);
}

/**
 * Что с задачей для этого человека: открыта, удалена, больше не его или пропала совсем.
 */
async function accessTo(
  taskId: string,
  reader: TeamUser,
): Promise<"open" | "deleted" | "hidden" | "lost"> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      deletedAt: true,
      parent: { select: { deletedAt: true } },
      project: { select: { deletedAt: true } },
    },
  });
  if (!task) return "lost";
  if (task.deletedAt ?? task.parent?.deletedAt ?? task.project?.deletedAt) {
    return "deleted";
  }
  const visible = await prisma.task.count({
    where: reachableTask(taskId, reader.viewer),
  });
  return visible > 0 ? "open" : "hidden";
}

/** Исправить одно сообщение на месте. */
async function redraw(
  row: TaskMessage,
  access: "open" | "deleted" | "hidden" | "lost",
  footer: string | undefined,
  changes: string[],
  log: Log,
): Promise<void> {
  if (access === "lost") return forgetMessage(row);
  const started = new Date();
  const state: State = {
    view: viewKindOf(row.view),
    intro: row.intro,
    introStatus: row.introStatus,
    changes: mergeChanges(row.changes?.split("\n") ?? [], changes),
    footer: footer ?? row.footer,
  };
  const screen = await screenFor(row.taskId, access, state);
  try {
    if (screen) await showScreen(row.chatId, row.messageId, screen, log);
  } catch (cause) {
    // Сообщение удалили или бота заблокировали: править больше нечего.
    if (!isGone(cause)) throw cause;
    return forgetMessage(row);
  }
  // Задача ушла от человека: следующая правка его уже не касается.
  if (access === "hidden") await forgetMessage(row);
  else await rememberMessage(row.taskId, row, state, started, log);
}

async function screenFor(
  taskId: string,
  access: "open" | "deleted" | "hidden",
  state: State,
): Promise<Screen | null> {
  if (access === "open") return renderView(taskId, state.view, state);
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { title: true, deletedAt: true },
  });
  if (!task) return null;
  const title = escapeHtml(task.title);
  if (access === "hidden") {
    return {
      text: `📌 <b>${title}</b>\n\n👤 Эта задача больше не на вас.`,
      keyboard: [],
    };
  }
  // Карточка автора после «Отменить» показывает «Вернуть»: её рисует `renderView`.
  if (state.view === "c" && task.deletedAt) return renderView(taskId, "c", state);
  const lines = [`🗑 Задача удалена: <s>${title}</s>`];
  if (state.footer) lines.push("", state.footer);
  return { text: lines.join("\n"), keyboard: [] };
}

/** Остановка сервера: начатые правки доезжают до сообщений, следующий запуск о них не знает. */
export async function flushTouches(): Promise<void> {
  await Promise.all([...touched.keys()].map(redrawAll));
}

/** Через три месяца сообщение далеко наверху, и исправлять его незачем. */
export async function purgeOldMessages(): Promise<number> {
  const { count } = await prisma.taskMessage.deleteMany({
    where: { shownAt: { lt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000) } },
  });
  return count;
}
