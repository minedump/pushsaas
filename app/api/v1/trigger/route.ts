import { NextResponse } from "next/server";
import { authenticateApiKey, hasScope } from "@/lib/apikey";
import { createAdminClient } from "@/lib/supabase/admin";
import { enrichIdentityFields, upsertContact } from "@/lib/identity";
import { normalizePhone } from "@/lib/phone";
import { resolvePath } from "@/lib/jsonpath";
import { normalizeTriggerConfig, hasChangeOps, type TriggerConfig, type TriggerCondition } from "@/lib/triggerDefs";
import { evaluateConditions, extractIds, loadSnapshot, saveSnapshot, enqueueTriggerJob, usesContactBase, loadContactForConditions } from "@/lib/triggerEngine";
import { logApiCall } from "@/lib/apiLog";
import { CUSTOM_AUTOMATION_COLUMNS, sendViaTemplate, sendBroadcast, sendCascadeBroadcast, type CustomAutomation } from "@/lib/triggerSend";

// Universal trigger — one endpoint for API calls AND platform webhooks.
// Auth: Bearer / X-Api-Key / ?key= / Basic-in-URL.
// Контент — ТОЛЬКО через шаблон (канал+template_id или каскад+channel_templates,
// настраивается на самой автоматизации, раздел «Триггерные»); тело вебхука
// доступно в шаблоне как Liquid-контекст ({{ путь }}, вложенные — {{ client.phone }}).
//
// The paths (phone / status match / order id) are configured ON THE AUTOMATION
// (config.phone_path, config.status_field, config.status_value, config.order_id_path),
// so the webhook URL stays clean: ?key=…&automation=order_shipped
// Any of them can be overridden per-call via query params below.
//   automation=<key>          which automation (also body.key)
//   when=<path>=<value>       condition override (else config.status_field/value)
//   phone_path=<path>         recipient override (else config.phone_path); empty = broadcast
//   segment=<tag>             broadcast segment; also segment_path (config) / body.segmentTags
//   dedupe=<path>[,<path>]     idempotency override (else built from config)
// Каждый вызов хранится сырым в журнале API (endpoint trigger): тело запроса, ключ автоматизации
// и наш ответ. id записи — в контексте отправки (_webhook_id).
export async function POST(req: Request) {
  const webhookId = crypto.randomUUID();
  const seen: { projectId?: string; body?: Record<string, unknown>; key?: string } = {};
  const res = await handle(req, webhookId, seen);
  if (seen.projectId) {
    const out = (await res.clone().json().catch(() => ({}))) as Record<string, unknown>;
    await logApiCall(createAdminClient(), seen.projectId, "trigger", res.status, seen.body ?? {}, { ...out, automation: seen.key }, webhookId);
  }
  return res;
}

