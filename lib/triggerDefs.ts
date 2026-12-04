// Конструктор триггерных механик: модель настройки. Без серверных импортов — файл читают и
// движок (lib/triggerEngine.ts), и форма в админке.
//
// Любой входящий вебхук — триггер. Источник выбирается у автоматизации:
//   custom   — свой вебхук по ключу (/api/v1/trigger?automation=<ключ>), тело — что пришлёт система;
//   orders   — вебхук заказов магазина (/api/v1/attribute), тело — заказ;
//   clients  — вебхук клиентов магазина (/api/v1/client), тело — клиент;
//   products — товары: вебхук товаров (/api/v1/products), загрузка фида по расписанию.
// Тело вебхука — контекст: в условиях, путях получателя и товаров, в шаблоне письма ({{ путь }}).
//
// Условия (все по И) сравнивают поле тела (путь) со значением или с тем, что сейчас хранится в системе
// (условия-изменения, ↻). «Хранится в системе» — по умолчанию та же запись у нас до этого вебхука:
//   · заказ — сохранённый заказ (тело последнего вебхука, статусы);
//   · товар — каталог (его обновляют фид, заказы и вебхук товаров);
//   · клиент — карточка контакта (имя, телефон, email, бонусы, доп. поля, согласие на email; поля,
//     которых в карточке нет, — из прошлого вебхука клиента);
//   · свой вебхук — тело прошлого вызова по той же записи («путь к ID записи»).
// Вместо этого можно сравнить с полем контакта (base: "contact.<поле>"), например бонусы из вебхука
// программы лояльности с бонусами в карточке.
// Изменение — условие отправить: «статус стал Отправлен», «цена снизилась», «остаток опустился до 3».

export type TriggerSource = "custom" | "orders" | "clients" | "products";
export type TriggerRecipient = "contact" | "product_lists" | "all";

export type ConditionOp =
  // состояние: только по текущему телу
  | "eq" | "neq" | "in" | "not_in" | "contains" | "gt" | "gte" | "lt" | "lte" | "exists" | "empty"
  // изменение: текущее тело против сохранённого
  | "changed" | "increased" | "decreased" | "became" | "stopped_being" | "crossed_below" | "crossed_above"
  | "appeared" | "disappeared" | "added" | "is_new" | "not_new"
  // защита от первого сравнения: значение в системе было заполнено / вебхук этой записи уже приходил
  | "was_filled" | "was_empty" | "seen_before";

// base — с чем сравнивать для условий-изменений: пусто — то же поле записи в системе,
// "contact.<поле>" — поле контакта (contact.bonus_points, contact.email, contact.first_name…)
export type TriggerCondition = { path: string; op: ConditionOp; value?: string; base?: string };

export type TriggerConfig = {
  key?: string;
  source?: TriggerSource;
  conditions?: TriggerCondition[];
  // свой вебхук: путь к ID записи — по нему хранится прошлое тело для условий-изменений
  entity_path?: string;
  recipient?: TriggerRecipient;
  // контакт из тела (свой вебхук): пути по порядку — телефон, email, внешний ID
  phone_path?: string;
  email_path?: string;
  external_id_path?: string;
  create_contact?: boolean;
  // «по списку товаров»: какой список (any — любой)
  list_type?: string;
  // товары из тела: путь к id товара или массиву id (items[*].product_id) — для письма и для списков
  product_path?: string;
  // «всем»: путь к сегменту (тег) в теле, пусто — всем
  segment_path?: string;
  // отменить отложенную отправку, если по той же записи пришёл вебхук, где выполнено всё это
  cancel_conditions?: TriggerCondition[];
  // ---- прежние поля (до конструктора), читаются normalizeTriggerConfig ----
  transactional?: boolean;
  status_field?: string;
  status_value?: string;
  status_checks?: { field: string; op?: string; value: string }[];
  order_id_path?: string;
  list_fanout?: boolean;
  product_id_path?: string;
  track_field_path?: string;
  track_mode?: "changed" | "increased" | "decreased";
  system_trigger?: string;
  stock_threshold?: number;
  status_values?: string[];
  field?: string;
  cancel_on?: string[];
};

export type NormalizedTrigger = {
  source: TriggerSource;
  conditions: TriggerCondition[];
  entityPath: string;
  recipient: TriggerRecipient;
  listType: string;
  productPath: string;
  segmentPath: string;
  phonePath: string;
  emailPath: string;
  externalIdPath: string;
  createContact: boolean;
  cancelConditions: TriggerCondition[];
};

