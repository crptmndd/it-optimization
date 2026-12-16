import type { TaskAttachment } from "@prisma/client";
import { auditAs } from "../../audit.js";
import { MAX_ATTACHMENTS, saveAttachment } from "../../crm/tasks/attachments.js";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { mediaKind } from "../task-media.js";
import { downloadFile, type RichKind, type TgFile, type TgMessage } from "../telegram.js";
import { formatDate, zonedNow } from "../zone.js";
import type { Log } from "./cards.js";

/**
 * Файлы из сообщений в задачу: скриншот бага, документ от клиента, короткое видео. Без
 * этого бот писал «[фото]», а сам скриншот оставался в переписке, и исполнитель искал
 * его по чатам. Голосовое, которым поставили задачу, ложится в неё тоже, рядом с
 * расшифровкой: слова распознаются с ошибками, и сверить их можно только по записи.
 */

/** Ботам телеграм отдаёт файлы до 20 МБ; свой потолок — тот же, что у загрузки в CRM. */
const LIMIT = Math.min(20 * 1024 * 1024, env.MAX_UPLOAD_BYTES);

export interface IncomingFile {
  file: TgFile;
  name: string;
  mime: string;
  /** Чем он пришёл: этим же номером его можно показать, только если вид совпал. */
  kind: RichKind;
  /** Уже скачано: голосовое для расшифровки, второй раз через туннель его не везём. */
  bytes?: Buffer;
}

const AUDIO_EXTENSIONS: Record<string, string> = {
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
};

/** «Голосовое 16.12.2026 14.05.ogg»: у голосовых в телеграме своего имени нет. */
function voiceName(sentAt: number | undefined, mime: string): string {
  const at = sentAt ? new Date(sentAt * 1000) : new Date();
  const time = zonedNow(env.TIMEZONE, at).time.replace(":", ".");
  return `Голосовое ${formatDate(at, env.TIMEZONE)} ${time}${AUDIO_EXTENSIONS[mime] ?? ".ogg"}`;
}

/** Голосовое или аудио из сообщения как вложение задачи. */
export function recordingOf(message: TgMessage, bytes?: Buffer): IncomingFile | null {
  const file = message.voice ?? message.audio;
  if (!file) return null;
  const mime = file.mime_type?.startsWith("audio/")
    ? file.mime_type
    : message.voice
      ? "audio/ogg"
      : "audio/mpeg";
  return {
    file,
    name: file.file_name ?? voiceName(message.date, mime),
    mime,
    kind: message.voice ? "voice_note" : "audio",
    bytes,
  };
}

function fromMessage(message: TgMessage): IncomingFile[] {
  const files: IncomingFile[] = [];
  // Телеграм присылает фото в нескольких размерах, последний — самый крупный.
  const photo = message.photo?.at(-1);
  if (photo) {
    files.push({
      file: photo,
      name: `фото-${message.message_id}.jpg`,
      mime: "image/jpeg",
      kind: "photo",
    });
  }
  if (message.document) {
    files.push({
      file: message.document,
      name: message.document.file_name ?? `файл-${message.message_id}`,
      mime: message.document.mime_type ?? "application/octet-stream",
      // Гифку телеграм присылает документом и анимацией сразу, номер у неё от анимации.
      kind: message.document.mime_type === "video/mp4" ? "animation" : "document",
    });
  }
  if (message.video) {
    files.push({
      file: message.video,
      name: message.video.file_name ?? `видео-${message.message_id}.mp4`,
      mime: message.video.mime_type ?? "video/mp4",
      kind: "video",
    });
  }
  return files;
}

/**
 * Файлы пачки. Сообщение, на которое ответили командой `/task` в общем чате, тоже в счёт:
 * «/task» в ответ на скриншот — это «поставь задачу вот по этому».
 */
export function filesOf(messages: TgMessage[], botId: number | null): IncomingFile[] {
  const files = messages.flatMap(fromMessage);
  const quoted = messages
    .map((message) => message.reply_to_message)
    .find((reply) => reply && reply.from?.id !== botId);
  return quoted ? [...fromMessage(quoted), ...files] : files;
}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)} МБ`;
}

/** Сохранить файлы в задачу. Сбой одного не мешает остальным и не отменяет задачу. */
export async function attachFiles(
  taskId: string,
  files: IncomingFile[],
  userId: string,
  log: Log,
): Promise<{ saved: TaskAttachment[]; problems: string[] }> {
  const problems: string[] = [];
  if (files.length === 0) return { saved: [], problems };

  let room = MAX_ATTACHMENTS - (await prisma.taskAttachment.count({ where: { taskId } }));
  const saved: TaskAttachment[] = [];
  for (const item of files) {
    if (room <= 0) {
      problems.push(
        `У задачи уже ${MAX_ATTACHMENTS} файлов, «${item.name}» не прикреплён.`,
      );
      continue;
    }
    if (item.file.file_size && item.file.file_size > LIMIT) {
      problems.push(`«${item.name}» больше ${megabytes(LIMIT)}, не прикреплён.`);
      continue;
    }
    try {
      const bytes = item.bytes ?? (await downloadFile(item.file.file_id, LIMIT));
      const row = await saveAttachment({
        taskId,
        fileName: item.name,
        mimeType: item.mime,
        bytes,
        createdById: userId,
        // Картинку, присланную файлом, номером документа как фото не показать: её бот
        // загрузит сам.
        ...(item.kind === mediaKind({ mimeType: item.mime, size: bytes.length }) && {
          telegram: { fileId: item.file.file_id, kind: item.kind },
        }),
      });
      saved.push(row);
      room -= 1;
    } catch (cause) {
      log.warn({ err: cause }, "файл из телеграма не сохранился");
      problems.push(`Файл «${item.name}» не сохранился.`);
    }
  }

  if (saved.length > 0) {
    await auditAs(
      userId,
      {
        entity: "tasks",
        entityId: taskId,
        action: "attach",
        diff: { via: "telegram", saved: saved.length },
      },
      log,
    );
  }
  return { saved, problems };
}
