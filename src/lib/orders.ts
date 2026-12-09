import "server-only";
import { randomUUID } from "crypto";
import { query, transaction, type Schema } from "./db";
import { EMAIL_RE, isCpf } from "./validation";
import { brl, onlyDigits } from "./format";
import { MAX_INSTALLMENTS, maxInstallmentsFor, paymentFee } from "./payment-fees";
import { createCardOrder, createPixOrder, getMpOrder, mpConfigured, rejectionMessage, undoMpOrder, type CardInput, type MpOrder } from "./mercadopago";
import { deliveryAddressError, deliveryFee, parseAddress } from "./delivery-pricing";
import { moveStock, shortage } from "./stock";
import { CouponError, toOffer, usableCoupon } from "./coupons";
import { applyCoupon, couponBase } from "./coupon-pricing";
import { benefitFor } from "./subscriptions";
import { applySubscription } from "./subscription-pricing";
import { notifyOrderPaid, notifyShipped, notifyTracking } from "./notifications";
import { later } from "./whatsapp";
import { DeliveryError, deliveryTiming, quoteDelivery } from "./delivery";
import { STATUS_FLOW, STATUS_LABEL, type Address, type Contact, type DeliveryQuote, type Fulfillment, type ManualVia, type Order, type OrderItem, type OrderStatus, type OrderSummary } from "./types";

export class OrderError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

// PIX expirado sem pagamento → cancelado.
function expire(order: Order, now = Date.now()) {
  if (
    order.status === "aguardando_pagamento" &&
    order.payment.method === "pix" &&
    new Date(order.payment.expiresAt).getTime() < now
  ) {
    order.status = "cancelado";
    order.history.push({ status: "cancelado", at: order.payment.expiresAt });
    return true;
  }
  return false;
}

// Aplica expirações pendentes e grava, só quando algo mudou.
async function withExpirations<T>(read: (db: Schema) => T, ids: (db: Schema) => Order[]) {
  const needs = await query((db) => ids(db).some((o) => expire(structuredClone(o))));
  if (needs) await transaction((db) => void db.orders.forEach((o) => expire(o)));
  return query(read);
}

const byNewest = (a: Order, b: Order) => b.createdAt.localeCompare(a.createdAt);

export function listOrders(customerId: string) {
  const mine = (db: Schema) => db.orders.filter((o) => o.customerId === customerId);
  return withExpirations((db) => mine(db).sort(byNewest), mine);
}

// O id (UUID) funciona como o link secreto do pedido: quem tem, acompanha.
export function getOrder(id: string) {
  const find = (db: Schema) => db.orders.filter((o) => o.id === id);
  return withExpirations((db) => find(db)[0] ?? null, find);
}

const orderPhone = (db: Schema, o: Order) => o.contact?.phone ?? db.customers.find((c) => c.id === o.customerId)?.phone;

// Pedidos de um WhatsApp, resumidos; `knownIds` são os pedidos feitos neste aparelho.
export function trackOrders(phone: string, knownIds: string[]) {
  const mine = (db: Schema) => db.orders.filter((o) => orderPhone(db, o) === phone);
  return withExpirations(
    (db) =>
      mine(db)
        .sort(byNewest)
        .map(
          (o): OrderSummary => ({
            ...(knownIds.includes(o.id) && { id: o.id }),
            code: o.code,
            status: o.status,
            total: o.total,
            createdAt: o.createdAt,
            preorder: o.preorder,
            items: o.items.map(({ name, flavor, qty, image }) => ({ name, flavor, qty, image })),
          }),
        ),
    mine,
  );
}

type CartLine = { slug: string; flavor: string; qty: number };
type CreateInput = {
  items: CartLine[];
  contact: unknown;
  address: unknown;
  method: "pix" | "card";
  card?: unknown;
  expectedTotal?: number; // total mostrado no checkout
  coupon?: string; // código digitado no checkout
  fulfillment?: Fulfillment; // padrão: entrega
};

// Retirada no local: a conta do cupom segue a mesma, com frete zero.
const PICKUP_QUOTE: DeliveryQuote = { fee: 0, distanceKm: 0, durationMin: 0, free: true };

