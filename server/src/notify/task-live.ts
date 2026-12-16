import type { TaskMessage } from "@prisma/client";
import { reachableTask } from "../crm/tasks/service.js";
import { prisma } from "../db.js";
import { canNotify } from "../env.js";
import { isPrivateChat } from "./notifications.js";
import { postScreen, showScreen, type Screen } from "./task-screen.js";
import { renderView, viewKindOf, type ViewKind } from "./task-view.js";
import { teamUserOf } from "./team-user.js";
import { escapeHtml, TelegramError } from "./telegram.js";

/**
 * Живые сообщения о задачах. Бот помнит каждое своё сообщение о задаче в личных чатах, и
 * любая правка — из CRM, с доски, кнопкой или ответом в телеграме — исправляет их все:
 * исполнитель видит новый срок, дописанную заметку и приложенный скриншот в том же
 * сообщении, а не ищет их в карточке. Звука у правки нет: будят по-прежнему только новая
 * задача, возврат в работу и «на проверку».
 *
 * Перерисовывается то, что человек может видеть в CRM прямо сейчас: снятому с задачи новый
 * текст и файлы в старое сообщение не приходят.
 */

interface Log {
  warn: (obj: unknown, msg: string) => void;
}

export interface Message {
  chatId: string;
  messageId: number;
}

interface State {
  view: ViewKind;
  /** Строка над задачей и статус, при котором она верна. */
  intro?: string | null;
  introStatus?: string | null;
  /** Строка под задачей: кто и что сделал последним. */
  footer?: string | null;
}

const queues = new Map<string, Promise<unknown>>();

/**
 * Правки одного сообщения — по очереди. Нажатие кнопки и правка из CRM приходят
 * одновременно, и отставшая на полсекунды старая версия легла бы поверх новой.
 */
export function inOrder<T>(message: Message, job: () => Promise<T>): Promise<T> {
  const key = `${message.chatId}:${message.messageId}`;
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

const ATTEMPTS = 3;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Новое сообщение о задаче человеку. Повторы — из-за связи: телеграм через туннель бывает
 * недоступен секунды, и без них задача терялась бы. Заблокировал бота — повторять нечего.
 */
export async function sendTaskMessage(
  chatId: string,
  taskId: string,
  state: State,
  log: Log,
): Promise<number | null> {
  const at = new Date();
  const screen = await renderView(taskId, state.view, state);
  if (!screen) return null;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const messageId = await postScreen(chatId, screen, log);
      await rememberMessage(taskId, { chatId, messageId }, state, at, log);
      return messageId;
    } catch (cause) {
      const gone = cause instanceof TelegramError && cause.isGone;
      if (gone || attempt >= ATTEMPTS) {
        log.warn({ err: cause, chatId }, "личное сообщение о задаче не доставлено");
        return null;
      }
      await pause(attempt * 2000);
    }
  }
}

/**
 * Показать задачу в уже отправленном сообщении: после нажатия, ответа на вопрос бота или из
 * списка. Строка о действии встаёт вниз; без новой остаётся прежняя.
 */
export function refreshTaskMessage(
  input: Message & { view: ViewKind; taskId: string; footer?: string },
  log: Log,
): Promise<void> {
  const { chatId, messageId, view, taskId } = input;
  return inOrder(input, async () => {
    const at = new Date();
    const row = await prisma.taskMessage.findUnique({
      where: { chatId_messageId: { chatId, messageId } },
    });
    const known = row?.taskId === taskId ? row : null;
    const state: State = {
      view,
      intro: known?.intro,
      introStatus: known?.introStatus,
      footer: input.footer ?? known?.footer,
    };
    const screen = await renderView(taskId, view, state);
    if (!screen) return;
    await showScreen(chatId, messageId, screen, log);
    await rememberMessage(taskId, input, state, at, log);
  });
}

/** Правки подряд — одной перерисовкой: окно CRM сохраняет задачу, заметку и файлы порознь. */
const QUIET_MS = 1_500;
/** Но не позже этого после первой: файлы могут грузиться один за другим минуту. */
const MAX_WAIT_MS = 8_000;
/** Телеграм не ответил — ещё раз через столько. */
const RETRY_MS = 10_000;

interface Touch {
  /** Когда правили в последний раз: что нарисовано позже, в нём правка уже есть. */
  at: Date;
  firstAt: number;
  footers: string[];
  attempt: number;
  timer: NodeJS.Timeout;
  log: Log;
}

