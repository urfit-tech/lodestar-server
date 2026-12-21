import { InvoiceService } from './invoice.service';
import { INVOICE_MAX_RETRY } from './invoice.retry';

const PAYMENT_NO = 'ABC0101123456789010';
const ORDER_ID = 'ABC010112345678901';
const NOT_FOUND = { Status: 'INV20006', Message: '查無發票資料', Result: null };
const DUPLICATE = { Status: 'LIB10003', Message: '該筆自訂單號已重覆開立發票，請確認', Result: null };

const issued = (invoiceNumber: string) => ({
  Status: 'SUCCESS',
  Message: 'ok',
  Result: { InvoiceNumber: invoiceNumber, InvoiceTransNo: 'trans-no', RandomNum: '1234', TotalAmt: 100 },
});

const foundAtGateway = (invoiceNumber: string, invoiceStatus = '1') => ({
  Status: 'SUCCESS',
  Message: 'ok',
  Result: {
    InvoiceNumber: invoiceNumber,
    InvoiceTransNo: 'found-trans-no',
    RandomNum: '5678',
    TotalAmt: 100,
    InvoiceStatus: invoiceStatus,
    CreateTime: '2026-01-01 08:30:15',
  },
});

/** 建立一個只替換外部依賴的 InvoiceService；storedInvoiceOptions 是資料庫裡這筆付款目前的 invoice_options。 */
const setup = (storedInvoiceOptions: Record<string, any> = {}, storedInvoiceIssuedAt: Date | null = null) => {
  const paymentRow: any = {
    no: PAYMENT_NO,
    invoiceOptions: { ...storedInvoiceOptions },
    invoiceIssuedAt: storedInvoiceIssuedAt,
  };
  const orderRow: any = {
    id: ORDER_ID,
    invoiceOptions: { ...storedInvoiceOptions },
    invoiceIssuedAt: storedInvoiceIssuedAt,
  };

  const logger: any = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const ezpayClient: any = { issue: jest.fn(), search: jest.fn() };
  const lockQuery = jest.fn(async (_options?: any) => paymentRow);
  const manager: any = { getRepository: jest.fn(() => ({ findOne: lockQuery })) };
  manager.transaction = jest.fn(async (cb: (tx: any) => Promise<unknown>) => cb(manager));

  const invoiceInfra: any = {
    save: jest.fn(async (invoice: any) => [invoice]),
    getAppInvoiceGateway: jest.fn(async () => ({
      id: 'app-invoice-gateway-id',
      options: {
        'invoice.merchant_id': 'test_merchant_id',
        'invoice.hash_key': 'test_hash_key',
        'invoice.hash_iv': 'test_hash_iv',
        'invoice.dry_run': 'true',
      },
    })),
    getInvoicesByOrderIds: jest.fn(async () => []),
  };
  const invoiceLogInfra: any = { save: jest.fn(async (log: any) => [log]) };
  const orderInfra: any = {
    getManyByPaymentNo: jest.fn(async () => [orderRow]),
    save: jest.fn(async (orderLogs: any) => orderLogs),
  };
  const paymentInfra: any = {
    getPaymentLogsByOrderIds: jest.fn(async () => [{ no: PAYMENT_NO, price: 100 }]),
    getOneByNo: jest.fn(async () => paymentRow),
    save: jest.fn(async (paymentLog: any) => [paymentLog]),
  };
  const appService: any = {
    getAppSettings: jest.fn(async () => ({})),
    getAppModules: jest.fn(async () => ['invoice']),
  };

  const service = new InvoiceService(
    logger,
    ezpayClient,
    manager,
    invoiceInfra,
    invoiceLogInfra,
    orderInfra,
    paymentInfra,
    appService,
  );

  // InvoiceRunner 交給 service 的付款紀錄（清單查詢的結果）
  const payment: any = {
    no: PAYMENT_NO,
    price: 100,
    options: { card4No: '0000' },
    invoiceOptions: { ...storedInvoiceOptions },
    invoiceGatewayId: 'invoice-gateway-id',
    order: {
      id: ORDER_ID,
      member: { appId: 'test-app', name: 'test member', email: 'member@example.com' },
      orderProducts: [{ name: 'test product', price: 100 }],
      orderDiscounts: [],
      shipping: null,
      invoiceOptions: {},
    },
  };

  return {
    service,
    payment,
    paymentRow,
    orderRow,
    manager,
    logger,
    ezpayClient,
    invoiceInfra,
    paymentInfra,
    lockQuery,
  };
};

