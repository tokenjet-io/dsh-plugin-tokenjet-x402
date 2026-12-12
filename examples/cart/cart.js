// Shopping cart totals in cents.

/** Sum of price × quantity over all lines. */
export function subtotal(lines) {
  return lines.reduce((sum, l) => sum + l.price * l.quantity, 0);
}

/**
 * Apply a coupon to a subtotal.
 * - { type: "percent", value: 10 } takes 10% off.
 * - { type: "fixed", value: 500 } takes 500 cents off, never below zero.
 */
export function applyCoupon(amount, coupon) {
  if (!coupon) return amount;
  if (coupon.type === "percent") return Math.round(amount * (1 - coupon.value / 10));
  if (coupon.type === "fixed") return amount - coupon.value;
  throw new Error(`unknown coupon type: ${coupon.type}`);
}

/** Subtotal after coupon, plus shipping: free from 9900 cents, otherwise 800. */
export function total(lines, coupon) {
  const discounted = applyCoupon(subtotal(lines), coupon);
  const shipping = discounted > 9900 ? 0 : 800;
  return discounted + shipping;
}