// O PIX do Mercado Pago aceita validade a partir de 30 minutos.
const PIX_MINUTES = 30;

function parseContact(raw: unknown): Contact & { email: string } {
  const b = (raw ?? {}) as Record<string, unknown>;
  const name = String(b.name ?? "").trim().replace(/\s+/g, " ").slice(0, 80);
  const phone = onlyDigits(String(b.phone ?? ""));
  const email = String(b.email ?? "").trim().toLowerCase().slice(0, 120);
  if (name.length < 2) throw new OrderError("Informe seu nome");
  if (phone.length !== 10 && phone.length !== 11) throw new OrderError("Informe um WhatsApp válido com DDD");
  if (!EMAIL_RE.test(email)) throw new OrderError("Informe um e-mail válido");
  return { name, phone, email };
}

// O cartão chega tokenizado pelo Mercado Pago no navegador: aqui só o token, o CPF e o final do número.
function parseCard(raw: unknown): CardInput {
  const b = (raw ?? {}) as Record<string, unknown>;
  const token = String(b.token ?? "");
  const paymentMethodId = String(b.paymentMethodId ?? "");
  const last4 = String(b.last4 ?? "");
  const cpf = onlyDigits(String(b.cpf ?? ""));
  const installments = Math.floor(Number(b.installments));
  if (!/^[\w-]{8,100}$/.test(token) || !/^[a-z_]{2,30}$/.test(paymentMethodId)) throw new OrderError("Confira os dados do cartão");
  if (!isCpf(cpf)) throw new OrderError("CPF do titular inválido");
  if (!(installments >= 1 && installments <= MAX_INSTALLMENTS)) throw new OrderError("Número de parcelas inválido");
  return { token, paymentMethodId, installments, cpf, last4: /^\d{4}$/.test(last4) ? last4 : "" };
}

// Preços sempre recalculados no servidor a partir do catálogo.
function priceItems(db: Schema, lines: CartLine[]): OrderItem[] {
  return lines.map((i) => {
    const p = db.products.find((x) => x.slug === i.slug && x.active);
    const qty = Math.floor(Number(i.qty));
    if (!p || !p.flavors.some((f) => f.name === i.flavor) || !(qty >= 1 && qty <= 20))
      throw new OrderError("Um item do carrinho não está mais disponível. Revise seu carrinho.");
    return { slug: p.slug, name: p.name, flavor: i.flavor, price: p.price, qty, image: p.image };
  });
}

// Sem saldo para algum item: diz quanto ainda há daquele sabor.
function checkStock(db: Schema, items: OrderItem[]) {
  const short = shortage(db, items);
  if (!short) return;
  const { item, available } = short;
  throw new OrderError(
    available === 0
      ? `${item.name} (${item.flavor}) esgotou. Remova do carrinho para continuar.`
      : `Só temos ${available} unidade${available > 1 ? "s" : ""} de ${item.name} (${item.flavor}). Ajuste o carrinho.`,
    409,
  );
}

// Cupom inválido, expirado ou esgotado vira erro do pedido (409: o checkout precisa rever o resumo).
function couponFor(db: Schema, code: string | undefined, phone: string) {
  if (!code) return null;
  try {
    return usableCoupon(db, code, phone);
  } catch (e) {
    if (e instanceof CouponError) throw new OrderError(`${e.message}. Remova o cupom para continuar.`, 409);
    throw e;
  }
}

const sumItems = (items: OrderItem[]) => items.reduce((s, i) => s + i.price * i.qty, 0);

const BRANDS: Record<string, string> = { visa: "Visa", master: "Mastercard", amex: "Amex", elo: "Elo", hipercard: "Hipercard", cabal: "Cabal" };
const brandLabel = (id?: string) => (id ? (BRANDS[id] ?? id[0].toUpperCase() + id.slice(1)) : "Cartão");

