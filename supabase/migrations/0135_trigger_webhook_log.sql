-- Каждый входящий вебхук хранится сырым в api_call_log (тело запроса и наш ответ). Теперь и вызовы
-- своего вебхука триггерной автоматизации (/api/v1/trigger). id записи журнала попадает в контекст
-- отправки (automation._webhook_id = api_call_log.webhook_id), по нему из сообщения открывается
-- вебхук, который его вызвал.
alter table public.api_call_log drop constraint if exists api_call_log_endpoint_check;
alter table public.api_call_log add constraint api_call_log_endpoint_check
  check (endpoint in ('send','attribute','contacts','products','campaigns','templates','subscribers','automations','trigger'));

-- id вебхука, который роут знает заранее (до записи журнала) и кладёт в контекст триггеров
alter table public.api_call_log add column if not exists webhook_id uuid;
create unique index if not exists uq_api_call_log_webhook on public.api_call_log (webhook_id) where webhook_id is not null;
