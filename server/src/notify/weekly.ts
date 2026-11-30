import type { Prisma } from "@prisma/client";
import { WITH_MEMBER } from "../auth/session.js";
import { liveTask, memberNameOf, taskScope, type Viewer } from "../crm/access.js";
import { OPEN_TASK_STATUSES } from "../crm/tasks/dto.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import {
  byUrgency,
  renderTaskList,
  TASK_ROW_SELECT,
  withNotes,
  type TaskRow,
} from "./my-tasks.js";
import { isPrivateChat } from "./notifications.js";
import { escapeHtml, trySendMessage, type Keyboard } from "./telegram.js";
import { startOfToday, zonedNow } from "./zone.js";

/**
 * Итоги недели: что закрыто с понедельника и что не сделано — открытые задачи со сроком
 * до конца недели. Админ раз в неделю, в воскресенье, смотрит, кто что сделал. Раньше он
 * собирал это вопросом боту и доской CRM, а там не было задач, принятых «Проверено»: они
 * в архиве, а доска архив не показывает.
 *
 * Закрытые считаются вместе с архивом — и убранными руками, и ушедшими туда по возрасту.
 * Только задачи верхнего уровня: подзадача — строка чек-листа внутри своей задачи. Админ
 * видит всю команду, сотрудник по `/week` — свою работу.
 *
 * Сводка уходит админам лично по воскресеньям в `WEEKLY_REPORT_TIME` (по умолчанию
 * 14:00) в поясе команды. Отметка недели — в `job_runs`, как у утренней сводки: иначе
 * перезапуск в воскресенье днём разослал бы её второй раз.
 */

interface Log {
  info: (obj: unknown, msg: string) => void;
  warn: (obj: unknown, msg: string) => void;
  error: (obj: unknown, msg: string) => void;
}

const WEEKLY_JOB = "weekly-report";
/** Позже этого воскресную сводку уже не шлём: перезапуск ночью не должен будить людей. */
const LATEST = "21:00";
const DAY = 24 * 60 * 60 * 1000;
const NOBODY = "Без исполнителя";

/** Начало суток через `days` дней — календарём, а не 24 часами: на переводе часов они другие. */
function shiftDays(day: Date, days: number): Date {
  return startOfToday(
    env.TIMEZONE,
    new Date(day.getTime() + days * DAY + 12 * 3_600_000),
  );
}

/** Неделя с понедельника 00:00 по следующий понедельник в поясе команды. */
export function currentWeek(now = new Date()): { start: Date; end: Date } {
  const { date } = zonedNow(env.TIMEZONE, now);
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const today = startOfToday(env.TIMEZONE, now);
  const start = shiftDays(today, -((weekday + 6) % 7));
  return { start, end: shiftDays(start, 7) };
}

