"use client";

import Image from "next/image";
import Link from "next/link";
import { useState } from "react";
import { motion } from "motion/react";
import { AlertCircle, ChevronRight, DollarSign, Package, Receipt, ShoppingCart, Truck, Users } from "lucide-react";
import { useAdminData } from "@/lib/admin-client";
import { brl, formatDate } from "@/lib/format";
import type { Order } from "@/lib/types";
import { StatusBadge } from "@/components/OrderStatus";
import { PageTitle } from "@/components/admin/ui";

type Stats = {
  today: string; from: string; to: string;
  revenue: number; paidOrders: number; ticket: number; orders: number;
  awaitingPayment: number; toShip: number; customers: number; activeProducts: number;
  granularity: Granularity;
  series: Point[];
  topProducts: { name: string; qty: number; total: number }[];
  recent: (Order & { customer: { name: string } | null })[];
};

type Granularity = "hour" | "day" | "month";
type Point = { key: string; total: number };
type Preset = "hoje" | "semana" | "mes" | "custom";

const PRESETS: { id: Preset; label: string }[] = [
  { id: "hoje", label: "Hoje" },
  { id: "semana", label: "Semana" },
  { id: "mes", label: "Mês" },
  { id: "custom", label: "Personalizado" },
];

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const shortDay = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

