import { createAdminClient } from "@/lib/supabase/admin";
import { createAndDispatch, createAndDispatchChannel, sendWelcomeNow, resolveCascadeChannel } from "@/lib/sender";

// Отправка триггерной автоматизации: одному контакту (sendViaTemplate) и рассылкой всем или
// сегменту (sendBroadcast без каскада, sendCascadeBroadcast с каскадом). Общие для своего вебхука
// (/api/v1/trigger) и источников магазина (lib/triggerEngine.ts).

export type CustomAutomation = {
  id: string;
  name: string | null;
  channel: "push" | "sms" | "email" | null;
  template_id: string | null;
  cascade: boolean | null;
  channel_templates: Record<string, string> | null;
  provider: string | null;
  platforms: string[] | null;
  spacing_enabled: boolean | null;
  spacing_minutes: number | null;
  send_window_enabled: boolean | null;
  send_days: number[] | null;
  send_time_from: string | null;
  send_time_to: string | null;
  send_window_subscriber_tz: boolean | null;
  is_transactional: boolean | null;
};

export const CUSTOM_AUTOMATION_COLUMNS =
  "id, name, config, delay_minutes, channel, template_id, cascade, channel_templates, provider, platforms, spacing_enabled, spacing_minutes, send_window_enabled, send_days, send_time_from, send_time_to, send_window_subscriber_tz, is_transactional";

// Личная (одному контакту) отправка триггерной автоматизации — через ту же
// sendWelcomeNow-точку, что и welcome/событийные: каскадный выбор канала по
// приоритету (если включён), окно отправки/защита от наложения, товары из
// фида через {{ product }}/{{ products }} (payload уже содержит нужный
// product_id — из тела вебхука как есть либо явно подставленный для fan-out
// по списку избранного/корзины, см. ниже). identityId обязателен для sms/
// email — резолвим устройство под push, если канал в итоге push.
export async function sendViaTemplate(
  admin: ReturnType<typeof createAdminClient>,
  projectId: string,
  automation: CustomAutomation,
  identityId: string,
  payload: Record<string, unknown>,
  extraLogDetail: Record<string, unknown> = {}
): Promise<"sent" | "failed" | "skipped"> {
  let channel = automation.channel;
  let templateId = automation.template_id;
  if (automation.cascade) {
    const resolved = await resolveCascadeChannel(admin, projectId, identityId, automation.channel_templates || {});
    if (!resolved) return "skipped";
    channel = resolved.channel;
    templateId = resolved.templateId;
  }
  if (!channel || !templateId) return "skipped";

  let recipient: { subscriberId?: string; identityId?: string } = { identityId };
  if (channel === "push") {
    const { data: link } = await admin.from("identity_devices").select("subscriber_id").eq("identity_id", identityId).limit(1).maybeSingle();
    if (!link?.subscriber_id) return "skipped";
    recipient = { subscriberId: link.subscriber_id };
  }

  const { data: project } = await admin.from("projects").select("welcome_channel_provider, timezone").eq("id", projectId).maybeSingle();
  const providerHint = channel !== "push" ? automation.provider || (project?.welcome_channel_provider as Record<string, string> | null)?.[channel] || null : null;

  return sendWelcomeNow(
    admin,
    projectId,
    automation.id,
    channel,
    templateId,
    recipient,
    providerHint,
    automation.name,
    automation.spacing_enabled ? automation.spacing_minutes : null,
    {
      enabled: !!automation.send_window_enabled,
      days: automation.send_days,
      timeFrom: automation.send_time_from,
      timeTo: automation.send_time_to,
      useSubscriberTz: !!automation.send_window_subscriber_tz,
    },
    project?.timezone || "Europe/Moscow",
    "webhook",
    payload,
    automation.platforms,
    automation.is_transactional ? "transactional" : "marketing",
    extraLogDetail
  );
}

// Рассылка сегменту/всем, БЕЗ каскада — единственный режим, что не резолвит
// одну identity под конкретный канал, поэтому идёт не через sendWelcomeNow, а
// через ту же кампанию-точку, что и обычные рассылки (createAndDispatch/
// createAndDispatchChannel), с телом вебхука как template_data — Liquid в
// шаблоне видит его как {{ путь }} по каждому получателю в момент реальной
// отправки. Один фиксированный канал+шаблон на всю рассылку (см.
// sendCascadeBroadcast ниже — для каскада нужен другой путь, per-identity).
export async function sendBroadcast(
  projectId: string,
  automation: CustomAutomation,
  body: Record<string, unknown>,
  segmentTags: string[] | undefined
): Promise<{ ok: boolean; total: number; delivered: number; failed: number; error?: string }> {
  if (!automation.channel || !automation.template_id) {
    return { ok: false, total: 0, delivered: 0, failed: 0, error: "broadcast requires a fixed channel + template" };
  }
  const msgType = automation.is_transactional ? "transactional" : "marketing";
  // Окно отправки/защита от наложения — те же поля, что настраивает форма
  // триггерной автоматизации (см. AutomationsManager.tsx), и что уже
  // применяется для одиночного получателя/каскада через sendWelcomeNow
  // (см. sendViaTemplate выше) — сегментный broadcast их раньше молча терял.
  const sendWindow = automation.send_window_enabled
    ? {
        enabled: true,
        days: automation.send_days,
        timeFrom: automation.send_time_from,
        timeTo: automation.send_time_to,
        subscriberTz: !!automation.send_window_subscriber_tz,
      }
    : undefined;
  const spacing = automation.spacing_enabled ? { enabled: true, minutes: automation.spacing_minutes } : undefined;
  if (automation.channel === "push") {
    return createAndDispatch(projectId, {
      templateId: automation.template_id,
      segmentTags,
      platforms: automation.platforms || undefined,
      type: msgType,
      data: body,
      sendWindow,
      spacing,
    });
  }
  return createAndDispatchChannel(
    projectId,
    automation.channel,
    { title: automation.name || "", templateId: automation.template_id, segmentTags, providerHint: automation.provider, type: msgType, data: body, sendWindow, spacing },
    undefined
  );
}

// Рассылка сегменту/всем, С каскадом — в отличие от sendBroadcast (один
// канал на всю рассылку), тут у каждого получателя СВОЙ активный канал по
// приоритету (см. resolveCascadeChannel) — единой campaign-строки на всех не
// получится, поэтому идёт per-identity через sendViaTemplate, тем же путём,
// что и «По списку товара» (list_fanout) ниже. Сегмент — по identities.tags,
// пусто — все identity проекта.
export async function sendCascadeBroadcast(
  admin: ReturnType<typeof createAdminClient>,
  projectId: string,
  automation: CustomAutomation,
  automationKey: string,
  body: Record<string, unknown>,
  segmentTags: string[] | undefined
): Promise<{ ok: boolean; total: number; delivered: number; failed: number; error?: string }> {
  if (!Object.keys(automation.channel_templates || {}).length) {
    return { ok: false, total: 0, delivered: 0, failed: 0, error: "cascade broadcast requires channel_templates configured" };
  }
  let query = admin.from("identities").select("id").eq("project_id", projectId);
  if (segmentTags?.length) query = query.overlaps("tags", segmentTags);
  const { data: identities } = await query;
  const ids = (identities || []).map((i) => i.id);

  let sent = 0;
  let failed = 0;
  for (const identityId of ids) {
    const status = await sendViaTemplate(admin, projectId, automation, identityId, body, { key: automationKey });
    if (status === "sent") sent++;
    else if (status === "failed") failed++;
  }
  return { ok: true, total: ids.length, delivered: sent, failed };
}