// Falha na API do Mercado Pago (fora do ar, token do cartão vencido…).
function paymentError(e: unknown): never {
  if (e instanceof OrderError) throw e;
  console.error("[mercadopago] erro ao criar pagamento", e);
  throw new OrderError("Não foi possível processar o pagamento agora. Tente novamente em instantes.", 502);
}

// customerId só existe quando o cliente está logado (a conta é opcional).
export async function createOrder(customerId: string | null, input: CreateInput) {
  if (!mpConfigured) throw new OrderError("Pagamentos indisponíveis no momento. Fale com a loja pelo WhatsApp.", 503);
  if (!Array.isArray(input?.items) || input.items.length === 0) throw new OrderError("Carrinho vazio");
  const contact = parseContact(input.contact);
  if (input.method !== "pix" && input.method !== "card") throw new OrderError("Forma de pagamento inválida");
  const card = input.method === "card" ? parseCard(input.card) : null;
  const couponCode = typeof input.coupon === "string" && input.coupon.trim() ? input.coupon : undefined;

  // Retirada no local: sem endereço nem frete.
  const pickup = input.fulfillment === "pickup";
  let address: { data: Address; ok: true } | null = null;
  let route: Awaited<ReturnType<typeof quoteDelivery>> | null = null;
  if (!pickup) {
    if (!input.address) throw new OrderError("Informe o endereço de entrega");
    const parsed = parseAddress(input.address);
    if (!parsed.ok) throw new OrderError(Object.values(parsed.errors)[0]);
    const kindError = deliveryAddressError(parsed.data);
    if (kindError) throw new OrderError(kindError);
    address = { data: parsed.data, ok: true };
    // Rota calculada antes (chamadas externas são lentas).
    const estimate = sumItems(await query((db) => priceItems(db, input.items)));
    route = await quoteDelivery(parsed.data, estimate).catch((e) => {
      throw e instanceof DeliveryError ? new OrderError(e.message, e.status) : e;
    });
  }

  // Preços, frete e taxa de pagamento de agora: é esse valor que vai para o Mercado Pago.
  const draft = await query((db) => {
    const items = priceItems(db, input.items);
    checkStock(db, items);
    const subtotal = sumItems(items);
    const { surge, preorder } = deliveryTiming(db.delivery, db.settings);
    // Assinante logado: pod do mês e desconto do 2º pod entram sozinhos, e não acumulam com cupom.
    const benefit = benefitFor(db, customerId);
    const perk = applySubscription(benefit, items);
    if (perk.discount > 0 && couponCode)
      throw new OrderError("Cupom não acumula com os benefícios da assinatura. Remova o cupom para continuar.", 409);
    const coupon = couponFor(db, couponCode, contact.phone);
    if (pickup && coupon?.kind === "free_shipping")
      throw new OrderError("Cupom de frete grátis não vale para retirada no local (ela já é sem frete). Remova o cupom para continuar.", 409);
    // O frete grátis por valor de compra olha o que o cliente paga de produtos (pod do mês não conta).
    const fee = route ? deliveryFee(db.delivery.pricing, route.quote.distanceKm, route.quote.durationMin, subtotal - perk.discount, surge) : PICKUP_QUOTE;
    const applied = applyCoupon(coupon && toOffer(coupon), subtotal, fee);
    const delivery = route ? applied.delivery : undefined;
    const productDiscount = applied.productDiscount + perk.discount;
    const base = couponBase(subtotal, productDiscount, delivery?.fee ?? 0);
    if (card && card.installments > maxInstallmentsFor(db.paymentFees, base))
      throw new OrderError("Esse número de parcelas não está disponível para o valor do pedido");
    const charge = paymentFee(db.paymentFees, base, input.method, card?.installments);
    const orderCoupon = coupon && { id: coupon.id, ...toOffer(coupon), discount: applied.discount };
    const subscription = benefit && perk.discount > 0 ? { id: benefit.subscriptionId, cycle: benefit.cycle, percent: benefit.percent, ...perk } : undefined;
    return { items, subtotal, delivery, coupon: orderCoupon, subscription, productDiscount, preorder, paymentFee: charge.fee, total: charge.total };
  });
  // Preço, frete ou taxa mudaram desde que o cliente viu o total: não cobra um valor diferente,
  // nem por 1 centavo (a margem é só para a imprecisão do ponto flutuante).
  if (input.expectedTotal !== undefined && Math.abs(Number(input.expectedTotal) - draft.total) > 0.005)
    throw new OrderError(`O total do pedido foi atualizado para ${brl(draft.total)}. Confira o resumo e tente de novo.`, 409);

  const now = new Date();
  const at = now.toISOString();
  const id = randomUUID();
  const code = `BSP${now.getTime().toString(36).toUpperCase().slice(-6)}`;
  const extras = [
    { title: "Entrega", amount: draft.delivery?.fee ?? 0 },
    { title: "Taxa de processamento", amount: draft.paymentFee },
  ];
  const charge = { orderId: id, code, total: draft.total, contact, items: draft.items, discount: draft.productDiscount, extras };

  let order: Order;
  const base = {
    id, code, ...(customerId && { customerId }), contact, items: draft.items, subtotal: draft.subtotal,
    ...(pickup ? { fulfillment: "pickup" as const } : { address: { ...address!.data, ...route!.point }, delivery: draft.delivery }),
    ...(draft.preorder && { preorder: draft.preorder }),
    ...(draft.coupon && { coupon: draft.coupon }),
    ...(draft.subscription && { subscription: draft.subscription }),
    ...(draft.paymentFee > 0 && { paymentFee: draft.paymentFee }), total: draft.total, createdAt: at,
  };
  if (draft.total === 0) {
    // Pod do mês ou cupom de 100% com retirada no local: nada a cobrar, o pedido já entra pago.
    order = { ...base, payment: { method: draft.subscription ? "subscription" : "coupon", paidAt: at }, stockDebited: true, status: "pago", history: [{ status: "pago", at }] };
  } else if (card) {
    const result = await createCardOrder({ ...charge, card }).catch(paymentError);
    if (!result.approved) throw new OrderError(rejectionMessage(result.detail), 402);
    const { mp } = result;
    order = {
      ...base,
      payment: {
        method: "card", brand: brandLabel(card.paymentMethodId), last4: card.last4,
        installments: card.installments, mpId: mp.id, mpStatus: mp.status, paidAt: at,
      },
      stockDebited: true,
      status: "pago",
      history: [{ status: "aguardando_pagamento", at }, { status: "pago", at }],
    };
  } else {
    const mp = await createPixOrder({ ...charge, minutes: PIX_MINUTES }).catch(paymentError);
    const payment = mp.transactions?.payments?.[0];
    const pix = payment?.payment_method;
    if (!pix?.qr_code) paymentError(new Error(`PIX sem QR Code (order ${mp.id}, status ${mp.status})`));
    order = {
      ...base,
      payment: {
        method: "pix", pixCode: pix.qr_code, ticketUrl: pix.ticket_url,
        expiresAt: new Date(payment?.date_of_expiration ?? now.getTime() + PIX_MINUTES * 60_000).toISOString(), mpId: mp.id, mpStatus: mp.status,
      },
      status: "aguardando_pagamento",
      history: [{ status: "aguardando_pagamento", at }],
    };
  }

  try {
    const saved = await transaction((db) => {
      // Guarda o endereço para preencher o próximo checkout.
      const customer = db.customers.find((c) => c.id === customerId);
      if (customer && address) customer.address = address.data;
      // Outro cliente pode ter levado o último item enquanto o pagamento era criado:
      // nesse caso o pagamento é desfeito logo abaixo.
      checkStock(db, order.items);
      // Idem para o último uso do cupom.
      if (order.coupon) couponFor(db, order.coupon.code, contact.phone);
      // Idem para o pod do mês (outro pedido da mesma conta) ou se a mensalidade foi estornada.
      if (order.subscription && Math.abs(applySubscription(benefitFor(db, customerId), order.items).discount - order.subscription.discount) > 0.005)
        throw new OrderError("Os benefícios da sua assinatura mudaram. Confira o resumo e tente de novo.", 409);
      if (order.stockDebited) moveStock(db, order.items, -1);
      db.orders.push(order);
      return order;
    });
    // Cartão aprovado na hora: avisa a equipe já (o PIX avisa quando o pagamento cair).
    if (saved.status === "pago") later(() => notifyOrderPaid(saved));
    return saved;
  } catch (e) {
    if (!order.payment.mpId) throw e;
    // Cobrado mas sem pedido gravado: devolve o dinheiro (cartão) ou cancela o PIX.
    console.error(`[mercadopago] pedido ${id} não foi gravado; desfazendo pagamento ${order.payment.mpId}`, e);
    await undoMpOrder(order.payment.mpId!, order.payment.method === "card").catch((err) =>
      console.error(`[mercadopago] FALHA ao desfazer o pagamento ${order.payment.mpId}: estorne pelo painel`, err),
    );
    throw e;
  }
}