/** «9–15 ноября» или «27 октября – 2 ноября». */
function periodLabel(start: Date, end: Date): string {
  const sunday = new Date(end.getTime() - DAY / 2);
  const format = (date: Date, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("ru-RU", { ...options, timeZone: env.TIMEZONE }).format(date);
  const sameMonth =
    format(start, { month: "numeric" }) === format(sunday, { month: "numeric" });
  return sameMonth
    ? `${format(start, { day: "numeric" })}–${format(sunday, { day: "numeric", month: "long" })}`
    : `${format(start, { day: "numeric", month: "long" })} – ${format(sunday, { day: "numeric", month: "long" })}`;
}

/** «Камиль: ✅ 6 · ⏳ 1» — у кого сколько, больше сделавшие выше, ничьи в конце. */
function summary(done: TaskRow[], open: TaskRow[]): string[] {
  const people = new Map<string, { done: number; open: number }>();
  const add = (rows: TaskRow[], key: "done" | "open") => {
    for (const row of rows) {
      for (const name of row.developers.length > 0 ? row.developers : [NOBODY]) {
        const entry = people.get(name) ?? { done: 0, open: 0 };
        entry[key] += 1;
        people.set(name, entry);
      }
    }
  };
  add(done, "done");
  add(open, "open");
  return [...people]
    .sort(([a, left], [b, right]) => {
      if (a === NOBODY) return 1;
      if (b === NOBODY) return -1;
      return right.done - left.done || left.open - right.open || a.localeCompare(b, "ru");
    })
    .map(([name, count]) => {
      // Нули не пишем: «✅ 0» у ничьих задач читается как упрёк, которого нет.
      const parts = [
        ...(count.done > 0 ? [`✅ ${count.done}`] : []),
        ...(count.open > 0 ? [`⏳ ${count.open}`] : []),
      ];
      return `${escapeHtml(name)}: ${parts.join(" · ")}`;
    });
}

/** Итоги текущей недели для человека. Нечего показать — `null`. */
export async function weeklyReport(
  viewer: Viewer,
  now = new Date(),
): Promise<{ text: string; keyboard: Keyboard } | null> {
  let mine: Prisma.TaskWhereInput = {};
  if (viewer.role !== "admin") {
    if (!viewer.memberName) return null;
    mine = { developers: { has: viewer.memberName } };
  }
  const { start, end } = currentWeek(now);
  const scope = [liveTask, taskScope(viewer)];

  const [done, open] = await Promise.all([
    prisma.task.findMany({
      where: {
        ...mine,
        parentId: null,
        status: "done",
        completedAt: { gte: start, lt: end },
        AND: scope,
      },
      select: TASK_ROW_SELECT,
      orderBy: { completedAt: "desc" },
      take: 300,
    }),
    prisma.task.findMany({
      where: {
        ...mine,
        parentId: null,
        status: { in: [...OPEN_TASK_STATUSES] },
        // Открытую задачу, убранную в архив руками, отложили сознательно: это не долг.
        archivedAt: null,
        dueAt: { lt: end },
        AND: scope,
      },
      select: TASK_ROW_SELECT,
      take: 300,
    }),
  ]);
  if (done.length + open.length === 0) return null;

  const header = [
    `📊 <b>Итоги недели · ${periodLabel(start, end)}</b>`,
    "",
    ...summary(done, open),
  ].join("\n");
  return renderTaskList(
    header,
    [
      {
        title: `✅ Выполнено: ${done.length}`,
        tasks: await withNotes(done),
        options: { people: true, due: false, closed: true, status: false },
      },
      {
        title: `⏳ Не выполнено: ${open.length}`,
        tasks: (await withNotes(open)).sort(byUrgency),
        options: { people: true },
      },
    ],
    "w",
  );
}

/** Каждому админу, подключившему бота, — лично. Возвращает, скольким ушло. */
export async function sendWeeklyReports(log: Log, now = new Date()): Promise<number> {
  const admins = await prisma.user.findMany({
    where: { role: "admin", disabledAt: null, telegramChatId: { not: null } },
    include: WITH_MEMBER,
  });
  let sent = 0;
  for (const admin of admins) {
    const chatId = admin.telegramChatId;
    if (!chatId || !isPrivateChat(chatId)) continue;
    const report = await weeklyReport(
      { id: admin.id, role: "admin", memberName: memberNameOf(admin) },
      now,
    );
    if (!report) continue;
    try {
      if (await trySendMessage(chatId, report.text, log, 3, report.keyboard)) sent += 1;
    } catch (cause) {
      log.warn({ err: cause, chatId }, "итоги недели не доставлены");
    }
  }
  return sent;
}

/** Воскресенье, время пришло, на этой неделе ещё не слали. */
export async function runWeeklyReportIfDue(log: Log, now = new Date()): Promise<void> {
  const { date, time } = zonedNow(env.TIMEZONE, now);
  const sunday = new Date(`${date}T12:00:00Z`).getUTCDay() === 0;
  if (!sunday || time < env.WEEKLY_REPORT_TIME) return;

  const previous = await prisma.jobRun.findUnique({ where: { job: WEEKLY_JOB } });
  if (previous?.ranOn === date) return;
  // Отметка до рассылки, как у сводки: следующий тик не должен начать её второй раз.
  await prisma.jobRun.upsert({
    where: { job: WEEKLY_JOB },
    create: { job: WEEKLY_JOB, ranOn: date },
    update: { ranOn: date },
  });

  if (time > LATEST) {
    log.info({ time }, "итоги недели пропущены: слишком поздно");
    return;
  }
  const sent = await sendWeeklyReports(log, now);
  log.info({ sent }, "итоги недели разосланы");
}
