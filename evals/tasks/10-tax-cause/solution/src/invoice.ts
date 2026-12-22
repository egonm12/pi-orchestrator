import { discountedSubtotal } from "./discount.ts";
export function invoiceTotal(subtotal:number, discount:number, tax:number) { return discountedSubtotal(subtotal, discount) * (1 + tax / 100); }