const isManual = (o: Order) => o.payment.method === "manual";

// Status que ainda permitem devolver os itens ao estoque se o pedido for cancelado.
const NOT_SHIPPED: OrderStatus[] = ["pago", "em_separacao"];

function setStatus(db: Schema, order: Order, status: OrderStatus) {
  const at = new Date().toISOString();
  // Qualquer status a partir de "pago" implica pagamento confirmado: o estoque é debitado
  // (o PIX só reservava). Cancelar antes do envio devolve os itens ao estoque.
  if (STATUS_FLOW.indexOf(status) >= STATUS_FLOW.indexOf("pago")) {
    if (!order.payment.paidAt) order.payment.paidAt = at;
    if (!order.stockDebited) {
      moveStock(db, order.items, -1);
      order.stockDebited = true;
    }
  } else if (status === "cancelado" && order.stockDebited && (NOT_SHIPPED.includes(order.status) || isManual(order))) {
    // Venda manual cancelada foi lançada por engano: os itens voltam mesmo já "entregue".
    moveStock(db, order.items, 1);
    order.stockDebited = false;
  }
  order.status = status;
  order.history.push({ status, at });
}

// Aplica ao pedido o status da order no Mercado Pago (webhook ou consulta).
// A order é sempre lida da API, nunca do corpo da notificação.
export async function applyMpOrder(mp: MpOrder) {
  const id = mp.external_reference;
  const mpId = mp.id;
  const changed = (o: Order | undefined) => !!o && o.payment.mpId === mpId && o.payment.mpStatus !== mp.status;
  if (!id || !(await query((db) => changed(db.orders.find((o) => o.id === id))))) return;

  const paid = await transaction((db): Order | null => {
    const order = db.orders.find((o) => o.id === id);
    if (!order || !changed(order)) return null;
    order.payment.mpStatus = mp.status;
    if (mp.status === "processed") {
      if (Math.abs(Number(mp.total_paid_amount ?? 0) - order.total) > 0.01) {
        console.error(`[mercadopago] valor pago (${mp.total_paid_amount}) diferente do pedido ${order.code} (${order.total})`);
        return null;
      }
      // Também vale para o PIX pago no último segundo, depois de expirar aqui.
      if (order.status === "aguardando_pagamento" || order.status === "cancelado") {
        setStatus(db, order, "pago");
        return structuredClone(order);
      }
    } else if (["cancelled", "failed", "expired"].includes(mp.status ?? "")) {
      if (order.status === "aguardando_pagamento") setStatus(db, order, "cancelado");
    } else if (["refunded", "charged_back"].includes(mp.status ?? "")) {
      if (order.status !== "cancelado") setStatus(db, order, "cancelado");
    }
    return null;
  });
  if (paid) later(() => notifyOrderPaid(paid));
}

