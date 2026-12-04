import type { createAdminClient } from "@/lib/supabase/admin";
import { resolvePath } from "@/lib/jsonpath";
import {
  normalizeTriggerConfig,
  opDef,
  hasChangeOps,
  type NormalizedTrigger,
  type TriggerCondition,
  type TriggerConfig,
  type TriggerSource,
} from "@/lib/triggerDefs";
import { CUSTOM_AUTOMATION_COLUMNS, sendBroadcast, sendCascadeBroadcast, type CustomAutomation } from "@/lib/triggerSend";

// Движок конструктора триггерных механик (модель — lib/triggerDefs.ts).
//
// Вебхук магазина (заказ, клиент, товары) передаёт сюда записи: тело (контекст), то же тело из
// прошлого раза (prev) и признак новой записи. Для каждой включённой автоматизации этого источника:
//   1. условия отмены — снимают ещё не отправленные (отложенные) задания по этой же записи;
//   2. условия — по любому пути тела, сравнение со значением или с прошлым значением;
//   3. получатели — контакт из вебхука, все, у кого товар в списке, или рассылка всем/сегменту;
//   4. товары для письма — id из тела (путь, можно массив) или сам изменившийся товар.
// Контакту и спискам — через очередь automation_jobs (задержка, отмена; отправляет крон
// run-automations), всем — рассылкой сразу.
//
// Дедуп: ключ — запись и значения полей из условий. Тот же ключ той же автоматизации тому же
// контакту второй раз не ставится: 60 дней для условий по состоянию («статус = Отправлен» придёт
// с каждой правкой заказа), сутки для условий-изменений (само изменение уже случается один раз,
// ключ страхует только от повтора того же вебхука и «цена туда-обратно» в течение дня).

type Admin = ReturnType<typeof createAdminClient>;
type Obj = Record<string, unknown>;

export type TriggerRecord = {
  entityId: string;
  ctx: Obj;
  // тело из прошлого раза; null — раньше не приходило или не сохранено
  prev: Obj | null;
  isNew: boolean;
  // вебхук этой записи уже приходил (для «seen_before»); по умолчанию — запись не новая. У клиента
  // запись может быть не новой (контакт завёл заказ), а вебхук клиента — первым.
  seenBefore?: boolean;
  // контакт, к которому вебхук уже привязан (заказ, клиент)
  identityId?: string | null;
  // контакт до этого вебхука (для условий с base "contact.…"); нет — загрузится текущий
  contact?: Obj | null;
};

export type EvalResult = { ok: boolean; matched: string[]; changes: { path: string; from: unknown; to: unknown; base?: string }[] };

export const usesContactBase = (conds: TriggerCondition[]) => conds.some((c) => c.base?.startsWith("contact."));

// Контакт в виде, удобном для путей base: системные поля и доп. поля (attributes) на верхнем уровне.
export async function loadContactForConditions(admin: Admin, identityId: string): Promise<Obj | null> {
  const { data } = await admin
    .from("identities")
    .select("id, phone, email, name, first_name, last_name, middle_name, insales_client_id, tags, attributes, email_marketing_active_at, sms_marketing_active_at")
    .eq("id", identityId)
    .maybeSingle();
  return data ? contactView(data as Obj) : null;
}

export function contactView(row: Obj): Obj {
  const attrs = (row.attributes || {}) as Obj;
  return { ...attrs, ...row, attributes: attrs };
}

// ---------- сравнение ----------

const norm = (s: string) => s.trim().toLowerCase();
const toList = (v: unknown): string[] => {
  if (v == null) return [];
  if (Array.isArray(v)) return v.flatMap(toList);
  if (typeof v === "object") return [JSON.stringify(v)];
  const s = String(v);
  return s === "" ? [] : [s];
};
const toNum = (v: unknown): number | null => {
  const first = Array.isArray(v) ? v[0] : v;
  if (first == null || first === "" || typeof first === "boolean") return null;
  const n = Number(String(first).replace(",", ".").replace(/\s/g, ""));
  return Number.isFinite(n) ? n : null;
};
const splitValues = (value: string | undefined) => String(value ?? "").split(",").map(norm).filter(Boolean);
const same = (a: unknown, b: unknown) => JSON.stringify(toList(a).map(norm)) === JSON.stringify(toList(b).map(norm));

