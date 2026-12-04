-- Конструктор триггерных механик (lib/triggerEngine.ts): любой входящий вебхук — триггер, его тело —
-- контекст, условия сравнивают любое поле тела с тем, что уже хранится у нас.
--
-- Что хранится для сравнения:
--   · заказ — полное тело последнего вебхука заказа (order_attributions.raw) и история изменений
--     любых его полей (raw_history: [{at, changes:[{path, from, to}]}], последние 50 правок);
--   · товар — единый справочник product_feed_items (фид, заказы, вебхук товаров) и тело последнего
--     вебхука товара (raw);
--   · клиент и свой триггер — снимок тела последнего вебхука по ID записи (trigger_snapshots).

alter table public.order_attributions add column if not exists raw jsonb;
alter table public.order_attributions add column if not exists raw_history jsonb not null default '[]';

alter table public.product_feed_items add column if not exists raw jsonb;

create table if not exists public.trigger_snapshots (
  project_id uuid not null references public.projects(id) on delete cascade,
  scope      text not null,          -- 'client' или 'custom:<ключ автоматизации>'
  entity_id  text not null,          -- id клиента магазина / значение по «пути к ID записи»
  body       jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (project_id, scope, entity_id)
);
alter table public.trigger_snapshots enable row level security;
revoke all on public.trigger_snapshots from anon, authenticated;
