-- Всё в одном сообщении: файл задачи помнит свой номер на серверах телеграма, чтобы правка
-- сообщения не загружала его заново. Пусто у прежних файлов: бот загрузит и запомнит.
ALTER TABLE "task_attachments" ADD COLUMN "telegram_file_id" TEXT,
ADD COLUMN "telegram_kind" TEXT;

-- Теперь здесь все сообщения бота о задаче, а не только «на проверку». Имя таблицы прежнее,
-- и новые колонки старому коду не мешают: API откатывается без правок в базе.
ALTER TABLE "task_review_messages" ADD COLUMN "view" TEXT NOT NULL DEFAULT 'n',
ADD COLUMN "intro" TEXT,
ADD COLUMN "intro_status" TEXT,
ADD COLUMN "footer" TEXT,
ADD COLUMN "shown_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
