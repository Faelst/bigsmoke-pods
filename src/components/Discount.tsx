import { brl } from "@/lib/format";
import { discountPercent } from "@/lib/products";

// Preço "de" riscado e selo "-X%": só aparecem quando o produto vem com compareAt.
export function OldPrice({ value, className = "" }: { value?: number; className?: string }) {
  if (!value) return null;
  return (
    <span className={`text-muted line-through ${className}`}>
      <span className="sr-only">De </span>
      {brl(value)}
    </span>
  );
}

export function DiscountTag({ price, compareAt, className = "" }: { price: number; compareAt?: number; className?: string }) {
  const percent = compareAt ? discountPercent(price, compareAt) : 0;
  if (percent < 1) return null;
  return (
    <span className={`inline-flex items-center rounded-full bg-leaf px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-black ${className}`}>
      -{percent}%
    </span>
  );
}
