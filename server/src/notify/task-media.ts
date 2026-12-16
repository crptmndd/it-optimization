import { readFile } from "node:fs/promises";
import type { TaskAttachment } from "@prisma/client";
import sharp from "sharp";
import { isAudio } from "../crm/tasks/attachment-dto.js";
import { attachmentPath } from "../crm/tasks/attachment-path.js";
import { prisma } from "../db.js";
import type { RichKind, RichMedia, SentRich } from "./telegram.js";

/**
 * Файлы задачи для сообщения бота: чем каждый стоит (фото, видео, голосовое, документ) и
 * откуда берётся. Файл, который телеграм уже видел, едет номером (`telegramFileId`): так
 * правка сообщения проходит без загрузки, а голосовое остаётся тем самым, что записал
 * человек. Телеграм рисует дорожку по данным, которые приложил записавший телефон; у
 * загруженной ботом копии их нет, и дорожка выходит короче записи.
 */

const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const PHOTO_BYTES = 10 * 1024 * 1024;
/** Телеграм не берёт как фото слишком вытянутые и слишком большие картинки. */
const PHOTO_RATIO = 20;
const PHOTO_SIDES = 10_000;
/** Больше ботам не загрузить ни файлом, ни всем сообщением. Запас — на саму форму. */
const UPLOAD_BUDGET = 45 * 1024 * 1024;

/** Чем файл должен стоять в сообщении. Голосовым телеграм показывает только Ogg. */
export function mediaKind(row: { mimeType: string; size: number }): RichKind {
  if (PHOTO_TYPES.has(row.mimeType) && row.size <= PHOTO_BYTES) return "photo";
  if (row.mimeType === "video/mp4") return "video";
  if (row.mimeType === "audio/ogg") return "voice_note";
  if (["audio/mpeg", "audio/mp4", "audio/x-m4a"].includes(row.mimeType)) return "audio";
  return "document";
}

/** Стоит ли файл картинкой наверху сообщения, а не строкой среди документов. */
export function isPicture(row: {
  mimeType: string;
  size: number;
  telegramKind: string | null;
}): boolean {
  return ["photo", "video"].includes(row.telegramKind ?? mediaKind(row));
}

/** Картинка, которую телеграм откажется показать как фото: длинный скриншот, битый файл. */
async function fitsPhoto(bytes: Buffer): Promise<boolean> {
  try {
    const { width = 0, height = 0 } = await sharp(bytes).metadata();
    if (width === 0 || height === 0 || width + height > PHOTO_SIDES) return false;
    return Math.max(width / height, height / width) <= PHOTO_RATIO;
  } catch {
    return false;
  }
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

export interface LoadOptions {
  /** Загрузить заново, а не по номеру: номер устарел, например сменился сам бот. */
  fresh?: boolean;
  /** Картинки документами: телеграм какую-то из них отверг. */
  picturesAsFiles?: boolean;
  /** Звук документами: человек запретил присылать себе голосовые. */
  soundsAsFiles?: boolean;
}

export interface LoadedFile {
  row: TaskAttachment;
  media: RichMedia;
}

/**
 * Файлы к отправке. `hidden` — те, что в сообщение не попали: пропали с диска или не влезли
 * в объём одной загрузки. Загруженное в этот раз в следующий поедет номером, и место
 * достанется остальным.
 */
export async function loadMedia(
  rows: TaskAttachment[],
  options: LoadOptions = {},
): Promise<{ shown: LoadedFile[]; hidden: TaskAttachment[] }> {
  const shown: LoadedFile[] = [];
  const hidden: TaskAttachment[] = [];
  let budget = UPLOAD_BUDGET;
  for (const [index, row] of rows.entries()) {
    const id = `f${index}`;
    const asFile = isAudio(row.mimeType)
      ? options.soundsAsFiles
      : options.picturesAsFiles && isPicture(row);
    if (row.telegramFileId && row.telegramKind && !options.fresh && !asFile) {
      const kind = row.telegramKind as RichKind;
      shown.push({ row, media: { id, kind, fileId: row.telegramFileId } });
      continue;
    }
    if (row.size > budget) {
      hidden.push(row);
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(attachmentPath(row.storageKey));
    } catch {
      // Файла нет на диске: запись осталась, а сам он потерян или не доехал из бэкапа.
      hidden.push(row);
      continue;
    }
    budget -= bytes.length;
    let kind = asFile ? "document" : mediaKind(row);
    if (kind === "photo" && !(await fitsPhoto(bytes))) kind = "document";
    const duration = kind === "voice_note" ? oggSeconds(bytes) : undefined;
    shown.push({
      row,
      media: {
        id,
        kind,
        upload: { name: row.fileName, mime: row.mimeType, bytes, duration },
      },
    });
  }
  return { shown, hidden };
}

/**
 * Запомнить номера загруженных файлов. Телеграм возвращает их в том же порядке, в каком они
 * стоят в сообщении. Не сошлось число — не запоминаем ничего: чужой номер показал бы в
 * задаче не тот файл. Не сошёлся вид (видео без звука телеграм считает анимацией) — не
 * запоминаем этот файл, он просто загрузится ещё раз.
 *
 * Звук, ушедший документом, не запоминается: голосовые запретил себе один человек, а у
 * остальных он должен остаться голосовым.
 */
export async function rememberFileIds(
  order: LoadedFile[],
  files: SentRich["files"],
): Promise<void> {
  if (order.length !== files.length) return;
  await Promise.all(
    order.map(({ row, media }, index) => {
      if (media.fileId || media.kind !== files[index]!.kind) return undefined;
      if (media.kind === "document" && isAudio(row.mimeType)) return undefined;
      return prisma.taskAttachment.updateMany({
        where: { id: row.id },
        data: { telegramFileId: files[index]!.fileId, telegramKind: media.kind },
      });
    }),
  );
}
