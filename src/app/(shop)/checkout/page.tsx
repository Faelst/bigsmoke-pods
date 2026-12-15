"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Bike, Clock, CreditCard, Loader2, Lock, Mail, QrCode, Repeat, ShoppingBag, Store, Ticket, User, X } from "lucide-react";
import { cart, useCart } from "@/lib/cart";
import { brl, formatPhone, onlyDigits } from "@/lib/format";
import { deliveryAddressError } from "@/lib/delivery-pricing";
import { formatOpening } from "@/lib/hours";
import { rememberOrder, saveCheckout, savedCheckout, type SavedCheckout } from "@/lib/my-orders";
import { maxInstallmentsFor, paymentFee } from "@/lib/payment-fees";
import { applyCoupon, couponBase, couponLabel } from "@/lib/coupon-pricing";
import { applySubscription, percentLabel } from "@/lib/subscription-pricing";
import { useSession } from "@/lib/session";
import { refreshStoreInfo, useStoreInfo } from "@/lib/store-info";
import { EMAIL_RE } from "@/lib/validation";
import type { Address, Contact, CouponOffer, DeliveryQuote, Fulfillment, SubscriberBenefit } from "@/lib/types";
import { AddressFields, EMPTY_ADDRESS, isAddressComplete } from "@/components/AddressFields";
import { OldPrice } from "@/components/Discount";
import { WhatsAppIcon } from "@/components/icons";
import { CardForm, type CardFormHandle } from "./CardForm";

type QuoteState = { key: string; loading: boolean; quote?: DeliveryQuote; preorder?: { opensAt: string | null }; error?: string };

// Cota o frete (com debounce) sempre que o endereço completo muda.
function useDeliveryQuote(address: Address, subtotal: number, enabled: boolean) {
  // Tipo e complemento não mudam a rota: não recotam o frete a cada tecla.
  const route = { ...address, kind: undefined, complement: "" };
  const key = enabled && isAddressComplete(address) ? JSON.stringify([route, subtotal]) : "";
  const [state, setState] = useState<QuoteState | null>(null);
  useEffect(() => {
    if (!key) return;
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      setState({ key, loading: true });
      try {
        const res = await fetch("/api/delivery/quote", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address, subtotal }),
          signal: ctrl.signal,
        });
        const data = await res.json();
        setState(res.ok ? { key, loading: false, quote: data.quote, preorder: data.preorder } : { key, loading: false, error: data.error ?? Object.values(data.errors ?? {})[0] });
      } catch {
        if (!ctrl.signal.aborted) setState({ key, loading: false, error: "Não foi possível calcular a entrega. Tente novamente." });
      }
    }, 500);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key resume address+subtotal
  }, [key]);
  if (!key) return null;
  return state?.key === key ? state : { key, loading: true };
}

