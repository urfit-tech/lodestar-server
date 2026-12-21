/**
 * 自動開立發票（InvoiceRunner）的重試規則。
 *
 * ezPay 的自訂編號（MerchantOrderNo）在同一商店內不可重覆，而且只要請求送達過 ezPay，
 * 即使該次沒有開出發票（例如字軌用完、系統忙碌、逾時），同一個編號之後都會被回覆
 * LIB10003「商店自訂編號重覆」。因此每一次重試都必須使用新的編號，
 * 並且在換編號之前先向 ezPay 查詢舊編號是否其實已經開出發票，避免重複開立。
 */

/** 最多嘗試次數（含第一次）。 */
export const INVOICE_MAX_RETRY = 5;

/** 第 n 次失敗後，下一次嘗試前要等待的時間：1 分鐘、10 分鐘、1 小時、6 小時。 */
export const INVOICE_RETRY_DELAYS_MS = [60 * 1000, 10 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000];

/** ezPay：商店自訂編號重覆。 */
export const EZPAY_DUPLICATE_ORDER_NO = 'LIB10003';

/** ezPay：查無發票資料。 */
export const EZPAY_INVOICE_NOT_FOUND = 'INV20006';

/** ezPay 查詢發票回傳的 InvoiceStatus：2 = 已作廢。 */
export const EZPAY_INVOICE_STATUS_VOIDED = '2';

const MERCHANT_ORDER_NO_MAX_LENGTH = 20;

/**
 * 重試用的尾碼。付款編號的結尾是數字或小寫十六進位字元，
 * 這裡只用不會出現在結尾的大寫字母，重試編號就不會和任何付款的原始編號相同。
 */
const RETRY_SUFFIXES = 'RSTUVWXYZ';

/**
 * 產生第 attempt 次嘗試（0 = 第一次）要送給 ezPay 的自訂編號。
 * 第一次維持原本的規則（付款編號去掉 "-"、取前 20 碼）；之後每次在結尾加上一個大寫字母。
 * 加上尾碼後若超過 20 碼，捨棄最前面的字元，保留付款編號結尾用來區分同一訂單各筆付款的序號。
 */
export const buildMerchantOrderNo = (paymentNo: string, attempt: number): string => {
  const base = paymentNo.replace(/-/g, '').substring(0, MERCHANT_ORDER_NO_MAX_LENGTH);
  if (!attempt || attempt < 0) {
    return base;
  }
  const suffix = RETRY_SUFFIXES[attempt - 1];
  if (!suffix) {
    throw new Error(`no merchant order number available for attempt ${attempt} of payment ${paymentNo}`);
  }
  const candidate = base + suffix;
  return candidate.length > MERCHANT_ORDER_NO_MAX_LENGTH
    ? candidate.slice(candidate.length - MERCHANT_ORDER_NO_MAX_LENGTH)
    : candidate;
};

/**
 * 失敗後下一次可以再嘗試的時間（ISO 字串）。
 * retry 為這次失敗後累計的嘗試次數；已達上限時回傳 undefined（不再重試）。
 */
export const getNextRetryAt = (retry: number, now: Date = new Date()): string | undefined => {
  if (retry >= INVOICE_MAX_RETRY) {
    return undefined;
  }
  const delay =
    INVOICE_RETRY_DELAYS_MS[Math.max(retry, 1) - 1] ?? INVOICE_RETRY_DELAYS_MS[INVOICE_RETRY_DELAYS_MS.length - 1];
  return new Date(now.getTime() + delay).toISOString();
};

/** ezPay 回傳的時間是台灣時間（例：2014-09-25 12:12:12），轉成 Date；無法解析時回傳 undefined。 */
export const parseEzpayTime = (value: unknown): Date | undefined => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value.trim())) {
    return undefined;
  }
  const parsed = new Date(`${value.trim().replace(' ', 'T')}+08:00`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

/** 這一輪剩餘時間不足以再呼叫 ezPay：這筆付款留到下一輪處理，不算一次嘗試。 */
export class InvoiceDeferredError extends Error {
  constructor(paymentNo: string) {
    super(`not enough time left in this run for payment ${paymentNo}; deferred to the next run`);
    this.name = 'InvoiceDeferredError';
  }
}
