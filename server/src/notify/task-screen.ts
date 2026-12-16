import type { TaskAttachment } from "@prisma/client";
import { isAudio } from "../crm/tasks/attachment-dto.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { isPrivateChat } from "./notifications.js";
import {
  loadMedia,
  rememberFileIds,
  type LoadedFile,
  type LoadOptions,
} from "./task-media.js";
import {
  filesLine,
  noteBlock,
  notesOf,
  PLAIN_LIMITS,
  RICH_LIMITS,
  subtaskBlock,
  taskFacts,
  taskHead,
  type HiddenCounts,
  type SubtaskLine,
  type TaskNotice,
} from "./task-text.js";
import {
  editMessage,
  editRich,
  escapeHtml,
  postMessage,
  sendRich,
  TelegramError,
  type Keyboard,
  type RichBody,
  type SentRich,
} from "./telegram.js";

/**
 * Задача одним сообщением: сверху её картинки, под ними название и заметки целиком, затем
 * голосовое, документы, подзадачи, исполнитель и срок. Раньше файлы, запись и длинные
 * заметки открывались кнопками, и исполнитель мог их не заметить — об этом и просил
 * владелец: «чтобы всё показывалось вместе одним сообщением».
 *
 * Это сообщение особого вида (Rich Messages), и старые приложения телеграма его могут не
 * показать. Поэтому задача без файлов и с короткими заметками остаётся обычным текстом, а
 * если телеграм богатое сообщение не принял, уходит тот же текст с кнопками «Файлы» и
 * «Прослушать». В общий чат — всегда текст: файлы видны только тем, кому видна задача.
 */

interface Log {
  warn: (obj: unknown, msg: string) => void;
}

export interface Screen {
  text: string;
  keyboard: Keyboard;
  rich?: RichScreen;
}

interface RichScreen {
  files: TaskAttachment[];
  /** Абзацы до голосового и после него, строки внутри абзаца. */
  head: string[][];
  tail: string[][];
  keyboard: (hidden: HiddenCounts) => Keyboard;
}

/** Строки → абзацы: пустая строка делит их, как в обычном сообщении. */
function paragraphs(lines: string[]): string[][] {
  const result: string[][] = [[]];
  for (const line of lines) {
    if (line) result.at(-1)!.push(line);
    else result.push([]);
  }
  return result.filter((group) => group.length > 0);
}