function check(c: TriggerCondition, now: unknown, prev: unknown, isNew: boolean, seenBefore: boolean): boolean {
  const list = toList(now).map(norm);
  const prevList = toList(prev).map(norm);
  const values = splitValues(c.value);
  const target = toNum(c.value);
  const n = toNum(now);
  const p = toNum(prev);
  switch (c.op) {
    case "eq": return list.some((x) => x === norm(String(c.value ?? "")));
    case "neq": return !list.some((x) => x === norm(String(c.value ?? "")));
    case "in": return list.some((x) => values.includes(x));
    case "not_in": return !list.some((x) => values.includes(x));
    case "contains": return list.some((x) => x.includes(norm(String(c.value ?? ""))));
    case "gt": return n != null && target != null && n > target;
    case "gte": return n != null && target != null && n >= target;
    case "lt": return n != null && target != null && n < target;
    case "lte": return n != null && target != null && n <= target;
    case "exists": return list.length > 0;
    case "empty": return list.length === 0;
    case "changed": return !same(now, prev);
    case "increased": return n != null && p != null && n > p;
    case "decreased": return n != null && p != null && n < p;
    case "became": return list.some((x) => values.includes(x)) && !prevList.some((x) => values.includes(x));
    case "stopped_being": return prevList.some((x) => values.includes(x)) && !list.some((x) => values.includes(x));
    case "crossed_below": return n != null && p != null && target != null && p > target && n <= target;
    case "crossed_above": return n != null && p != null && target != null && p < target && n >= target;
    case "appeared": return prevList.length === 0 && list.length > 0;
    case "disappeared": return prevList.length > 0 && list.length === 0;
    case "added": return list.some((x) => !prevList.includes(x));
    case "is_new": return isNew;
    case "not_new": return !isNew;
    case "was_filled": return prevList.length > 0;
    case "was_empty": return prevList.length === 0;
    case "seen_before": return seenBefore;
    default: return false;
  }
}

const show = (v: unknown) => toList(v).join(",");

export function evaluateConditions(conditions: TriggerCondition[], ctx: unknown, prev: unknown, isNew: boolean, contact?: Obj | null, seenBefore = !isNew): EvalResult {
  const matched: string[] = [];
  const changes: EvalResult["changes"] = [];
  for (const c of conditions) {
    const def = opDef(c.op);
    const now = c.path ? resolvePath(ctx, c.path) : undefined;
    const before = c.base?.startsWith("contact.")
      ? contact
        ? resolvePath(contact, c.base.slice("contact.".length))
        : undefined
      : c.path && prev
        ? resolvePath(prev, c.path)
        : undefined;
    if (!check(c, now, before, isNew, seenBefore)) return { ok: false, matched, changes };
    if (c.path) {
      matched.push(`${c.path}=${show(now)}`);
      if (def?.change && !changes.some((x) => x.path === c.path && (x.base || "") === (c.base || ""))) changes.push({ path: c.path, from: before ?? null, to: now ?? null, ...(c.base ? { base: c.base } : {}) });
    }
  }
  return { ok: true, matched, changes };
}

// id из тела по пути: одно значение или массив (items[*].product_id)
export function extractIds(ctx: unknown, path: string): string[] {
  if (!path) return [];
  return [...new Set(toList(resolvePath(ctx, path)).map((s) => s.trim()).filter(Boolean))];
}

// ---------- снимки (свой вебхук, клиенты) ----------

export async function loadSnapshot(admin: Admin, projectId: string, scope: string, entityId: string): Promise<Obj | null> {
  const { data } = await admin.from("trigger_snapshots").select("body").eq("project_id", projectId).eq("scope", scope).eq("entity_id", entityId).maybeSingle();
  return ((data as { body?: Obj } | null)?.body as Obj) ?? null;
}

export async function saveSnapshot(admin: Admin, projectId: string, scope: string, entityId: string, body: Obj) {
  await admin.from("trigger_snapshots").upsert({ project_id: projectId, scope, entity_id: entityId, body, updated_at: new Date().toISOString() }, { onConflict: "project_id,scope,entity_id" });
}

// ---------- очередь ----------

type Automation = CustomAutomation & { config: TriggerConfig | null; delay_minutes: number | null };

