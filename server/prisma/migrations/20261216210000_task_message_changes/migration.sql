-- Пометки «что изменилось» над задачей, которая после правки приходит в чат заново.
ALTER TABLE "task_review_messages" ADD COLUMN "changes" TEXT;
