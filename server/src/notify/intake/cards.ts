import { auditAs } from "../../audit.js";
import { isAdmin, liveTask, taskScope, type Viewer } from "../../crm/access.js";
import { assertDevelopers } from "../../crm/people.js";
import { TASK_RELATIONS } from "../../crm/tasks/dto.js";
import { isClosed, reachableTask } from "../../crm/tasks/service.js";
import { prisma } from "../../db.js";
import {
  closePeople,
  openPeople,
  peopleChange,
  signed,
  taskChanges,
} from "../changes.js";
import { isPrivateChat } from "../notifications.js";
import {
  holdNotice,
  inOrder,
  isNoticeHeld,
  releaseNotice,
  rememberMessage,
  resendTask,
  touchTask,
} from "../task-live.js";
import { notifyTask, notifyTaskInBackground } from "../task-notify.js";
import { showScreen } from "../task-screen.js";
import { teamUserOf, type TeamUser } from "../team-user.js";
import { answerCallback, type TgCallbackQuery } from "../telegram.js";
import {
  loadCardTask,
  personKey,
  renderCard,
  type CardTask,
  type CardView,
} from "./card-view.js";
import { loadPeople } from "./parse.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Задача, о которой сообщение бота: карточка, уведомление или карточка из `/tasks`. Берётся
 * из данных кнопок. Список `/tasks` (кнопки `o:`) — не про одну задачу, он не подходит.
 */
export function cardTaskId(
  markup:
    | {
        inline_keyboard?: { callback_data?: string }[][];
      }
    | undefined,
): string | null {
  for (const row of markup?.inline_keyboard ?? []) {
    for (const button of row) {
      const data = button.callback_data;
      if (!data || data.startsWith("o:")) continue;
      const id = data.split(":").find((part) => UUID.test(part));
      if (id) return id;
    }
  }
  return null;
}

/**
 * Карточка задачи, поставленной из сообщения. Она не хранит состояния: каждое нажатие
 * перечитывает задачу из базы и рисует карточку заново, поэтому правка в CRM между
 * нажатиями не расходится с тем, что видно в телеграме, а перезапуск сервера кнопок не
 * ломает. Идентификатор задачи едет в самих кнопках.
 */

export interface Log {
  info: (obj: unknown, msg: string) => void;
  warn: (obj: unknown, msg: string) => void;
  error: (obj: unknown, msg: string) => void;
}

/**
 * Уведомление исполнителям уходит не сразу, а через минуту: за это время автор видит
 * карточку и успевает отменить задачу или поправить исполнителя. Иначе человек получил
 * бы задачу, которой уже нет, или чужую. Перезапуск сервера в эту минуту уведомление
 * не теряет: остановка бота отправляет всё, что ждёт.
 */
export const NOTIFY_DELAY_MS = 60_000;

interface Notice {
  taskId: string;
  /** Автору писать не о чем: он сам поставил задачу и видит карточку. */
  author: string | null;
  /** Кому уже пишут о родителе: о его подзадаче второе сообщение не нужно. */
  skip: string[];
}

const pending = new Map<string, { timer: NodeJS.Timeout; notice: Notice; log: Log }>();
/** Отменённые до уведомления: если задачу вернут, уведомление ещё должно уйти. */
const held = new Map<string, Notice>();

async function sendNotice(notice: Notice, log: Log): Promise<void> {
  const task = await prisma.task.findFirst({
    where: { id: notice.taskId, archivedAt: null, AND: [liveTask] },
    include: TASK_RELATIONS,
  });
  if (!task || isClosed(task.status)) return;

  const people = task.developers.filter(
    (name) => name !== notice.author && !notice.skip.includes(name),
  );
  // Все исполнители — это автор и те, кому уже пишут: будить некого. Задача без
  // исполнителя уходит в общий чат, как и поставленная в CRM: там её кто-то возьмёт.
  if (task.developers.length > 0 && people.length === 0) return;
  await notifyTask(task, people, log, { teamChat: true, skip: notice.author });
}

function fire(taskId: string): Promise<void> {
  const entry = pending.get(taskId);
  if (!entry) return Promise.resolve();
  clearTimeout(entry.timer);
  pending.delete(taskId);
  releaseNotice(taskId);
  return sendNotice(entry.notice, entry.log).catch((cause: unknown) => {
    entry.log.warn({ err: cause }, "уведомление о задаче из телеграма не отправлено");
  });
}

export function scheduleNotice(notice: Notice, log: Log): void {
  const previous = pending.get(notice.taskId);
  if (previous) clearTimeout(previous.timer);
  const timer = setTimeout(() => void fire(notice.taskId), NOTIFY_DELAY_MS);
  pending.set(notice.taskId, { timer, notice, log });
  holdNotice(notice.taskId);
}

/**
 * Отодвинуть уведомление, которое ещё не ушло: автор как раз правит задачу, и через минуту
 * исполнитель получил бы текст с той самой ошибкой. Ушедшего или отменённого не касается.
 */
export function postponeNotice(taskId: string, delay = NOTIFY_DELAY_MS): void {
  const entry = pending.get(taskId);
  if (!entry) return;
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => void fire(taskId), delay);
}

/** Остановка сервера: ждущие уведомления уходят сразу, но не дольше десяти секунд. */
export async function flushNotices(): Promise<void> {
  const all = Promise.allSettled([...pending.keys()].map(fire));
  await Promise.race([all, new Promise((resolve) => setTimeout(resolve, 10_000))]);
}

function hold(taskId: string): void {
  const entry = pending.get(taskId);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(taskId);
  held.set(taskId, entry.notice);
}

function release(taskId: string, log: Log): void {
  const notice = held.get(taskId);
  if (!notice) return;
  held.delete(taskId);
  scheduleNotice(notice, log);
}