async function usedDedupeKeys(admin: Admin, automationId: string, identityId: string, days: number): Promise<Set<string>> {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const { data } = await admin
    .from("automation_jobs")
    .select("payload")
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

// Задание контакту. Уже ждёт задание этой автоматизации для этого контакта (в задержке) — дописываем
// в него товары и ключи, а не ставим второе (одно ожидающее на контакт): одно письмо на всё, что
// произошло за время задержки.
export async function enqueueTriggerJob(
  admin: Admin,
  projectId: string,
  a: { id: string; delay_minutes: number | null },
  identityId: string,
  payload: Obj,
  keys: string[],
  dedupeDays: number
): Promise<boolean> {
  const used = await usedDedupeKeys(admin, a.id, identityId, dedupeDays);
  const fresh = keys.filter((k) => !used.has(k));
  if (keys.length && !fresh.length) return false;
  const productIds = Array.isArray(payload.product_ids) ? (payload.product_ids as string[]) : [];
  const { data: pending } = await admin
    .from("automation_jobs")
    .select("id, payload")
    .eq("automation_id", a.id)
    .eq("identity_id", identityId)
    .eq("status", "pending")
    .limit(1)
    .maybeSingle();
  if (pending) {
    const p = (pending.payload || {}) as Obj & { product_ids?: string[]; changes?: unknown[]; _dedupe_keys?: string[]; _webhook_id?: string; _webhook_ids?: string[] };
    const ids = [...new Set([...(p.product_ids || []), ...productIds])];
    // все вебхуки, из-за которых уйдёт это письмо (первый — _webhook_id)
    const webhookIds = [
      ...new Set([
        ...(p._webhook_ids || (p._webhook_id ? [p._webhook_id] : [])),
        ...((payload._webhook_ids as string[] | undefined) || (payload._webhook_id ? [String(payload._webhook_id)] : [])),
      ]),
    ];
    await admin
      .from("automation_jobs")
      .update({
        payload: {
          ...p,
          ...(ids.length ? { product_ids: ids, product_id: ids[0] } : {}),
          changes: [...(p.changes || []), ...((payload.changes as unknown[]) || [])],
          _dedupe_keys: [...(p._dedupe_keys || []), ...fresh],
          ...(webhookIds.length ? { _webhook_ids: webhookIds } : {}),
        },
        updated_at: new Date().toISOString(),
      })
      .eq("id", pending.id)
      .eq("status", "pending");
    return true;
  }
  const { error } = await admin.from("automation_jobs").insert({
    project_id: projectId,
    automation_id: a.id,
    identity_id: identityId,
    fire_at: new Date(Date.now() + Math.max(0, a.delay_minutes || 0) * 60_000).toISOString(),
    payload: { ...payload, _dedupe_keys: fresh },
  });
  return !error;
}

export async function cancelTriggerJobs(admin: Admin, automationId: string, entity: string) {
  await admin
    .from("automation_jobs")
    .update({ status: "canceled", updated_at: new Date().toISOString() })
    .eq("automation_id", automationId)
    .eq("status", "pending")
    .eq("payload->>_entity", entity);
}

async function holdersOf(admin: Admin, projectId: string, productIds: string[], listType: string): Promise<Map<string, string[]>> {
  const byIdentity = new Map<string, string[]>();
  for (let i = 0; i < productIds.length; i += 500) {
    let q = admin.from("identity_product_lists").select("identity_id, product_id").eq("project_id", projectId).in("product_id", productIds.slice(i, i + 500));
    if (listType && listType !== "any") q = q.eq("list_type", listType);
    const { data } = await q;
    for (const r of (data || []) as { identity_id: string; product_id: string }[]) {
      if (!byIdentity.has(r.identity_id)) byIdentity.set(r.identity_id, []);
      const l = byIdentity.get(r.identity_id)!;
      if (!l.includes(r.product_id)) l.push(r.product_id);
    }
  }
  return byIdentity;
}

// ---------- источники магазина ----------

export async function loadSourceAutomations(admin: Admin, projectId: string, source: TriggerSource): Promise<{ a: Automation; t: NormalizedTrigger }[]> {
  const { data } = await admin.from("automations").select(CUSTOM_AUTOMATION_COLUMNS).eq("project_id", projectId).eq("type", "custom").eq("is_enabled", true);
  return ((data || []) as unknown as Automation[])
    .map((a) => ({ a, t: normalizeTriggerConfig(a.config) }))
    .filter((x) => x.t.source === source);
}

export async function runSourceTriggers(admin: Admin, projectId: string, source: Exclude<TriggerSource, "custom">, records: TriggerRecord[]): Promise<{ queued: number; broadcasts: number }> {
  if (!records.length) return { queued: 0, broadcasts: 0 };
  const automations = await loadSourceAutomations(admin, projectId, source);
  let queued = 0;
  let broadcasts = 0;

  for (const { a, t } of automations) {
    const dedupeDays = hasChangeOps(t.conditions) ? 1 : 60;
    const key = a.config?.key || a.id;
    // контакт → что ему отправить (несколько записей одной пачки — одно задание)
    const hits = new Map<string, { payload: Obj; keys: string[]; productIds: string[]; changes: unknown[] }>();
    const toAll: { rec: TriggerRecord; dedupe: string; productIds: string[]; changes: unknown[] }[] = [];

    for (const rec of records) {
      const entity = `${source}:${rec.entityId}`;
      if (rec.contact === undefined && rec.identityId && usesContactBase([...t.conditions, ...t.cancelConditions])) {
        rec.contact = await loadContactForConditions(admin, rec.identityId);
      }
      if (t.cancelConditions.length && evaluateConditions(t.cancelConditions, rec.ctx, rec.prev, rec.isNew, rec.contact, rec.seenBefore ?? !rec.isNew).ok) {
        await cancelTriggerJobs(admin, a.id, entity);
      }
      const r = evaluateConditions(t.conditions, rec.ctx, rec.prev, rec.isNew, rec.contact, rec.seenBefore ?? !rec.isNew);
      if (!r.ok) continue;
      const dedupe = [rec.entityId, ...r.matched].join("|");
      const productIds = t.productPath ? extractIds(rec.ctx, t.productPath) : source === "products" ? [rec.entityId] : [];
      const changes = r.changes.map((c) => ({ ...c, entity: rec.entityId }));

      if (t.recipient === "all") {
        toAll.push({ rec, dedupe, productIds, changes });
        continue;
      }
      let recipients: Map<string, string[]>;
      if (t.recipient === "product_lists") {
        recipients = productIds.length ? await holdersOf(admin, projectId, productIds, t.listType) : new Map();
      } else {
        recipients = rec.identityId ? new Map([[rec.identityId, productIds]]) : new Map();
      }
      for (const [identityId, ids] of recipients) {
        const h = hits.get(identityId);
        if (!h) {
          hits.set(identityId, {
            payload: { ...rec.ctx, _trigger: source, _entity: entity, ...(rec.prev && source === "products" ? { previous: rec.prev } : {}) },
            keys: [dedupe],
            productIds: [...ids],
            changes: [...changes],
          });
        } else {
          h.keys.push(dedupe);
          const wid = rec.ctx._webhook_id as string | undefined;
          const list = (h.payload._webhook_ids as string[] | undefined) || (h.payload._webhook_id ? [String(h.payload._webhook_id)] : []);
          if (wid && !list.includes(wid)) h.payload._webhook_ids = [...list, wid];
          for (const id of ids) if (!h.productIds.includes(id)) h.productIds.push(id);
          h.changes.push(...changes);
        }
      }
    }

    for (const [identityId, h] of hits) {
      const payload: Obj = { ...h.payload, changes: h.changes };
      if (h.productIds.length) {
        payload.product_ids = h.productIds;
        payload.product_id = h.productIds[0];
      }
      if (await enqueueTriggerJob(admin, projectId, a, identityId, payload, h.keys, dedupeDays)) queued++;
    }

    if (toAll.length) {
      // рассылка всем: одна на вебхук (пачка товаров — одна рассылка со всеми товарами)
      const since = new Date(Date.now() - dedupeDays * 86_400_000).toISOString();
      const fresh: typeof toAll = [];
      for (const x of toAll.slice(0, 200)) {
        const { data: prior } = await admin
          .from("automation_log")
          .select("id")
          .eq("project_id", projectId)
          .eq("automation_id", a.id)
          .gte("created_at", since)
          .contains("detail", { dedupe_keys: [x.dedupe] })
          .limit(1);
        if (!prior?.length) fresh.push(x);
      }
      if (!fresh.length) continue;
      const productIds = [...new Set(fresh.flatMap((x) => x.productIds))].slice(0, 20);
      const body: Obj = { ...fresh[0].rec.ctx, changes: fresh.flatMap((x) => x.changes) };
      if (productIds.length) {
        body.product_ids = productIds;
        body.product_id = productIds[0];
        // рассылка всем резолвит товары по ссылкам {id} в контексте (expandRefs), а не по product_ids
        body.products = productIds.map((id) => ({ id }));
        body.product = { id: productIds[0] };
      }
      const segRaw = t.segmentPath ? resolvePath(fresh[0].rec.ctx, t.segmentPath) : undefined;
      const segmentTags = toList(segRaw).length ? toList(segRaw) : undefined;
      const result = a.cascade ? await sendCascadeBroadcast(admin, projectId, a, key, body, segmentTags) : await sendBroadcast(projectId, a, body, segmentTags);
      await admin.from("automation_log").insert({
        project_id: projectId,
        source: "webhook",
        automation_id: a.id,
        title: a.name,
        status: result.ok ? "sent" : "failed",
        recipients: result.total,
        detail: { key, trigger: source, dedupe_keys: fresh.map((x) => x.dedupe), ...(result.error ? { error: result.error } : {}) },
      });
      broadcasts++;
    }
  }
  return { queued, broadcasts };
}

// ---------- товары ----------

// Состояние варианта в каталоге — то, что видят условия по товарам (и «прошлое» для сравнения).
export type ProductState = {
  external_id: string;
  group_id: string | null;
  name?: string | null;
  sku?: string | null;
  price: number | null;
  old_price?: number | null;
  stock: number | null;
  available: boolean | null;
  url?: string | null;
  image_url?: string | null;
};

const PRODUCT_COLS = "external_id, group_id, name, sku, price, old_price, stock, available, url, image_url";
const inStock = (r: Pick<ProductState, "stock" | "available">) => r.available !== false && (r.stock == null || Number(r.stock) > 0);
const numOrNull = (v: unknown) => (v == null || v === "" ? null : Number(v));

function variantCtx(r: ProductState): Obj {
  return {
    level: "variant",
    id: r.external_id,
    product_id: r.group_id,
    name: r.name ?? null,
    sku: r.sku ?? null,
    price: numOrNull(r.price),
    old_price: numOrNull(r.old_price),
    stock: numOrNull(r.stock),
    available: r.available,
    in_stock: inStock(r),
    url: r.url ?? null,
    image_url: r.image_url ?? null,
  };
}

// Товар целиком: в наличии, если в наличии хоть один вариант; цена — минимальная; остаток — сумма
// (неизвестен, если неизвестен хоть у одного варианта).
function groupCtx(groupId: string, rows: ProductState[]): Obj {
  const prices = rows.map((r) => numOrNull(r.price)).filter((p): p is number => p != null);
  const stocks = rows.map((r) => numOrNull(r.stock));
  const first = rows[0];
  return {
    level: "product",
    id: groupId,
    product_id: groupId,
    name: first?.name ? String(first.name).replace(/\s*\([^)]*\)$/, "") : null,
    price: prices.length ? Math.min(...prices) : null,
    stock: stocks.some((s) => s == null) ? null : stocks.reduce<number>((s, v) => s + (v || 0), 0),
    available: rows.some((r) => r.available !== false),
    in_stock: rows.some(inStock),
    variants: rows.length,
    url: first?.url ?? null,
    image_url: first?.image_url ?? null,
  };
}