export const TRIGGER_SOURCES: { value: TriggerSource; label: string; hint: string }[] = [
  { value: "custom", label: "Свой вебхук (по ключу)", hint: "Любая система вызывает ссылку с ключом автоматизации, тело запроса — контекст." },
  { value: "orders", label: "Вебхук заказов магазина", hint: "Каждый приход заказа (создание и любая правка). Тело — заказ целиком, прошлое — заказ из прошлого вебхука." },
  { value: "clients", label: "Вебхук клиентов магазина", hint: "Регистрация и правка клиента. Тело — клиент, прошлое — клиент из прошлого вебхука." },
  { value: "products", label: "Товары: вебхук и фид", hint: "Каждый изменившийся товар из вебхука товаров и из загрузки фида. Поля: price, old_price, stock, in_stock, available, name, sku, level (variant — вариант, product — товар целиком)." },
];

export const CONDITION_OPS: { value: ConditionOp; label: string; needsValue: boolean; change: boolean; noPath?: boolean }[] = [
  { value: "eq", label: "равно", needsValue: true, change: false },
  { value: "neq", label: "не равно", needsValue: true, change: false },
  { value: "in", label: "одно из (через запятую)", needsValue: true, change: false },
  { value: "not_in", label: "ни одно из", needsValue: true, change: false },
  { value: "contains", label: "содержит текст", needsValue: true, change: false },
  { value: "gt", label: "больше", needsValue: true, change: false },
  { value: "gte", label: "не меньше", needsValue: true, change: false },
  { value: "lt", label: "меньше", needsValue: true, change: false },
  { value: "lte", label: "не больше", needsValue: true, change: false },
  { value: "exists", label: "заполнено", needsValue: false, change: false },
  { value: "empty", label: "пусто", needsValue: false, change: false },
  { value: "changed", label: "изменилось", needsValue: false, change: true },
  { value: "increased", label: "выросло", needsValue: false, change: true },
  { value: "decreased", label: "снизилось", needsValue: false, change: true },
  { value: "became", label: "стало одним из", needsValue: true, change: true },
  { value: "stopped_being", label: "перестало быть одним из", needsValue: true, change: true },
  { value: "crossed_below", label: "опустилось до (было выше)", needsValue: true, change: true },
  { value: "crossed_above", label: "поднялось до (было ниже)", needsValue: true, change: true },
  { value: "appeared", label: "появилось (было пусто)", needsValue: false, change: true },
  { value: "disappeared", label: "пропало (стало пусто)", needsValue: false, change: true },
  { value: "added", label: "в списке появилось новое значение", needsValue: false, change: true },
  { value: "is_new", label: "запись новая (раньше не приходила)", needsValue: false, change: true, noPath: true },
  { value: "not_new", label: "запись уже приходила раньше", needsValue: false, change: true, noPath: true },
  { value: "was_filled", label: "в системе было заполнено (не пусто)", needsValue: false, change: true },
  { value: "was_empty", label: "в системе было пусто", needsValue: false, change: true },
  { value: "seen_before", label: "вебхук этой записи уже приходил раньше", needsValue: false, change: true, noPath: true },
];

export const opDef = (op: string) => CONDITION_OPS.find((o) => o.value === op);
export const hasChangeOps = (conds: TriggerCondition[]) => conds.some((c) => opDef(c.op)?.change);

// Подсказки путей в форме: самые ходовые поля тела у источников магазина (InSales).
export const SOURCE_FIELDS: Record<TriggerSource, { value: string; label: string }[]> = {
  custom: [],
  orders: [
    { value: "custom_status.title", label: "Статус заказа (название)" },
    { value: "fulfillment_status", label: "Статус доставки (new, accepted, delivered, declined…)" },
    { value: "financial_status", label: "Статус оплаты (paid, pending, refunded)" },
    { value: "total_price", label: "Сумма с доставкой" },
    { value: "items_price", label: "Сумма товаров" },
    { value: "delivery_title", label: "Способ доставки" },
    { value: "payment_title", label: "Способ оплаты" },
    { value: "order_lines[*].product_id", label: "Товары заказа (id товаров)" },
    { value: "order_lines[*].variant_id", label: "Товары заказа (id вариантов)" },
    { value: "client.email", label: "Email покупателя" },
    { value: "client.phone", label: "Телефон покупателя" },
  ],
  clients: [
    { value: "registered", label: "Зарегистрирован (true/false)" },
    { value: "bonus_points", label: "Бонусы" },
    { value: "subscribe", label: "Подписан на email (true/false)" },
    { value: "email", label: "Email" },
    { value: "phone", label: "Телефон" },
    { value: "name", label: "Имя" },
    { value: "fields_values[handle=…].value", label: "Доп. поле клиента (впишите handle)" },
  ],
  products: [
    { value: "price", label: "Цена" },
    { value: "old_price", label: "Старая цена" },
    { value: "stock", label: "Остаток, шт." },
    { value: "in_stock", label: "В наличии (true/false)" },
    { value: "available", label: "Доступен к заказу (true/false)" },
    { value: "name", label: "Название" },
    { value: "level", label: "Уровень: variant — вариант, product — товар целиком" },
  ],
};

