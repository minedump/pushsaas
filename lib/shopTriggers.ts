import type { createAdminClient } from "@/lib/supabase/admin";
import { DEFAULT_LOW_STOCK_THRESHOLD, type ShopTrigger } from "@/lib/shopTriggerDefs";

// Срабатывание триггерных автоматизаций по событиям магазина (см. lib/shopTriggerDefs.ts).
//
// Отправка не идёт прямо из вебхука: каждое событие ставит задание в общую очередь
// automation_jobs (fire_at = сейчас + задержка автоматизации), а отправляет его крон
// run-automations — так же, как событийные и приветственные. Поэтому вебхук отвечает быстро,
// пачка товаров не упирается во время запроса, а у триггера работает задержка и отмена
// («через 2 часа, если заказ так и не оплачен»).
//
// Дедуп: у каждого задания в payload лежит ключ (_dedupe / _dedupe_keys) — событие, сущность и
// значение, из-за которого оно возникло (новая цена, новый статус, дата для наличия). Тот же
// ключ у той же автоматизации и того же контакта второй раз не ставится: повторный вебхук с теми
// же данными, пачка товаров, пришедшая дважды, или цена, прыгающая туда-обратно до той же
// величины, не дают повторного письма. Наличие (закончился/появился/мало) дедупится по дню.

type Admin = ReturnType<typeof createAdminClient>;

type ShopAutomation = {
  id: string;
  delay_minutes: number | null;
  config: {
    system_trigger?: ShopTrigger;
    list_type?: string;
    stock_threshold?: number;
    status_values?: string[];
    field?: string;
    cancel_on?: ShopTrigger[];
  } | null;
};

async function loadShopAutomations(admin: Admin, projectId: string): Promise<ShopAutomation[]> {
  const { data } = await admin
    .from("automations")
    .select("id, delay_minutes, config")
    .eq("project_id", projectId)
    .eq("type", "custom")
    .eq("is_enabled", true)
    .not("config->>system_trigger", "is", null);
  return (data || []) as ShopAutomation[];
}

const fireAt = (a: ShopAutomation) => new Date(Date.now() + Math.max(0, a.delay_minutes || 0) * 60_000).toISOString();
const today = () => new Date().toISOString().slice(0, 10);

// Ключи дедупа, уже использованные этой автоматизацией для этого контакта (за 60 дней — дольше
// повтор того же значения уже не считается дублем).
async function usedDedupeKeys(admin: Admin, automationId: string, identityId: string): Promise<Set<string>> {
  const since = new Date(Date.now() - 60 * 86_400_000).toISOString();
  const { data } = await admin
    .from("automation_jobs")
    .select("payload, status")
    .eq("automation_id", automationId)
    .eq("identity_id", identityId)
    .neq("status", "canceled")
    .gte("created_at", since);
  const keys = new Set<string>();
  for (const row of data || []) {
    const p = (row.payload || {}) as { _dedupe?: string; _dedupe_keys?: string[] };
    if (p._dedupe) keys.add(p._dedupe);
    for (const k of p._dedupe_keys || []) keys.add(k);
  }
  return keys;
}

// Отмена отложенных заданий: событие X по сущности E снимает ещё не отправленные задания тех
// автоматизаций, у которых X указано в «Отменить, если произошло», и которые ждут по той же E.
async function cancelPending(admin: Admin, automations: ShopAutomation[], trigger: ShopTrigger, entity: string) {
  const ids = automations.filter((a) => (a.config?.cancel_on || []).includes(trigger)).map((a) => a.id);
  if (!ids.length) return;
  await admin
    .from("automation_jobs")
    .update({ status: "canceled", updated_at: new Date().toISOString() })
    .in("automation_id", ids)
    .eq("status", "pending")
    .eq("payload->>_entity", entity);
}

// ---------- заказы и клиенты: одно событие — один получатель ----------

export type ShopEvent = {
  trigger: ShopTrigger;
  identityId: string | null;
  // сущность для дедупа и отмены: order:<номер>, client:<id контакта>
  entity: string;
  // значение, из-за которого событие возникло (новый статус, новое значение поля); пусто — само событие
  value?: string;
  // для order.status_changed — новый статус, для client.field_changed — какое поле изменилось
  status?: string;
  field?: string;
  payload: Record<string, unknown>;
};

function matches(a: ShopAutomation, e: ShopEvent): boolean {
  const cfg = a.config || {};
  if (cfg.system_trigger !== e.trigger) return false;
  if (e.trigger === "order.status_changed" && cfg.status_values?.length) {
    const want = cfg.status_values.map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (want.length && !want.includes(String(e.status || "").trim().toLowerCase())) return false;
  }
  if (e.trigger === "client.field_changed" && cfg.field && cfg.field !== e.field) return false;
  return true;
}

