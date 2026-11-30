import {
  buildPaymentMethodDisplayMap,
  firstMatchMap,
  resolvePaymentMethodDisplay,
  sumRefundAmount,
} from './order.export.helper';

describe('firstMatchMap', () => {
  it('keeps the FIRST entry on duplicate keys (matches Array.find first-match semantics)', () => {
    const first = { id: 'a', v: 1 };
    const second = { id: 'a', v: 2 };
    const map = firstMatchMap([first, second], x => x.id);
    expect(map.get('a')).toBe(first);
    expect(map.get('a')?.v).toBe(1);
    expect(map.size).toBe(1);
  });

  it('indexes distinct keys normally', () => {
    const a = { id: 'a', v: 1 };
    const b = { id: 'b', v: 2 };
    const map = firstMatchMap([a, b], x => x.id);
    expect(map.get('a')).toBe(a);
    expect(map.get('b')).toBe(b);
    expect(map.size).toBe(2);
  });

  it('returns undefined for a missing key and an empty map for empty input', () => {
    const map = firstMatchMap([{ id: 'a', v: 1 }], x => x.id);
    expect(map.get('missing')).toBeUndefined();
    expect(firstMatchMap([] as Array<{ id: string }>, x => x.id).size).toBe(0);
  });
});

describe('order export payment method helpers', () => {
  const methods = [
    { name: 'credit', displayName: '信用卡' },
    { name: 'ApplePay', displayName: 'Apple Pay' },
    { name: 123 as any, displayName: 'bogus' }, // non-string name ignored
    { name: 'noDisplay' } as any,
  ];

  it('builds a lowercased name -> display map, skipping non-string names', () => {
    const map = buildPaymentMethodDisplayMap(methods);
    expect(map.get('credit')).toBe('信用卡');
    expect(map.get('applepay')).toBe('Apple Pay');
    expect(map.has('nodisplay')).toBe(true); // matched, but stores undefined displayName
    expect(map.get('nodisplay')).toBeUndefined();
    expect([...map.keys()]).not.toContain(123);
  });

  it('resolves display name case-insensitively', () => {
    const map = buildPaymentMethodDisplayMap(methods);
    expect(resolvePaymentMethodDisplay('CREDIT', map)).toBe('信用卡');
    expect(resolvePaymentMethodDisplay('applepay', map)).toBe('Apple Pay');
  });

  it('falls back to the raw method string when unmatched', () => {
    const map = buildPaymentMethodDisplayMap(methods);
    expect(resolvePaymentMethodDisplay('unknown', map)).toBe('unknown');
  });

  it('returns empty string for a matched method with no displayName', () => {
    const map = buildPaymentMethodDisplayMap(methods);
    // Behavior-preserving: original inline code returned paymentMethod.displayName,
    // which is undefined here and becomes '' after .join('\n').
    expect(resolvePaymentMethodDisplay('noDisplay', map)).toBe('');
  });

  it('returns the value (or empty string) for non-string methods', () => {
    const map = buildPaymentMethodDisplayMap(methods);
    expect(resolvePaymentMethodDisplay(null, map)).toBe('');
    expect(resolvePaymentMethodDisplay(undefined, map)).toBe('');
    expect(resolvePaymentMethodDisplay(42 as any, map)).toBe(42);
  });

  it('keeps the first entry on duplicate case-insensitive names (matches .find semantics)', () => {
    const map = buildPaymentMethodDisplayMap([
      { name: 'Credit', displayName: 'A' },
      { name: 'credit', displayName: 'B' },
    ]);
    expect(resolvePaymentMethodDisplay('credit', map)).toBe('A');
  });

  it('treats an explicit null displayName as matched-with-empty', () => {
    const map = buildPaymentMethodDisplayMap([{ name: 'x', displayName: null as any }]);
    expect(map.has('x')).toBe(true);
    expect(resolvePaymentMethodDisplay('x', map)).toBe('');
  });
});

describe('sumRefundAmount', () => {
  it('sums only REFUND payment logs', () => {
    expect(
      sumRefundAmount([
        { status: 'SUCCESS', price: 5720 },
        { status: 'REFUND', price: 350 },
        { status: 'REFUND', price: '150.5' },
        { status: 'FAILED', price: 99 },
      ]),
    ).toBe(500.5);
  });

  it('returns 0 when there is no refund', () => {
    expect(sumRefundAmount([{ status: 'SUCCESS', price: 100 }])).toBe(0);
    expect(sumRefundAmount([])).toBe(0);
  });

  it('treats null price / null status as 0 / not refund', () => {
    expect(sumRefundAmount([{ status: 'REFUND', price: null }, { status: null, price: 10 }])).toBe(0);
  });
});
