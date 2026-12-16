import type { TaskPriority } from "@prisma/client";
import { env } from "../env.js";
import { escapeHtml } from "./telegram.js";
import { formatDate } from "./zone.js";

/**
 * Пометки «что изменилось» над задачей: «📎 Добавлен файл: тз.docx · Камиль». После каждой
 * правки задача приходит в чат заново, и человек должен сразу видеть, что в ней нового, а
 * не сличать её с памятью о прежней.
 */

export const PRIORITY_LABEL: Record<TaskPriority, string> = {
  low: "Низкая",
  normal: "Обычная",
  important: "Высокая",
  high: "Срочно",
};

/** Что в задаче могло поменяться. */
export interface TaskState {
  title: string;
  status: string;
  priority: TaskPriority;
  dueAt: Date | null;
  developers: string[];
  projectId: string | null;
  project?: { title: string } | null;
}

/** Название или имя файла в пометке: без переносов и не на полсообщения. */
function brief(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return `«${escapeHtml(line.length <= 80 ? line : `${line.slice(0, 79)}…`)}»`;
}

/** Подпись, кто это сделал. Текст пометки к этому времени уже экранирован. */
export function signed(text: string, who: string): string {
  return `${text} · ${escapeHtml(who)}`;
}

export function peopleChange(before: string[], after: string[]): string | null {
  const added = after.filter((name) => !before.includes(name)).map((name) => `+ ${name}`);
  const removed = before
    .filter((name) => !after.includes(name))
    .map((name) => `− ${name}`);
  const moved = [...added, ...removed];
  return moved.length > 0 ? `👤 Исполнители: ${escapeHtml(moved.join(", "))}` : null;
}

function dueChange(before: Date | null, after: Date | null): string | null {
  if (before?.getTime() === after?.getTime()) return null;
  const was = before && formatDate(before, env.TIMEZONE);
  const now = after && formatDate(after, env.TIMEZONE);
  if (!now) return `📅 Срок снят, был ${was}`;
  return was && was !== now ? `📅 Срок: ${was} → ${now}` : `📅 Срок: ${now}`;
}

/**
 * Правка самой задачи, по строке на поле. Статуса здесь нет: «В работе» и «Выполнено» —
 * ход дела, а не правка, и ради них задача заново не приходит.
 */
export function taskChanges(before: TaskState, after: TaskState, who: string): string[] {
  return [
    before.title !== after.title && `✏️ Новое название, было ${brief(before.title)}`,
    before.priority !== after.priority &&
      `⚡ Важность: ${PRIORITY_LABEL[before.priority]} → ${PRIORITY_LABEL[after.priority]}`,
    dueChange(before.dueAt, after.dueAt),
    peopleChange(before.developers, after.developers),
    before.projectId !== after.projectId &&
      (after.project
        ? `📁 Проект: ${escapeHtml(after.project.title)}`
        : "📁 Без проекта"),
  ]
    .filter((line) => typeof line === "string")
    .map((line) => signed(line, who));
}

interface FileLike {
  fileName: string;
  mimeType: string;
}

/** Своего имени у фото и голосового из телеграма нет, бот называет их сам. */
const OWN_NAME = /^(фото|видео|файл)-\d+|^Голосовое \d/;

function fileWord(file: FileLike): string {
  if (file.mimeType.startsWith("audio/")) return "голосовое";
  if (file.mimeType.startsWith("video/")) return "видео";
  return file.mimeType.startsWith("image/") ? "фото" : "файл";
}

export function filesAdded(files: FileLike[], who: string): string {
  const [file] = files;
  if (files.length !== 1 || !file) {
    return signed(`📎 Добавлено файлов: ${files.length}`, who);
  }
  if (OWN_NAME.test(file.fileName)) {
    const word = fileWord(file);
    return signed(word === "файл" ? "📎 Добавлен файл" : `📎 Добавлено ${word}`, who);
  }
  return signed(`📎 Добавлен файл: ${brief(file.fileName)}`, who);
}

export function filesRemoved(files: FileLike[], who: string): string {
  const [file] = files;
  return signed(
    files.length === 1 && file && !OWN_NAME.test(file.fileName)
      ? `🗑 Удалён файл: ${brief(file.fileName)}`
      : `🗑 Удалено файлов: ${files.length}`,
    who,
  );
}

export function subtaskChange(
  what: "added" | "edited" | "removed",
  title: string,
  who: string,
): string {
  const words = {
    added: "Добавлена подзадача",
    edited: "Изменена подзадача",
    removed: "Удалена подзадача",
  };
  return signed(`🧩 ${words[what]}: ${brief(title)}`, who);
}

export const NOTE_ADDED = "💬 Добавлена заметка";
export const NOTE_EDITED = "📝 Исправлен текст";

/** Больше пометок над задачей не читают, остаются последние. */
const MAX_CHANGES = 6;
/** Поле, которое правили дважды, стоит один раз — с последним значением. */
const FIELDS = ["✏️", "⚡", "📅", "📁"];

export function mergeChanges(earlier: string[], fresh: string[]): string[] {
  const fieldOf = (line: string) => FIELDS.find((mark) => line.startsWith(mark));
  const kept = earlier.filter((line) => {
    const field = fieldOf(line);
    return field
      ? !fresh.some((other) => fieldOf(other) === field)
      : line.startsWith("📎") || !fresh.includes(line);
  });
  return [...kept, ...fresh].slice(-MAX_CHANGES);
}

/**
 * Людей в меню отмечают по одному, и приходить заново после каждой галочки задаче незачем:
 * меню закрылось бы на полпути. Помним, кто стоял вначале, и пометку ставим, когда меню
 * закрыли.
 */
const peopleBefore = new Map<string, string[]>();

export function openPeople(messageKey: string, developers: string[]): void {
  if (!peopleBefore.has(messageKey)) peopleBefore.set(messageKey, developers);
}

export function closePeople(messageKey: string): string[] | undefined {
  const before = peopleBefore.get(messageKey);
  peopleBefore.delete(messageKey);
  return before;
}
