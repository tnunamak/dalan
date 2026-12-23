// Prices are whole cents.
export function subtotal(items) {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}

export function applyCoupon(total, coupon) {
  if (!coupon) return total;
  if (coupon.type === 'percent') return total - total * coupon.value / 100;
  return total - coupon.value;
}

export function checkout(items, coupon) {
  return applyCoupon(subtotal(items), coupon);
}