// Confere no Mercado Pago um PIX ainda pendente (funciona mesmo sem webhook, ex.: em localhost).
export async function refreshPixPayment(order: Order) {
  if (order.payment.method !== "pix" || order.status !== "aguardando_pagamento" || !order.payment.mpId || !mpConfigured) return order;
  try {
    await applyMpOrder(await getMpOrder(order.payment.mpId));
  } catch (e) {
    console.error(`[mercadopago] não foi possível consultar a order ${order.payment.mpId}`, e);
    return order;
  }
  return (await getOrder(order.id)) ?? order;
}

// ---- Admin ----

export type AdminOrder = Order & { customer: { name: string; email: string; phone: string; instagram: string } | null };

// Dados de quem recebe: o contato do pedido, completado pela conta (se houver).
function withCustomer(db: Schema, o: Order): AdminOrder {
  const c = db.customers.find((x) => x.id === o.customerId);
  if (!c && !o.contact) return { ...o, customer: null };
  return {
    ...o,
    customer: { name: o.contact?.name ?? c!.name, phone: o.contact?.phone ?? c!.phone, email: c?.email ?? "", instagram: c?.instagram ?? "" },
  };
}

export function adminListOrders() {
  return withExpirations(
    (db) => [...db.orders].sort(byNewest).map((o) => withCustomer(db, o)),
    (db) => db.orders,
  );
}