describe('InvoiceService.issueInvoiceByPayment', () => {
  afterEach(() => jest.restoreAllMocks());

  it('issues with the original merchant order number on the first attempt', async () => {
    const { service, payment, paymentRow, orderRow, manager, ezpayClient, invoiceInfra } = setup();
    ezpayClient.issue.mockResolvedValue(issued('AA00000001'));

    await service.issueInvoiceByPayment(payment, manager);

    expect(ezpayClient.search).not.toHaveBeenCalled();
    expect(ezpayClient.issue).toHaveBeenCalledTimes(1);
    expect(ezpayClient.issue.mock.calls[0][1].MerchantOrderNo).toBe(PAYMENT_NO);
    for (const row of [paymentRow, orderRow]) {
      expect(row.invoiceOptions).toMatchObject({ status: 'SUCCESS', invoiceNumber: 'AA00000001', retry: 1 });
      expect(row.invoiceOptions.nextRetryAt).toBeUndefined();
      expect(row.invoiceIssuedAt).toBeInstanceOf(Date);
    }
    expect(invoiceInfra.save).toHaveBeenCalledTimes(1);
    expect(invoiceInfra.save.mock.calls[0][0]).toMatchObject({ orderId: ORDER_ID, no: 'AA00000001', price: 100 });
  });

  it('records a refusal and waits before the next attempt', async () => {
    const { service, payment, paymentRow, manager, ezpayClient, invoiceInfra } = setup();
    ezpayClient.issue.mockResolvedValue({ Status: 'LIB10001', Message: '已無任何本期字軌資料可使用', Result: null });
    const before = Date.now();

    await service.issueInvoiceByPayment(payment, manager);

    expect(ezpayClient.search).not.toHaveBeenCalled();
    expect(paymentRow.invoiceOptions).toMatchObject({ status: 'LIB10001', retry: 1 });
    expect(new Date(paymentRow.invoiceOptions.nextRetryAt).getTime()).toBeGreaterThanOrEqual(before + 60 * 1000);
    expect(paymentRow.invoiceIssuedAt).toBeUndefined();
    expect(invoiceInfra.save).not.toHaveBeenCalled();
  });

  it('retries with a new number once ezPay confirms the earlier numbers have no invoice', async () => {
    const { service, payment, paymentRow, manager, ezpayClient } = setup({ status: 'LIB10001', retry: 2 });
    ezpayClient.search.mockResolvedValue(NOT_FOUND);
    ezpayClient.issue.mockResolvedValue(issued('AA00000002'));

    await service.issueInvoiceByPayment(payment, manager);

    expect(ezpayClient.search.mock.calls.map(call => call[1])).toEqual([
      { merchantOrderNo: PAYMENT_NO, totalAmt: 100 },
      { merchantOrderNo: `${PAYMENT_NO}R`, totalAmt: 100 },
    ]);
    expect(ezpayClient.issue.mock.calls[0][1].MerchantOrderNo).toBe(`${PAYMENT_NO}S`);
    expect(paymentRow.invoiceOptions).toMatchObject({ status: 'SUCCESS', invoiceNumber: 'AA00000002', retry: 3 });
  });

  it('records the invoice an earlier attempt already issued instead of issuing a second one', async () => {
    const { service, payment, paymentRow, orderRow, manager, ezpayClient, invoiceInfra } = setup({
      status: 'LODESTAR_FAIL',
      reason: 'ezPay invoice_issue did not respond within 10000ms',
      retry: 1,
      nextRetryAt: '2026-01-01T00:01:00.000Z',
    });
    ezpayClient.search.mockResolvedValue(foundAtGateway('AA00000003'));

    await service.issueInvoiceByPayment(payment, manager);

    expect(ezpayClient.issue).not.toHaveBeenCalled();
    for (const row of [paymentRow, orderRow]) {
      expect(row.invoiceOptions).toMatchObject({
        status: 'SUCCESS',
        invoiceNumber: 'AA00000003',
        invoiceTransNo: 'found-trans-no',
        invoiceRandomNumber: '5678',
      });
      expect(row.invoiceOptions.recoveredAt).toBeDefined();
      expect(row.invoiceOptions.nextRetryAt).toBeUndefined();
      // 開立時間以 ezPay 的紀錄為準（台灣時間）
      expect(row.invoiceIssuedAt.toISOString()).toBe('2026-01-01T00:30:15.000Z');
    }
    expect(invoiceInfra.save.mock.calls[0][0]).toMatchObject({ orderId: ORDER_ID, no: 'AA00000003' });
  });

  it('looks the invoice up when ezPay says the number is already used', async () => {
    const { service, payment, paymentRow, manager, ezpayClient, invoiceInfra } = setup();
    ezpayClient.issue.mockResolvedValue(DUPLICATE);
    ezpayClient.search.mockResolvedValue(foundAtGateway('AA00000004'));

    await service.issueInvoiceByPayment(payment, manager);

    expect(ezpayClient.issue).toHaveBeenCalledTimes(1);
    expect(ezpayClient.search.mock.calls[0][1]).toEqual({ merchantOrderNo: PAYMENT_NO, totalAmt: 100 });
    expect(paymentRow.invoiceOptions).toMatchObject({ status: 'SUCCESS', invoiceNumber: 'AA00000004' });
    expect(invoiceInfra.save).toHaveBeenCalledTimes(1);
  });

  it('moves on to a new number next time when the used number has no invoice', async () => {
    const { service, payment, paymentRow, manager, ezpayClient, invoiceInfra } = setup();
    ezpayClient.issue.mockResolvedValue(DUPLICATE);
    ezpayClient.search.mockResolvedValue(NOT_FOUND);

    await service.issueInvoiceByPayment(payment, manager);

    expect(paymentRow.invoiceOptions).toMatchObject({ status: 'LIB10003', retry: 1 });
    expect(paymentRow.invoiceOptions.nextRetryAt).toBeDefined();
    expect(invoiceInfra.save).not.toHaveBeenCalled();
  });

  it('does not issue when ezPay cannot say whether an earlier invoice exists', async () => {
    const { service, payment, paymentRow, manager, ezpayClient } = setup({ status: 'LODESTAR_FAIL', retry: 1 });
    ezpayClient.search.mockResolvedValue({ Status: 'KEY10002', Message: '資料解密錯誤', Result: null });

    await expect(service.issueInvoiceByPayment(payment, manager)).rejects.toThrow('cannot confirm with ezPay');

    expect(ezpayClient.issue).not.toHaveBeenCalled();
    expect(paymentRow.invoiceOptions).toMatchObject({ status: 'LODESTAR_FAIL', retry: 2 });
  });

  it('does not issue when the lookup itself fails', async () => {
    const { service, payment, paymentRow, manager, ezpayClient } = setup({ status: 'LODESTAR_FAIL', retry: 1 });
    ezpayClient.search.mockRejectedValue(new Error('ezPay invoice_search did not respond within 10000ms'));

    await expect(service.issueInvoiceByPayment(payment, manager)).rejects.toThrow('did not respond');

    expect(ezpayClient.issue).not.toHaveBeenCalled();
    expect(paymentRow.invoiceOptions).toMatchObject({ status: 'LODESTAR_FAIL', retry: 2 });
  });

  it('stops and asks for a person when the existing invoice was voided', async () => {
    const { service, payment, paymentRow, manager, logger, ezpayClient, invoiceInfra } = setup({
      status: 'LODESTAR_FAIL',
      retry: 1,
    });
    ezpayClient.search.mockResolvedValue(foundAtGateway('AA00000005', '2'));

    await service.issueInvoiceByPayment(payment, manager);

    expect(ezpayClient.issue).not.toHaveBeenCalled();
    expect(invoiceInfra.save).not.toHaveBeenCalled();
    expect(paymentRow.invoiceOptions.status).toBe('LIB10003');
    expect(paymentRow.invoiceOptions.reason).toContain('AA00000005');
    expect(paymentRow.invoiceOptions.retry).toBe(INVOICE_MAX_RETRY);
    expect(paymentRow.invoiceOptions.nextRetryAt).toBeUndefined();
    expect(paymentRow.invoiceIssuedAt).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ title: '發票開立已停止重試' }));
  });

  it('records a timeout as a failed attempt so the next attempt checks ezPay first', async () => {
    const { service, payment, paymentRow, manager, ezpayClient } = setup();
    ezpayClient.issue.mockRejectedValue(new Error('ezPay invoice_issue did not respond within 10000ms'));

    await expect(service.issueInvoiceByPayment(payment, manager)).rejects.toThrow('did not respond');

    expect(paymentRow.invoiceOptions).toMatchObject({
      status: 'LODESTAR_FAIL',
      reason: 'ezPay invoice_issue did not respond within 10000ms',
      retry: 1,
    });
    expect(paymentRow.invoiceOptions.nextRetryAt).toBeDefined();
  });

  it('reports when the attempts are used up', async () => {
    const { service, payment, paymentRow, manager, logger, ezpayClient } = setup({
      status: 'LIB10001',
      retry: INVOICE_MAX_RETRY - 1,
    });
    ezpayClient.search.mockResolvedValue(NOT_FOUND);
    ezpayClient.issue.mockResolvedValue({ Status: 'LIB10001', Message: '已無任何本期字軌資料可使用', Result: null });

    await service.issueInvoiceByPayment(payment, manager);

    expect(paymentRow.invoiceOptions).toMatchObject({ status: 'LIB10001', retry: INVOICE_MAX_RETRY });
    expect(paymentRow.invoiceOptions.nextRetryAt).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ title: '發票開立已停止重試' }));
  });

  it('passes the remaining time of the run to ezPay as the wait limit', async () => {
    const { service, payment, manager, ezpayClient } = setup();
    ezpayClient.issue.mockResolvedValue(issued('AA00000006'));

    await service.issueInvoiceByPayment(payment, manager, { deadline: Date.now() + 5000 });

    const { timeoutMs } = ezpayClient.issue.mock.calls[0][2];
    expect(timeoutMs).toBeGreaterThan(0);
    expect(timeoutMs).toBeLessThanOrEqual(5000);
  });

  it('leaves the payment for the next run, without counting an attempt, when time is nearly up', async () => {
    const { service, payment, paymentRow, manager, ezpayClient, paymentInfra } = setup();

    await service.issueInvoiceByPayment(payment, manager, { deadline: Date.now() + 500 });

    expect(ezpayClient.issue).not.toHaveBeenCalled();
    expect(ezpayClient.search).not.toHaveBeenCalled();
    expect(paymentInfra.save).not.toHaveBeenCalled();
    expect(paymentRow.invoiceOptions.retry).toBeUndefined();
  });

  it('skips a payment another runner is processing', async () => {
    const { service, payment, manager, ezpayClient, paymentInfra, lockQuery } = setup();
    lockQuery.mockResolvedValue(null);

    await service.issueInvoiceByPayment(payment, manager);

    expect(lockQuery.mock.calls[0][0]).toMatchObject({
      where: { no: PAYMENT_NO },
      lock: { mode: 'pessimistic_write', onLocked: 'skip_locked' },
    });
    expect(ezpayClient.issue).not.toHaveBeenCalled();
    expect(paymentInfra.save).not.toHaveBeenCalled();
  });

  it('skips a payment that already has its invoice', async () => {
    const { service, payment, manager, ezpayClient, paymentInfra } = setup(
      { status: 'SUCCESS', invoiceNumber: 'AA00000007', retry: 1 },
      new Date(),
    );

    await service.issueInvoiceByPayment(payment, manager);

    expect(ezpayClient.issue).not.toHaveBeenCalled();
    expect(ezpayClient.search).not.toHaveBeenCalled();
    expect(paymentInfra.save).not.toHaveBeenCalled();
  });

  it('does not record the same invoice twice', async () => {
    const { service, payment, manager, ezpayClient, invoiceInfra } = setup({ status: 'LODESTAR_FAIL', retry: 1 });
    ezpayClient.search.mockResolvedValue(foundAtGateway('AA00000008'));
    invoiceInfra.getInvoicesByOrderIds.mockResolvedValue([{ no: 'AA00000008', price: 0 }]);

    await service.issueInvoiceByPayment(payment, manager);

    expect(invoiceInfra.save).not.toHaveBeenCalled();
  });
});
