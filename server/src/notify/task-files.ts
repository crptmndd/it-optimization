import { readFile } from "node:fs/promises";
import type { TaskAttachment } from "@prisma/client";
import { ONLY_AUDIO, ONLY_FILES } from "../crm/tasks/attachment-dto.js";
import { attachmentPath } from "../crm/tasks/attachments.js";
import { prisma } from "../db.js";
import {
  escapeHtml,
  postMessage,
  sendMedia,
  TelegramError,
  type OutgoingMedia,
} from "./telegram.js";

/**
 * «🗂 Файлы» под задачей: бот присылает её скриншоты и документы в чат. Без этого файлы,
 * приложенные к задаче, были видны только в CRM, а в телеграме — одна строка «📎 Файлов:
 * 3», и за скриншотом бага приходилось идти в браузер.
 *
 * Картинки и видео уходят альбомами, чтобы их листать, а не открывать по одному;
 * остальное — документами. Телеграм принимает в альбоме до десяти файлов, а картинку как
 * фото — только до 10 МБ и разумных пропорций: что он отверг как фото, уходит документом.
 */

interface Log {
  warn: (obj: unknown, msg: string) => void;
}

const ALBUM = 10;
/** Сколько везти одним запросом: альбом из десяти видео целиком лёг бы в память. */
const BATCH_BYTES = 30 * 1024 * 1024;
const PHOTO_BYTES = 10 * 1024 * 1024;
/** Больше ботам загружать нельзя вовсе. */
const DOCUMENT_BYTES = 50 * 1024 * 1024;
const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function kindOf(row: TaskAttachment): OutgoingMedia["kind"] {
  if (PHOTO_TYPES.has(row.mimeType) && row.size <= PHOTO_BYTES) return "photo";
  if (row.mimeType === "video/mp4") return "video";
  return "document";
}

/** Куски не длиннее альбома и не тяжелее `BATCH_BYTES`, порядок сохраняется. */
function batches(rows: TaskAttachment[]): TaskAttachment[][] {
  const out: TaskAttachment[][] = [];
  let current: TaskAttachment[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (
      current.length >= ALBUM ||
      (current.length > 0 && bytes + row.size > BATCH_BYTES)
    ) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(row);
    bytes += row.size;
  }
  if (current.length > 0) out.push(current);
  return out;
}

async function load(
  rows: TaskAttachment[],
  kind: (row: TaskAttachment) => OutgoingMedia["kind"],
  failed: string[],
): Promise<{ row: TaskAttachment; item: OutgoingMedia }[]> {
  const loaded: { row: TaskAttachment; item: OutgoingMedia }[] = [];
  for (const row of rows) {
    try {
      const bytes = await readFile(attachmentPath(row.storageKey));
      loaded.push({
        row,
        item: { kind: kind(row), name: row.fileName, mime: row.mimeType, bytes },
      });
    } catch {
      // Файла нет на диске: запись осталась, а сам он потерян или не доехал из бэкапа.
      failed.push(row.fileName);
    }
  }
  return loaded;
}

/**
 * Прислать файлы задачи в чат. Сбой одного куска не останавливает остальные: картинки,
 * которые телеграм не принял как фото, уходят документами, а что не ушло и так, —
 * списком в конце.
 */