export function adminGetOrder(id: string) {
  const find = (db: Schema) => db.orders.filter((o) => o.id === id);
  return withExpirations((db) => {
    const o = find(db)[0];
    return o ? withCustomer(db, o) : null;
  }, find);
}

// Aceita só links https (ex.: o "compartilhar viagem" do app da Uber).
function parseTrackingUrl(raw: unknown) {
  const value = String(raw ?? "").trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && value.length <= 500) return url.toString();
  } catch {}
  throw new OrderError("Link de acompanhamento inválido (precisa começar com https://)");
}

// notify: avisa o cliente no WhatsApp quando o pedido sai para entrega ou o link da corrida muda.
// Os comandos /ras e /saiu desligam para avisar eles mesmos e responder se deu certo.
export async function adminUpdateOrder(id: string, input: { status?: OrderStatus; trackingUrl?: unknown }, { notify = true } = {}) {
  if (input.status !== undefined && !(input.status in STATUS_LABEL)) throw new OrderError("Status inválido");
  const trackingUrl = input.trackingUrl === undefined ? null : parseTrackingUrl(input.trackingUrl);
  const result = await transaction((db) => {
    const order = db.orders.find((o) => o.id === id);
    if (!order) throw new OrderError("Pedido não encontrado", 404);
    const before = { status: order.status, trackingUrl: order.trackingUrl };
    if (trackingUrl !== null) {
      // Corrida trocada (a Uber cancelou): o link antigo fica no histórico do pedido.
      if (order.trackingUrl && trackingUrl && trackingUrl !== order.trackingUrl)
        order.previousTracking = [...(order.previousTracking ?? []), { url: order.trackingUrl, replacedAt: new Date().toISOString() }];
      order.trackingUrl = trackingUrl;
    }
    if (input.status && order.status !== input.status) setStatus(db, order, input.status);
    const shipped = order.status === "saiu_para_entrega" && before.status !== "saiu_para_entrega";
    const relinked = !!order.trackingUrl && order.trackingUrl !== before.trackingUrl && !["entregue", "cancelado"].includes(order.status);
    return { order: withCustomer(db, order), shipped, relinked };
  });
  // Venda manual foi combinada por fora: o cliente não recebe aviso automático.
  if (isManual(result.order)) return result.order;
  // Saiu agora: o aviso de saída já leva o link. Só o link mudou: manda o link.
  if (notify && result.shipped) later(() => notifyShipped(result.order));
  else if (notify && result.relinked) later(() => notifyTracking(result.order));
  return result.order;
}

type ManualInput = { items?: unknown; via?: unknown; total?: unknown; name?: unknown; phone?: unknown };

// "89,90" ou 89.9 → 89.9
function parseMoney(raw: unknown) {
  const s = String(raw ?? "").trim();
  return Math.round(Number(s.includes(",") ? s.replace(/\./g, "").replace(",", ".") : s) * 100) / 100;
}