function htmlOf(groups: string[][]): string {
  return groups
    .map((lines) => `<p>${lines.join("\n").replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}

export async function taskScreen(input: {
  task: TaskNotice & {
    subtasks: SubtaskLine[];
    project?: { title: string } | null;
  };
  /** Исполнители готовой разметкой: в общем чате там отметки. */
  people?: string[];
  /** Строка над названием: «Поставил задачу», «Выполнено — проверьте». */
  intro?: string | null;
  /** Строки под задачей: кто и что сделал, подсказка к меню. */
  footer?: string | null;
  /** Назвать ли проект: в уведомлении его нет по шаблону владельца. */
  project?: boolean;
  keyboard: (hidden: HiddenCounts) => Keyboard;
}): Promise<Screen> {
  const { task, keyboard } = input;
  const [notes, files] = await Promise.all([
    notesOf(task),
    // Файлы подзадачи лежат у родителя: своего окна у неё нет.
    prisma.taskAttachment.findMany({
      where: { taskId: task.parent?.id ?? task.id },
      orderBy: { createdAt: "asc" },
    }),
  ]);
  const facts = taskFacts(
    task,
    input.people ?? task.developers.map(escapeHtml),
    input.project ? task.project?.title : undefined,
  );
  const intro = input.intro ? [input.intro, ""] : [];
  const footer = input.footer ? ["", input.footer] : [];

  const short = {
    notes: noteBlock(notes, PLAIN_LIMITS),
    subtasks: subtaskBlock(task.subtasks, PLAIN_LIMITS),
  };
  const voices = files.filter((file) => isAudio(file.mimeType)).length;
  const counts: HiddenCounts = {
    files: files.length - voices,
    voices,
    notes: short.notes.trimmed ? notes.length : 0,
  };
  const screen: Screen = {
    text: [
      ...intro,
      ...taskHead(task, short.notes.lines),
      "",
      ...facts,
      ...filesLine(counts.files ?? 0),
      ...(short.subtasks.lines.length > 0 ? ["", ...short.subtasks.lines] : []),
      ...footer,
    ].join("\n"),
    keyboard: keyboard(counts),
  };
  if (files.length === 0 && !short.notes.trimmed && !short.subtasks.trimmed) {
    return screen;
  }

  const full = noteBlock(notes, RICH_LIMITS);
  // Каждая заметка своим абзацем: целиком они бывают на полстраницы.
  const apart = full.lines.flatMap((line) => ["", line]);
  return {
    ...screen,
    rich: {
      files,
      head: paragraphs([...intro, ...taskHead(task, [...apart, ""])]),
      tail: paragraphs([
        ...subtaskBlock(task.subtasks, RICH_LIMITS).lines,
        "",
        ...facts,
        ...footer,
      ]),
      keyboard: (hidden) =>
        keyboard({ ...hidden, notes: full.trimmed ? notes.length : 0 }),
    },
  };
}

/** То же сообщение с другими кнопками: меню правки стоит под самой задачей. */
export function withKeyboard(screen: Screen, keyboard: Keyboard): Screen {
  return {
    ...screen,
    keyboard,
    ...(screen.rich && { rich: { ...screen.rich, keyboard: () => keyboard } }),
  };
}

/** Картинки сверху, звук под текстом, документы под ним: в этом порядке и номера файлов. */
function assemble(
  screen: RichScreen,
  shown: LoadedFile[],
  hidden: TaskAttachment[],
): { body: RichBody; order: LoadedFile[]; keyboard: Keyboard } {
  const of = (...kinds: string[]) =>
    shown.filter(({ media }) => kinds.includes(media.kind));
  const visual = of("photo", "video");
  const sound = of("voice_note", "audio");
  const documents = of("document");
  const pictures = visual.map(({ media }) =>
    media.kind === "photo"
      ? `<img src="tg://photo?id=${media.id}"/>`
      : `<video src="tg://video?id=${media.id}"></video>`,
  );
  const missing = hidden.map((row) => `«${escapeHtml(row.fileName)}»`).join(", ");
  const html = [
    pictures.length > 1
      ? `<tg-collage>${pictures.join("")}</tg-collage>`
      : pictures.join(""),
    htmlOf(screen.head),
    ...sound.map(({ media }) => `<audio src="tg://audio?id=${media.id}"></audio>`),
    ...documents.map(
      ({ media }) => `<tg-document src="tg://document?id=${media.id}"></tg-document>`,
    ),
    missing && `<p>📎 Ещё файлы, по кнопке ниже: ${missing}</p>`,
    htmlOf(screen.tail),
  ]
    .filter(Boolean)
    .join("\n");
  const order = [...visual, ...sound, ...documents];
  const voices = hidden.filter((row) => isAudio(row.mimeType)).length;
  return {
    body: { html, media: order.map(({ media }) => media) },
    order,
    keyboard: screen.keyboard({ files: hidden.length - voices, voices }),
  };
}

/** Телеграм не принял само содержимое. Чат закрыт или сообщение удалено — другое дело. */
function refusedContent(cause: unknown): boolean {
  if (!(cause instanceof TelegramError)) return false;
  if (cause.code === 404 || cause.code === 413) return true;
  return (
    cause.code === 400 &&
    !/to edit not found|can't be edited|chat not found|MESSAGE_ID_INVALID/i.test(
      cause.message,
    )
  );
}

/**
 * Отправить или исправить богатое сообщение. Отказ не должен стоить человеку задачи,
 * поэтому попыток несколько: по номерам файлов, с загрузкой заново, картинки документами.
 * `null` — не вышло никак, и вызывающий шлёт обычный текст.
 */
async function deliver(
  screen: RichScreen,
  call: (body: RichBody, keyboard: Keyboard) => Promise<SentRich>,
  log: Log,
): Promise<number | null> {
  let options: LoadOptions = {};
  for (;;) {
    const { shown, hidden } = await loadMedia(screen.files, options);
    const { body, order, keyboard } = assemble(screen, shown, hidden);
    try {
      const sent = await call(body, keyboard);
      await rememberFileIds(order, sent.files);
      return sent.messageId;
    } catch (cause) {
      if (!refusedContent(cause)) throw cause;
      log.warn({ err: cause, ...options }, "телеграм не принял задачу с файлами");
      const next = nextAttempt(cause, options, order);
      if (!next) return null;
      options = next;
    }
  }
}

/** Что изменить после отказа. `null` — нечего: остаётся обычный текст. */
function nextAttempt(
  cause: unknown,
  options: LoadOptions,
  order: LoadedFile[],
): LoadOptions | null {
  const { code, message } = cause as TelegramError;
  // Такого метода нет вовсе: сервер Bot API старый.
  if (code === 404) return null;
  if (/VOICE_MESSAGES_FORBIDDEN/i.test(message)) {
    return options.soundsAsFiles ? null : { ...options, soundsAsFiles: true };
  }
  if (!options.fresh && order.some(({ media }) => media.fileId)) {
    return { ...options, fresh: true };
  }
  const pictures = order.some(({ media }) => ["photo", "video"].includes(media.kind));
  if (!options.picturesAsFiles && pictures) return { ...options, picturesAsFiles: true };
  return null;
}

function richFor(chatId: string, screen: Screen): RichScreen | undefined {
  return env.TELEGRAM_RICH_MESSAGES && isPrivateChat(chatId) ? screen.rich : undefined;
}

/** Новое сообщение о задаче. Возвращает его номер. */
export async function postScreen(
  chatId: string,
  screen: Screen,
  log: Log,
  options: { replyTo?: number; silent?: boolean } = {},
): Promise<number> {
  const rich = richFor(chatId, screen);
  if (rich) {
    const id = await deliver(
      rich,
      (body, keyboard) => sendRich(chatId, body, { keyboard, ...options }),
      log,
    );
    if (id !== null) return id;
  }
  return postMessage(chatId, screen.text, { keyboard: screen.keyboard, ...options });
}

/** Это же сообщение заново, чем бы оно ни было до этого: текстом, списком или с файлами. */
export async function showScreen(
  chatId: string,
  messageId: number,
  screen: Screen,
  log: Log,
): Promise<void> {
  const rich = richFor(chatId, screen);
  if (rich) {
    const id = await deliver(
      rich,
      (body, keyboard) => editRich(chatId, messageId, body, keyboard),
      log,
    );
    if (id !== null) return;
  }
  await editMessage(chatId, messageId, screen.text, screen.keyboard);
}