async function handle(req: Request, webhookId: string, seen: { projectId?: string; body?: Record<string, unknown>; key?: string }) {
  const apiKey = await authenticateApiKey(req);
  if (!apiKey) return NextResponse.json({ error: "invalid api key" }, { status: 401 });
  if (!hasScope(apiKey, "automations")) return NextResponse.json({ error: "api key missing scope: automations" }, { status: 403 });
  const { projectId } = apiKey;

  const url = new URL(req.url);
  const q = url.searchParams;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

  const automationKey = q.get("automation") || (body.key as string) || "";
  seen.projectId = projectId;
  seen.body = body;
  seen.key = automationKey;
  if (!automationKey) return NextResponse.json({ error: "automation key required" }, { status: 400 });

  const admin = createAdminClient();

  const { data: proj } = await admin.from("projects").select("is_active").eq("id", projectId).single();
  if (!proj?.is_active) return NextResponse.json({ error: "project blocked" }, { status: 402 });

  // automation carries both the message (channel/template или каскад) and
  // the webhook path settings (config)
  const { data: automationRow } = await admin
    .from("automations")
    .select(CUSTOM_AUTOMATION_COLUMNS)
    .eq("project_id", projectId)
    .eq("is_enabled", true)
    .eq("config->>key", automationKey)
    .maybeSingle();
  if (!automationRow || (!automationRow.template_id && !automationRow.cascade)) {
    return NextResponse.json({ error: "automation not found, disabled, or has no channel/template configured" }, { status: 404 });
  }
  const automation = automationRow as unknown as CustomAutomation & { config: TriggerConfig | null; delay_minutes: number | null };
  const cfg = (automation.config || {}) as TriggerConfig;
  const t = normalizeTriggerConfig(cfg);
  // Источник — вебхук магазина (заказы, клиенты, товары): автоматизацию запускает сам вебхук
  // магазина (lib/triggerEngine.ts), вызов по ключу ушёл бы мимо её условий и получателей.
  if (t.source !== "custom") {
    return NextResponse.json({ error: "automation is triggered by shop webhooks, not by this endpoint" }, { status: 409 });
  }

  // Условия конструктора (lib/triggerDefs.ts), все по И. Query `when=путь=значения` заменяет их
  // целиком (одно условие «одно из»). Условия-изменения сравнивают тело с телом прошлого вызова
  // по той же записи: её ID — значение по «пути к ID записи» (entity_path).
  const when = q.get("when");
  const conditions: TriggerCondition[] = when ? [{ path: when.slice(0, when.indexOf("=")), op: "in", value: when.slice(when.indexOf("=") + 1) }] : t.conditions;
  const entityId = t.entityPath ? String(resolvePath(body, t.entityPath) ?? "").trim() : "";
  const tracksChanges = hasChangeOps(conditions) || hasChangeOps(t.cancelConditions);
  const scope = `custom:${automationKey}`;
  const prev = tracksChanges && entityId ? await loadSnapshot(admin, projectId, scope, entityId) : null;
  let contactForBase: Record<string, unknown> | null = null;
  if (usesContactBase([...conditions, ...t.cancelConditions])) {
    const ph = t.phonePath ? normalizePhone(String(resolvePath(body, t.phonePath) ?? "")) : null;
    const em = t.emailPath ? String(resolvePath(body, t.emailPath) ?? "").trim().toLowerCase() : "";
    const ext = t.externalIdPath ? String(resolvePath(body, t.externalIdPath) ?? "") : "";
    let found: string | null = null;
    if (ph) found = (await admin.from("identities").select("id").eq("project_id", projectId).eq("phone", ph).maybeSingle()).data?.id ?? null;
    if (!found && em) found = (await admin.from("identities").select("id").eq("project_id", projectId).eq("email", em).maybeSingle()).data?.id ?? null;
    if (!found && ext) found = (await admin.from("identities").select("id").eq("project_id", projectId).eq("insales_client_id", ext).maybeSingle()).data?.id ?? null;
    if (found) contactForBase = await loadContactForConditions(admin, found);
  }
  const evaluated = evaluateConditions(conditions, body, prev, !prev, contactForBase);
  // прошлое обновляем и когда условия не выполнены — иначе следующее сравнение шло бы со старым телом
  if (tracksChanges && entityId) await saveSnapshot(admin, projectId, scope, entityId, body);

  // Отмена отложенных: по той же записи пришёл вызов, где выполнены условия отмены
  if (entityId && t.cancelConditions.length && evaluateConditions(t.cancelConditions, body, prev, !prev, contactForBase).ok) {
    await admin
      .from("automation_jobs")
      .update({ status: "canceled", updated_at: new Date().toISOString() })
      .eq("automation_id", automation.id)
      .eq("status", "pending")
      .eq("payload->>_entity", `custom:${entityId}`);
  }
  if (!evaluated.ok) return NextResponse.json({ ok: true, skipped: "conditions not matched" });

  // Товары из тела (один id или массив) — в письмо ({{ product }} / {{ products }} из каталога)
  // и для получателей «по списку товаров».
  const productIds = t.productPath ? extractIds(body, t.productPath) : [];
  const payload: Record<string, unknown> = { ...body, ...(evaluated.changes.length ? { changes: evaluated.changes } : {}), _webhook_id: webhookId };
  if (productIds.length) {
    payload.product_ids = productIds;
    payload.product_id = productIds[0];
  }
  // Задержка: контакту и спискам — через очередь (отправит крон run-automations); рассылка всем — сразу.
  const delayed = (automation.delay_minutes || 0) > 0;

  // idempotency: query override, else ID записи + значения полей из условий
  let dedupeVal = "";
  const dedupeSpec = q.get("dedupe");
  if (dedupeSpec) {
    dedupeVal = dedupeSpec.split(",").map((p) => String(resolvePath(body, p.trim()) ?? "")).join("|");
  } else if (entityId) {
    dedupeVal = [entityId, ...evaluated.matched].join("|");
  }
  if (dedupeVal) {
    let priorQuery = admin
      .from("automation_log")
      .select("id")
      .eq("project_id", projectId)
      .contains("detail", { key: automationKey, dedupe: dedupeVal });
    // у автоматизации с честными кодами ответа повтор запроса после неудачной
    // отправки (мы ответили 502) должен отправить сообщение заново
    if (cfg.create_contact) priorQuery = priorQuery.neq("status", "failed");
    const { data: prior } = await priorQuery.limit(1);
    if (prior?.length) return NextResponse.json({ ok: true, skipped: "already fired" });
  }
  const dedupeDays = tracksChanges ? 1 : 60;
  const entity = `custom:${entityId || dedupeVal || Date.now()}`;
  const jobKeys = dedupeVal ? [dedupeVal] : [];

  // По списку товаров — каждому, у кого товар из тела в избранном/корзине/своём списке. Пусто —
  // товар ни у кого не в списке: ничего не уходит.
  if (t.recipient === "product_lists") {
    if (!productIds.length) return NextResponse.json({ ok: true, skipped: "no product id at " + (t.productPath || "(path not set)") });
    let lq = admin.from("identity_product_lists").select("identity_id, product_id").eq("project_id", projectId).in("product_id", productIds.slice(0, 500));
    if (t.listType && t.listType !== "any") lq = lq.eq("list_type", t.listType);
    const { data: rows } = await lq;
    const byIdentity = new Map<string, string[]>();
    for (const r of (rows || []) as { identity_id: string; product_id: string }[]) {
      if (!byIdentity.has(r.identity_id)) byIdentity.set(r.identity_id, []);
      const l = byIdentity.get(r.identity_id)!;
      if (!l.includes(r.product_id)) l.push(r.product_id);
    }
    if (!byIdentity.size) return NextResponse.json({ ok: true, skipped: "product not in any list", total: 0 });

    let sent = 0;
    let failed = 0;
    let queued = 0;
    for (const [identityId, ids] of byIdentity) {
      const personal = { ...payload, product_ids: ids, product_id: ids[0] };
      if (delayed) {
        if (await enqueueTriggerJob(admin, projectId, automation, identityId, { ...personal, _trigger: "custom", _entity: entity }, jobKeys, dedupeDays)) queued++;
        continue;
      }
      const status = await sendViaTemplate(admin, projectId, automation, identityId, personal, { key: automationKey, list_fanout: true, product_id: ids[0] });
      if (status === "sent") sent++;
      else if (status === "failed") failed++;
    }
    if (!delayed) await admin.from("automation_log").insert({
      project_id: projectId,
      source: "webhook",
      automation_id: automation.id,
      title: automation.name,
      status: sent > 0 ? "sent" : "skipped",
      recipients: sent,
      detail: { key: automationKey, list_fanout: true, product_ids: productIds.slice(0, 20), candidates: byIdentity.size, ...(dedupeVal ? { dedupe: dedupeVal } : {}) },
    });
    return NextResponse.json({ ok: true, total: byIdentity.size, delivered: sent, failed, ...(delayed ? { queued } : {}) });
  }

  // recipient resolution, tried in order — first that resolves an existing
  // contact wins: телефон → email → внешний ID. Ищем существующую identity
  // (по умолчанию никого не создаём — контакт должен быть уже известен системе
  // через подписку/идентификацию; исключение — автоматизация с флагом
  // create_contact), затем добираем недостающие поля контакта из того же
  // тела вебхука (enrichIdentityFields — только пустые поля, существующие
  // никогда не перезаписываются).
  const phonePath = q.get("phone_path") ?? t.phonePath;
  const rawPhone = phonePath ? String(resolvePath(body, phonePath) ?? "") : "";
  const normalizedPhone = rawPhone ? normalizePhone(rawPhone) : null;
  const rawEmail = t.emailPath ? String(resolvePath(body, t.emailPath) ?? "") : "";
  const validEmail = rawEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail.trim().toLowerCase() : "";
  const externalId = t.externalIdPath ? String(resolvePath(body, t.externalIdPath) ?? "") : "";

  // Режим «создавать контакт»: коды ответа честные (внешняя система по ним
  // решает, повторять ли запрос), тексты ошибок короткие и без подробностей.
  const strict = t.createContact;
  const toContact = t.recipient === "contact";
  if (strict && rawPhone && !normalizedPhone) return NextResponse.json({ error: "recipient_invalid" }, { status: 422 });
  if (strict && !normalizedPhone && !validEmail) return NextResponse.json({ error: "recipient_missing" }, { status: 422 });

  if (normalizedPhone || validEmail || externalId) {
    let identityId: string | null = null;
    if (normalizedPhone) {
      const { data } = await admin.from("identities").select("id").eq("project_id", projectId).eq("phone", normalizedPhone).maybeSingle();
      identityId = data?.id || null;
    }
    if (!identityId && validEmail) {
      const { data } = await admin.from("identities").select("id").eq("project_id", projectId).eq("email", validEmail).maybeSingle();
      identityId = data?.id || null;
    }
    if (!identityId && externalId) {
      const { data } = await admin.from("identities").select("id").eq("project_id", projectId).eq("insales_client_id", externalId).maybeSingle();
      identityId = data?.id || null;
    }

    let contactCreated = false;
    if (strict) {
      // Каналы, которыми реально отправит эта автоматизация — согласие
      // выставляем только на них (SMS по телефону, email по почте).
      const channels = new Set<string>(automation.cascade ? Object.keys(automation.channel_templates || {}) : automation.channel ? [automation.channel] : []);
      const wantSms = !!normalizedPhone && channels.has("sms");
      const wantEmail = !!validEmail && channels.has("email");
      // Не транзакционное: согласие на рассылку по этим каналам получено и
      // хранится во внешней системе — фиксируем его у контакта. Явная отписка
      // в нашей системе (последнее событие канала «выключено») сильнее: такого
      // получателя не включаем обратно и сообщение не отправляем.
      const grant = !automation.is_transactional;
      let optedOut = false;

      if (identityId) {
        if (grant && (wantSms || wantEmail)) {
          const { data: cur } = await admin.from("identities").select("sms_marketing_active_at, email_marketing_active_at").eq("id", identityId).maybeSingle();
          const needSms = wantSms && !cur?.sms_marketing_active_at;
          const needEmail = wantEmail && !cur?.email_marketing_active_at;
          if (needSms || needEmail) {
            const { data: events } = await admin
              .from("identity_channel_events")
              .select("channel, active, created_at")
              .eq("identity_id", identityId)
              .order("created_at", { ascending: false })
              .limit(20);
            const lastActive = (ch: string) => (events || []).find((e) => e.channel === ch)?.active;
            if ((needSms && lastActive("sms") === false) || (needEmail && lastActive("email") === false)) {
              optedOut = true;
            } else {
              const r = await upsertContact(projectId, {
                phone: normalizedPhone || undefined,
                email: validEmail || undefined,
                ...(needSms ? { smsActive: true } : {}),
                ...(needEmail ? { emailActive: true } : {}),
                skipWelcome: true,
              });
              if (!r.ok) return NextResponse.json({ error: "internal_error" }, { status: 500 });
            }
          }
        }
      } else {
        const r = await upsertContact(projectId, {
          phone: normalizedPhone || undefined,
          email: validEmail || undefined,
          insalesClientId: externalId || undefined,
          ...(grant && wantSms ? { smsActive: true } : {}),
          ...(grant && wantEmail ? { emailActive: true } : {}),
          skipWelcome: true,
        });
        if (!r.ok) return NextResponse.json({ error: "internal_error" }, { status: 500 });
        identityId = r.id;
        contactCreated = r.created;
      }
      if (optedOut) return NextResponse.json({ error: "recipient_opted_out" }, { status: 422 });
    }

    if (identityId) {
      await enrichIdentityFields(identityId, {
        phone: normalizedPhone || undefined,
        email: validEmail || undefined,
        insales_client_id: externalId || undefined,
      });
      // sendViaTemplate -> sendWelcomeNow сам пишет строку в automation_log
      // (с резолвленным контекстом отправки) — тут только докидываем
      // key/dedupe для идемпотентности, отдельной строки не пишем: раньше
      // на один реальный send уходило 2 записи в лог, вторая без контекста.
      if (delayed) {
        // повтор того же вызова не ставит второе задание: дедуп по ключам задания
        const ok = await enqueueTriggerJob(admin, projectId, automation, identityId, { ...payload, _trigger: "custom", _entity: entity }, jobKeys, dedupeDays);
        return NextResponse.json({ ok: true, queued: ok ? 1 : 0, ...(contactCreated ? { contactCreated } : {}) }, { status: strict ? 202 : 200 });
      }
      const status = await sendViaTemplate(admin, projectId, automation, identityId, payload, { key: automationKey, ...(dedupeVal ? { dedupe: dedupeVal } : {}) });
      if (strict) {
        if (status === "failed") return NextResponse.json({ error: "delivery_failed" }, { status: 502 });
        // отложено окном отправки/интервалом или пропущено — принято, но не отправлено сейчас
        if (status === "skipped") return NextResponse.json({ ok: true, delivered: 0, deferred: true, ...(contactCreated ? { contactCreated } : {}) }, { status: 202 });
        return NextResponse.json({ ok: true, total: 1, delivered: 1, failed: 0, ...(contactCreated ? { contactCreated } : {}) });
      }
      return NextResponse.json({ ok: status !== "failed", total: 1, delivered: status === "sent" ? 1 : 0, failed: status === "failed" ? 1 : 0 });
    }
    // транзакционный режим (одному контакту) требует найденного контакта —
    // сегментный лишь опционально таргетируется, при непопадании просто
    // уходит в рассылку по сегменту ниже (не ошибка, штатный путь).
    if (toContact) return NextResponse.json({ ok: true, skipped: "no linked contact" });
  } else if (toContact) {
    return NextResponse.json({ ok: true, skipped: "no phone (transactional)" });
  }

  const segPath = q.get("segment_path") ?? t.segmentPath;
  const fromPath = segPath ? resolvePath(body, segPath) : undefined;
  const segmentTags = q.get("segment")
    ? [q.get("segment") as string]
    : Array.isArray(fromPath)
      ? (fromPath as unknown[]).map(String)
      : fromPath != null && fromPath !== ""
        ? [String(fromPath)]
        : Array.isArray(body.segmentTags)
          ? (body.segmentTags as string[])
          : undefined;

  // рассылка всем резолвит товары по ссылкам {id} в контексте (expandRefs), а не по product_ids
  const broadcastBody = productIds.length ? { ...payload, products: productIds.map((id) => ({ id })), product: { id: productIds[0] } } : payload;
  const result = automation.cascade
    ? await sendCascadeBroadcast(admin, projectId, automation, automationKey, broadcastBody, segmentTags)
    : await sendBroadcast(projectId, automation, broadcastBody, segmentTags);

  await admin.from("automation_log").insert({
    project_id: projectId,
    source: "webhook",
    automation_id: automation.id,
    title: automation.name,
    status: result.ok ? "sent" : "failed",
    recipients: result.total,
    detail: { key: automationKey, ...(dedupeVal ? { dedupe: dedupeVal } : {}) },
  });

  if (!result.ok) return NextResponse.json({ error: result.error }, { status: 402 });
  return NextResponse.json({ ok: true, delivered: result.delivered, failed: result.failed, total: result.total });
}
