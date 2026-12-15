import "server-only";
import { randomUUID } from "crypto";
import { query, transaction, type Schema } from "./db";
import { compareAtPrice, normalize, slugify } from "./products";
import { forSale, reservedQty, withReserved } from "./stock";
import type { Flavor, Product, ProductDiscount } from "./types";

const inStock = (p: Product) => p.flavors.some((f) => f.stock > 0);

// Vitrine: primeiro o que tem estoque disponível, depois os esgotados; em cada grupo, do maior
// para o menor preço (e mais estoque primeiro quando o preço empata).
const totalStock = (p: Product) => p.flavors.reduce((s, f) => s + Math.max(0, f.stock), 0);
const byShelf = (a: Product, b: Product) =>
  Number(inStock(b)) - Number(inStock(a)) || b.price - a.price || totalStock(b) - totalStock(a) || a.name.localeCompare(b.name, "pt-BR");

// Na loja, o estoque de cada sabor já vem sem o que está reservado em PIX pendentes, e o preço
// "de" (compareAt) só vem com a opção ligada em Loja.
function shelf(db: Schema) {
  const reserved = reservedQty(db);
  const show = db.settings.showDiscounts === true;
  return (p: Product): Product => {
    const { discount, ...rest } = forSale(p, reserved);
    const compareAt = show ? compareAtPrice(p.price, discount) : undefined;
    return compareAt ? { ...rest, compareAt } : rest;
  };
}

export const listActiveProducts = () => query((db) => db.products.filter((p) => p.active).map(shelf(db)).sort(byShelf));
export const listAllProducts = () =>
  query((db) => {
    const reserved = reservedQty(db);
    return [...db.products].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((p) => withReserved(p, reserved));
  });
export const getActiveProduct = (slug: string) =>
  query((db) => {
    const p = db.products.find((x) => x.slug === slug && x.active);
    return p ? shelf(db)(p) : null;
  });

export class ProductError extends Error {
  constructor(public errors: Record<string, string>, public status = 422) {
    super("product");
  }
}

type ProductInput = Omit<Product, "id" | "slug" | "createdAt">;

export function parseProduct(body: unknown, partial = false) {
  const b = (body ?? {}) as Record<string, unknown>;
  const out: Partial<ProductInput> = {};
  const errors: Record<string, string> = {};
  const has = (k: string) => k in b;
  const text = (k: keyof ProductInput, max: number, required = true) => {
    if (partial && !has(k)) return;
    const v = String(b[k] ?? "").trim().slice(0, max);
    if (required && !v) errors[k] = "Obrigatório";
    (out as Record<string, unknown>)[k] = v;
  };
  text("name", 80);
  text("brand", 40);
  text("puffs", 20, false);
  text("capacity", 20, false);
  text("description", 600, false);
  text("image", 300);
  text("badge", 24, false);
  if (!partial || has("price")) {
    const price = Math.round(Number(b.price) * 100) / 100;
    if (!(price > 0)) errors.price = "Preço inválido";
    out.price = price;
  }
  if (!partial || has("discount")) out.discount = parseDiscount(b.discount, errors);
  if (!partial || has("flavors")) out.flavors = parseFlavors(b.flavors, errors);
  for (const k of ["bestseller", "isNew"] as const) if (!partial || has(k)) out[k] = b[k] === true;
  if (!partial || has("active")) out.active = b.active === undefined ? true : Boolean(b.active);
  if (out.image && !/^\/(products|api\/uploads)\//.test(out.image)) errors.image = "Imagem inválida";
  if (Object.keys(errors).length) throw new ProductError(errors);
  return out;
}

// Desconto de vitrine: vazio ou zero = sem desconto.
function parseDiscount(raw: unknown, errors: Record<string, string>): ProductDiscount | undefined {
  const d = (raw ?? {}) as Record<string, unknown>;
  const value = Math.round(Number(d.value) * 100) / 100;
  if (!value) return undefined;
  if (d.kind !== "percent" && d.kind !== "fixed") errors.discount = "Desconto inválido";
  else if (d.kind === "percent" ? !(value > 0 && value <= 90) : !(value > 0 && value <= 10_000)) errors.discount = d.kind === "percent" ? "Use de 1 a 90%" : "Valor inválido";
  else return { kind: d.kind, value };
  return undefined;
}

// Sabores com a quantidade em estoque de cada um. Erros por linha: flavor{i}.
function parseFlavors(raw: unknown, errors: Record<string, string>): Flavor[] {
  const list = (Array.isArray(raw) ? raw : []).slice(0, 30) as Record<string, unknown>[];
  const seen = new Set<string>();
  const flavors = list.map((f, i) => {
    const name = String(f?.name ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
    const stock = Number(String(f?.stock ?? "").trim() || 0);
    if (!name) errors[`flavor${i}`] = "Informe o nome do sabor";
    else if (seen.has(normalize(name))) errors[`flavor${i}`] = "Sabor repetido";
    else if (!Number.isInteger(stock) || stock < 0 || stock > 99_999) errors[`flavor${i}`] = "Quantidade inválida";
    seen.add(normalize(name));
    return { name, stock: Number.isInteger(stock) && stock > 0 ? stock : 0 };
  });
  if (flavors.length === 0) errors.flavors = "Informe ao menos um sabor";
  return flavors;
}

function uniqueSlug(products: Product[], name: string, ignoreId?: string) {
  const base = slugify(name) || "produto";
  let slug = base;
  for (let i = 2; products.some((p) => p.slug === slug && p.id !== ignoreId); i++) slug = `${base}-${i}`;
  return slug;
}

export function createProduct(input: Partial<ProductInput>) {
  return transaction((db) => {
    const p: Product = {
      ...(input as ProductInput),
      badge: input.badge || undefined,
      id: randomUUID(),
      slug: uniqueSlug(db.products, input.name!),
      createdAt: new Date().toISOString(),
    };
    db.products.push(p);
    return withReserved(p, reservedQty(db));
  });
}

export function updateProduct(id: string, input: Partial<ProductInput>) {
  return transaction((db) => {
    const p = db.products.find((x) => x.id === id);
    if (!p) throw new ProductError({ id: "Produto não encontrado" }, 404);
    Object.assign(p, input);
    if (input.badge === "") delete p.badge;
    return withReserved(p, reservedQty(db));
  });
}

export function deleteProduct(id: string) {
  return transaction((db) => {
    const before = db.products.length;
    db.products = db.products.filter((p) => p.id !== id);
    if (db.products.length === before) throw new ProductError({ id: "Produto não encontrado" }, 404);
  });
}
