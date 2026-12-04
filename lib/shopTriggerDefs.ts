// События магазина, которые можно выбрать триггером у триггерной автоматизации вместо своего
// вебхука. Их порождают вебхуки, уже подключённые к проекту: клиентов (/api/v1/client), заказов
// (/api/v1/attribute) и товаров (/api/v1/products), а также плановая загрузка товарного фида.
// Каждое срабатывание сравнивает пришедшие данные с тем, что уже сохранено, поэтому событие
// возникает только при реальном изменении. Без серверных импортов: файл читает и форма в админке.

export type ShopTrigger =
  | "product.price_decreased"
  | "product.out_of_stock"
  | "product.low_stock"
  | "product.back_in_stock"
  | "order.created"
  | "order.paid"
  | "order.status_changed"
  | "order.cancelled"
  | "client.created"
  | "client.registered"
  | "client.field_changed";

export type ShopTriggerEntity = "product" | "order" | "client";

export const SHOP_TRIGGERS: { value: ShopTrigger; label: string; entity: ShopTriggerEntity; hint: string }[] = [
  { value: "product.price_decreased", label: "Товар: цена снизилась", entity: "product", hint: "Каждому, у кого товар в выбранном списке." },
  { value: "product.out_of_stock", label: "Товар: закончился", entity: "product", hint: "Остаток стал нулевым или товар снят с продажи." },
  { value: "product.low_stock", label: "Товар: остаток ниже порога", entity: "product", hint: "Остаток опустился до порога, но товар ещё в наличии." },
  { value: "product.back_in_stock", label: "Товар: снова в наличии", entity: "product", hint: "Товара не было, и он появился." },
  { value: "order.created", label: "Заказ: создан", entity: "order", hint: "Первый вебхук по новому заказу." },
  { value: "order.paid", label: "Заказ: оплачен", entity: "order", hint: "Заказ впервые получил статус оплаты «оплачен»." },
  { value: "order.status_changed", label: "Заказ: статус изменился", entity: "order", hint: "Можно ограничить нужными статусами." },
  { value: "order.cancelled", label: "Заказ: отменён или возвращён", entity: "order", hint: "Отмена, возврат или возврат денег." },
  { value: "client.created", label: "Клиент: создан", entity: "client", hint: "Магазин прислал нового клиента." },
  { value: "client.registered", label: "Клиент: зарегистрировался на сайте", entity: "client", hint: "У клиента впервые появилась регистрация в магазине." },
  { value: "client.field_changed", label: "Клиент: изменилось поле", entity: "client", hint: "Изменение выбранного поля контакта." },
];

export function shopTriggerDef(value: string | null | undefined) {
  return SHOP_TRIGGERS.find((t) => t.value === value) || null;
}

// Поля контакта, изменение которых можно выбрать для «Клиент: изменилось поле». Доп. поля контакта
// записываются как attr:<ключ> (так же, как в истории изменений карточки).
export const CLIENT_FIELD_OPTIONS: { value: string; label: string }[] = [
  { value: "email", label: "Email" },
  { value: "phone", label: "Телефон" },
  { value: "first_name", label: "Имя" },
  { value: "last_name", label: "Фамилия" },
  { value: "attr:bonus_points", label: "Бонусы (attr:bonus_points)" },
  { value: "attr:shop_registered", label: "Регистрация (attr:shop_registered)" },
];

export const DEFAULT_LOW_STOCK_THRESHOLD = 3;
