import { z } from "zod";
import { auditAs } from "../../audit.js";
import { createNote, NOTE_MAX_LENGTH } from "../../crm/notes.js";
import { TASK_RELATIONS } from "../../crm/tasks/dto.js";
import {
  createTask,
  reachableTask,
  updateTask,
  type UpdateTaskInput,
} from "../../crm/tasks/service.js";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { afterTaskUpdate, statusFooter } from "../after-update.js";
import { isPrivateChat } from "../notifications.js";
import {
  filesAdded,
  NOTE_ADDED,
  PRIORITY_LABEL,
  signed,
  subtaskChange,
} from "../changes.js";
import { resendTask, touchTask } from "../task-live.js";
import { mediaOf, taskKeyboard } from "../task-text.js";
import type { TeamUser } from "../team-user.js";
import { escapeHtml, postMessage } from "../telegram.js";
import { formatDate } from "../zone.js";
import { scheduleNotice, type Log } from "./cards.js";
import { attachFiles, type IncomingFile } from "./files.js";
import {
  askModel,
  clip,
  dateBlock,
  dueFrom,
  looseList,
  looseNames,
  looseText,
  priorityFrom,
  resolvePeople,
  teamBlock,
  type IntakeContext,
} from "./parse.js";

/**
 * Ответ на сообщение бота о задаче — уведомление, карточку или задачу из `/tasks`.
 * «Сделал, жду доступы» становится заметкой в задаче, «перенеси на пятницу» — новым
 * сроком, «добавь Вадима» — исполнителем, «ещё нужно экспорт» — подзадачей, «готово» —
 * закрытием. Простая реакция («ок», «спасибо») ничего не меняет, и бот молчит: в общем
 * чате на каждое «ок» отвечать нельзя.
 *
 * Модель только раскладывает ответ по полям; меняет задачу `updateTask`, тот же, что у
 * формы CRM, поэтому ответить можно лишь на задачу, которая тебе видна, и правила колонок,
 * дат закрытия и уведомлений те же.
 */

const TASK = {
  ...TASK_RELATIONS,
  project: { select: { id: true, title: true } },
} as const;

const STATUS_LABEL: Record<string, string> = {
  backlog: "К работе",
  todo: "К работе",
  in_progress: "В работе",
  done: "Готово",
  cancelled: "Отменена",
};

const RULES = `Верни только JSON без пояснений и без markdown, вида:
{"comment":false,"status":null,"due":null,"priority":null,"add":[],"remove":[],"title":null,"subtasks":[]}

Правила:
- comment: true, если в ответе есть то, что стоит сохранить в задаче для команды: что сделано, что мешает, вопрос, ссылка, уточнение, данные. Простая реакция («ок», «спасибо», «понял», «+», эмодзи) — false. Чистая команда без новых сведений («перенеси на пятницу», «добавь Вадима», «готово») — false. Ответ, который только добавляет подзадачи, — false.
- status: "done" — сказано, что задача сделана целиком; "in_progress" — взял в работу, начал; "todo" — вернуть в работу, открыть заново; "cancelled" — отменить, не нужна. Иначе null. «Сделал часть» — не done.
- due: новый срок ГГГГ-ММ-ДД, если просят перенести или назначить срок, по календарю; день недели — ближайший будущий. "none" — если просят убрать срок. Иначе null.
- priority: "low" | "normal" | "important" | "high", только если просят изменить важность («это срочно» → "high"). Иначе null.
- add, remove: кого добавить в исполнители этой задачи и кого снять, именами из списка команды. «Беру», «я возьму» — автор ответа в add. Исполнителей новых подзадач сюда не пиши: они указываются в самой подзадаче.
- title: новое название, только если прямо просят переименовать. Иначе null.
- subtasks: новые пункты работы, если ответ их добавляет («ещё нужно…», «добавь подзадачу…»), каждый с исполнителями, если названы. Иначе пустой список.`;

