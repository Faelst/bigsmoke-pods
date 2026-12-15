import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { ChevronLeft, Droplets, Wind } from "lucide-react";
import { getActiveProduct, listActiveProducts } from "@/lib/catalog";
import { brl } from "@/lib/format";
import { maxInstallmentsFor } from "@/lib/payment-fees";
import { getPaymentFees } from "@/lib/settings";
import { DiscountTag, OldPrice } from "@/components/Discount";
import { AddToCart } from "./AddToCart";

export async function generateMetadata({ params }: PageProps<"/produto/[slug]">): Promise<Metadata> {
  await connection();
  const product = await getActiveProduct((await params).slug);
  return { title: product?.name, description: product?.description };
}

export default function ProductPage({ params }: PageProps<"/produto/[slug]">) {
  return (
    <Suspense fallback={<div className="mx-auto mt-10 aspect-square max-w-md animate-pulse rounded-[2rem] bg-surface" />}>
      <ProductContent params={params} />
    </Suspense>
  );
}

async function ProductContent({ params }: { params: PageProps<"/produto/[slug]">["params"] }) {
  await connection();
  const product = await getActiveProduct((await params).slug);
  if (!product) notFound();
  const related = (await listActiveProducts()).filter((p) => p.slug !== product.slug).slice(0, 4);
  // Parcelamento pelas faixas do admin (o valor final depende do carrinho e da entrega).
  const fees = await getPaymentFees();
  const installments = maxInstallmentsFor(fees, product.price);
  const firstTier = fees.tiers[0];

  return (
    <div className="mx-auto max-w-6xl px-4 pt-4">
      <Link href="/" className="inline-flex items-center gap-1 text-sm text-muted hover:text-white">
        <ChevronLeft className="size-4" /> Voltar
      </Link>
      <div className="mt-4 grid gap-6 md:grid-cols-2 md:gap-10">
        <div className="relative aspect-square overflow-hidden rounded-[2rem] bg-white">
          <div className="absolute inset-x-10 bottom-0 h-1/3 rounded-full bg-brand/30 blur-3xl" />
          <Image src={product.image} alt={product.name} fill priority sizes="(min-width: 768px) 50vw, 100vw" className="object-contain p-6" />
        </div>
        <div className="flex flex-col">
          <span className="text-xs font-semibold uppercase tracking-[0.2em] text-leaf">{product.brand}</span>
          <h1 className="mt-1 font-display text-3xl leading-tight md:text-4xl">{product.name}</h1>
          {product.compareAt && (
            <p className="mt-3 flex items-center gap-2">
              <OldPrice value={product.compareAt} className="text-lg" />
              <DiscountTag price={product.price} compareAt={product.compareAt} className="px-2.5! py-1! text-xs!" />
            </p>
          )}
          <p className={`${product.compareAt ? "mt-1" : "mt-3"} font-display text-3xl text-brand`}>{brl(product.price)}</p>
          {product.compareAt && (
            <p className="mt-1 text-sm font-semibold text-leaf">Você economiza {brl(product.compareAt - product.price)}</p>
          )}
          {installments > 1 ? (
            <p className="mt-1 text-sm text-muted">ou em até {installments}x no cartão</p>
          ) : (
            firstTier && <p className="mt-1 text-sm text-muted">Parcele no cartão em compras a partir de {brl(firstTier.minTotal)}</p>
          )}
          <div className="mt-5 grid grid-cols-2 gap-3">
            <div className="card flex items-center gap-3 p-4">
              <Wind className="size-6 text-brand" />
              <div><p className="text-xs text-muted">Puffs</p><p className="font-semibold">{product.puffs}</p></div>
            </div>
            <div className="card flex items-center gap-3 p-4">
              <Droplets className="size-6 text-leaf" />
              <div><p className="text-xs text-muted">Capacidade</p><p className="font-semibold">{product.capacity}</p></div>
            </div>
          </div>
          <p className="mt-5 text-white/80">{product.description}</p>
          <AddToCart product={product} />
        </div>
      </div>

      <h2 className="mt-14 font-display text-xl">Você também pode curtir</h2>
      <div className="no-scrollbar -mx-4 mt-4 flex snap-x gap-3 overflow-x-auto px-4 pb-2">
        {related.map((p) => (
          <Link key={p.slug} href={`/produto/${p.slug}`} className="card w-40 shrink-0 snap-start overflow-hidden transition hover:border-brand/50 sm:w-52">
            <div className="relative aspect-square bg-white">
              <Image src={p.image} alt={p.name} fill sizes="208px" className="object-contain p-3" />
            </div>
            <div className="p-3">
              <p className="line-clamp-1 text-sm font-semibold">{p.name}</p>
              <p className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-display text-brand">{brl(p.price)}</span>
                <OldPrice value={p.compareAt} className="text-xs" />
              </p>
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}
