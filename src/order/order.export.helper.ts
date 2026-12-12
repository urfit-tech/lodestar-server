export function firstMatchMap<T, K>(items: Array<T>, keyOf: (item: T) => K): Map<K, T> {
  const map = new Map<K, T>();
  for (const item of items) {
    const key = keyOf(item);
    if (!map.has(key)) {
      map.set(key, item);
    }
  }
  return map;
}

export function buildPaymentMethodDisplayMap(
  paymentMethods: Array<{ name: unknown; displayName?: string }>,
): Map<string, string | undefined> {
  const map = new Map<string, string | undefined>();
  for (const pm of paymentMethods) {
    if (typeof pm.name === 'string') {
      const key = pm.name.toLowerCase();
      if (!map.has(key)) {
        map.set(key, pm.displayName);
      }
    }
  }
  return map;
}

export function resolvePaymentMethodDisplay(
  rawMethod: unknown,
  displayMap: Map<string, string | undefined>,
): string {
  if (typeof rawMethod !== 'string') {
    return (rawMethod ?? '') as string;
  }
  const key = rawMethod.toLowerCase();
  if (displayMap.has(key)) {
    return displayMap.get(key) ?? '';
  }
  return rawMethod;
}

export function sumRefundAmount(
  paymentLogs: Array<{ status?: string | null; price?: number | string | null }>,
): number {
  return paymentLogs
    .filter(payment => payment.status === 'REFUND')
    .reduce((total, payment) => total + (parseFloat(payment.price as any) || 0), 0);
}
