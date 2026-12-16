import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { extname } from "node:path";
import type { TaskAttachment } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { audit } from "../../audit.js";
import { requireTeam } from "../../auth/guard.js";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { filesAdded, filesRemoved } from "../../notify/changes.js";
import { actorName } from "../../notify/notifications.js";
import { touchTask } from "../../notify/task-live.js";
import { fileArrived } from "../../notify/task-notify.js";
import type { Viewer } from "../access.js";
import { invalidInput } from "../http.js";
import { INLINE_TYPES, isAudio, toAttachmentDto } from "./attachment-dto.js";
import { attachmentPath, attachmentsDirectory } from "./attachment-path.js";
import { reachableTask } from "./service.js";

/**
 * Вложения задач: скриншоты, документы, файлы от клиента. Чаще всего приходят из
 * телеграма вместе с поручением, но прикрепить можно и в окне задачи.
 *
 * Файл лежит в `UPLOAD_DIR/attachments` под случайным именем: исходное бывает каким
 * угодно, и в путь на диске его пускать нельзя. Каталог — тот же том `uploads`, что
 * снимает `backup.sh`, поэтому вложения попадают в ночной бэкап вместе с картинками.
 * Отдаются файлы только через API и только тем, кому видна задача: в них бывают данные
 * клиентов, а публичная ссылка разошлась бы дальше команды.
 */

export const MAX_ATTACHMENTS = 50;

const EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "application/pdf": ".pdf",
  "video/mp4": ".mp4",
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
};

/** Расширение только из букв и цифр: имя на диске не должно нести ничего от присланного. */
function extensionOf(fileName: string, mimeType: string): string {
  const fromName = extname(fileName).toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(fromName)) return fromName;
  return EXTENSIONS[mimeType] ?? "";
}

/** Имя для человека: без путей и управляющих символов, они ломают заголовок ответа. */
function cleanName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? "";
  const clean = base
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 200);
  return clean || "файл";
}

export async function saveAttachment(input: {
  taskId: string;
  fileName: string;
  mimeType: string;
  bytes: Buffer;
  createdById: string | null;
  /** Пришёл из телеграма: там он уже лежит, и сообщения о задаче сошлются на него. */
  telegram?: { fileId: string; kind: string };
}): Promise<TaskAttachment> {
  const fileName = cleanName(input.fileName);
  // Без параметров: «audio/ogg; codecs=opus» — это тот же audio/ogg.
  const mimeType =
    input.mimeType.toLowerCase().split(";")[0]!.trim().slice(0, 100) ||
    "application/octet-stream";
  const storageKey = `${randomUUID()}${extensionOf(fileName, mimeType)}`;
  await mkdir(attachmentsDirectory(), { recursive: true });
  const path = attachmentPath(storageKey);
  await writeFile(path, input.bytes);
  try {
    return await prisma.taskAttachment.create({
      data: {
        taskId: input.taskId,
        fileName,
        mimeType,
        size: input.bytes.length,
        storageKey,
        createdById: input.createdById,
        telegramFileId: input.telegram?.fileId,
        telegramKind: input.telegram?.kind,
      },
    });
  } catch (cause) {
    // Записи нет — и файлу незачем лежать: иначе он ждал бы ночной уборки.
    await unlink(path).catch(() => {});
    throw cause;
  }
}

/**
 * Ночная уборка: файлы без записи. Запись исчезает вместе с задачей — по каскаду, когда
 * Корзина удаляет задачу насовсем, — а файл на диске каскад не видит. Свежие не трогаем:
 * между записью файла и строкой в базе проходит миг, и этот миг не должен стоить файла.
 */
export async function purgeOrphanAttachments(): Promise<number> {
  let files: string[];
  try {
    files = await readdir(attachmentsDirectory());
  } catch {
    return 0;
  }
  const known = new Set(
    (await prisma.taskAttachment.findMany({ select: { storageKey: true } })).map(
      (row) => row.storageKey,
    ),
  );
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const file of files) {
    if (known.has(file)) continue;
    const path = attachmentPath(file);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || info.mtimeMs > dayAgo) continue;
    await unlink(path).catch(() => {});
    removed += 1;
  }
  return removed;
}

