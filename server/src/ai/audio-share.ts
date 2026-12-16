import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { env } from "../env.js";

/**
 * Голосовое для Replicate по ссылке, а не в теле запроса.
 *
 * В декабре 2026 отправка файла с VPS на Replicate стала застревать: запрос на сотни
 * килобайт уходил не до конца, их сервер через 15 секунд рвал соединение, и все три модели
 * расшифровки падали с «fetch failed». Теперь наружу уходит запрос на пару килобайт со
 * ссылкой, а файл Replicate забирает с нашего API сам.
 *
 * Ссылка — секрет: 32 случайных байта, живёт, пока идёт расшифровка, и не дольше
 * `TTL_MS`. Файл лежит только в памяти: ни на диск, ни в базу он не попадает.
 */

const TTL_MS = 6 * 60_000;

interface Shared {
  bytes: Buffer;
  mime: string;
}

const shared = new Map<string, Shared>();

/** Без `API_PUBLIC_URL` (локальный запуск) ссылки нет, и файл уходит в теле запроса. */
export function shareAudio(
  bytes: Buffer,
  mime: string,
): { url: string; release: () => void } | null {
  if (!env.API_PUBLIC_URL) return null;
  const key = randomBytes(32).toString("base64url");
  shared.set(key, { bytes, mime });
  const release = () => {
    clearTimeout(timer);
    shared.delete(key);
  };
  const timer = setTimeout(release, TTL_MS);
  timer.unref();
  return { url: `${env.API_PUBLIC_URL}/ai/audio/${key}`, release };
}

/** Без входа: у Replicate нет нашей куки, доступ даёт сам ключ в адресе. */
export async function audioShareRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { key: string } }>("/ai/audio/:key", async (request, reply) => {
    const file = shared.get(request.params.key);
    if (!file) return reply.code(404).send({ error: "Не найдено" });
    return reply
      .header("Cache-Control", "no-store")
      .header("X-Robots-Tag", "noindex")
      .type(file.mime)
      .send(file.bytes);
  });
}