const PRODUCT_FIELDS = ["price", "old_price", "stock", "available", "name", "sku"] as const;
const differs = (b: ProductState, r: ProductState) => PRODUCT_FIELDS.some((f) => String(b[f] ?? "") !== String(r[f] ?? "")) || inStock(b) !== inStock(r);

// before — варианты ДО записи (по external_id), after — те же варианты ПОСЛЕ, raw — тело вебхука
// по варианту (если товар пришёл вебхуком). Записи для условий — изменившиеся и новые варианты и их
// товары целиком: в списках клиентов может лежать и id варианта, и id товара.
export async function fireProductChanges(
  admin: Admin,
  projectId: string,
  before: Map<string, ProductState>,
  after: ProductState[],
  raw?: Map<string, Obj>,
  // id вебхука товаров в журнале API; нет — изменение из загрузки фида
  webhookId?: string
): Promise<{ queued: number }> {
  const origin: Obj = webhookId ? { _webhook_id: webhookId } : { _source: "feed" };
  const touched = after.filter((r) => {
    const b = before.get(r.external_id);
    return !b || differs(b, r);
  });
  if (!touched.length) return { queued: 0 };
  if (!(await loadSourceAutomations(admin, projectId, "products")).length) return { queued: 0 };

  const records: TriggerRecord[] = touched.map((r) => {
    const b = before.get(r.external_id);
    return {
      entityId: r.external_id,
      ctx: { ...variantCtx(r), ...(raw?.get(r.external_id) ? { raw: raw.get(r.external_id) } : {}), ...origin },
      prev: b ? variantCtx(b) : null,
      isNew: !b,
    };
  });

  const groups = [...new Set(touched.map((r) => r.group_id).filter((g): g is string => !!g))];
  for (let i = 0; i < groups.length; i += 200) {
    const { data } = await admin.from("product_feed_items").select(PRODUCT_COLS).eq("project_id", projectId).in("group_id", groups.slice(i, i + 200));
    const byGroup = new Map<string, ProductState[]>();
    for (const r of (data || []) as ProductState[]) {
      if (!r.group_id) continue;
      if (!byGroup.has(r.group_id)) byGroup.set(r.group_id, []);
      byGroup.get(r.group_id)!.push(r);
    }
    for (const [g, rows] of byGroup) {
      const prevRows = rows.filter((r) => before.has(r.external_id) || !touched.some((t) => t.external_id === r.external_id)).map((r) => before.get(r.external_id) || r);
      records.push({ entityId: g, ctx: { ...groupCtx(g, rows), ...origin }, prev: prevRows.length ? groupCtx(g, prevRows) : null, isNew: !prevRows.length });
    }
  }
  const res = await runSourceTriggers(admin, projectId, "products", records);
  return { queued: res.queued + res.broadcasts };
}