/** Тот же мягкий разбор, что у постановки задачи: мелкий промах модели не губит ответ. */
const rawReply = z.object({
  comment: z.preprocess((value) => value === true || value === "true", z.boolean()),
  status: looseText,
  due: looseText,
  priority: looseText,
  add: looseNames,
  remove: looseNames,
  title: looseText,
  subtasks: looseList(z.object({ title: looseText, assignees: looseNames })),
});

/** «Ок», «спасибо», «+», эмодзи: без модели такое не сохраняем комментарием. */
const REACTION =
  /^[\s\p{P}\p{S}]*(ок|окей|ok|okay|спасибо|спс|понял|поняла|принял|приняла|да|ага|угу|\+)?[\s\p{P}\p{S}]*$/iu;

function isReaction(text: string): boolean {
  return REACTION.test(text.trim());
}

type ReplyTask = NonNullable<Awaited<ReturnType<typeof loadTask>>>;

function loadTask(id: string, author: TeamUser) {
  return prisma.task.findFirst({
    where: reachableTask(id, author.viewer),
    include: TASK,
  });
}

function buildPrompt(task: ReplyTask, context: IntakeContext, text: string): string {
  const due = task.dueAt ? formatDate(task.dueAt, env.TIMEZONE) : "нет";
  return [
    "Ты разбираешь ответ на сообщение о задаче в CRM IT-компании: что из него сохранить и что поменять в задаче.",
    "",
    ...dateBlock(context.today),
    "",
    ...teamBlock(context),
    "",
    `Задача: «${task.title}»`,
    ...(task.parent ? [`Это подзадача задачи «${task.parent.title}».`] : []),
    `Статус: ${STATUS_LABEL[task.status] ?? task.status}`,
    `Исполнители: ${task.developers.join(", ") || "не назначены"}`,
    `Срок: ${due}`,
    `Важность: ${PRIORITY_LABEL[task.priority]}`,
    ...(task.project ? [`Проект: ${task.project.title}`] : []),
    "",
    "Ответ:",
    '"""',
    text.replace(/"""/g, '"'),
    '"""',
    "",
    RULES,
  ].join("\n");
}

const STATUSES = ["done", "in_progress", "todo", "cancelled"] as const;

function statusLine(status: string): string {
  switch (status) {
    case "done":
      return "✅ Задача закрыта";
    case "in_progress":
      return "▶️ Задача в работе";
    case "cancelled":
      return "✖️ Задача отменена";
    default:
      return "↩️ Задача снова в работе";
  }
}

export async function handleTaskReply(
  input: {
    author: TeamUser;
    taskId: string;
    /** Подписанный текст для модели. */
    source: string;
    /** Слова человека как есть: они и станут заметкой. */
    plain: string;
    /** Скриншоты и документы из ответа: они ложатся в задачу. */
    files: IncomingFile[];
    /** Голосовые из ответа: ложатся в задачу вместе с комментарием, который в них сказан. */
    recordings: IncomingFile[];
    context: IntakeContext;
    chatId: string;
    replyTo: number;
    /** Сообщение о задаче, на которое ответили. */
    quoted?: number;
  },
  log: Log,
): Promise<void> {
  const { author, context, chatId, replyTo } = input;
  const say = (text: string, keyboard?: ReturnType<typeof taskKeyboard>) =>
    postMessage(chatId, text, { replyTo, keyboard });

  const task = await loadTask(input.taskId, author);
  if (!task) {
    // В общем чате молчим: на каждое «ок» под чужой задачей отвечать «недоступна» — шум.
    if (isPrivateChat(chatId)) await say("Эта задача вам недоступна.");
    return;
  }

  const subtask = Boolean(task.parentId);
  // Файлы, заметки и новые подзадачи ложатся в верхнюю задачу: своего окна у подзадачи нет.
  const owner = task.parentId ?? task.id;
  const by = author.viewer.id;
  const lines: string[] = [];
  /** Те же правки пометками над задачей, когда она придёт заново. */
  const marks: string[] = [];
  const mark = (change: string) => {
    marks.push(change);
    touchTask(owner, log, { changes: [change], by });
  };
  /** Статус — ход дела, а не правка: он встаёт строкой под задачей. */
  let moved: string | undefined;
  const problems: string[] = [];

  // Только файлы, без слов — разбирать нечего, модель не нужна.
  let parsed = rawReply.parse({});
  if (input.source) {
    try {
      parsed = await askModel(buildPrompt(task, context, input.source), rawReply, 1000);
    } catch (cause) {
      // Модель не ответила — слова человека всё равно не теряются: они ложатся в задачу
      // комментарием. Реакцию («ок») не сохраняем и о сбое на неё не пишем: с моделью
      // бот на неё тоже молчит, а в общем чате «ок» под задачами звучит постоянно.
      // Пустые слова тоже сюда: сохранять нечего, а файлы, если есть, лягут ниже.
      if (isReaction(input.plain)) {
        log.warn({ err: cause }, "разбор ответа сорвался, но это реакция: молчу");
        if (input.files.length === 0) return;
      } else {
        log.error({ err: cause }, "разбор ответа сорвался, сохраняю его комментарием");
        parsed = rawReply.parse({ comment: true });
        problems.push(
          "разобрать ответ моделью — он сохранён комментарием. Статус, срок и людей поменяйте кнопками.",
        );
      }
    }
  }

  const files = await attachFiles(owner, input.files, author.viewer.id, log);
  if (files.saved.length > 0) {
    lines.push(`📎 Прикреплено файлов: ${files.saved.length}`);
    mark(filesAdded(files.saved, author.name));
  }
  problems.push(...files.problems);

  // Заметка — слова человека, а не пересказ модели: в карточке должно остаться сказанное.
  if (parsed.comment && input.plain.trim()) {
    const body = subtask
      ? `К подзадаче «${task.title}»: ${input.plain.trim()}`
      : input.plain.trim();
    await createNote("task", owner, author.viewer.id, body.slice(0, NOTE_MAX_LENGTH));
    lines.push(subtask ? "💬 Комментарий сохранён в задаче" : "💬 Комментарий сохранён");
    // Только с комментарием: «перенеси на пятницу» голосом — команда, слушать её незачем.
    const voice = await attachFiles(owner, input.recordings, author.viewer.id, log);
    mark(signed(NOTE_ADDED, author.name));
    if (voice.saved.length > 0) lines.push("🎙 Голосовое сохранено");
    problems.push(...voice.problems);
  }

  const update: UpdateTaskInput = {};
  const status = STATUSES.find((value) => value === parsed.status);
  // У подзадачи в CRM только «сделано» и «не сделано».
  if (status && (!subtask || status === "done" || status === "todo")) {
    const current = task.status === "backlog" ? "todo" : task.status;
    if (status !== current) update.status = status;
  }
  if (!subtask) {
    if (parsed.due === "none" && task.dueAt) update.dueAt = null;
    const due = dueFrom(parsed.due, context.today);
    if (due && due.getTime() !== task.dueAt?.getTime()) update.dueAt = due;
    if (parsed.priority) {
      const priority = priorityFrom(parsed.priority);
      if (priority !== task.priority) update.priority = priority;
    }
  }
  // «Ещё нужно экспорт, это Тимуру» — Тимур исполнитель подзадачи, а не всей задачи.
  // Модель упорно пишет его в оба места, а лишний исполнитель задачи получил бы тэг в
  // чате о чужой работе, поэтому граница проведена в коде.
  const subtaskPeople = new Set(
    (parsed.subtasks ?? []).flatMap(
      (item) => resolvePeople(item.assignees, context).developers,
    ),
  );
  const added = resolvePeople(parsed.add, context).developers.filter(
    (name) => !subtaskPeople.has(name),
  );
  const removed = resolvePeople(parsed.remove, context).developers;
  if (added.length > 0 || removed.length > 0) {
    const developers = [
      ...new Set([
        ...task.developers.filter((name) => !removed.includes(name)),
        ...added,
      ]),
    ];
    if (developers.join("\n") !== task.developers.join("\n"))
      update.developers = developers;
  }
  const title = clip(parsed.title, 300);
  if (title && title !== task.title) update.title = title;

  let current = task;
  if (Object.keys(update).length > 0) {
    const result = await updateTask(author.viewer, task.id, update);
    if (!result.ok) {
      problems.push(result.error);
    } else {
      await auditAs(
        author.viewer.id,
        {
          entity: "tasks",
          entityId: task.id,
          action: "update",
          diff: { via: "telegram", fields: Object.keys(update) },
        },
        log,
      );
      const changes = afterTaskUpdate(
        {
          existing: result.existing,
          task: result.task,
          actor: { id: author.viewer.id, name: author.name },
        },
        log,
      );
      marks.push(...changes);
      if (update.status) {
        moved = statusFooter(task.status, update.status, author.name);
      }
      current = (await loadTask(task.id, author)) ?? current;
      if (update.status) lines.push(statusLine(update.status));
      if (update.dueAt !== undefined) {
        lines.push(
          update.dueAt
            ? `📅 Срок: ${formatDate(update.dueAt, env.TIMEZONE)}`
            : "📅 Срок снят",
        );
      }
      if (update.priority) lines.push(`Важность: ${PRIORITY_LABEL[update.priority]}`);
      if (update.developers) {
        lines.push(
          `👤 Исполнители: ${escapeHtml(update.developers.join(", ") || "не назначены")}`,
        );
      }
      if (update.title) lines.push(`✏️ Название: ${escapeHtml(update.title)}`);
    }
  }

  // Новая работа встаёт подзадачей верхней задачи: вложенность одна.
  for (const item of (parsed.subtasks ?? []).slice(0, 15)) {
    const itemTitle = clip(item.title, 300);
    if (!itemTitle) continue;
    const created = await createTask(author.viewer, {
      title: itemTitle,
      parentId: owner,
      developers: resolvePeople(item.assignees, context).developers,
    });
    if (!created.ok) {
      problems.push(`«${itemTitle}»: ${created.error}`);
      continue;
    }
    await auditAs(
      author.viewer.id,
      {
        entity: "tasks",
        entityId: created.task.id,
        action: "create",
        diff: { via: "telegram" },
      },
      log,
    );
    scheduleNotice(
      { taskId: created.task.id, author: author.viewer.memberName, skip: [] },
      log,
    );
    lines.push(`🧩 Подзадача: ${escapeHtml(itemTitle)}`);
    mark(subtaskChange("added", itemTitle, author.name));
  }

  const trouble = problems.map((problem) => `⚠️ Не получилось: ${escapeHtml(problem)}`);
  // В личке вместо «комментарий сохранён» приходит сама задача с этой пометкой. Подзадаче
  // так нельзя: заметки и файлы легли в её родителя, и в ней самой их не видно.
  if ((marks.length > 0 || moved) && !subtask && isPrivateChat(chatId)) {
    const update = { changes: marks, footer: moved, replaces: input.quoted };
    await Promise.all([
      trouble.length > 0 ? say(trouble.join("\n")) : undefined,
      resendTask(chatId, task.id, update, log),
    ]);
    return;
  }
  lines.push(...trouble);
  // Реакция ничего не изменила — и ответа нет.
  if (lines.length === 0) return;
  await say(
    [`<b>${escapeHtml(current.title)}</b>`, ...lines].join("\n"),
    taskKeyboard({ ...current, ...(await mediaOf(owner)) }),
  );
}
