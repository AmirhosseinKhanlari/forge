import type { PriceQuote, SellerSettings } from './types';

/**
 * Pricing a print to sell: every cost behind one item (filament, power, machine wear, failed prints,
 * labour, packaging) plus the marketplace's fees, and the price that leaves the margin you want.
 * Pure functions (no Electron), so they are easy to test.
 *
 * Marketplace fees (US, checked December 2026; they change, so the card says to check yours):
 *   Etsy             $0.20 listing + 6.5 % of item + shipping + 3 % + $0.25 payment processing (+15 % offsite ads)
 *   eBay             13.6 % of item + shipping + $0.40 per order ($0.30 at $10 or less)
 *   Shopify          2.9 % + $0.30 card processing (plan fee not included)
 *   Amazon Handmade  15 % referral fee, at least $0.30
 *   Direct           no fees
 */

export const DEFAULT_SELLER: SellerSettings = {
  machineCost: 799,
  machineLifeHours: 5000,
  maintenancePerHour: 0.05,
  failurePct: 5,
  labourPerHour: 20,
  labourMinutes: 10,
  packaging: 0.5,
  marketplace: 'etsy',
  shippingCharged: 0,
  marginPct: 40,
  offsiteAds: false,
};

/** Fees as rate × (price + shipping) + fixed, for a given price (eBay's fixed part depends on the order size). */
export function feeModel(m: SellerSettings['marketplace'], offsiteAds = false): { rate: number; fixed: (orderTotal: number) => number; min?: number; note: string } {
  switch (m) {
    case 'etsy':
      return {
        rate: 0.065 + 0.03 + (offsiteAds ? 0.15 : 0),
        fixed: () => 0.2 + 0.25,
        note: `Etsy: 6.5 % transaction + 3 % + $0.25 processing + $0.20 listing${offsiteAds ? ' + 15 % offsite ads' : ''}`,
      };
    case 'ebay':
      return { rate: 0.136, fixed: (t) => (t > 10 ? 0.4 : 0.3), note: 'eBay: 13.6 % final value fee + $0.40 per order' };
    case 'shopify':
      return { rate: 0.029, fixed: () => 0.3, note: 'Shopify Payments: 2.9 % + $0.30 (plan fee not included)' };
    case 'amazon-handmade':
      return { rate: 0.15, fixed: () => 0, min: 0.3, note: 'Amazon Handmade: 15 % referral fee (min $0.30)' };
    default:
      return { rate: 0, fixed: () => 0, note: 'Direct sale: no marketplace fees' };
  }
}

export function feesFor(price: number, s: SellerSettings): number {
  const f = feeModel(s.marketplace, s.offsiteAds);
  const total = price + s.shippingCharged;
  const fee = f.rate * total + f.fixed(total);
  return Math.max(fee, f.min ?? 0);
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** A friendly price at or just above x: 4.30 -> 4.49, 12.10 -> 12.49, 12.60 -> 12.99, 31 -> 31.49. */
export function friendlyPrice(x: number): number {
  if (x <= 0) return 0;
  const whole = Math.floor(x);
  for (const c of [whole + 0.49, whole + 0.99, whole + 1.49]) if (c >= x - 1e-9) return r2(c);
  return r2(whole + 1.99);
}

/**
 * Price one printed item.
 * print: grams and hours from the slice, filament and electricity cost (Forge's cost estimate), items per plate.
 */
export function quote(
  print: { filamentCost: number; electricityCost: number; hours: number; items?: number; currency: string },
  s: SellerSettings,
): PriceQuote {
  const items = Math.max(1, Math.round(print.items ?? 1));
  const per = (n: number) => n / items;
  const material = per(print.filamentCost);
  const power = per(print.electricityCost);
  const wear = per((print.hours * s.machineCost) / Math.max(1, s.machineLifeHours));
  const maint = per(print.hours * s.maintenancePerHour);
  const fp = Math.min(90, Math.max(0, s.failurePct)) / 100;
  const failures = ((material + power + wear + maint) * fp) / (1 - fp); // reprints of failed ones
  const labour = (s.labourMinutes / 60) * s.labourPerHour;
  const cost = material + power + wear + maint + failures + labour + s.packaging;

  // price P with P - fees(P) - cost = margin × cost, fees linear in P (+ the fixed part)
  const f = feeModel(s.marketplace, s.offsiteAds);
  const solve = (profit: number) => {
    let p = (cost + profit + f.rate * s.shippingCharged + f.fixed(cost + s.shippingCharged)) / Math.max(0.01, 1 - f.rate);
    for (let i = 0; i < 3; i++) p = (cost + profit + f.rate * s.shippingCharged + f.fixed(p + s.shippingCharged)) / Math.max(0.01, 1 - f.rate);
    if (f.min !== undefined) p = Math.max(p, cost + profit + f.min);
    return p;
  };
  const breakEven = solve(0);
  const suggested = friendlyPrice(solve((cost * s.marginPct) / 100));
  const fees = feesFor(suggested, s);
  const profit = suggested - fees - cost;
  return {
    currency: print.currency,
    lines: [
      { label: 'Filament', amount: r2(material) },
      { label: 'Electricity', amount: r2(power) },
      { label: 'Printer wear', amount: r2(wear), note: `${s.machineCost} over ${s.machineLifeHours} h` },
      { label: 'Maintenance', amount: r2(maint) },
      { label: 'Failed prints', amount: r2(failures), note: `${s.failurePct}% reprinted` },
      { label: 'Labour', amount: r2(labour), note: `${s.labourMinutes} min at ${s.labourPerHour}/h` },
      { label: 'Packaging', amount: r2(s.packaging) },
      { label: 'Marketplace fees', amount: r2(fees), note: f.note },
    ],
    costPerItem: r2(cost),
    suggestedPrice: suggested,
    fees: r2(fees),
    profit: r2(profit),
    marginPct: cost > 0 ? Math.round((profit / cost) * 100) : 0,
    breakEvenPrice: r2(breakEven),
    marketplace: s.marketplace,
  };
}
