import axios from 'axios';
import querystring from 'querystring';

import { EZPAY_REQUEST_TIMEOUT_MS, EzpayClient, EzpayCredentials } from './ezpay_client';

describe('EzpayClient', () => {
  // encrypt 直接回傳明文，方便檢查送出的欄位
  const utilityService = { encrypt: jest.fn((_key: string, _iv: string, data: string) => data) } as any;
  const credentials: EzpayCredentials = {
    merchantId: 'test_merchant_id',
    hashKey: 'test_hash_key',
    hashIV: 'test_hash_iv',
    options: { dryRun: true },
  };
  let client: EzpayClient;
  let postSpy: jest.SpyInstance;

  const sentFields = () => {
    const body = querystring.parse(postSpy.mock.calls[0][1] as string);
    return querystring.parse(body.PostData_ as string);
  };

  beforeEach(() => {
    client = new EzpayClient(utilityService);
    postSpy = jest.spyOn(axios, 'post');
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('limits how long an issue request may wait', async () => {
    postSpy.mockResolvedValue({ data: { Status: 'SUCCESS', Message: 'ok', Result: '{"InvoiceNumber":"AA00000001"}' } });

    const response = await client.issue(credentials, { MerchantOrderNo: 'ORDER0001' });

    expect(response.Result.InvoiceNumber).toBe('AA00000001');
    expect(postSpy.mock.calls[0][0]).toBe('https://cinv.ezpay.com.tw/Api/invoice_issue');
    expect(postSpy.mock.calls[0][2].timeout).toBe(EZPAY_REQUEST_TIMEOUT_MS);
    expect(postSpy.mock.calls[0][2].cancelToken).toBeDefined();
  });

  it('uses the shorter wait given by the caller', async () => {
    postSpy.mockResolvedValue({ data: { Status: 'SUCCESS', Message: 'ok', Result: '{}' } });

    await client.issue(credentials, { MerchantOrderNo: 'ORDER0001' }, { timeoutMs: 1234 });

    expect(postSpy.mock.calls[0][2].timeout).toBe(1234);
  });

  it('gives up when ezPay never answers', async () => {
    jest.useFakeTimers();
    // 模擬 ezPay 完全不回應：只有被取消時才結束
    postSpy.mockImplementation(
      (_url: string, _body: string, config: any) =>
        new Promise((_resolve, reject) => config.cancelToken.promise.then(reject)),
    );

    const pending = client.issue(credentials, { MerchantOrderNo: 'ORDER0001' }, { timeoutMs: 500 });
    const assertion = expect(pending).rejects.toThrow('ezPay invoice_issue did not respond within 500ms');
    jest.advanceTimersByTime(500);

    await assertion;
  });

  it('searches by merchant order number and amount', async () => {
    postSpy.mockResolvedValue({
      data: { Status: 'SUCCESS', Message: 'ok', Result: '{"InvoiceNumber":"AA00000001","InvoiceStatus":"1"}' },
    });

    const response = await client.search(credentials, { merchantOrderNo: 'ORDER0001', totalAmt: 100 });

    expect(postSpy.mock.calls[0][0]).toBe('https://cinv.ezpay.com.tw/Api/invoice_search');
    expect(sentFields()).toMatchObject({
      Version: '1.3',
      SearchType: '1',
      MerchantOrderNo: 'ORDER0001',
      TotalAmt: '100',
    });
    expect(response.Result.InvoiceStatus).toBe('1');
  });

  it('still searches by invoice number and random number', async () => {
    postSpy.mockResolvedValue({ data: { Status: 'SUCCESS', Message: 'ok', Result: '{}' } });

    await client.search(credentials, { invoiceNumber: 'AA00000001', invoiceRandomNumber: '1234' });

    const fields = sentFields();
    expect(fields).toMatchObject({ InvoiceNumber: 'AA00000001', RandomNum: '1234' });
    expect(fields.SearchType).toBeUndefined();
  });

  it('passes the not-found status through', async () => {
    postSpy.mockResolvedValue({ data: { Status: 'INV20006', Message: '查無發票資料', Result: '' } });

    const response = await client.search(credentials, { merchantOrderNo: 'ORDER0001', totalAmt: 100 });

    expect(response).toEqual({ Status: 'INV20006', Message: '查無發票資料', Result: null });
  });
});
