import type { Lead } from "@prisma/client";
import { prisma } from "../db.js";
import { canNotify, env } from "../env.js";
import { assigneeLine, dueLine } from "./task-text.js";
import { escapeHtml, trySendMessage, type LinkButton, type Markup } from "./telegram.js";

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
export function projectMessage(project: ProjectNotice): string {
  const lines = [`📁 <b>${escapeHtml(project.title)}</b>`, ""];
  if (project.client) lines.push(`Клиент: ${escapeHtml(project.client.name)}`);
  lines.push(assigneeLine(project.developers.map(escapeHtml)));
  if (project.deadline) lines.push("", dueLine(project.deadline));
  return lines.join("\n");
}

function projectButton(id: string, origin: string | undefined): LinkButton | undefined {
  if (!origin?.startsWith("https://")) return undefined;
  return { text: "Открыть проект", url: `${origin}/#/projects?open=${id}` };
}

/** Новый проект видят все админы: в общий чат проекты не идут. */
export function notifyNewProjectInBackground(project: ProjectNotice, log: Log): void {
  const text = projectMessage(project);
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

  const text = projectMessage(project);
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