// O que o assinante logado ainda tem para usar no mês (o servidor confere de novo ao criar o pedido).
function useSubscriberBenefit(customerId?: string) {
  const [state, setState] = useState<{ id: string; benefit: SubscriberBenefit | null } | null>(null);
  useEffect(() => {
    if (!customerId) return;
    let cancelled = false;
    fetch("/api/subscription")
      .then((r) => r.json())
      .then((d) => !cancelled && setState({ id: customerId, benefit: d.subscription?.benefit ?? null }))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [customerId]);
  return customerId && state?.id === customerId ? state.benefit : null;
}

const EMPTY_CONTACT: Contact = { name: "", phone: "", email: "" };
const isContactComplete = (c: Contact) =>
  c.name.trim().length >= 2 && [10, 11].includes(onlyDigits(c.phone).length) && EMAIL_RE.test((c.email ?? "").trim());

export default function CheckoutPage() {
  const router = useRouter();
  const { items, total, count, savings } = useCart();
  const { customer } = useSession();
  const { paymentFees, status: storeStatus } = useStoreInfo();
  const [fulfillment, setFulfillment] = useState<Fulfillment>("delivery");
  const pickup = fulfillment === "pickup";
  const [method, setMethod] = useState<"pix" | "card">("pix");
  const [installmentsDraft, setInstallments] = useState(1);
  const cardForm = useRef<CardFormHandle>(null);
  const [saved, setSaved] = useState<SavedCheckout | null>(null);
  const [contactDraft, setContact] = useState<Contact | null>(null);
  const [addressDraft, setAddress] = useState<Address | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [couponDraft, setCoupon] = useState<CouponOffer | null>(null);
  // Assinante: pod do mês e desconto do 2º pod entram sozinhos e não acumulam com cupom.
  const benefit = useSubscriberBenefit(customer?.id);
  const perk = applySubscription(benefit, items);
  const coupon = perk.discount > 0 ? null : couponDraft;

  // Dados do aparelho só existem no navegador: carrega depois de montar.
  useEffect(() => {
    const t = setTimeout(() => {
      setSaved(savedCheckout());
    }, 0);
    return () => clearTimeout(t);
  }, []);

  const contact = contactDraft ?? saved?.contact ?? (customer ? { name: customer.name, phone: customer.phone, email: customer.email } : EMPTY_CONTACT);
  const address = addressDraft ?? saved?.address ?? customer?.address ?? EMPTY_ADDRESS;
  const identified = isContactComplete(contact);
  const delivery = useDeliveryQuote(address, total - perk.discount, identified && !pickup);
  // Com cupom de frete grátis, a entrega cotada aparece zerada. Retirada não tem frete.
  const applied = applyCoupon(coupon, total, delivery?.quote ?? { fee: 0, distanceKm: 0, durationMin: 0, free: false });
  const quote = pickup ? undefined : delivery?.quote && applied.delivery;
  // Pronto para pagar: com o frete calculado, ou retirada (só precisa dos dados).
  const addressError = pickup ? null : deliveryAddressError(address);
  const ready = pickup ? identified : !!quote && !addressError;
  const pickupCouponError = pickup && coupon?.kind === "free_shipping" ? "Cupom de frete grátis não vale para retirada no local (ela já é sem frete)." : null;
  // Mesma conta do servidor (lib/orders.ts), para a taxa sair igual nos dois lados.
  const orderTotal = couponBase(total, applied.productDiscount + perk.discount, quote?.fee ?? 0);
  // Parcelas e taxa de processamento pela tabela do admin (o servidor confere de novo).
  const installments = paymentFees ? Math.min(installmentsDraft, maxInstallmentsFor(paymentFees, orderTotal)) : 1;
  const charge = paymentFees && paymentFee(paymentFees, orderTotal, method, method === "card" ? installments : 1);
  const grandTotal = charge?.total ?? orderTotal;
  // Pod do mês ou cupom de 100% com retirada no local: nada a pagar.
  const free = ready && grandTotal === 0;

  if (items.length === 0 && !submitting) {
    return (
      <div className="mx-auto flex max-w-md flex-col items-center gap-4 px-4 py-20 text-center text-muted">
        <ShoppingBag className="size-14 text-line" />
        Seu carrinho está vazio.
        <Link href="/" className="btn-brand">Ver produtos</Link>
      </div>
    );
  }

  async function placeOrder() {
    setSubmitting(true);
    setError(null);
    let card;
    if (method === "card" && !free) {
      try {
        card = await cardForm.current!.tokenize();
      } catch (e) {
        setSubmitting(false);
        return setError((e as Error).message);
      }
    }
    const res = await fetch("/api/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: items.map(({ slug, flavor, qty }) => ({ slug, flavor, qty })),
        contact,
        fulfillment,
        ...(!pickup && { address }),
        method: free ? "pix" : method,
        card,
        coupon: coupon?.code,
        expectedTotal: grandTotal,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (res.status === 409) refreshStoreInfo();
      setSubmitting(false);
      return setError(data.error ?? "Não foi possível finalizar o pedido");
    }
    rememberOrder(data.order.id);
    saveCheckout({ contact, address });
    router.push(`/pedido/${data.order.id}`);
    cart.clear();
  }

  return (
    <div className="mx-auto max-w-5xl px-4 pt-6">
      <h1 className="font-display text-3xl">Checkout</h1>
      <div className="mt-6 grid gap-5 lg:grid-cols-[1fr_380px] lg:items-start">
        <div className="flex flex-col gap-5">
          {/* 1. Contato */}
          <Step n={1} title="Seus dados" done={identified}>
            <div className="grid gap-3 sm:grid-cols-2">
              <label>
                <span className="mb-1.5 block text-sm font-medium text-muted">WhatsApp</span>
                <span className="relative block">
                  <WhatsAppIcon className="pointer-events-none absolute left-4 top-1/2 size-5 -translate-y-1/2 text-[#25D366]" />
                  <input
                    className="input pl-12!"
                    inputMode="tel"
                    autoComplete="tel-national"
                    placeholder="(12) 99999-9999"
                    value={formatPhone(contact.phone)}
                    onChange={(e) => setContact({ ...contact, phone: onlyDigits(e.target.value).slice(0, 11) })}
                  />
                </span>
              </label>
              <label>
                <span className="mb-1.5 block text-sm font-medium text-muted">Nome</span>
                <span className="relative block">
                  <User className="pointer-events-none absolute left-4 top-1/2 size-5 -translate-y-1/2 text-muted" />
                  <input className="input pl-12!" autoComplete="name" placeholder="Como te chamamos?" value={contact.name} onChange={(e) => setContact({ ...contact, name: e.target.value })} />
                </span>
              </label>
              <label className="sm:col-span-2">
                <span className="mb-1.5 block text-sm font-medium text-muted">E-mail</span>
                <span className="relative block">
                  <Mail className="pointer-events-none absolute left-4 top-1/2 size-5 -translate-y-1/2 text-muted" />
                  <input
                    className="input pl-12!"
                    type="email"
                    inputMode="email"
                    autoComplete="email"
                    placeholder="voce@email.com"
                    value={contact.email ?? ""}
                    onChange={(e) => setContact({ ...contact, email: e.target.value.trim() })}
                  />
                </span>
                <span className="mt-1 block text-xs text-muted">O Mercado Pago envia o comprovante do pagamento para este e-mail.</span>
              </label>
            </div>
            <p className="mt-3 text-xs text-muted">
              Sem cadastro: você acompanha o pedido pelo WhatsApp em <Link href="/pedidos" className="text-white underline-offset-4 hover:underline">Meus pedidos</Link>.
              {!customer && <> Tem conta? <Link href="/entrar?next=/checkout" className="text-brand">Entrar</Link></>}
            </p>
          </Step>

          {/* 2. Endereço */}
          <Step n={2} title="Entrega ou retirada" done={ready} disabled={!identified}>
            <div className="mb-4 grid grid-cols-2 gap-1.5 rounded-2xl bg-surface-2 p-1.5">
              {([
                { id: "delivery", label: "Entrega", icon: Bike },
                { id: "pickup", label: "Retirar no local", icon: Store },
              ] as const).map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  onClick={() => setFulfillment(id)}
                  className={`relative flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold transition ${fulfillment === id ? "text-black" : "text-muted"}`}
                >
                  {fulfillment === id && <motion.span layoutId="fulfillment-tab" className="absolute inset-0 rounded-xl bg-brand" />}
                  <Icon className="relative size-4" />
                  <span className="relative">{label}</span>
                </button>
              ))}
            </div>
            {pickup ? (
              <div className="flex gap-4 rounded-2xl border border-leaf/30 bg-leaf/5 p-4 text-sm">
                <Store className="size-10 shrink-0 text-leaf" />
                <div>
                  <p className="font-semibold">Retirada no local • <span className="text-leaf">sem frete</span></p>
                  <p className="mt-1 text-muted">
                    Assim que o pagamento for confirmado, você recebe no WhatsApp o contato da loja para combinar o horário e o local da retirada.
                  </p>
                  {storeStatus && !storeStatus.open && (
                    <p className="mt-2 text-xs text-brand">
                      A loja está fechada agora{storeStatus.opensAt && ` (abre ${formatOpening(storeStatus.opensAt)})`}: a retirada é combinada para depois da abertura.
                    </p>
                  )}
                </div>
              </div>
            ) : (
            <>
            <p className="-mt-2 mb-3 text-sm text-muted">Digite o CEP: a gente acha a rua, você só completa número, tipo e complemento.</p>
            <AddressFields value={address} onChange={setAddress} withKind />
            <AnimatePresence mode="wait" initial={false}>
              {delivery && (
                <motion.div
                  key={delivery.loading ? "loading" : delivery.error ? "error" : "ok"}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  className="mt-4"
                >
                  {delivery.loading ? (
                    <div className="flex items-center gap-3 rounded-2xl bg-surface-2 p-4 text-sm text-muted">
                      <Loader2 className="size-5 animate-spin text-brand" /> Calculando entrega…
                    </div>
                  ) : delivery.error ? (
                    <p className="rounded-2xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-300">{delivery.error}</p>
                  ) : quote && (
                    <div className="flex items-center gap-4 rounded-2xl border border-brand/40 bg-brand/5 p-4">
                      <motion.span
                        initial={{ x: -24, opacity: 0 }}
                        animate={{ x: 0, opacity: 1 }}
                        transition={{ type: "spring", damping: 14 }}
                        className="grid size-11 shrink-0 place-items-center rounded-xl bg-brand text-black"
                      >
                        <Bike className="size-6" />
                      </motion.span>
                      <div className="min-w-0 flex-1 text-sm">
                        <p className="font-semibold">Entrega via motoboy</p>
                        <p className="text-muted">
                          {quote.distanceKm.toLocaleString("pt-BR", { maximumFractionDigits: 1 })} km • ~{quote.durationMin} min de trajeto
                        </p>
                        {!quote.free && (quote.surge ?? 1) > 1 && (
                          <p className="text-xs text-brand">{delivery.preorder ? "Frete com tarifa dinâmica" : "Horário de pico: frete com tarifa dinâmica"}</p>
                        )}
                      </div>
                      <span className={`font-display text-lg ${quote.free ? "text-leaf" : "text-brand"}`}>{quote.free ? "Grátis" : brl(quote.fee)}</span>
                    </div>
                  )}
                  {quote && delivery.preorder && (
                    <div className="mt-3 flex gap-3 rounded-2xl border border-line bg-surface-2 p-4 text-sm">
                      <Clock className="size-5 shrink-0 text-brand" />
                      <div>
                        <p className="font-semibold">Loja fechada: seu pedido será uma encomenda</p>
                        <p className="mt-0.5 text-muted">
                          Enviamos assim que a loja abrir{delivery.preorder.opensAt && ` (${formatOpening(delivery.preorder.opensAt)})`} — se der, sai antes.
                        </p>
                      </div>
                    </div>
                  )}
                  {quote && addressError && (
                    <p className="mt-3 rounded-2xl border border-brand/40 bg-brand/5 p-3 text-sm text-brand">{addressError} para continuar.</p>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
            </>
            )}
          </Step>

          {/* 3. Pagamento */}
          <Step n={3} title="Pagamento" disabled={!ready}>
            {free ? (
              <div className="flex gap-4 rounded-2xl border border-leaf/30 bg-leaf/5 p-4 text-sm">
                <Repeat className="size-10 shrink-0 text-leaf" />
                <div>
                  <p className="font-semibold">Nada a pagar</p>
                  <p className="mt-1 text-muted">{perk.discount > 0 ? "Este pedido é o pod do mês da sua assinatura, com retirada no local." : "O cupom cobre o valor total deste pedido."}</p>
                </div>
              </div>
            ) : (
            <>
            <div className="grid grid-cols-2 gap-1.5 rounded-2xl bg-surface-2 p-1.5">
              {([
                { id: "pix", label: "PIX", icon: QrCode },
                { id: "card", label: "Cartão de crédito", icon: CreditCard },
              ] as const).map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  onClick={() => setMethod(id)}
                  className={`relative flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold transition ${method === id ? "text-black" : "text-muted"}`}
                >
                  {method === id && <motion.span layoutId="pay-tab" className="absolute inset-0 rounded-xl bg-brand" />}
                  <Icon className="relative size-4" />
                  <span className="relative">{label}</span>
                </button>
              ))}
            </div>

            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={method}
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                transition={{ duration: 0.2 }}
                className="mt-5"
              >
                {method === "pix" ? (
                  <div className="flex gap-4 rounded-2xl border border-leaf/30 bg-leaf/5 p-4 text-sm">
                    <QrCode className="size-10 shrink-0 text-leaf" />
                    <div>
                      <p className="font-semibold">Pagamento instantâneo</p>
                      <p className="mt-1 text-muted">
                        Ao finalizar, geramos um QR Code e o código copia e cola. O pagamento é confirmado na hora e o PIX expira em 30 minutos.
                      </p>
                    </div>
                  </div>
                ) : paymentFees ? (
                  <CardForm ref={cardForm} total={orderTotal} fees={paymentFees} installments={installments} onInstallments={setInstallments} />
                ) : (
                  <div className="h-96 animate-pulse rounded-2xl bg-surface-2" />
                )}
              </motion.div>
            </AnimatePresence>
            </>
            )}
          </Step>
        </div>

        {/* Resumo */}
        <aside className="card p-5 lg:sticky lg:top-20">
          <h2 className="font-semibold">Resumo ({count} {count === 1 ? "item" : "itens"})</h2>
          <ul className="mt-4 flex max-h-72 flex-col gap-3 overflow-y-auto">
            {items.map((i) => (
              <li key={i.slug + i.flavor} className="flex items-center gap-3 text-sm">
                <Image src={i.image} alt="" width={48} height={48} className="size-12 rounded-xl bg-white object-contain" />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{i.qty}× {i.name}</p>
                  <p className="text-muted">{i.flavor}</p>
                </div>
                <span className="flex flex-col items-end leading-tight">
                  {i.compareAt && <OldPrice value={i.compareAt * i.qty} className="text-xs" />}
                  <span>{brl(i.price * i.qty)}</span>
                </span>
              </li>
            ))}
          </ul>
          {savings > 0 && (
            <p className="mt-3 flex items-center justify-between rounded-2xl bg-leaf/10 px-3 py-2 text-sm font-semibold text-leaf">
              <span>Você está economizando</span>
              <span>{brl(savings)}</span>
            </p>
          )}
          {perk.discount > 0 ? (
            <p className="mt-4 flex items-center gap-3 rounded-2xl border border-leaf/40 bg-leaf/5 p-3 text-sm">
              <Repeat className="size-5 shrink-0 text-leaf" />
              <span>Benefícios da sua assinatura aplicados. <span className="text-muted">Não acumulam com cupom.</span></span>
            </p>
          ) : (
            <CouponField coupon={coupon} phone={contact.phone} onChange={setCoupon} />
          )}
          {pickupCouponError && <p className="mt-2 text-sm text-red-300">{pickupCouponError}</p>}
          <div className="mt-4 flex flex-col gap-1.5 border-t border-line pt-4 text-sm">
            <div className="flex justify-between text-muted"><span>Subtotal</span><span>{brl(total)}</span></div>
            <div className="flex justify-between text-muted">
              <span>{pickup ? "Retirada no local" : "Entrega"}</span>
              <span>{pickup ? <span className="font-semibold text-leaf">Grátis</span> : quote ? (quote.free ? <span className="font-semibold text-leaf">Grátis</span> : brl(quote.fee)) : delivery?.loading ? "Calculando…" : "Informe o endereço"}</span>
            </div>
            {perk.freePod > 0 && (
              <div className="flex justify-between text-leaf"><span>Pod do mês (assinatura)</span><span>−{brl(perk.freePod)}</span></div>
            )}
            {perk.secondPod > 0 && benefit && (
              <div className="flex justify-between text-leaf"><span>2º pod do assinante ({percentLabel(benefit.percent)})</span><span>−{brl(perk.secondPod)}</span></div>
            )}
            {coupon && (
              <div className="flex justify-between text-leaf">
                <span>Cupom {coupon.code}</span>
                <span>{coupon.kind !== "free_shipping" ? `−${brl(applied.productDiscount)}` : pickup ? "—" : "Frete grátis"}</span>
              </div>
            )}
            {ready && charge && charge.fee > 0 && (
              <div className="flex justify-between text-muted"><span>Taxa de processamento ({charge.percent.toLocaleString("pt-BR")}%)</span><span>{brl(charge.fee)}</span></div>
            )}
            <div className="mt-2 flex items-end justify-between">
              <span className="font-semibold">Total</span>
              <span className="font-display text-2xl text-brand">{brl(grandTotal)}</span>
            </div>
            {ready && method === "card" && installments > 1 && (
              <p className="text-right text-xs text-muted">em {installments}x de {brl(Math.round((grandTotal / installments) * 100) / 100)}</p>
            )}
          </div>

          <AnimatePresence>
            {error && (
              <motion.p
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto", x: [0, -8, 8, -4, 4, 0] }}
                exit={{ opacity: 0, height: 0 }}
                className="mt-4 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-300"
              >
                {error}
              </motion.p>
            )}
          </AnimatePresence>

          <button
            onClick={placeOrder}
            disabled={!identified || !ready || !!pickupCouponError || !paymentFees || submitting}
            className="btn-brand mt-5 w-full text-lg"
          >
            {submitting ? <Loader2 className="size-5 animate-spin" /> : <Lock className="size-4" />}
            {free ? "Confirmar pedido" : `${!pickup && delivery?.preorder ? "Encomendar" : method === "pix" ? "Gerar PIX" : "Pagar"} ${brl(grandTotal)}`}
          </button>
          <p className="mt-3 text-center text-xs text-muted">Pagamento processado com segurança pelo Mercado Pago.</p>
        </aside>
      </div>
    </div>
  );
}

function Step({ n, title, done, disabled, children }: { n: number; title: string; done?: boolean; disabled?: boolean; children: React.ReactNode }) {
  return (
    <section className={`card p-5 transition ${disabled ? "pointer-events-none opacity-40" : ""}`}>
      <h2 className="mb-4 flex items-center gap-3 font-semibold">
        <span className={`grid size-7 place-items-center rounded-full text-sm font-bold ${done ? "bg-leaf text-black" : "bg-brand text-black"}`}>
          {done ? "✓" : n}
        </span>
        {title}
      </h2>
      {children}
    </section>
  );
}

// Um cupom por pedido: aplicar outro troca o atual. O servidor confere de novo ao criar o pedido.
function CouponField({ coupon, phone, onChange }: { coupon: CouponOffer | null; phone: string; onChange: (c: CouponOffer | null) => void }) {
  const [code, setCode] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function apply(e: React.FormEvent) {
    e.preventDefault();
    if (!code.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/coupons", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, phone: [10, 11].includes(onlyDigits(phone).length) ? onlyDigits(phone) : undefined }),
      });
      const data = await res.json();
      if (!res.ok) return setError(data.error ?? "Cupom inválido");
      onChange(data.coupon);
      setCode("");
    } catch {
      setError("Não foi possível conferir o cupom. Tente novamente.");
    } finally {
      setLoading(false);
    }
  }

  if (coupon)
    return (
      <div className="mt-4 flex items-center gap-3 rounded-2xl border border-leaf/40 bg-leaf/5 p-3 text-sm">
        <Ticket className="size-5 shrink-0 text-leaf" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono font-semibold">{coupon.code}</p>
          <p className="text-xs text-muted">{couponLabel(coupon)} aplicado</p>
        </div>
        <button type="button" onClick={() => onChange(null)} aria-label="Remover cupom" className="grid size-9 place-items-center rounded-xl text-muted hover:bg-surface-2 hover:text-white">
          <X className="size-4" />
        </button>
      </div>
    );

  return (
    <form onSubmit={apply} className="mt-4">
      <div className="flex gap-2">
        <span className="relative block min-w-0 flex-1">
          <Ticket className="pointer-events-none absolute left-4 top-1/2 size-5 -translate-y-1/2 text-muted" />
          <input
            className="input py-2.5! pl-12! font-mono uppercase"
            placeholder="Cupom de desconto"
            aria-label="Cupom de desconto"
            value={code}
            maxLength={30}
            onChange={(e) => {
              setCode(e.target.value.toUpperCase().replace(/\s/g, ""));
              setError(null);
            }}
          />
        </span>
        <button disabled={loading || !code.trim()} className="btn-ghost shrink-0 px-4! py-2.5! text-sm">
          {loading ? <Loader2 className="size-4 animate-spin" /> : "Aplicar"}
        </button>
      </div>
      {error && <p className="mt-1.5 text-sm text-red-300">{error}</p>}
    </form>
  );
}