const touched = new Map<string, Touch>();

/**
 * Задачу изменили: исправить все сообщения о ней. Вызывается после записи в базу и до
 * перерисовки собственного сообщения, если правку сделали кнопкой: нарисованное позже этого
 * вызова второй раз не трогают.
 */
export function touchTask(taskId: string, log: Log, footer?: string): void {
  if (!canNotify) return;
  const now = Date.now();
  const previous = touched.get(taskId);
  clearTimeout(previous?.timer);
  const firstAt = previous?.firstAt ?? now;
  const footers = previous?.footers ?? [];
  if (footer && !footers.includes(footer)) footers.push(footer);
  const wait = Math.max(0, Math.min(QUIET_MS, firstAt + MAX_WAIT_MS - now));
  const timer = setTimeout(() => void redrawAll(taskId), wait);
  touched.set(taskId, { at: new Date(now), firstAt, footers, attempt: 1, timer, log });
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
  const { at, log, attempt } = touch;
  // Строк о правке — не больше трёх последних: сообщение о задаче, а не её журнал.
  const footer = touch.footers.slice(-3).join("\n") || undefined;

  let failed = false;
  try {
    const rows = await prisma.taskMessage.findMany({
      where: { taskId, shownAt: { lt: at } },
      orderBy: { shownAt: "desc" },
    });
    // По очереди: первое загружает новые файлы, остальным они уходят уже номерами.
    for (const row of rows) {
      await redraw(row, at, footer, log).catch((cause: unknown) => {
        failed = true;
        log.warn({ err: cause, attempt }, "сообщение о задаче не исправилось");
      });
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

function redraw(
  row: TaskMessage,
  at: Date,
  footer: string | undefined,
  log: Log,
): Promise<void> {
  return inOrder(row, async () => {
    const started = new Date();
    const current = await prisma.taskMessage.findUnique({ where: { id: row.id } });
    // Пока ждали очереди, сообщение перерисовали, забыли или открыли в нём другую задачу.
    if (!current || current.taskId !== row.taskId || current.shownAt >= at) return;

    const state: State = {
      view: viewKindOf(current.view),
      intro: current.intro,
      introStatus: current.introStatus,
      footer: footer ?? current.footer,
    };
    const { screen, last } = await screenFor(current, state);
    try {
      if (screen) await showScreen(current.chatId, current.messageId, screen, log);
    } catch (cause) {
      // Сообщение удалили или бота заблокировали: править больше нечего.
      if (!(cause instanceof TelegramError && cause.isGone)) throw cause;
      await forgetMessage(current);
      return;
    }
    if (last) await forgetMessage(current);
    else await rememberMessage(current.taskId, current, state, started, log);
  });
}

/**
 * Что показать в старом сообщении. `last` — после этого сообщение больше не живое: задача
 * ушла от человека, и следующая правка его уже не касается.
 */
async function screenFor(
  row: TaskMessage,
  state: State,
): Promise<{ screen: Screen | null; last?: boolean }> {
  const [user, task] = await Promise.all([
    teamUserOf(row.chatId),
    prisma.task.findUnique({
      where: { id: row.taskId },
      select: {
        title: true,
        deletedAt: true,
        parent: { select: { deletedAt: true } },
        project: { select: { deletedAt: true } },
      },
    }),
  ]);
  if (!user || !task) return { screen: null, last: true };

  const title = escapeHtml(task.title);
  // Карточка автора после «Отменить» показывает «Вернуть»: её рисует `renderView`.
  const cancelled = state.view === "c" && task.deletedAt;
  const gone = task.deletedAt ?? task.parent?.deletedAt ?? task.project?.deletedAt;
  if (gone && !cancelled) {
    const lines = [`🗑 Задача удалена: <s>${title}</s>`];
    if (state.footer) lines.push("", state.footer);
    return { screen: { text: lines.join("\n"), keyboard: [] } };
  }
  if (!gone) {
    const visible = await prisma.task.count({
      where: reachableTask(row.taskId, user.viewer),
    });
    if (visible === 0) {
      const text = `📌 <b>${title}</b>\n\n👤 Эта задача больше не на вас.`;
      return { screen: { text, keyboard: [] }, last: true };
    }
  }
  return { screen: await renderView(row.taskId, state.view, state) };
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
