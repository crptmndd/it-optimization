import { join } from "node:path";
import { env } from "../../env.js";

/**
 * Где на диске лежат файлы задач. Отдельно от `attachments.ts`, потому что там маршруты, а
 * они после каждого файла перерисовывают сообщения бота, которым самим нужен этот путь:
 * вместе модули ссылались бы друг на друга по кругу.
 */
export function attachmentsDirectory(): string {
  return join(env.UPLOAD_DIR, "attachments");
}

export function attachmentPath(storageKey: string): string {
  return join(attachmentsDirectory(), storageKey);
}
