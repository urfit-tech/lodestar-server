import {
  INVOICE_MAX_RETRY,
  INVOICE_RETRY_DELAYS_MS,
  buildMerchantOrderNo,
  getNextRetryAt,
  parseEzpayTime,
} from './invoice.retry';

describe('buildMerchantOrderNo', () => {
  it('keeps the original rule on the first attempt', () => {
    expect(buildMerchantOrderNo('ABC0101123456789010', 0)).toBe('ABC0101123456789010');
    expect(buildMerchantOrderNo('20260101120000-0a1b2c3d', 0)).toBe('202601011200000a1b2c');
  });

  it('uses a different number on every retry, within 20 characters', () => {
    const numbers = [0, 1, 2, 3, 4].map(attempt => buildMerchantOrderNo('ABC0101123456789010', attempt));

    expect(new Set(numbers).size).toBe(5);
    expect(numbers[1]).toBe('ABC0101123456789010R');
    for (const each of numbers) {
      expect(each.length).toBeLessThanOrEqual(20);
      expect(each).toMatch(/^[0-9A-Za-z_]+$/);
    }
  });

  it('drops leading characters, not the payment sequence, when the number is already 20 characters', () => {
    const retryNo = buildMerchantOrderNo('ABC01011234567891000', 1);

    expect(retryNo).toBe('BC01011234567891000R');
    expect(retryNo.length).toBe(20);
  });

  it('never collides with another payment of the same order', () => {
    // 同一訂單的各筆付款只差最後一碼序號
    const firstPayment = 'ABC0101123456789010';
    const secondPayment = 'ABC0101123456789011';
    const used = new Set<string>();

    for (const paymentNo of [firstPayment, secondPayment]) {
      for (let attempt = 0; attempt < INVOICE_MAX_RETRY; attempt += 1) {
        used.add(buildMerchantOrderNo(paymentNo, attempt));
      }
    }

    expect(used.size).toBe(INVOICE_MAX_RETRY * 2);
  });

  it('refuses to make up a number beyond the supported attempts', () => {
    expect(() => buildMerchantOrderNo('ABC0101123456789010', 10)).toThrow();
  });
});

describe('getNextRetryAt', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');

  it('spreads the retries over hours instead of minutes', () => {
    expect(getNextRetryAt(1, now)).toBe('2026-01-01T00:01:00.000Z');
    expect(getNextRetryAt(2, now)).toBe('2026-01-01T00:10:00.000Z');
    expect(getNextRetryAt(3, now)).toBe('2026-01-01T01:00:00.000Z');
    expect(getNextRetryAt(4, now)).toBe('2026-01-01T06:00:00.000Z');
    expect(INVOICE_RETRY_DELAYS_MS).toHaveLength(INVOICE_MAX_RETRY - 1);
  });

  it('gives no next time once the attempts are used up', () => {
    expect(getNextRetryAt(INVOICE_MAX_RETRY, now)).toBeUndefined();
    expect(getNextRetryAt(INVOICE_MAX_RETRY + 3, now)).toBeUndefined();
  });
});

describe('parseEzpayTime', () => {
  it('reads ezPay time as Taiwan time', () => {
    expect(parseEzpayTime('2026-01-01 08:30:15').toISOString()).toBe('2026-01-01T00:30:15.000Z');
  });

  it('returns undefined for anything else', () => {
    expect(parseEzpayTime('')).toBeUndefined();
    expect(parseEzpayTime(undefined)).toBeUndefined();
    expect(parseEzpayTime('2026/01/01')).toBeUndefined();
  });
});
