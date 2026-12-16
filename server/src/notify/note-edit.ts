import type { Viewer } from "../crm/access.js";
import { editableBy } from "../crm/notes.js";
import { prisma } from "../db.js";
import { VOICE_NOTE_FIXED_MARK, VOICE_NOTE_MARK } from "./notifications.js";

/**
 * «📝 Исправить текст» в меню «✏️ Редактировать»: правка заметки, которая уже стоит в
 * задаче. Нужна прежде всего расшифровкам голосовых: слова в них бывают распознаны неверно,
 * а «Описание» умело только дописать новую заметку рядом с неверной.
 */

export function editableNotes(taskId: string, viewer: Viewer) {
  return prisma.note.findMany({
    where: { entity: "task", entityId: taskId, ...editableBy(viewer) },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: {
      id: true,
      body: true,
      createdAt: true,
      author: { select: { name: true } },
    },
  });
}

const MARK = new RegExp(`(?:${VOICE_NOTE_MARK}|${VOICE_NOTE_FIXED_MARK})`, "gu");
const LEADING_MARK = new RegExp(`^\\s*${MARK.source}\\s*`, "u");

/** Текст, который человек копирует и правит: метку голосового в начале бот вернёт сам. */
export function editableText(body: string): string {
  return body.replace(LEADING_MARK, "").trim();
}

/** Исправленное — уже не «дословно». */
function marked(text: string): string {
  return text.replaceAll(VOICE_NOTE_MARK, VOICE_NOTE_FIXED_MARK);
}

/**
 * Новый текст заметки целиком — из бота или из окна задачи в CRM. Метку голосового человек
 * может прислать, стереть или не увидеть вовсе, поэтому ставится она здесь.
 */
export function rewritten(body: string, text: string): string {
  const clean = text.replace(LEADING_MARK, "").trim();
  return LEADING_MARK.test(body) ? `${VOICE_NOTE_FIXED_MARK} ${clean}` : marked(clean);
}

const ARROW = /\s*(?:[-=—–]\s?>|→)\s*/u;

interface Pair {
  from: string;
  to: string;
}

function unquote(value: string): string {
  return value
    .trim()
    .replace(/^[«"“„'](.*)[»"”“']$/u, "$1")
    .trim();
}

/**
 * «было → стало», каждая пара с новой строки. Весь исправленный текст вместо пар тоже может
 * содержать стрелку («BTC → ETH»), поэтому парами считается только ответ, где они в каждой
 * строке, а если стрелки есть и в самой заметке — ещё и заметно короче неё.
 */
function pairsOf(reply: string, body: string): Pair[] | null {
  const lines = reply
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const pairs = lines.map((line) => {
    const parts = line.split(ARROW);
    return parts.length === 2
      ? { from: unquote(parts[0]!), to: unquote(parts[1]!) }
      : { from: "", to: "" };
  });
  if (pairs.length === 0) return null;
  if (pairs.some((pair) => !pair.from || !pair.to || pair.from.length > 200)) return null;
  if (ARROW.test(body) && reply.length > body.length / 2) return null;
  return pairs;
}

/** Слово или фраза целиком, без учёта регистра, «е» и «ё», любых пробелов между словами. */
function matcher(from: string): RegExp {
  const pattern = from
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/[её]/giu, "[её]")
    .replace(/\s+/g, "\\s+");
  const edge = /[\p{L}\p{N}]/u;
  const before = edge.test([...from][0]!) ? "(?<![\\p{L}\\p{N}])" : "";
  const after = edge.test([...from].at(-1)!) ? "(?![\\p{L}\\p{N}])" : "";
  return new RegExp(`${before}${pattern}${after}`, "giu");
}

/** Начало предложения остаётся с большой буквы, даже если замену написали с маленькой. */
function inCaseOf(found: string, to: string): string {
  const upper = /^\p{Lu}/u.test(found);
  return upper ? to.charAt(0).toUpperCase() + to.slice(1) : to;
}

export type Correction =
  | { kind: "full"; body: string }
  | {
      kind: "pairs";
      body: string;
      done: (Pair & { count: number })[];
      missing: string[];
    };

/** Ответ человека → новый текст заметки. */
export function correct(body: string, reply: string): Correction {
  const pairs = pairsOf(reply, body);
  if (!pairs) return { kind: "full", body: rewritten(body, reply) };

  // Метка голосового — не слова человека: пара «голосом → …» её не трогает.
  const marks = body.match(MARK) ?? [];
  let pieces = body.split(MARK);
  const done: (Pair & { count: number })[] = [];
  const missing: string[] = [];
  for (const pair of pairs) {
    let count = 0;
    pieces = pieces.map((piece) =>
      piece.replace(matcher(pair.from), (found) => {
        count += 1;
        return inCaseOf(found, pair.to);
      }),
    );
    if (count > 0) done.push({ ...pair, count });
    else missing.push(pair.from);
  }
  const text = pieces.map((piece, index) => `${piece}${marks[index] ?? ""}`).join("");
  return { kind: "pairs", body: done.length > 0 ? marked(text) : body, done, missing };
}

/**
 * Похож ли присланный текст на прежний. Правка слов оставляет почти всё на месте, а совсем
 * другой текст — это, скорее всего, новая задача, а не исправление старой.
 */
export function looksLikeEdit(body: string, reply: string): boolean {
  if (pairsOf(reply, body)) return true;
  const wordsOf = (text: string) =>
    new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
  const before = wordsOf(editableText(body));
  const after = wordsOf(reply);
  if (after.size === 0) return false;
  const kept = [...after].filter((word) => before.has(word)).length;
  return kept / after.size >= 0.4;
}

/** Короткий текст переспрашивать незачем: потерять в нём нечего. */
const WORTH_ASKING = 80;

/**
 * Ответ заменил бы почти весь текст: вместо правки прислали просьбу («исправь свап на своп»),
 * оборванную пару («свап ->») или кусок. Расшифровка — единственная запись сказанного, и
 * молча менять её на такое нельзя: бот переспрашивает.
 */
export function losesText(body: string, reply: string): boolean {
  const before = editableText(body);
  if (before.length < WORTH_ASKING || pairsOf(reply, body)) return false;
  return reply.length < before.length * 0.4 || !looksLikeEdit(body, reply);
}