/** Кто приложил или убрал файл — для пометки в сообщении бота о задаче. */
function who(request: FastifyRequest): string {
  return actorName(request.user!);
}

function edited(request: FastifyRequest, taskId: string, change: string): void {
  touchTask(taskId, request.log, { changes: [change], by: request.user!.id });
}

/** Задача, к которой человек может прикреплять и смотреть файлы: та же видимость, что в CRM. */
async function canSee(taskId: string, viewer: Viewer): Promise<boolean> {
  return (await prisma.task.count({ where: reachableTask(taskId, viewer) })) > 0;
}

const taskParams = z.object({ id: z.string().uuid() });
const fileParams = z.object({ id: z.string().uuid(), attachmentId: z.string().uuid() });

/** RFC 5987: кириллица в имени файла едет только так, иначе заголовок отвергнут. */
function disposition(kind: "inline" | "attachment", fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/**
 * Кусок файла по заголовку `Range`. Нужен плееру: перемотка просит середину записи, а Safari
 * без таких ответов звук не играет вовсе. Несколько кусков сразу браузеры для звука не
 * просят, и такой запрос, как и непонятный, получает файл целиком: стандарт это разрешает.
 */
export function rangeOf(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null | "unsatisfiable" {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!match || (!match[1] && !match[2])) return null;
  // «bytes=-500» — последние 500 байт.
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start > end || start >= size ? "unsatisfiable" : { start, end };
}

export async function attachmentRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/tasks/:id/attachments/:attachmentId",
    { preHandler: requireTeam },
    async (request, reply) => {
      const params = fileParams.safeParse(request.params);
      if (!params.success) return invalidInput(reply, params.error);
      const { id, attachmentId } = params.data;

      if (!(await canSee(id, request.user!))) {
        return reply.code(404).send({ error: "Задача не найдена" });
      }
      const row = await prisma.taskAttachment.findFirst({
        where: { id: attachmentId, taskId: id },
      });
      if (!row) return reply.code(404).send({ error: "Файл не найден" });

      const path = attachmentPath(row.storageKey);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) return reply.code(404).send({ error: "Файл не найден" });

      // Звук открывать безопасно: как код его не исполнит ни один браузер, а с `nosniff` он
      // и не примет за страницу файл, который назвали звуком.
      const inline = INLINE_TYPES.has(row.mimeType) || isAudio(row.mimeType);
      const range = rangeOf(request.headers.range, info.size);
      if (range === "unsatisfiable") {
        return reply.code(416).header("Content-Range", `bytes */${info.size}`).send();
      }
      if (range) {
        reply
          .code(206)
          .header("Content-Range", `bytes ${range.start}-${range.end}/${info.size}`);
      }
      reply
        .header("Content-Type", inline ? row.mimeType : "application/octet-stream")
        .header("Accept-Ranges", "bytes")
        .header("Content-Length", range ? range.end - range.start + 1 : info.size)
        .header(
          "Content-Disposition",
          disposition(inline ? "inline" : "attachment", row.fileName),
        )
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "private, max-age=3600");
      // Картинка, открытая во вкладке, ничего не исполнит и никуда не сходит. PDF без этого:
      // песочница выключает встроенный просмотрщик, и файл открывался бы пустым.
      if (row.mimeType.startsWith("image/")) {
        reply.header(
          "Content-Security-Policy",
          "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
        );
      }
      return reply.send(createReadStream(path, range ?? undefined));
    },
  );

  app.post(
    "/tasks/:id/attachments",
    { preHandler: requireTeam },
    async (request, reply) => {
      const params = taskParams.safeParse(request.params);
      if (!params.success) return invalidInput(reply, params.error);
      const { id } = params.data;

      if (!(await canSee(id, request.user!))) {
        return reply.code(404).send({ error: "Задача не найдена" });
      }
      const count = await prisma.taskAttachment.count({ where: { taskId: id } });
      if (count >= MAX_ATTACHMENTS) {
        return reply.code(409).send({ error: `У задачи уже ${MAX_ATTACHMENTS} файлов` });
      }

      const file = await request.file({ limits: { fileSize: env.MAX_UPLOAD_BYTES } });
      if (!file) return reply.code(400).send({ error: "Файл не приложен" });
      let bytes: Buffer;
      try {
        bytes = await file.toBuffer();
      } catch {
        return reply.code(413).send({
          error: `Файл больше ${Math.round(env.MAX_UPLOAD_BYTES / 1024 / 1024)} МБ`,
        });
      }

      const row = await saveAttachment({
        taskId: id,
        fileName: file.filename,
        mimeType: file.mimetype,
        bytes,
        createdById: request.user!.id,
      });
      await audit(request, {
        entity: "tasks",
        entityId: id,
        action: "attach",
        diff: { fileName: row.fileName, size: row.size },
      });
      // Сообщение о новой задаче ещё ждёт своих файлов — уйдёт сразу с ними.
      if (!fileArrived(id)) edited(request, id, filesAdded([row], who(request)));
      return reply.code(201).send({ attachment: toAttachmentDto(row) });
    },
  );

  app.delete(
    "/tasks/:id/attachments/:attachmentId",
    { preHandler: requireTeam },
    async (request, reply) => {
      const params = fileParams.safeParse(request.params);
      if (!params.success) return invalidInput(reply, params.error);
      const { id, attachmentId } = params.data;

      if (!(await canSee(id, request.user!))) {
        return reply.code(404).send({ error: "Задача не найдена" });
      }
      const [row] = await deleteAttachments(id, [attachmentId]);
      if (!row) return reply.code(404).send({ error: "Файл не найден" });
      await audit(request, {
        entity: "tasks",
        entityId: id,
        action: "detach",
        diff: { fileName: row.fileName },
      });
      edited(request, id, filesRemoved([row], who(request)));
      return reply.code(204).send();
    },
  );

  /**
   * Несколько файлов разом: выбранные или все. Список id присылает окно, а не «удали всё
   * у задачи»: файл, который кто-то прикрепил, пока окно было открыто, человек не видел, и
   * удалять его он не просил.
   */
  app.post(
    "/tasks/:id/attachments/delete",
    { preHandler: requireTeam },
    async (request, reply) => {
      const params = taskParams.safeParse(request.params);
      if (!params.success) return invalidInput(reply, params.error);
      const body = deleteBody.safeParse(request.body);
      if (!body.success) return invalidInput(reply, body.error);
      const { id } = params.data;

      if (!(await canSee(id, request.user!))) {
        return reply.code(404).send({ error: "Задача не найдена" });
      }
      const rows = await deleteAttachments(id, body.data.ids);
      if (rows.length > 0) {
        await audit(request, {
          entity: "tasks",
          entityId: id,
          action: "detach",
          diff: { fileNames: rows.map((row) => row.fileName) },
        });
        edited(request, id, filesRemoved(rows, who(request)));
      }
      return reply.send({ deleted: rows.map((row) => row.id) });
    },
  );
}

const deleteBody = z.object({
  ids: z.array(z.string().uuid()).min(1).max(MAX_ATTACHMENTS),
});

/**
 * Удалить файлы задачи: записи и сами файлы. Чужие id (другой задачи) молча пропускаются.
 * Возвращает то, что удалено, — для журнала и ответа. Общая для CRM и бота.
 */
export async function deleteAttachments(
  taskId: string,
  ids: string[],
): Promise<TaskAttachment[]> {
  const rows = await prisma.taskAttachment.findMany({
    where: { taskId, id: { in: ids } },
  });
  if (rows.length === 0) return [];
  await prisma.taskAttachment.deleteMany({
    where: { id: { in: rows.map((row) => row.id) } },
  });
  // Файл без записи потом подобрала бы и ночная уборка, но место лучше вернуть сразу.
  await Promise.all(
    rows.map((row) => unlink(attachmentPath(row.storageKey)).catch(() => {})),
  );
  return rows;
}