/**
 * Менять задачу с карточки может её автор или админ. Автору мало авторства: задача ещё
 * должна быть ему видна. Иначе снятый с чужой задачи человек вписал бы себя обратно в
 * свою подзадачу старой кнопкой и снова открыл родителя, а `access.ts` закрывает именно
 * этот ход.
 */
async function mayChange(viewer: Viewer, task: CardTask): Promise<boolean> {
  if (isAdmin(viewer)) return true;
  if (task.createdById !== viewer.id) return false;
  const visible = await prisma.task.count({
    where: task.deletedAt
      ? { id: task.id, AND: [taskScope(viewer)] }
      : reachableTask(task.id, viewer),
  });
  return visible > 0;
}

export async function handleCardAction(query: TgCallbackQuery, log: Log): Promise<void> {
  const [action = "", taskId = "", key = ""] = (query.data ?? "").split(":");
  const message = query.message;
  if (!message || !UUID.test(taskId)) {
    await answerCallback(query.id);
    return;
  }

  const presser = await teamUserOf(query.from.id);
  if (!presser) {
    await answerCallback(query.id, "Кнопки работают у тех, кто подключил бота в CRM.");
    return;
  }
  const { viewer, name } = presser;

  const task = await loadCardTask(taskId);
  if (!task) {
    await answerCallback(query.id, "Этой задачи больше нет.");
    return;
  }
  if (!(await mayChange(viewer, task))) {
    await answerCallback(query.id, "Менять задачу отсюда может её автор или админ.");
    return;
  }

  let view: CardView = "main";
  let toast: string | undefined;

  if (action === "c" && !task.deletedAt) {
    // Мягкое удаление, как в CRM: задача уходит в Корзину, подзадачи — вместе с ней.
    await prisma.task.update({ where: { id: task.id }, data: { deletedAt: new Date() } });
    hold(task.id);
    await auditAs(
      viewer.id,
      {
        entity: "tasks",
        entityId: task.id,
        action: "delete",
        diff: { title: task.title, via: "telegram" },
      },
      log,
    );
    toast = "Задача отменена";
  } else if (action === "r" && task.deletedAt) {
    await prisma.task.update({ where: { id: task.id }, data: { deletedAt: null } });
    release(task.id, log);
    await auditAs(
      viewer.id,
      {
        entity: "tasks",
        entityId: task.id,
        action: "restore",
        diff: { via: "telegram" },
      },
      log,
    );
    toast = "Задача возвращена";
  } else if (action === "p" || action === "t") {
    view = "people";
  }

  const chatId = String(message.chat.id);
  const target = { chatId, messageId: message.message_id };
  const menuKey = `${chatId}:${message.message_id}`;
  if (action === "t" && !task.deletedAt) {
    openPeople(menuKey, task.developers);
    toast = await togglePerson(presser, task, key, log);
  } else if (action === "c" || action === "r") {
    // Задачу уже могли открыть другие, а в сообщении родителя подзадача стоит строкой.
    touchTask(task.id, log);
    if (task.parentId) touchTask(task.parentId, log);
  }

  // Список людей закрыли: теперь задача приходит заново с пометкой, кого добавили. В первую
  // минуту это ещё постановка, а не правка, и карточка остаётся на месте.
  const before = action === "d" ? closePeople(menuKey) : undefined;
  const moved = before && peopleChange(before, task.developers);
  if (moved && isPrivateChat(chatId) && !isNoticeHeld(task.id)) {
    const update = {
      view: "c" as const,
      changes: [signed(moved, name)],
      replaces: message.message_id,
    };
    await Promise.all([
      answerCallback(query.id),
      resendTask(chatId, task.id, update, log),
    ]);
    return;
  }

  const redraw = async () => {
    const at = new Date();
    const fresh = await loadCardTask(task.id);
    if (!fresh) return;
    const card = await renderCard(fresh, fresh.deletedAt ? "main" : view);
    await showScreen(chatId, target.messageId, card, log);
    await rememberMessage(task.id, target, { view: "c" }, at, log);
  };
  // Одновременно, а не по очереди: каждый вызов — путь до телеграма через туннель.
  await Promise.all([answerCallback(query.id, toast), inOrder(chatId, task.id, redraw)]);
}

async function togglePerson(
  presser: TeamUser,
  task: CardTask,
  key: string,
  log: Log,
): Promise<string | undefined> {
  const { viewer } = presser;
  const names = [
    ...(await loadPeople()).map((person) => person.name),
    ...task.developers,
  ];
  const name = names.find((candidate) => personKey(candidate) === key);
  if (!name) return "Этого человека уже нет в команде";

  const developers = task.developers.includes(name)
    ? task.developers.filter((person) => person !== name)
    : [...task.developers, name];
  const problem = await assertDevelopers(developers);
  if (problem) return problem;

  const updated = await prisma.task.update({
    where: { id: task.id },
    data: { developers },
    include: TASK_RELATIONS,
  });
  await auditAs(
    viewer.id,
    {
      entity: "tasks",
      entityId: task.id,
      action: "update",
      diff: { developers, via: "telegram" },
    },
    log,
  );

  const added = developers.filter((person) => !task.developers.includes(person));
  touchTask(task.id, log, {
    changes: taskChanges(task, updated, presser.name),
    by: viewer.id,
    skip: added,
  });
  // Пока уведомление ждёт, оно само прочтёт новый список. Если уже ушло — пишем только
  // добавленному, как и правка в CRM: снятых и прежних это не касается.
  if (added.length > 0 && !isNoticeHeld(task.id) && !isClosed(updated.status)) {
    notifyTaskInBackground(updated, added, log, {
      teamChat: true,
      skip: presser.name,
    });
  }
  return undefined;
}