// Venda feita por fora da loja (WhatsApp, PIX direto…): entra já entregue e debita o estoque na hora,
// sem Mercado Pago, frete, cupom nem avisos. Vale também para produto desativado na loja.
// total: valor recebido de fato (padrão: preço de catálogo dos itens).
export async function adminCreateManualOrder(input: ManualInput) {
  const via: ManualVia | null = input?.via === "pix" || input?.via === "card" ? input.via : null;
  if (!via) throw new OrderError("Informe se a venda foi no PIX ou no cartão");
  const lines = Array.isArray(input.items) ? (input.items as Record<string, unknown>[]) : [];
  if (lines.length === 0) throw new OrderError("Adicione ao menos um item");
  const name = String(input.name ?? "").trim().replace(/\s+/g, " ").slice(0, 80);
  const phone = onlyDigits(String(input.phone ?? ""));
  if (phone && phone.length !== 10 && phone.length !== 11) throw new OrderError("WhatsApp inválido: informe com DDD ou deixe em branco");
  const hasTotal = input.total !== undefined && String(input.total).trim() !== "";
  const received = hasTotal ? parseMoney(input.total) : null;
  if (received !== null && !(received >= 0 && received <= 100_000)) throw new OrderError("Valor recebido inválido");

  return transaction((db) => {
    const items = lines.map((l): OrderItem => {
      const p = db.products.find((x) => x.slug === l?.slug);
      const qty = Math.floor(Number(l?.qty));
      if (!p || !p.flavors.some((f) => f.name === l.flavor) || !(qty >= 1 && qty <= 999)) throw new OrderError("Item inválido: confira produto, sabor e quantidade");
      return { slug: p.slug, name: p.name, flavor: String(l.flavor), price: p.price, qty, image: p.image };
    });
    // Sem saldo é sinal de estoque já desatualizado: corrige o estoque antes de lançar.
    const short = shortage(db, items);
    if (short)
      throw new OrderError(
        `Estoque insuficiente de ${short.item.name} (${short.item.flavor}): ${short.available === 0 ? "nenhuma unidade disponível" : `só ${short.available} disponível(is)`}. Ajuste o estoque em Produtos antes de lançar.`,
        409,
      );
    const now = new Date();
    const at = now.toISOString();
    const subtotal = sumItems(items);
    const order: Order = {
      id: randomUUID(),
      code: `BSP${now.getTime().toString(36).toUpperCase().slice(-6)}`,
      ...((name || phone) && { contact: { name: name || "Cliente", phone } }),
      items,
      subtotal,
      total: received ?? subtotal,
      payment: { method: "manual", via, paidAt: at },
      stockDebited: true,
      status: "entregue",
      history: [{ status: "entregue", at }],
      createdAt: at,
    };
    moveStock(db, items, -1);
    db.orders.push(order);
    return withCustomer(db, order);
  });
}

// Para os comandos /ras e /saiu do WhatsApp (o código aparece no pedido do cliente e no aviso da equipe).
export function findOrderByCode(code: string) {
  const c = code.trim().replace(/^#/, "").toUpperCase();
  const find = (db: Schema) => db.orders.filter((o) => o.code === c);
  return withExpirations((db) => find(db)[0] ?? null, find);
}

// A loja opera no horário de Brasília (UTC-3 fixo, sem horário de verão):
// "2026-03-05T14:07" local, para agrupar por dia/hora sem depender do fuso do servidor.
const spLocal = (iso: string | number) => new Date(new Date(iso).getTime() - 3 * 3600_000).toISOString().slice(0, 16);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);