export async function fireShopEvents(admin: Admin, projectId: string, events: ShopEvent[]): Promise<{ queued: number }> {
  if (!events.length) return { queued: 0 };
  const automations = await loadShopAutomations(admin, projectId);
  if (!automations.length) return { queued: 0 };
  let queued = 0;
  for (const e of events) {
    await cancelPending(admin, automations, e.trigger, e.entity);
    if (!e.identityId) continue;
    for (const a of automations.filter((x) => matches(x, e))) {
      const dedupe = [e.trigger, e.entity, e.field || "", e.value || ""].join("|");
      const used = await usedDedupeKeys(admin, a.id, e.identityId);
      if (used.has(dedupe)) continue;
      const { error } = await admin.from("automation_jobs").insert({
        project_id: projectId,
        automation_id: a.id,
        identity_id: e.identityId,
        fire_at: fireAt(a),
        payload: { ...e.payload, _trigger: e.trigger, _entity: e.entity, _dedupe: dedupe },
      });
      // уже ждёт задание этой автоматизации для этого контакта (уникальность pending) — второе не ставим
      if (!error) queued++;
    }
  }
  return { queued };
}

// ---------- товары: изменение по товару — письмо всем, у кого он в списке ----------

export type ProductState = {
  external_id: string;
  group_id: string | null;
  price: number | null;
  stock: number | null;
  available: boolean | null;
};

type Snapshot = { price: number | null; stock: number | null; inStock: boolean };
type Change = { id: string; before: Snapshot; after: Snapshot };

const inStock = (r: Pick<ProductState, "stock" | "available">) => r.available !== false && (r.stock == null || r.stock > 0);
const snap = (r: ProductState): Snapshot => ({ price: r.price == null ? null : Number(r.price), stock: r.stock == null ? null : Number(r.stock), inStock: inStock(r) });

// Товар целиком: в наличии, если в наличии хоть один вариант; цена — минимальная; остаток — сумма
// (неизвестен, если неизвестен хоть у одного варианта).
function aggregate(rows: ProductState[]): Snapshot {
  const prices = rows.map((r) => r.price).filter((p): p is number => p != null).map(Number);
  const stocks = rows.map((r) => r.stock);
  return {
    price: prices.length ? Math.min(...prices) : null,
    stock: stocks.some((s) => s == null) ? null : stocks.reduce<number>((s, v) => s + Number(v), 0),
    inStock: rows.some(inStock),
  };
}

function qualifies(trigger: ShopTrigger, c: Change, threshold: number): string | null {
  const { before: b, after: a } = c;
  if (trigger === "product.price_decreased") return b.price != null && a.price != null && a.price < b.price ? String(a.price) : null;
  if (trigger === "product.out_of_stock") return b.inStock && !a.inStock ? today() : null;
  if (trigger === "product.back_in_stock") return !b.inStock && a.inStock ? today() : null;
  if (trigger === "product.low_stock")
    return b.stock != null && a.stock != null && b.stock > threshold && a.stock <= threshold && a.stock > 0 ? today() : null;
  return null;
}

