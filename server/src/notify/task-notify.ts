import { liveTask } from "../crm/access.js";
import { SUBTASK_ORDER, TASK_RELATIONS } from "../crm/tasks/dto.js";
import { isClosed } from "../crm/tasks/service.js";
import { prisma } from "../db.js";
import { canNotify, env } from "../env.js";
import { accountChatsOf, isPrivateChat, mention } from "./notifications.js";
import { holdNotice, releaseNotice, sendTaskMessage } from "./task-live.js";
import { taskScreen } from "./task-screen.js";
import { subtasksOf, taskKeyboard, type TaskNotice } from "./task-text.js";
import { escapeHtml, trySendMessage } from "./telegram.js";

/** Кому и когда бот пишет о новой задаче или новом исполнителе. */

interface Log {
  warn: (obj: unknown, msg: string) => void;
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
    // По очереди, а не разом: первый загружает файлы, остальным они уходят уже номерами.
    await sendTaskMessage(account.chatId, task.id, { view: "n" }, log);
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
  const subtasks = task.parent ? [] : await subtasksOf(task.id);
  const screen = await taskScreen({
    task: { ...task, subtasks },
    people: task.developers.map((name) => tags.get(name) ?? escapeHtml(name)),
    keyboard: (hidden) => taskKeyboard({ ...task, ...hidden }),
  });
  await trySendMessage(chatId, screen.text, log, 3, screen.keyboard);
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

/**
 * Задача из CRM с файлами: окно создаёт её одним запросом, а файлы догружает следом, по
 * одному. Сообщение ждёт их, иначе исполнителю пришла бы задача без скриншота, а правка
 * сообщения, в которой скриншот появился, в телеграме не звенит. Файл не доехал — уходит
 * как есть через минуту после последнего, а доехавший позже встанет в то же сообщение.
 */
const FILES_WAIT_MS = 60_000;

interface Announcement {
  left: number;
  timer: NodeJS.Timeout;
  send: () => Promise<void>;
  log: Log;
}

const waitingFiles = new Map<string, Announcement>();

/** Сообщить о задаче, поставленной в CRM. `files` — сколько файлов окно ещё загрузит. */
export function announceTask(
  task: TaskNotice,
  files: number,
  log: Log,
  options: TaskNotifyOptions,
): void {
  if (!canNotify) return;
  // Подзадачи уже в базе, и сообщение о задаче перечисляет их вместе с людьми.
  const tell = async (fresh: TaskNotice) => {
    await notifyTask(fresh, fresh.developers, log, options);
    if (!fresh.parent) await notifyNewSubtasks(fresh, log, options);
  };
  const send = async () => {
    // За минуту ожидания задачу могли закрыть или удалить: тогда и писать не о чем.
    const fresh = await prisma.task.findFirst({
      where: { id: task.id, archivedAt: null, AND: [liveTask] },
      include: TASK_RELATIONS,
    });
    if (fresh && !isClosed(fresh.status)) await tell(fresh);
  };
  const timer = setTimeout(() => void release(task.id), FILES_WAIT_MS);
  waitingFiles.set(task.id, {
    left: files,
    timer,
    send: files > 0 ? send : () => tell(task),
    log,
  });
  holdNotice(task.id);
  if (files <= 0) void release(task.id);
}

function release(taskId: string): Promise<void> {
  const entry = waitingFiles.get(taskId);
  if (!entry) return Promise.resolve();
  clearTimeout(entry.timer);
  waitingFiles.delete(taskId);
  releaseNotice(taskId);
  return entry.send().catch((cause: unknown) => {
    entry.log.warn({ err: cause }, "уведомление о задаче не отправлено");
  });
}

/** Файл доехал. `true` — сообщение о задаче его ждало, и перерисовывать нечего. */
export function fileArrived(taskId: string): boolean {
  const entry = waitingFiles.get(taskId);
  if (!entry) return false;
  entry.left -= 1;
  clearTimeout(entry.timer);
  if (entry.left <= 0) void release(taskId);
  else entry.timer = setTimeout(() => void release(taskId), FILES_WAIT_MS);
  return true;
}

/** Остановка сервера: задачи, ждущие файлов, уходят сразу. */
export async function releaseAll(): Promise<void> {
  await Promise.all([...waitingFiles.keys()].map(release));
}