export default function DashboardPage() {
  const [preset, setPreset] = useState<Preset>("mes");
  // As datas dos atalhos são resolvidas no servidor (horário de Brasília); aqui só o intervalo personalizado.
  const [custom, setCustom] = useState({ from: "", to: "" });
  const { data } = useAdminData<Stats>(
    preset === "custom" ? `/api/admin/stats?from=${custom.from}&to=${custom.to}` : `/api/admin/stats?period=${preset}`,
  );

  if (!data)
    return (
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {Array.from({ length: 8 }, (_, i) => <div key={i} className="card h-28 animate-pulse" />)}
      </div>
    );

  const tiles = [
    { label: "Faturamento", value: brl(data.revenue), sub: `${data.paidOrders} ${data.paidOrders === 1 ? "pedido pago" : "pedidos pagos"}`, icon: DollarSign, href: "/admin/pedidos" },
    { label: "Pedidos", value: data.orders, sub: "feitos no período", icon: Receipt, href: "/admin/pedidos" },
    { label: "Ticket médio", value: brl(data.ticket), sub: "por pedido pago", icon: ShoppingCart },
    { label: "Para enviar", value: data.toShip, sub: "pagos ou em separação", icon: Truck, href: "/admin/pedidos?status=pago", alert: data.toShip > 0 },
    { label: "Aguardando PIX", value: data.awaitingPayment, sub: "pagamento pendente", icon: AlertCircle, href: "/admin/pedidos?status=aguardando_pagamento" },
    { label: "Clientes", value: data.customers, sub: "cadastrados", icon: Users, href: "/admin/clientes" },
    { label: "Produtos ativos", value: data.activeProducts, sub: "visíveis na loja", icon: Package, href: "/admin/produtos" },
  ];

  return (
    <>
      <PageTitle title="Dashboard" subtitle="Visão geral da loja" />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="flex gap-1 rounded-xl border border-line bg-surface p-1" role="group" aria-label="Período do relatório">
          {PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              aria-pressed={preset === p.id}
              onClick={() => {
                if (p.id === "custom") setCustom({ from: data.from, to: data.to });
                setPreset(p.id);
              }}
              className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition ${preset === p.id ? "bg-brand text-black" : "text-muted hover:text-white"}`}
            >
              {p.label}
            </button>
          ))}
        </div>
        {preset === "custom" && (
          <div className="flex items-center gap-2 text-sm text-muted">
            <input
              type="date"
              aria-label="Data inicial"
              className="input w-auto py-1.5"
              value={custom.from}
              max={custom.to}
              onChange={(e) => DAY_RE.test(e.target.value) && setCustom({ ...custom, from: e.target.value })}
            />
            até
            <input
              type="date"
              aria-label="Data final"
              className="input w-auto py-1.5"
              value={custom.to}
              min={custom.from}
              max={data.today}
              onChange={(e) => DAY_RE.test(e.target.value) && setCustom({ ...custom, to: e.target.value })}
            />
          </div>
        )}
        <span className="text-xs text-muted">
          {data.from === data.to ? shortDay(data.from) : `${shortDay(data.from)} a ${shortDay(data.to)}`}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {tiles.map((t, i) => {
          const body = (
            <>
              <div className="flex items-center justify-between text-muted">
                <span className="text-xs font-medium sm:text-sm">{t.label}</span>
                <t.icon className={`size-4 ${t.alert ? "text-brand" : ""}`} />
              </div>
              <p className="mt-2 truncate font-display text-xl sm:text-2xl">{t.value}</p>
              <p className="mt-0.5 text-xs text-muted">{t.sub}</p>
            </>
          );
          return (
            <motion.div key={t.label} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04 }}>
              {t.href ? (
                <Link href={t.href} className={`card block p-4 transition hover:border-brand/50 ${t.alert ? "border-brand/40" : ""}`}>{body}</Link>
              ) : (
                <div className="card p-4">{body}</div>
              )}
            </motion.div>
          );
        })}
      </div>

      <div className="mt-5 grid gap-5 lg:grid-cols-[1.4fr_1fr]">
        <section className="card p-5">
          <h2 className="font-semibold">Faturamento no período</h2>
          <p className="text-xs text-muted">Pedidos pagos, por {{ hour: "hora", day: "dia", month: "mês" }[data.granularity]}</p>
          <RevenueChart key={`${data.from}-${data.to}`} series={data.series} granularity={data.granularity} />
        </section>
        <section className="card p-5">
          <h2 className="mb-4 font-semibold">Mais vendidos</h2>
          {data.topProducts.length === 0 ? (
            <p className="text-sm text-muted">Nenhuma venda no período.</p>
          ) : (
            <ol className="flex flex-col gap-3">
              {data.topProducts.map((p, i) => (
                <li key={p.name} className="flex items-center gap-3 text-sm">
                  <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-surface-2 text-xs font-bold text-muted">{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  <span className="text-muted">{p.qty} un.</span>
                  <span className="w-24 text-right font-semibold">{brl(p.total)}</span>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>

      <section className="card mt-5 p-5">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="font-semibold">Pedidos recentes</h2>
          <Link href="/admin/pedidos" className="text-sm font-semibold text-brand">Ver todos</Link>
        </div>
        {data.recent.length === 0 ? (
          <p className="text-sm text-muted">Nenhum pedido ainda.</p>
        ) : (
          <ul className="divide-y divide-line">
            {data.recent.map((o) => (
              <li key={o.id}>
                <Link href={`/admin/pedidos?id=${o.id}`} className="flex items-center gap-3 py-3 text-sm">
                  <Image src={o.items[0].image} alt="" width={40} height={40} className="size-10 rounded-lg bg-white object-contain" />
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold">#{o.code} <span className="font-normal text-muted">• {o.customer?.name ?? "—"}</span></p>
                    <p className="text-xs text-muted">{formatDate(o.createdAt)}</p>
                  </div>
                  <span className="hidden sm:block"><StatusBadge status={o.status} /></span>
                  <span className="font-semibold">{brl(o.total)}</span>
                  <ChevronRight className="size-4 text-muted" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

const MONTHS = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

// Rótulo de um ponto do gráfico: "14h", "05/03" (ou dia da semana em períodos curtos), "mar/26".
function pointLabel(key: string, granularity: Granularity, short: boolean) {
  if (granularity === "hour") return `${Number(key.slice(11, 13))}h`;
  if (granularity === "month") return `${MONTHS[Number(key.slice(5, 7)) - 1]}/${key.slice(2, 4)}`;
  if (short) return new Date(`${key}T12:00:00Z`).toLocaleDateString("pt-BR", { weekday: "short", timeZone: "UTC" }).replace(".", "");
  return shortDay(key);
}

function RevenueChart({ series, granularity }: { series: Point[]; granularity: Granularity }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(...series.map((d) => d.total), 1);
  const peak = series.reduce((best, d, i) => (d.total > series[best].total ? i : best), 0);
  const short = series.length <= 7;
  const gap = series.length > 14 ? "gap-0.5" : "gap-2";
  // Com muitas barras, mostra só alguns rótulos no eixo.
  const every = Math.ceil(series.length / 8);
  const tip = (d: Point) => (short && granularity === "day" ? brl(d.total) : `${pointLabel(d.key, granularity, false)} • ${brl(d.total)}`);

  return (
    <div className="mt-4">
      <div className={`relative flex h-44 items-end border-b border-line ${gap}`} role="img" aria-label="Faturamento no período">
        {series.map((d, i) => {
          const h = (d.total / max) * 100;
          return (
            <div
              key={d.key}
              className="relative flex h-full flex-1 cursor-default items-end justify-center"
              onMouseEnter={() => setHover(i)}
              onMouseLeave={() => setHover(null)}
              onTouchStart={() => setHover(i)}
            >
              {(hover === i || (hover === null && i === peak && d.total > 0)) && (
                <span
                  className={`absolute z-10 whitespace-nowrap rounded-lg border border-line bg-surface-2 px-2 py-1 text-xs font-semibold shadow-lg ${i < series.length / 4 ? "left-0" : i >= (series.length * 3) / 4 ? "right-0" : ""}`}
                  style={{ bottom: `calc(${h}% + 6px)` }}
                >
                  {tip(d)}
                </span>
              )}
              <motion.div
                initial={{ height: 0 }}
                animate={{ height: `${Math.max(h, d.total ? 2 : 0)}%` }}
                transition={{ delay: 0.1 + Math.min(i * 0.02, 0.4), type: "spring", damping: 20 }}
                className={`w-full max-w-10 rounded-t-[4px] transition-opacity ${hover !== null && hover !== i ? "opacity-50" : ""} bg-brand`}
              />
            </div>
          );
        })}
      </div>
      <div className={`mt-2 flex ${gap}`}>
        {series.map((d, i) => (
          <span key={d.key} className="relative h-4 flex-1 text-[11px] capitalize text-muted">
            {i % every === 0 && <span className="absolute left-1/2 -translate-x-1/2 whitespace-nowrap">{pointLabel(d.key, granularity, short)}</span>}
          </span>
        ))}
      </div>
      <table className="sr-only">
        <caption>Faturamento no período</caption>
        <tbody>{series.map((d) => <tr key={d.key}><th>{pointLabel(d.key, granularity, false)}</th><td>{brl(d.total)}</td></tr>)}</tbody>
      </table>
    </div>
  );
}