export const DEFAULT_LOW_STOCK_THRESHOLD = 3;

// Поля контакта для сравнения (base): системные и доп. поля (их ключи — как в карточке).
export const CONTACT_BASE_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "то же поле в системе" },
  { value: "contact.bonus_points", label: "контакт: бонусы" },
  { value: "contact.email", label: "контакт: email" },
  { value: "contact.phone", label: "контакт: телефон" },
  { value: "contact.first_name", label: "контакт: имя" },
  { value: "contact.last_name", label: "контакт: фамилия" },
  { value: "contact.tags", label: "контакт: теги" },
];

// Конфиг автоматизации в единую модель конструктора. Понимает и прежние настройки: свой вебхук
// с status_checks / list_fanout / track_*, и события магазина из первой версии (system_trigger).
export function normalizeTriggerConfig(cfg: TriggerConfig | null | undefined): NormalizedTrigger {
  const c = cfg || {};
  const base: NormalizedTrigger = {
    source: c.source || "custom",
    conditions: (c.conditions || []).filter((x) => x && x.op),
    entityPath: c.entity_path || "",
    recipient: c.recipient || "contact",
    listType: c.list_type || "any",
    productPath: c.product_path || "",
    segmentPath: c.segment_path || "",
    phonePath: c.phone_path || "",
    emailPath: c.email_path || "",
    externalIdPath: c.external_id_path || "",
    createContact: !!c.create_contact,
    cancelConditions: (c.cancel_conditions || []).filter((x) => x && x.op),
  };
  if (c.source) return base;

  if (c.system_trigger) return { ...base, ...legacyShop(c) };

  // прежний свой вебхук
  const conditions: TriggerCondition[] = c.status_checks?.length
    ? c.status_checks.map((s) => ({ path: s.field, op: (s.op === "eq" || s.op === "gt" || s.op === "lt" ? s.op : "in") as ConditionOp, value: s.value }))
    : c.status_field && c.status_value
      ? [{ path: c.status_field, op: "in", value: c.status_value }]
      : [];
  if (c.list_fanout) {
    const productPath = c.product_id_path || "product_id";
    if (c.track_field_path) conditions.push({ path: c.track_field_path, op: c.track_mode || "changed" });
    return { ...base, conditions, recipient: "product_lists", productPath, entityPath: c.track_field_path ? productPath : "" };
  }
  return { ...base, conditions, recipient: c.transactional ? "contact" : "all", entityPath: c.order_id_path || "" };
}

const legacyCond = (t: string, threshold: number): TriggerCondition[] => {
  switch (t) {
    case "product.price_decreased": return [{ path: "price", op: "decreased" }];
    case "product.out_of_stock": return [{ path: "in_stock", op: "became", value: "false" }];
    case "product.back_in_stock": return [{ path: "in_stock", op: "became", value: "true" }];
    case "product.low_stock": return [{ path: "stock", op: "crossed_below", value: String(threshold) }, { path: "stock", op: "gt", value: "0" }];
    case "order.created": case "client.created": return [{ path: "", op: "is_new" }];
    case "order.paid": return [{ path: "financial_status", op: "became", value: "paid" }];
    case "order.cancelled": return [{ path: "fulfillment_status", op: "became", value: "declined, returned" }];
    case "order.status_changed": return [{ path: "custom_status.title", op: "changed" }, { path: "", op: "not_new" }];
    case "client.registered": return [{ path: "registered", op: "became", value: "true" }];
    default: return [];
  }
};

function legacyShop(c: TriggerConfig): Partial<NormalizedTrigger> {
  const t = c.system_trigger || "";
  const threshold = Number.isFinite(Number(c.stock_threshold)) ? Number(c.stock_threshold) : DEFAULT_LOW_STOCK_THRESHOLD;
  const conditions = legacyCond(t, threshold);
  if (t === "order.status_changed" && c.status_values?.length) {
    conditions[0] = { path: "custom_status.title", op: "became", value: c.status_values.join(", ") };
  }
  if (t === "client.field_changed") conditions.push({ path: (c.field || "bonus_points").replace(/^attr:/, ""), op: "changed" }, { path: "", op: "not_new" });
  const source: TriggerSource = t.startsWith("product.") ? "products" : t.startsWith("order.") ? "orders" : "clients";
  return {
    source,
    conditions,
    recipient: source === "products" ? "product_lists" : "contact",
    cancelConditions: (c.cancel_on || []).length === 1 ? legacyCond(c.cancel_on![0], threshold) : [],
  };
}
