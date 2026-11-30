import { prisma } from "../db.js";
import { env } from "../env.js";
import { escapeHtml, postMessage } from "./telegram.js";
import { formatDate } from "./zone.js";

/**
 * «💬 Все заметки» под задачей: заметки целиком, по порядку, как в карточке CRM. Сообщение
 * о задаче показывает их с урезкой, и длинные обрывались бы на полуслове.
 *
 * Только лично тому, кто нажал, как файлы: в заметках бывают данные клиентов, и в общем
 * чате их увидели бы те, кому задача в CRM не видна.
 */

/** Предел телеграма 4096, запас — на заголовок и разметку. */
const CHUNK = 3500;

/** Почты автора нет намеренно: у сотрудника её не видно и в CRM. */
function blockOf(
  note: { body: string; createdAt: Date; author: { name: string | null } | null },
  timeZone: string,
): string[] {
  const who = [note.author?.name?.trim(), formatDate(note.createdAt, timeZone)]
    .filter(Boolean)
    .join(", ");
  const body = note.body.trim();
  const parts: string[] = [];
  for (let at = 0; at < body.length; at += CHUNK) {
    parts.push(
      `<i>${escapeHtml(at === 0 ? who : `${who}, продолжение`)}</i>\n${escapeHtml(body.slice(at, at + CHUNK))}`,
    );
  }
  return parts;
}

export async function sendTaskNotes(input: {
  taskId: string;
  title: string;
  chatId: string;
  replyTo?: number;
}): Promise<void> {
  const notes = await prisma.note.findMany({
    where: { entity: "task", entityId: input.taskId },
    orderBy: { createdAt: "asc" },
    select: { body: true, createdAt: true, author: { select: { name: true } } },
  });

  let text = `💬 <b>${escapeHtml(input.title)}</b> · заметок: ${notes.length}`;
  let first = true;
  const flush = async () => {
    await postMessage(input.chatId, text, {
      ...(first && input.replyTo !== undefined && { replyTo: input.replyTo }),
    });
    first = false;
    text = "";
  };

  for (const note of notes) {
    for (const block of blockOf(note, env.TIMEZONE)) {
      if (text && text.length + block.length + 2 > CHUNK + 400) await flush();
      text = text ? `${text}\n\n${block}` : block;
    }
  }
  if (text) await flush();
}