// Текущие состояния вариантов по id — снимок «до» перед записью пачки или фида.
export async function loadProductStates(admin: Admin, projectId: string, externalIds: string[]): Promise<Map<string, ProductState>> {
  const map = new Map<string, ProductState>();
  for (let i = 0; i < externalIds.length; i += 500) {
    const { data } = await admin.from("product_feed_items").select(PRODUCT_COLS).eq("project_id", projectId).in("external_id", externalIds.slice(i, i + 500));
    for (const r of (data || []) as ProductState[]) map.set(r.external_id, r);
  }
  return map;
}

// ---------- история изменений тела (заказы) ----------

// Плоский список «путь → значение» по листьям тела; массивы позиций — по id элемента, если он есть.
function flatten(v: unknown, prefix: string, out: Map<string, string>) {
  if (v == null || typeof v !== "object") {
    if (prefix) out.set(prefix, v == null ? "" : String(v));
    return;
  }
  if (Array.isArray(v)) {
    v.forEach((el, i) => {
      const id = el && typeof el === "object" && (el as Obj).id != null ? `id=${(el as Obj).id}` : String(i);
      flatten(el, `${prefix}[${id}]`, out);
    });
    return;
  }
  for (const [k, val] of Object.entries(v as Obj)) flatten(val, prefix ? `${prefix}.${k}` : k, out);
}

// Служебные поля, которые меняются с каждым вебхуком и шумят в истории.
const NOISE = /(^|\.)(updated_at|cookies|.*_token|.*_hash)(\.|\[|$)/;

export function diffBodies(prev: Obj | null, next: Obj): { path: string; from: string | null; to: string | null }[] {
  if (!prev) return [];
  const a = new Map<string, string>();
  const b = new Map<string, string>();
  flatten(prev, "", a);
  flatten(next, "", b);
  const out: { path: string; from: string | null; to: string | null }[] = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    if (NOISE.test(k)) continue;
    const x = a.get(k) ?? null;
    const y = b.get(k) ?? null;
    if ((x ?? "") !== (y ?? "")) out.push({ path: k, from: x, to: y });
  }
  return out.slice(0, 100);
}
