import type { Currency, Prisma } from "@prisma/client";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { notifyAdmins } from "../../notify/notifications.js";
import { escapeHtml, fitMessage } from "../../notify/telegram.js";
import { periodTitle, zonedNow } from "../../notify/zone.js";
import { currentPeriod, owesMonth, unbilled } from "./dto.js";

/**
 * Автодокументы: в начале месяца система сама заводит счёт и акт у каждого
 * проекта в сопровождении, чтобы не создавать их руками.
 *
 * Это записи, а не файлы: PDF требует реквизитов, нумерации и НДС, а болит «за
 * апрель забыли». Запись без суммы — нормальное состояние: человеку важно, оплачен ли
 * месяц и выставлен ли акт, а не сколько в нём денег.
 *
 * Отметка в `job_runs` — месяц, а не день, намеренно: иначе вручную удалённый
 * ошибочный счёт возвращался бы на следующее утро. Прошлые месяцы запуск не дозаполняет
 * по той же причине. Проект, ставший подходящим посреди месяца, получает документы за
 * него сразу, в том же запросе (`ensureMonthDocuments`): раньше он ждал следующего месяца
 * и всё это время числился «без счёта».
 */

export const MONTHLY_DOCUMENTS_JOB = "monthly-documents";

/**
 * Записи за месяц: счёт считается выставленным в тот же день, а акт — нет. «Акт выставлен»
 * — отметка человека, который его отправил; со старой датой, проставленной системой, все
 * акты значились бы выставленными сами собой, и отмечать было бы нечего.
 */
export function monthRecords(
  project: { id: string; monthlyAmountMinor: number | null; currency: Currency },
  period: string,
  now: Date,
): Prisma.InvoiceCreateManyInput[] {
  const common = {
    projectId: project.id,
    period,
    amountMinor: project.monthlyAmountMinor,
    currency: project.currency,
  };
  return [
    { ...common, kind: "invoice", issuedAt: now },
    { ...common, kind: "act", issuedAt: null },
  ];
}

/**
 * Документы за текущий месяц проекту, который стал подходящим: создан, взят в работу,
 * вернулся из архива или из корзины, сменил вид работы. Зовётся только на этой смене, а не
 * на каждом сохранении: иначе удалённая вручную запись возвращалась бы с любой правкой
 * названия. Повтор ничего не меняет: готовые записи пропускаются.
 */
export async function ensureMonthDocuments(
  tx: Prisma.TransactionClient,
  projectId: string,
): Promise<void> {
  const project = await tx.project.findUnique({ where: { id: projectId } });
  if (!project || !owesMonth(project, env.TIMEZONE)) return;
  const now = new Date();
  await tx.invoice.createMany({
    data: monthRecords(project, currentPeriod(env.TIMEZONE, now), now),
    skipDuplicates: true,
  });
}

/**
 * Запоминает месяц, который старое сопровождение без записей показывает в блоке
 * «Не выставлено».
 *
 * Такой проект считается от первой записи, а без записей пропуском считается текущий
 * месяц. Запуск за следующий месяц создаст запись, она станет первой, и пропуск
 * исчезнет, хотя прошлые месяцы обязаны оставаться в списке. Сам запуск этого не
 * поправит: к нему уже неизвестно, был ли проект в работе. Поэтому отметка ставится в
 * момент, когда проект стал подходящим: смена статуса или старта, возврат из архива и
 * из корзины.
 *
 * Пока проект в работе, отметка не сдвигается: новый месяц не отменяет уже показанный
 * пропуск. Ушёл из работы, так и не получив записи, — отметка снимается: запись, от
 * которой она защищала, не появилась, а оставшись, отметка при настоящем запуске через
 * несколько месяцев назвала бы весь простой пропусками. Поэтому функцию зовут и на
 * выходе из работы: смена статуса, архив, корзина. Зовут её и после правки записи:
 * месяц остаётся в списке, даже если единственную запись удалили или перенесли. У
 * проекта с галочкой отметка не нужна, он считается от старта.
 */
export async function rememberUnbilledMonth(
  tx: Prisma.TransactionClient,
  projectId: string,
): Promise<void> {
  const project = await tx.project.findUnique({
    where: { id: projectId },
    include: { invoices: { select: { kind: true, period: true } } },
  });
  if (!project || project.billingMonthly) return;

  // Запись не позже этого месяца держит начало счёта сама. Будущая не держит: запуск
  // создаст запись раньше неё, и пропуск исчезнет точно так же.
  const now = currentPeriod(env.TIMEZONE);
  const anchored = project.invoices.some(
    (invoice) => invoice.kind === "invoice" && invoice.period <= now,
  );
  if (anchored) return;

  // `unbilled()` сама отсекает всё, что считать не надо: статус, архив, режим и старт.
  // Отметку она возвращает как есть, поэтому у проекта в работе запись ниже её не сдвинет.
  const period = project.deletedAt
    ? null
    : unbilled(project, project.invoices, env.TIMEZONE).period;
  if (period !== project.unbilledFrom) {
    await tx.project.update({ where: { id: projectId }, data: { unbilledFrom: period } });
  }
}

