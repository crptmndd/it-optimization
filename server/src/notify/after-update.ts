import { isClosed } from "../crm/tasks/service.js";
import { prisma } from "../db.js";
import { canNotify } from "../env.js";
import { subtaskChange, taskChanges, type TaskState } from "./changes.js";
import { accountChatsOf, isPrivateChat } from "./notifications.js";
import { isNoticeHeld, sendTaskMessage, touchTask } from "./task-live.js";
import { notifyTaskInBackground } from "./task-notify.js";
import type { TaskNotice } from "./task-text.js";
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
 * - правка самой задачи присылает её заново всем, у кого она в чате, с пометкой, что
 *   изменилось, а смена статуса исправляет сообщение на месте и молча (`task-live.ts`).
 *
 * О выполнении и возврате — только для задач верхнего уровня: подзадача — строка чек-листа,
 * и каждая галочка в нём будила бы людей. Исправляется при этом и сообщение родителя: там
 * её строка.
 */

interface Log {
  warn: (obj: unknown, msg: string) => void;
}

/**
 * Вызывается сразу после записи в базу. Тому, кто нажал кнопку, задачу показывает сам
 * обработчик, и обязательно после этого вызова. Возвращает пометки о правке: они встают
 * над задачей. Пусто — форму сохранили, ничего не поменяв, или сменился только статус.
 */
export function afterTaskUpdate(
  change: {
    existing: TaskState;
    task: TaskNotice &
      TaskState & { parentId: string | null; createdById: string | null };
    actor: { id: string; name: string };
    teamChat?: boolean;
  },
  log: Log,
): string[] {
  const { existing, task, actor } = change;
  const by = actor.id;
  const added = task.developers.filter((name) => !existing.developers.includes(name));
  const changes = taskChanges(existing, task, actor.name);
  const moved = existing.status !== task.status;

  if (changes.length > 0 || moved) {
    const footer = moved
      ? statusFooter(existing.status, task.status, actor.name)
      : undefined;
    touchTask(task.id, log, { footer, changes, by, skip: added });
    // В сообщении родителя подзадача — строка: галочка в ней видна сама, а о новом
    // названии или исполнителе говорит пометка.
    if (task.parentId) {
      const edited =
        changes.length > 0 ? [subtaskChange("edited", task.title, actor.name)] : [];
      touchTask(task.parentId, log, { changes: edited, by });
    }
  }

  // О задаче исполнителям ещё не написали: уведомление уйдёт само, уже с новыми людьми.
  if (added.length > 0 && !isClosed(task.status) && !isNoticeHeld(task.id)) {
    notifyTaskInBackground(task, added, log, {
      teamChat: change.teamChat !== false,
      skip: actor.name,
    });
  }

  if (moved && task.parentId === null) {
    void reportStatus(change, changes, log).catch((cause: unknown) => {
      log.warn({ err: cause }, "о смене статуса задачи не сообщили");
    });
  }
  return changes;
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

async function reportStatus(
  change: Parameters<typeof afterTaskUpdate>[0],
  changes: string[],
  log: Log,
): Promise<void> {
  if (!canNotify) return;
  const { existing, task, actor } = change;

  const closedNow = !isClosed(existing.status) && isClosed(task.status);
  if (closedNow && task.createdById && task.createdById !== actor.id) {
    const reviewed =
      task.status === "done" &&
      (await sendReview(task.id, task.createdById, actor, changes, log));
    if (!reviewed) await notifyAuthorClosed(task, actor.name, changes, log);
  }

  if (isClosed(existing.status) && !isClosed(task.status)) {
    await notifyReopened(task, actor.name, changes, log);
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
  changes: string[],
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
      changes,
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
async function notifyReopened(
  task: TaskNotice,
  actor: string,
  changes: string[],
  log: Log,
): Promise<void> {
  const accounts = await accountChatsOf(task.developers);
  const chats = [...accounts]
    .filter(([name, account]) => name !== actor && account.chatId)
    .map(([, account]) => account.chatId!)
    .filter(isPrivateChat);
  if (chats.length === 0) return;

  const intro = `↩️ <b>Возвращена в работу</b> · ${escapeHtml(actor)}`;
  for (const chatId of chats) {
    const state = { view: "n" as const, intro, introStatus: task.status, changes };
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
  changes: string[],
  log: Log,
): Promise<void> {
  if (!task.createdById) return;
  const author = await prisma.user.findUnique({
    where: { id: task.createdById },
    select: { telegramChatId: true, disabledAt: true },
  });
  const chatId = author?.telegramChatId;
  if (!chatId || author.disabledAt || !isPrivateChat(chatId)) return;

  const word =
    task.status === "done" ? "✅ <b>Выполнено</b>" : "✖️ <b>Задача отменена</b>";
  await sendTaskMessage(
    chatId,
    task.id,
    {
      view: "n",
      intro: `${word} · ${escapeHtml(actor)}`,
      introStatus: task.status,
      changes,
    },
    log,
  );
}
