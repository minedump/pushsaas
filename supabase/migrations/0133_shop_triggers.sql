-- Триггерные автоматизации по событиям магазина (lib/shopTriggers.ts): изменения товаров, заказов
-- и клиентов ставят задания в automation_jobs. Новых таблиц нет — тип автоматизации прежний
-- ('custom'), событие лежит в config.system_trigger.

-- журнал вызовов: новый вебхук товаров /api/v1/products
alter table public.api_call_log drop constraint if exists api_call_log_endpoint_check;
alter table public.api_call_log add constraint api_call_log_endpoint_check
  check (endpoint in ('send','attribute','contacts','products','campaigns','templates','subscribers','automations'));

-- дедуп: какие ключи эта автоматизация уже ставила этому контакту
create index if not exists idx_jobs_automation_identity on public.automation_jobs (automation_id, identity_id, created_at desc)
  where identity_id is not null;

-- отмена отложенных заданий по сущности (order:<номер>, client:<id>)
create index if not exists idx_jobs_pending_entity on public.automation_jobs ((payload ->> '_entity'))
  where status = 'pending';