// Relatório de um período em dias YYYY-MM-DD (horário de Brasília): um atalho (hoje, últimos 7 dias,
// mês atual) ou um intervalo [from, to]. Sem nada válido: mês atual.
export function adminStats(range: { period?: string | null; from?: string | null; to?: string | null } = {}) {
  const today = spLocal(Date.now()).slice(0, 10);
  let from = `${today.slice(0, 7)}-01`;
  let to = today;
  if (range.period === "hoje") from = today;
  else if (range.period === "semana") from = addDays(today, -6);
  else if (range.period !== "mes" && range.from && range.to && DAY_RE.test(range.from) && DAY_RE.test(range.to))
    [from, to] = range.from > range.to ? [range.to, range.from] : [range.from, range.to];

  return withExpirations((db) => {
    const inRange = db.orders
      .map((o) => ({ o, at: spLocal(o.createdAt) }))
      .filter(({ at }) => at.slice(0, 10) >= from && at.slice(0, 10) <= to);
    const paid = inRange.filter(({ o }) => !["aguardando_pagamento", "cancelado"].includes(o.status));
    const revenue = paid.reduce((s, { o }) => s + o.total, 0);

    // Gráfico: por hora em um único dia, por dia até ~2 meses, por mês acima disso.
    const span = (Date.parse(to) - Date.parse(from)) / 86400_000 + 1;
    const granularity = span === 1 ? "hour" : span <= 62 ? "day" : "month";
    const keyLen = { hour: 13, day: 10, month: 7 }[granularity];
    const keys: string[] = [];
    if (granularity === "hour") for (let h = 0; h < 24; h++) keys.push(`${from}T${String(h).padStart(2, "0")}`);
    else if (granularity === "day") for (let d = from; d <= to; d = addDays(d, 1)) keys.push(d);
    else
      for (let m = from.slice(0, 7); m <= to.slice(0, 7); ) {
        keys.push(m);
        const [y, mo] = m.split("-").map(Number);
        m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
      }
    const totals = new Map(keys.map((k) => [k, 0]));
    for (const { o, at } of paid) {
      const k = at.slice(0, keyLen);
      totals.set(k, (totals.get(k) ?? 0) + o.total);
    }

    const top = new Map<string, { name: string; qty: number; total: number }>();
    for (const { o } of paid)
      for (const i of o.items) {
        const t = top.get(i.slug) ?? { name: i.name, qty: 0, total: 0 };
        t.qty += i.qty;
        t.total += i.qty * i.price;
        top.set(i.slug, t);
      }

    return {
      today,
      from,
      to,
      revenue,
      paidOrders: paid.length,
      ticket: paid.length ? revenue / paid.length : 0,
      orders: inRange.length,
      awaitingPayment: db.orders.filter((o) => o.status === "aguardando_pagamento").length,
      toShip: db.orders.filter((o) => ["pago", "em_separacao"].includes(o.status)).length,
      customers: new Set([...db.customers.map((c) => c.phone), ...db.orders.flatMap((o) => (o.contact?.phone ? [o.contact.phone] : []))]).size,
      activeProducts: db.products.filter((p) => p.active).length,
      granularity,
      series: keys.map((key) => ({ key, total: totals.get(key)! })),
      topProducts: [...top.values()].sort((a, b) => b.qty - a.qty).slice(0, 5),
      recent: [...db.orders].sort(byNewest).slice(0, 6).map((o) => withCustomer(db, o)),
    };
  }, (db) => db.orders);
}

// Clientes com conta + quem comprou sem conta (agrupado pelo WhatsApp).
export function adminListCustomers() {
  return query((db) => {
    const summary = (orders: Order[]) => {
      const paid = orders.filter((o) => !["aguardando_pagamento", "cancelado"].includes(o.status));
      return {
        orders: orders.length,
        spent: paid.reduce((s, o) => s + o.total, 0),
        lastOrderAt: orders.map((o) => o.createdAt).sort().at(-1) ?? null,
      };
    };
    const accounts = db.customers.map((c) => ({
      id: c.id, name: c.name, email: c.email, phone: c.phone, instagram: c.instagram, createdAt: c.createdAt, guest: false,
      ...summary(db.orders.filter((o) => o.customerId === c.id)),
    }));
    const guests = new Map<string, Order[]>();
    for (const o of db.orders)
      if (!o.customerId && o.contact?.phone) guests.set(o.contact.phone, [...(guests.get(o.contact.phone) ?? []), o]);
    const guestRows = [...guests].map(([phone, orders]) => {
      const sorted = [...orders].sort(byNewest);
      return {
        id: `guest-${phone}`, name: sorted[0].contact!.name, email: "", phone, instagram: "", createdAt: sorted.at(-1)!.createdAt, guest: true,
        ...summary(orders),
      };
    });
    return [...accounts, ...guestRows].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  });
}