interface Log {
  info: (obj: unknown, msg: string) => void;
  warn: (obj: unknown, msg: string) => void;
  error: (obj: unknown, msg: string) => void;
}

interface CreatedBill {
  title: string;
  client: string | null;
}

/** Без сумм, по решению владельца: важно, за какие проекты счёт за месяц появился. */
function billsMessage(period: string, bills: CreatedBill[]): string {
  const lines = bills.map((bill) => {
    const client = bill.client ? ` · ${escapeHtml(bill.client)}` : "";
    return `• ${escapeHtml(bill.title)}${client}`;
  });
  // Метка месяца уже стоит: сообщение, не прошедшее по длине, не повторится никогда.
  return fitMessage(
    [`🧾 <b>Счета и акты за ${periodTitle(period)}</b>`, ...lines],
    (dropped) => `…и ещё ${dropped}`,
  );
}

/** Счета уже созданы, поэтому сбой отправки только логируется и ничего не откатывает. */
async function announce(period: string, bills: CreatedBill[], log: Log): Promise<void> {
  if (bills.length === 0) return;
  try {
    await notifyAdmins(billsMessage(period, bills), log);
  } catch (cause) {
    log.warn({ err: cause }, "сообщение о счетах за месяц не отправлено");
  }
}

export async function runMonthlyDocumentsIfDue(
  log: Log,
  now = new Date(),
): Promise<void> {
  // Один момент на период и дату: иначе на границе месяца они разошлись бы.
  const timeZone = env.TIMEZONE;
  const period = currentPeriod(timeZone, now);
  const { date, time } = zonedNow(timeZone, now);

  // Первого числа ждём DIGEST_TIME, чтобы не писать в чат ночью. Со второго
  // условие снято: это и есть догон после простоя.
  if (date.endsWith("-01") && time < env.DIGEST_TIME) return;

  const previous = await prisma.jobRun.findUnique({
    where: { job: MONTHLY_DOCUMENTS_JOB },
  });
  if (previous?.ranOn === period) return;

  // Условие то же, что billingMode === "monthly": договор без галочки платится
  // этапами, договор с галочкой входит, этапы у него скрыты.
  const candidates = await prisma.project.findMany({
    where: {
      deletedAt: null,
      archivedAt: null,
      status: "active",
      OR: [{ workType: "support" }, { billingMonthly: true }],
    },
    orderBy: { title: "asc" },
    select: {
      id: true,
      title: true,
      monthlyAmountMinor: true,
      currency: true,
      startedAt: true,
      client: { select: { name: true } },
    },
  });

  // Проект, который начнётся позже, не получает документов: выставлять ещё не за
  // что, и `unbilled()` такой месяц тоже не считает.
  const projects = candidates.filter(
    (project) =>
      !project.startedAt || currentPeriod(timeZone, project.startedAt) <= period,
  );

  const existing = await prisma.invoice.findMany({
    where: { period, projectId: { in: projects.map((project) => project.id) } },
    select: { projectId: true, kind: true },
  });
  const taken = new Set(existing.map((item) => `${item.projectId}:${item.kind}`));

  const data = projects.flatMap((project) =>
    monthRecords(project, period, now).filter(
      (record) => !taken.has(`${project.id}:${record.kind}`),
    ),
  );

  // Отметка в одной транзакции с записью и после неё, не до: сбой посреди записи
  // не должен засчитать месяц как сделанный. В дайджесте наоборот, потому что
  // рассылка долгая. skipDuplicates: между чтением и записью счёт могли завести
  // руками, поэтому верить можно только тому, что вернула база.
  const created = await prisma.$transaction(async (tx) => {
    const rows = await tx.invoice.createManyAndReturn({ data, skipDuplicates: true });
    await tx.jobRun.upsert({
      where: { job: MONTHLY_DOCUMENTS_JOB },
      create: { job: MONTHLY_DOCUMENTS_JOB, ranOn: period },
      update: { ranOn: period },
    });
    return rows;
  });

  log.info({ period, created: created.length }, "автодокументы за месяц подготовлены");

  const byId = new Map(projects.map((project) => [project.id, project]));
  const bills = created.flatMap((row): CreatedBill[] => {
    const project = byId.get(row.projectId);
    if (row.kind !== "invoice" || !project) return [];
    return [{ title: project.title, client: project.client?.name ?? null }];
  });
  bills.sort((a, b) => a.title.localeCompare(b.title, "ru"));

  await announce(period, bills, log);
}
