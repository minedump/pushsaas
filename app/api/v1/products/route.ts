import { NextResponse } from "next/server";
import { extractWebhookKey } from "@/lib/apikey";
import { createAdminClient } from "@/lib/supabase/admin";
import { logApiCall } from "@/lib/apiLog";
import { logWebhookReject } from "@/lib/webhookReject";
import { fireProductChanges, loadProductStates, type ProductState } from "@/lib/triggerEngine";

// POST /api/v1/products — вебхук магазина об изменении товаров (InSales: products/create,
// products/update). Тот же токен, что у вебхуков клиентов и заказов (Настройки).
//
// Товары могут приходить пачкой: тело — товар, массив товаров или { products: [...] }. Товар —
// объект InSales с id, title и variants[] (id, price, old_price, quantity, available, sku, title).
// Элемент без variants, но с product_id, считается одним вариантом.
//
// Вебхук обновляет кеш каталога (product_feed_items, тот же, что пополняют фид и заказы): цену,
// старую цену, остаток и наличие варианта. Затем сравнивает с тем, что было в каталоге до записи,
// и запускает триггерные автоматизации с источником «Товары» (lib/triggerEngine.ts): условия по цене,
// остатку, наличию и любому полю тела товара (raw). Тело товара по варианту сохраняется в каталоге
// (product_feed_items.raw). Варианта ещё нет в каталоге — заводим
// неполную запись (source = 'order', как у товаров из заказов): её перезапишет фид.
export const maxDuration = 60;

type Obj = Record<string, unknown>;

const num = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string => (v == null ? "" : String(v).trim());

type VariantIn = {
  external_id: string;
  group_id: string | null;
  name: string;
  sku: string | null;
  price: number | null;
  old_price: number | null;
  stock: number | null;
  available: boolean | null;
  has: { price: boolean; old_price: boolean; stock: boolean; available: boolean };
  // тело товара без списка вариантов + сам вариант
  raw: Obj;
};

function parse(body: unknown): VariantIn[] {
  const list: Obj[] = Array.isArray(body)
    ? (body as Obj[])
    : body && typeof body === "object" && Array.isArray((body as Obj).products)
      ? ((body as Obj).products as Obj[])
      : body && typeof body === "object" && (body as Obj).product && typeof (body as Obj).product === "object"
        ? [(body as Obj).product as Obj]
        : body && typeof body === "object"
          ? [body as Obj]
          : [];
  const out: VariantIn[] = [];
  const push = (v: Obj, groupId: string | null, productTitle: string, product: Obj) => {
    const id = str(v.id);
    if (!id) return;
    const variantTitle = str(v.title);
    const stockRaw = v.quantity ?? v.stock ?? v.stock_quantity;
    const stock = num(stockRaw);
    const availableRaw = v.available;
    out.push({
      external_id: id,
      group_id: groupId,
      name: [productTitle, variantTitle && variantTitle !== productTitle ? `(${variantTitle})` : ""].filter(Boolean).join(" ") || "Товар",
      sku: str(v.sku) || null,
      price: num(v.price),
      old_price: num(v.old_price),
      stock: stock == null ? null : Math.max(0, Math.round(stock)),
      available: typeof availableRaw === "boolean" ? availableRaw : null,
      has: { price: "price" in v, old_price: "old_price" in v, stock: stockRaw !== undefined, available: typeof availableRaw === "boolean" },
      raw: product === v ? v : { ...product, variant: v },
    });
  };
  for (const p of list) {
    if (!p || typeof p !== "object") continue;
    if (Array.isArray(p.variants)) {
      const groupId = str(p.id) || null;
      const { variants: _variants, ...product } = p;
      void _variants;
      for (const v of p.variants as Obj[]) if (v && typeof v === "object") push(v, groupId, str(p.title), product);
    } else if (p.product_id != null) {
      push(p, str(p.product_id) || null, str(p.title), p);
    }
  }
  return out;
}

export async function POST(req: Request) {
  const token = extractWebhookKey(req);
  if (!token) {
    await logWebhookReject("products", 401, "missing key", req);
    return NextResponse.json({ error: "missing key" }, { status: 401 });
  }
  const admin = createAdminClient();
  const { data: secretRow } = await admin.from("project_secrets").select("project_id").eq("attribution_token", token).maybeSingle();
  const projectId = secretRow?.project_id as string | undefined;
  if (!projectId) {
    await logWebhookReject("products", 401, "invalid key", req, { key: token });
    return NextResponse.json({ error: "invalid key" }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  // id записи журнала API с сырым телом этого вебхука — попадает в контекст отправок (_webhook_id)
  const webhookId = crypto.randomUUID();
  const variants = parse(body);
  const respond = async (status: number, responseBody: Obj) => {
    await logApiCall(admin, projectId, "products", status, body as Obj, responseBody, webhookId);
    return NextResponse.json(responseBody, { status });
  };
  if (!variants.length) return respond(400, { error: "no products with variants in body" });

  // повтор варианта в пачке — берём последнее значение
  const byId = new Map<string, VariantIn>();
  for (const v of variants) byId.set(v.external_id, v);
  const ids = [...byId.keys()];

  const before = await loadProductStates(admin, projectId, ids);
  const now = new Date().toISOString();
  const after: ProductState[] = [];
  let created = 0;
  let updated = 0;
  const toInsert: Obj[] = [];

  for (const v of byId.values()) {
    const prev = before.get(v.external_id);
    // наличие: явно присланное, иначе по остатку, иначе прежнее
    const stock = v.has.stock ? v.stock : prev?.stock ?? null;
    const available = v.has.available ? v.available : v.has.stock ? v.stock == null || v.stock > 0 : prev?.available ?? null;
    const price = v.has.price ? v.price : prev?.price ?? null;
    after.push({
      ...(prev || {}),
      external_id: v.external_id,
      group_id: v.group_id ?? prev?.group_id ?? null,
      name: prev?.name ?? v.name,
      sku: prev?.sku ?? v.sku,
      price,
      old_price: v.has.old_price ? v.old_price : prev?.old_price ?? null,
      stock,
      available,
    });
    if (!prev) {
      toInsert.push({
        project_id: projectId,
        external_id: v.external_id,
        group_id: v.group_id,
        name: v.name,
        sku: v.sku,
        price: v.price,
        old_price: v.old_price,
        stock: v.stock,
        available,
        source: "order",
        raw: v.raw,
        updated_at: now,
      });
      continue;
    }
    const patch: Obj = { updated_at: now, raw: v.raw };
    if (v.has.price) patch.price = v.price;
    if (v.has.old_price) patch.old_price = v.old_price;
    if (v.has.stock) patch.stock = v.stock;
    if (v.has.available || v.has.stock) patch.available = available;
    if (v.group_id && !prev.group_id) patch.group_id = v.group_id;
    const { error } = await admin.from("product_feed_items").update(patch).eq("project_id", projectId).eq("external_id", v.external_id);
    if (!error) updated++;
  }
  for (let i = 0; i < toInsert.length; i += 500) {
    const { error } = await admin.from("product_feed_items").upsert(toInsert.slice(i, i + 500), { onConflict: "project_id,external_id", ignoreDuplicates: true });
    if (!error) created += Math.min(500, toInsert.length - i);
  }

  // события по изменениям; сбой постановки в очередь не должен ронять приём товаров
  const raw = new Map([...byId.values()].map((v) => [v.external_id, v.raw]));
  const fired = await fireProductChanges(admin, projectId, before, after, raw, webhookId).catch(() => ({ queued: 0 }));
  return respond(200, { ok: true, variants: byId.size, created, updated, queued: fired.queued });
}