// before — состояния вариантов ДО записи (по external_id), after — те же варианты ПОСЛЕ. Новые
// варианты (без before) событий не дают: появление товара в каталоге — не «снова в наличии».
// Изменения считаются и по варианту (для списков, где лежит id варианта), и по товару целиком
// (для списков, где лежит id товара) — какой id в списке, такое событие и сработает.
export async function fireProductChanges(admin: Admin, projectId: string, before: Map<string, ProductState>, after: ProductState[]): Promise<{ queued: number }> {
  const changed = after.filter((r) => {
    const b = before.get(r.external_id);
    if (!b) return false;
    return Number(b.price ?? NaN) !== Number(r.price ?? NaN) || (b.stock ?? null) !== (r.stock ?? null) || inStock(b) !== inStock(r);
  });
  if (!changed.length) return { queued: 0 };
  const automations = (await loadShopAutomations(admin, projectId)).filter((a) => a.config?.system_trigger?.startsWith("product."));
  if (!automations.length) return { queued: 0 };

  const changes: Change[] = changed.map((r) => ({ id: r.external_id, before: snap(before.get(r.external_id)!), after: snap(r) }));

  // по товару целиком: все варианты затронутых товаров после записи, «до» — те же с прежними значениями
  const groups = [...new Set(changed.map((r) => r.group_id).filter((g): g is string => !!g))];
  for (let i = 0; i < groups.length; i += 200) {
    const chunk = groups.slice(i, i + 200);
    const { data } = await admin
      .from("product_feed_items")
      .select("external_id, group_id, price, stock, available")
      .eq("project_id", projectId)
      .in("group_id", chunk);
    const byGroup = new Map<string, ProductState[]>();
    for (const r of (data || []) as ProductState[]) {
      if (!r.group_id) continue;
      if (!byGroup.has(r.group_id)) byGroup.set(r.group_id, []);
      byGroup.get(r.group_id)!.push(r);
    }
    for (const [g, rows] of byGroup) {
      const prev = rows.map((r) => before.get(r.external_id) || r);
      changes.push({ id: g, before: aggregate(prev), after: aggregate(rows) });
    }
  }

  // кто держит эти товары в списках
  const ids = [...new Set(changes.map((c) => c.id))];
  const lists: { identity_id: string; product_id: string; list_type: string }[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const { data } = await admin
      .from("identity_product_lists")
      .select("identity_id, product_id, list_type")
      .eq("project_id", projectId)
      .in("product_id", ids.slice(i, i + 500));
    lists.push(...((data || []) as typeof lists));
  }
  if (!lists.length) return { queued: 0 };

  let queued = 0;
  for (const a of automations) {
    const trigger = a.config!.system_trigger!;
    const listType = a.config?.list_type || "any";
    const threshold = Number.isFinite(Number(a.config?.stock_threshold)) ? Number(a.config!.stock_threshold) : DEFAULT_LOW_STOCK_THRESHOLD;
    const hits = new Map<string, { key: string; productId: string; change: Change }[]>();
    for (const c of changes) {
      const value = qualifies(trigger, c, threshold);
      if (value == null) continue;
      for (const l of lists) {
        if (l.product_id !== c.id || (listType !== "any" && l.list_type !== listType)) continue;
        if (!hits.has(l.identity_id)) hits.set(l.identity_id, []);
        const list = hits.get(l.identity_id)!;
        const key = `${trigger}|${c.id}|${value}`;
        if (!list.some((h) => h.key === key)) list.push({ key, productId: c.id, change: c });
      }
    }
    for (const [identityId, items] of hits) {
      const used = await usedDedupeKeys(admin, a.id, identityId);
      const fresh = items.filter((h) => !used.has(h.key));
      if (!fresh.length) continue;
      const changeRows = fresh.map((h) => ({
        product_id: h.productId,
        price_before: h.change.before.price,
        price_after: h.change.after.price,
        stock_before: h.change.before.stock,
        stock_after: h.change.after.stock,
      }));
      // Уже ждёт задание этой автоматизации для этого контакта (например, в задержке) — дописываем
      // товары в него, а не ставим второе: одно письмо на все товары, изменившиеся за это время.
      const { data: pending } = await admin
        .from("automation_jobs")
        .select("id, payload")
        .eq("automation_id", a.id)
        .eq("identity_id", identityId)
        .eq("status", "pending")
        .limit(1)
        .maybeSingle();
      if (pending) {
        const p = (pending.payload || {}) as { product_ids?: string[]; changes?: unknown[]; _dedupe_keys?: string[] };
        const productIds = [...new Set([...(p.product_ids || []), ...fresh.map((h) => h.productId)])];
        await admin
          .from("automation_jobs")
          .update({
            payload: {
              ...p,
              product_ids: productIds,
              product_id: productIds[0],
              changes: [...(p.changes || []), ...changeRows],
              _dedupe_keys: [...(p._dedupe_keys || []), ...fresh.map((h) => h.key)],
            },
            updated_at: new Date().toISOString(),
          })
          .eq("id", pending.id)
          .eq("status", "pending");
        queued++;
        continue;
      }
      const productIds = [...new Set(fresh.map((h) => h.productId))];
      const { error } = await admin.from("automation_jobs").insert({
        project_id: projectId,
        automation_id: a.id,
        identity_id: identityId,
        fire_at: fireAt(a),
        payload: {
          product_ids: productIds,
          product_id: productIds[0],
          changes: changeRows,
          _trigger: trigger,
          _entity: "product",
          _dedupe_keys: fresh.map((h) => h.key),
        },
      });
      if (!error) queued++;
    }
  }
  return { queued };
}

// Текущие состояния вариантов по id — снимок «до» перед записью пачки или фида.
export async function loadProductStates(admin: Admin, projectId: string, externalIds: string[]): Promise<Map<string, ProductState>> {
  const map = new Map<string, ProductState>();
  for (let i = 0; i < externalIds.length; i += 500) {
    const { data } = await admin
      .from("product_feed_items")
      .select("external_id, group_id, price, stock, available")
      .eq("project_id", projectId)
      .in("external_id", externalIds.slice(i, i + 500));
    for (const r of (data || []) as ProductState[]) map.set(r.external_id, r);
  }
  return map;
}
