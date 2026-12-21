import { InvoiceRunner } from './invoice.runner';

describe('InvoiceRunner.execute', () => {
  const setup = (payments: any[]) => {
    const logger: any = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const paymentInfra: any = { getShouldIssueInvoicePaymentLogs: jest.fn(async () => payments) };
    const invoiceService: any = {
      issueInvoiceByPayment: jest.fn(async () => undefined),
      issueInvoiceDirectly: jest.fn(),
    };
    const utilityService: any = { sleep: jest.fn(async () => undefined) };
    const entityManager: any = { transaction: jest.fn() };
    const runnerInfrastructure: any = {
      getRunnerConfig: jest.fn(async () => ({ runnerName: 'InvoiceRunner', batchSize: 15 })),
    };

    const runner = new InvoiceRunner(
      logger,
      {} as any,
      {} as any,
      paymentInfra,
      invoiceService,
      utilityService,
      entityManager,
      runnerInfrastructure,
    );
    jest.spyOn(runner, 'checkAndCallHeartbeat').mockResolvedValue(undefined);

    return { runner, logger, paymentInfra, invoiceService, entityManager };
  };

  const payment = (no: string): any => ({ no, invoiceOptions: {} });

  afterEach(() => jest.restoreAllMocks());

  it('handles each payment on its own instead of one transaction for the whole batch', async () => {
    const { runner, invoiceService, entityManager, paymentInfra } = setup([payment('P1'), payment('P2')]);

    await runner.execute();

    expect(entityManager.transaction).not.toHaveBeenCalled();
    expect(paymentInfra.getShouldIssueInvoicePaymentLogs).toHaveBeenCalledWith(15, entityManager);
    expect(invoiceService.issueInvoiceByPayment).toHaveBeenCalledTimes(2);
    for (const call of invoiceService.issueInvoiceByPayment.mock.calls) {
      expect(call[1]).toBe(entityManager);
      expect(call[2].deadline).toBeGreaterThan(Date.now());
    }
  });

  it('keeps going after one payment fails, then reports the failures', async () => {
    const { runner, invoiceService } = setup([payment('P1'), payment('P2'), payment('P3')]);
    invoiceService.issueInvoiceByPayment.mockRejectedValueOnce(new Error('ezPay invoice_issue did not respond'));

    await expect(runner.execute()).rejects.toThrow('ezPay invoice_issue did not respond');

    expect(invoiceService.issueInvoiceByPayment).toHaveBeenCalledTimes(3);
  });

  it('leaves the remaining payments to the next run when the time budget is used up', async () => {
    const { runner, invoiceService } = setup([payment('P1'), payment('P2'), payment('P3')]);
    const startedAt = Date.now();
    let now = startedAt;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    // 第一筆花掉 25 秒（ezPay 很慢），剩餘時間不夠再等一次 ezPay
    invoiceService.issueInvoiceByPayment.mockImplementationOnce(async () => {
      now = startedAt + 25000;
    });

    await runner.execute();

    expect(invoiceService.issueInvoiceByPayment).toHaveBeenCalledTimes(1);
  });
});
