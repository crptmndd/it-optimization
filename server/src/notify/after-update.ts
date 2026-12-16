import { isClosed } from "../crm/tasks/service.js";
import { prisma } from "../db.js";
import { canNotify } from "../env.js";
import { accountChatsOf, isPrivateChat, sendPrivate } from "./notifications.js";
import { sendTaskMessage, touchTask } from "./task-live.js";
import { notifyTaskInBackground } from "./task-notify.js";
import { mediaOf, taskKeyboard, type TaskNotice } from "./task-text.js";
import { escapeHtml } from "./telegram.js";

/**
 * Что бот говорит после правки задачи — одно правило для формы CRM, кнопок и ответов в
 * телеграме:
 *
 * - новых исполнителей будим, прежних нет: форма присылает весь список при каждом
 *   сохранении;
 * - закрытие задачи чужими руками — повод написать её автору, и только ему: о чужих
 *   задачах админа не будим. Если автор админ, а сделал сотрудник, это «выполнено,
 *   проверьте» с кнопками «☑️ Проверено» и «↩️ Вернуть в работу»;
 * - задачу вернули в работу — об этом узнают остальные исполнители;
 * - любая правка исправляет уже отправленные сообщения о задаче (`task-live.ts`), молча.
 *
 * Новые сообщения — только о задачах верхнего уровня: подзадача — строка чек-листа, и
 * каждая галочка в нём будила бы людей. Исправляется при этом и сообщение родителя: там
 * её строка.
 */

interface Log {
  warn: (obj: unknown, msg: string) => void;
}

/** Что в задаче могло поменяться — по этому складывается строка под сообщением. */
interface Before {
  title: string;
  status: string;
  priority: string;
  dueAt: Date | null;
  developers: string[];
  projectId: string | null;
}

/**
 * Вызывается сразу после записи в базу. Сообщение, в котором нажали кнопку, обработчик
 * перерисовывает сам, и обязательно после этого вызова.
 */
export function afterTaskUpdate(
  change: {
    existing: Before;
    task: TaskNotice & Before & { parentId: string | null; createdById: string | null };
    actor: { id: string; name: string };
    teamChat?: boolean;
  },
  log: Log,
): void {
  const { existing, task, actor } = change;
  const footer = changeFooter(existing, task, actor.name);
  if (footer) {
    touchTask(task.id, log, footer);
    // В сообщении родителя подзадача — строка, и правка видна по ней самой.
    if (task.parentId) touchTask(task.parentId, log);
  }

  const added = task.developers.filter((name) => !existing.developers.includes(name));
  if (added.length > 0 && !isClosed(task.status)) {
    notifyTaskInBackground(task, added, log, {
      teamChat: change.teamChat !== false,
      skip: actor.name,
    });
  }

  if (existing.status !== task.status && task.parentId === null) {
    void reportStatus(change, log).catch((cause: unknown) => {
      log.warn({ err: cause }, "о смене статуса задачи не сообщили");
    });
  }
}

/** Строка о смене статуса под сообщением — те же слова, что у кнопок. */
export function statusFooter(from: string, to: string, who: string): string {
  const name = escapeHtml(who);
  if (to === "done") return `✅ Выполнено · ${name}`;
  if (to === "cancelled") return `✖️ Отменено · ${name}`;
  if (isClosed(from)) return `↩️ Возвращена в работу · ${name}`;
  if (to === "in_progress") return `▶️ В работе · ${name}`;
  return `📋 К работе · ${name}`;
}

/** Строка о правке под сообщением. `undefined` — форму сохранили, ничего не поменяв. */
function changeFooter(before: Before, after: Before, who: string): string | undefined {
  const lines: string[] = [];
  if (before.status !== after.status) {
    lines.push(statusFooter(before.status, after.status, who));
  }
  const changed = [
    before.title !== after.title && "название",
    before.priority !== after.priority && "важность",
    before.dueAt?.getTime() !== after.dueAt?.getTime() && "срок",
    before.developers.join("\n") !== after.developers.join("\n") && "исполнители",
    before.projectId !== after.projectId && "проект",
  ].filter(Boolean);
  if (changed.length > 0) {
    lines.push(`✏️ Изменено: ${changed.join(", ")} · ${escapeHtml(who)}`);
  }
  return lines.join("\n") || undefined;
}

