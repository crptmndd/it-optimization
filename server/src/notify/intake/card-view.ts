import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { SUBTASK_ORDER } from "../../crm/tasks/dto.js";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { taskScreen, type Screen } from "../task-screen.js";
import { headline, taskActionRows, taskButton, type Around } from "../task-text.js";
import { escapeHtml, type InlineButton, type Keyboard } from "../telegram.js";
import { loadPeople } from "./parse.js";

/**
 * Как выглядит карточка задачи, поставленной из сообщения. Нажатия её кнопок и отложенные
 * уведомления — в `cards.ts`: рисовать карточку нужно и тем, кто кнопок не обрабатывает.
 */

const CARD_TASK = {
  project: { select: { title: true } },
  parent: { select: { id: true, title: true } },
  subtasks: {
    where: { deletedAt: null },
    orderBy: SUBTASK_ORDER,
    select: { title: true, status: true, developers: true },
  },
} satisfies Prisma.TaskInclude;

export type CardTask = Prisma.TaskGetPayload<{ include: typeof CARD_TASK }>;

export type CardView = "main" | "people";

export function loadCardTask(id: string): Promise<CardTask | null> {
  return prisma.task.findUnique({ where: { id }, include: CARD_TASK });
}

/** Короткий ключ человека в кнопке: имя целиком не влезло бы в 64 байта данных кнопки. */
export function personKey(name: string): string {
  return createHash("sha1").update(name).digest("hex").slice(0, 8);
}

function rows<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

export async function renderCard(
  task: CardTask,
  view: CardView,
  around: Around = {},
): Promise<Screen> {
  if (task.deletedAt) {
    return {
      text: `❌ Отменено: <s>${escapeHtml(task.title)}</s>`,
      keyboard: [[{ text: "Вернуть", callback_data: `r:${task.id}` }]],
    };
  }

  // Не «↩️»: эта стрелка теперь у «Вернуть в работу», а «Отменить» удаляет задачу.
  const cancel: InlineButton = { text: "🗑 Отменить", callback_data: `c:${task.id}` };
  const common = {
    task,
    intro: headline(
      around,
      task,
      task.parent ? "✅ Добавил подзадачу" : "✅ Поставил задачу",
    ),
    // В уведомлении проекта нет по шаблону владельца, а здесь он нужен: автор проверяет,
    // куда модель положила задачу.
    project: true,
  };

  if (view === "people") {
    // Отключённый человек, который уже стоит на задаче, тоже в списке: его можно снять.
    const names = [
      ...new Set([
        ...(await loadPeople()).map((person) => person.name),
        ...task.developers,
      ]),
    ];
    const people = names.map((name) => ({
      text: `${task.developers.includes(name) ? "✅ " : ""}${name}`,
      callback_data: `t:${task.id}:${personKey(name)}`,
    }));
    const ask =
      task.developers.length === 0
        ? "👤 <b>Исполнитель не указан. Кому поручить?</b>\nОтметьте одного или нескольких, сохраняется сразу."
        : "Отметьте исполнителей: сохраняется сразу.";
    const keyboard: Keyboard = [
      ...rows(people, 2),
      // Не «Готово»: в карточке «✅ Готово» закрывает саму задачу.
      [{ text: "⬅️ Назад", callback_data: `d:${task.id}` }, cancel],
    ];
    return taskScreen({
      ...common,
      footer: [around.footer, ask].filter(Boolean).join("\n\n"),
      keyboard: () => keyboard,
    });
  }

  return taskScreen({
    ...common,
    footer: around.footer,
    // Сверху — те же действия, что под уведомлением: карточку видит автор, и задачу,
    // поставленную себе, закрывают отсюда же. Ниже свои кнопки карточки, ссылка в CRM —
    // внизу. У подзадачи своей карточки в CRM нет, открывается родитель.
    keyboard: (hidden) => {
      const link = taskButton(task.parent?.id ?? task.id, env.CRM_ORIGIN);
      return [
        ...taskActionRows({ ...task, ...hidden }),
        [{ text: "👤 Исполнители", callback_data: `p:${task.id}` }, cancel],
        ...(link ? [[link]] : []),
      ];
    },
  });
}
