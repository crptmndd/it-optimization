-- Отметка «договор подписан». Только добавляет колонку: у старых договоров она пуста, то
-- есть «не подписан», пока человек не отметит.
-- AlterTable
ALTER TABLE "projects" ADD COLUMN "contract_signed_at" TIMESTAMP(3);