async function reportStatus(
  change: Parameters<typeof afterTaskUpdate>[0],
  log: Log,
): Promise<void> {
  if (!canNotify) return;
  const { existing, task, actor } = change;

  const closedNow = !isClosed(existing.status) && isClosed(task.status);
  if (closedNow && task.createdById && task.createdById !== actor.id) {
    const reviewed =
      task.status === "done" && (await sendReview(task.id, task.createdById, actor, log));
    if (!reviewed) await notifyAuthorClosed(task, actor.name, log);
  }

  if (isClosed(existing.status) && !isClosed(task.status)) {
    await notifyReopened(task, actor.name, log);
  }
}

const REVIEW_HINT =
  "«☑️ Проверено» уберёт задачу в архив, «↩️ Вернуть в работу» вернёт её исполнителю.";

/**
 * «Выполнено, проверьте» — автору задачи лично, если он админ, а сделал сотрудник: админ,
 * закрывший задачу сам, уже решил, а о чужих задачах админа не будим. Заголовок над
 * задачей держится, пока она сделана и не принята: вернут её в работу или проверят — он
 * уйдёт, а под сообщением встанет, кто и что решил. `false` — проверка тут ни при чём, и
 * автору пишут обычное «выполнено».
 */
async function sendReview(
  taskId: string,
  authorId: string,
  actor: { id: string; name: string },
  log: Log,
): Promise<boolean> {
  const people = await prisma.user.findMany({
    where: { id: { in: [authorId, actor.id] } },
    select: { id: true, role: true, telegramChatId: true, disabledAt: true },
  });
  const author = people.find((person) => person.id === authorId);
  const doer = people.find((person) => person.id === actor.id);
  if (!author || author.role !== "admin" || author.disabledAt) return false;
  if (doer?.role === "admin") return false;

  const chatId = author.telegramChatId;
  if (!chatId || !isPrivateChat(chatId)) {
    log.warn({ authorId }, "автор не подключил бота, задача на проверку не отправлена");
    return true;
  }

  await sendTaskMessage(
    chatId,
    taskId,
    {
      view: "n",
      intro: `✅ <b>Выполнено — проверьте</b> · ${escapeHtml(actor.name)}`,
      introStatus: "done",
      footer: REVIEW_HINT,
    },
    log,
  );
  return true;
}

/**
 * Задачу вернули в работу — остальным исполнителям лично: админ, вернувший сделанное на
 * доработку, иначе ждал бы, пока исполнитель сам заглянет в CRM. Тому, кто вернул, не
 * пишем.
 */
async function notifyReopened(task: TaskNotice, actor: string, log: Log): Promise<void> {
  const accounts = await accountChatsOf(task.developers);
  const chats = [...accounts]
    .filter(([name, account]) => name !== actor && account.chatId)
    .map(([, account]) => account.chatId!)
    .filter(isPrivateChat);
  if (chats.length === 0) return;

  const intro = `↩️ <b>Возвращена в работу</b> · ${escapeHtml(actor)}`;
  for (const chatId of chats) {
    const state = { view: "n" as const, intro, introStatus: task.status };
    await sendTaskMessage(chatId, task.id, state, log);
  }
}

/**
 * Автору — что его задачу закрыли. Без этого автор узнаёт о выполнении, только открыв
 * CRM, и переспрашивает «ну как там?» о сделанном. Лично, кто бы автор ни был: это его
 * собственная задача, а не новость для команды. Себе не пишем.
 */
async function notifyAuthorClosed(
  task: TaskNotice & { createdById: string | null },
  actor: string,
  log: Log,
): Promise<void> {
  if (!task.createdById) return;
  const author = await prisma.user.findUnique({
    where: { id: task.createdById },
    select: { telegramChatId: true, disabledAt: true },
  });
  const chatId = author?.telegramChatId;
  if (!chatId || author.disabledAt || !isPrivateChat(chatId)) return;

  const done = task.status === "done";
  const text = [
    `${done ? "✅" : "✖️"} <b>${escapeHtml(task.title)}</b>`,
    `${done ? "Выполнено" : "Отменено"} · ${escapeHtml(actor)}`,
  ].join("\n");
  const media = await mediaOf(task.parent?.id ?? task.id);
  await sendPrivate(chatId, text, log, taskKeyboard({ ...task, ...media }));
}