export async function sendTaskFiles(
  input: { taskId: string; title: string; chatId: string; replyTo?: number },
  log: Log,
): Promise<{ sent: number; failed: string[] }> {
  const rows = await prisma.taskAttachment.findMany({
    where: { taskId: input.taskId, ...ONLY_FILES },
    orderBy: { createdAt: "asc" },
  });
  const failed: string[] = [];
  const fits = rows.filter((row) => {
    if (row.size <= DOCUMENT_BYTES) return true;
    failed.push(row.fileName);
    return false;
  });
  const visual = fits.filter((row) => kindOf(row) !== "document");
  const documents = fits.filter((row) => kindOf(row) === "document");

  let caption: string | undefined =
    `📎 <b>${escapeHtml(input.title)}</b> · файлов: ${rows.length}`;
  let sent = 0;
  const deliver = async (items: OutgoingMedia[]) => {
    await sendMedia(input.chatId, items, { caption, replyTo: input.replyTo });
    caption = undefined;
    sent += items.length;
  };

  for (const batch of batches(visual)) {
    const loaded = await load(batch, kindOf, failed);
    if (loaded.length === 0) continue;
    try {
      await deliver(loaded.map(({ item }) => item));
    } catch (cause) {
      if (!(cause instanceof TelegramError)) throw cause;
      // Слишком вытянутый скриншот или формат, который телеграм не показывает как фото.
      log.warn({ err: cause }, "альбом не принят, отправляю документами");
      documents.push(...loaded.map(({ row }) => row));
    }
  }

  for (const batch of batches(documents)) {
    const items = (await load(batch, () => "document", failed)).map(({ item }) => item);
    if (items.length === 0) continue;
    try {
      await deliver(items);
    } catch (cause) {
      if (!(cause instanceof TelegramError)) throw cause;
      // Один плохой файл не должен топить весь альбом: по одному.
      for (const item of items) {
        try {
          await deliver([item]);
        } catch (single) {
          log.warn({ err: single }, "файл задачи не отправлен в телеграм");
          failed.push(item.name);
        }
      }
    }
  }

  await reportFailed(input.chatId, failed, log);
  return { sent, failed };
}

/**
 * Длина записи в Ogg Opus: последняя страница несёт номер последнего отсчёта, а их всегда
 * 48 000 в секунду. Не Ogg или битый файл — без длины, телеграм разберётся сам.
 */
export function oggSeconds(bytes: Buffer): number | undefined {
  const page = bytes.lastIndexOf("OggS");
  if (page < 0 || page + 14 > bytes.length) return undefined;
  const samples = bytes.readBigUInt64LE(page + 6);
  const seconds = Math.round(Number(samples) / 48_000);
  return seconds > 0 && seconds < 24 * 60 * 60 ? seconds : undefined;
}

/** Голосовым телеграм показывает только Ogg, mp3 и m4a он играет как музыку. */
function soundKind(mimeType: string): OutgoingMedia["kind"] {
  if (mimeType === "audio/ogg") return "voice";
  return ["audio/mpeg", "audio/mp4", "audio/x-m4a"].includes(mimeType)
    ? "audio"
    : "document";
}

/**
 * «🎙 Прослушать»: голосовые задачи в чат, по одному, от старых к новым. Телеграм отвергает
 * голосовое, если человек запретил их у себя в настройках: тогда оно уходит файлом.
 */
export async function sendTaskVoices(
  input: { taskId: string; title: string; chatId: string; replyTo?: number },
  log: Log,
): Promise<void> {
  const rows = await prisma.taskAttachment.findMany({
    where: { taskId: input.taskId, ...ONLY_AUDIO },
    orderBy: { createdAt: "asc" },
  });
  const failed: string[] = [];
  let caption: string | undefined = `🎙 <b>${escapeHtml(input.title)}</b>`;

  for (const row of rows) {
    const [loaded] = await load([row], () => soundKind(row.mimeType), failed);
    if (!loaded) continue;
    const { item } = loaded;
    if (item.kind === "voice") item.duration = oggSeconds(item.bytes);
    const options = { caption, replyTo: input.replyTo };
    try {
      await sendMedia(input.chatId, [item], options);
    } catch (cause) {
      if (!(cause instanceof TelegramError)) throw cause;
      log.warn({ err: cause }, "голосовое не принято, отправляю файлом");
      try {
        await sendMedia(input.chatId, [{ ...item, kind: "document" }], options);
      } catch (single) {
        log.warn({ err: single }, "голосовое не отправлено в телеграм");
        failed.push(row.fileName);
        continue;
      }
    }
    caption = undefined;
  }
  await reportFailed(input.chatId, failed, log);
}

async function reportFailed(chatId: string, failed: string[], log: Log): Promise<void> {
  if (failed.length === 0) return;
  await postMessage(
    chatId,
    `⚠️ Не отправились: ${failed.map((name) => `«${escapeHtml(name)}»`).join(", ")}. Они есть в карточке задачи в CRM.`,
  ).catch((cause: unknown) => log.warn({ err: cause }, "список неотправленных не ушёл"));
}
