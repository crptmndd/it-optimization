import type { Prisma } from "@prisma/client";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { audit } from "../../audit.js";
import { requireAdmin } from "../../auth/guard.js";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { invalidInput } from "../http.js";
import { billingMode, unbilledPeriods } from "./dto.js";
import { monthRecords, rememberUnbilledMonth } from "./monthly-documents.js";

/**
 * Месяцы помесячного проекта: одна строка на месяц, две отметки — «оплачен» и «акт
 * выставлен». Под ней те же две записи `invoices`, счёт и акт, но человеку незачем знать,
 * что их две, и заводить каждую: строка появляется сама в начале месяца, а у пропущенного
 * месяца записей ещё нет, и их заводит первая же отметка.
 *
 * Суммы здесь не показываются и не спрашиваются, по решению владельца: важно, оплачен ли
 * месяц и выставлен ли акт.
 */

const projectParams = z.object({ id: z.string().uuid() });
/** Границы года — от опечатки в поле месяца: запись за 0026-й никто бы не нашёл. */
const period = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, "Месяц вида 2026-08");
const monthParams = z.object({ id: z.string().uuid(), period });
const addBody = z.object({ period });
const marksBody = z
  .object({ paid: z.boolean().optional(), actIssued: z.boolean().optional() })
  .refine((body) => body.paid !== undefined || body.actIssued !== undefined, {
    message: "Нужна отметка",
  });

export interface MonthDto {
  period: string;
  paidAt: string | null;
  actIssuedAt: string | null;
  /** Записей за месяц ещё нет, хотя счёт за него положен. */
  missing: boolean;
}

/** Отказ внутри транзакции: откатывает её и превращается в ответ с этим кодом. */
class MonthRefusal extends Error {
  constructor(
    readonly status: 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

async function monthlyProject(db: Prisma.TransactionClient, id: string) {
  const project = await db.project.findFirst({
    where: { id, deletedAt: null },
    include: {
      invoices: {
        select: { kind: true, period: true, paidAt: true, issuedAt: true },
      },
    },
  });
  if (!project) throw new MonthRefusal(404, "Проект не найден");
  if (billingMode(project) !== "monthly") {
    throw new MonthRefusal(409, "Проект платится не помесячно");
  }
  return project;
}

/** Свежие месяцы сверху: чаще всего смотрят текущий. */
async function listMonths(db: Prisma.TransactionClient, id: string): Promise<MonthDto[]> {
  const project = await monthlyProject(db, id);
  const missing = new Set(unbilledPeriods(project, project.invoices, env.TIMEZONE));
  const periods = new Set([...project.invoices.map((item) => item.period), ...missing]);
  return [...periods]
    .sort((left, right) => right.localeCompare(left))
    .map((value) => {
      const find = (kind: "invoice" | "act") =>
        project.invoices.find((item) => item.kind === kind && item.period === value);
      return {
        period: value,
        paidAt: find("invoice")?.paidAt?.toISOString() ?? null,
        actIssuedAt: find("act")?.issuedAt?.toISOString() ?? null,
        missing: missing.has(value),
      };
    });
}

/** Счёт и акт за месяц: готовые не трогает, недостающие заводит. */
async function ensureMonth(
  tx: Prisma.TransactionClient,
  projectId: string,
  value: string,
): Promise<void> {
  const project = await monthlyProject(tx, projectId);
  await tx.invoice.createMany({
    data: monthRecords(project, value, new Date()),
    skipDuplicates: true,
  });
}

async function answer(
  reply: FastifyReply,
  action: () => Promise<MonthDto[]>,
): Promise<FastifyReply> {
  try {
    return reply.send({ months: await action() });
  } catch (cause) {
    if (cause instanceof MonthRefusal) {
      return reply.code(cause.status).send({ error: cause.message });
    }
    throw cause;
  }
}

export async function monthRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/projects/:id/months",
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = projectParams.safeParse(request.params);
      if (!params.success) return invalidInput(reply, params.error);
      return answer(reply, () => listMonths(prisma, params.data.id));
    },
  );

  /** Месяц, которого нет в списке: например, до начала работ по договорённости. */
  app.post(
    "/projects/:id/months",
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = projectParams.safeParse(request.params);
      if (!params.success) return invalidInput(reply, params.error);
      const parsed = addBody.safeParse(request.body);
      if (!parsed.success) return invalidInput(reply, parsed.error);

      const { id } = params.data;
      return answer(reply, async () => {
        const months = await prisma.$transaction(async (tx) => {
          await ensureMonth(tx, id, parsed.data.period);
          await rememberUnbilledMonth(tx, id);
          return listMonths(tx, id);
        });
        await audit(request, {
          entity: "invoices",
          entityId: id,
          action: "create",
          diff: { period: parsed.data.period },
        });
        return months;
      });
    },
  );

  app.patch(
    "/projects/:id/months/:period",
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = monthParams.safeParse(request.params);
      if (!params.success) return invalidInput(reply, params.error);
      const parsed = marksBody.safeParse(request.body);
      if (!parsed.success) return invalidInput(reply, parsed.error);

      const { id, period: value } = params.data;
      const { paid, actIssued } = parsed.data;
      return answer(reply, async () => {
        const months = await prisma.$transaction(async (tx) => {
          await ensureMonth(tx, id, value);
          const now = new Date();
          // Отметка, стоящая с прошлого раза, дату не меняет: повторное нажатие с другой
          // вкладки не должно сдвигать день оплаты.
          if (paid !== undefined) {
            await tx.invoice.updateMany({
              where: {
                projectId: id,
                kind: "invoice",
                period: value,
                ...(paid && { paidAt: null }),
              },
              data: { paidAt: paid ? now : null },
            });
          }
          if (actIssued !== undefined) {
            await tx.invoice.updateMany({
              where: {
                projectId: id,
                kind: "act",
                period: value,
                ...(actIssued && { issuedAt: null }),
              },
              data: { issuedAt: actIssued ? now : null },
            });
          }
          await rememberUnbilledMonth(tx, id);
          return listMonths(tx, id);
        });
        await audit(request, {
          entity: "invoices",
          entityId: id,
          action: "update",
          diff: {
            period: value,
            ...(paid !== undefined && { paid }),
            ...(actIssued !== undefined && { actIssued }),
          },
        });
        return months;
      });
    },
  );

  app.delete(
    "/projects/:id/months/:period",
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = monthParams.safeParse(request.params);
      if (!params.success) return invalidInput(reply, params.error);

      const { id, period: value } = params.data;
      return answer(reply, async () => {
        const months = await prisma.$transaction(async (tx) => {
          await monthlyProject(tx, id);
          // Жёстко, как и одна запись: ошибочно заведённый месяц — опечатка, а не история.
          const { count } = await tx.invoice.deleteMany({
            where: { projectId: id, period: value },
          });
          if (count === 0) throw new MonthRefusal(404, "За этот месяц записей нет");
          await rememberUnbilledMonth(tx, id);
          return listMonths(tx, id);
        });
        await audit(request, {
          entity: "invoices",
          entityId: id,
          action: "delete",
          diff: { period: value },
        });
        return months;
      });
    },
  );
}
