import { Injectable } from '@nestjs/common';
import axios from 'axios';
import dayjs from 'dayjs';
import querystring from 'querystring';

import { UtilityService } from '~/utility/utility.service';

/**
 * 單次 ezPay 請求的等待上限。
 * 沒有上限時，ezPay 不回應會讓 InvoiceRunner 卡到被 Runner 的逾時機制強制結束行程，
 * 該輪已送出的請求就不會留下任何紀錄。
 */
export const EZPAY_REQUEST_TIMEOUT_MS = 10000;

export type EzpayClientResponse = {
  Status: string;
  Message: string;
  Result: {
    MerchantID: string;
    InvoiceTransNo: string;
    MerchantOrderNo: string;
    TotalAmt: number;
    InvoiceNumber: string;
    RandomNum: string;
    BarCode: string;
    QRcodeL: string;
    QRcodeR: string;
    CheckCode: string;
    CreateTime: string;
    /** 只有查詢發票會回傳：1 = 已開立、2 = 已作廢。 */
    InvoiceStatus?: string;
  } | null;
};

export type EzpayCredentials = {
  merchantId: string;
  hashKey: string;
  hashIV: string;
  options?: {
    dryRun: boolean;
  };
};

export type EzpayRequestOptions = {
  /** 這次請求的等待上限（毫秒），未指定時使用 EZPAY_REQUEST_TIMEOUT_MS。 */
  timeoutMs?: number;
};

type EzpayIssueParams = Record<string, any>;

type EzpaySearchByInvoiceNumberParams = {
  invoiceNumber: string;
  invoiceRandomNumber: string;
};

type EzpaySearchByMerchantOrderNoParams = {
  merchantOrderNo: string;
  totalAmt: number;
};

type EzpaySearchParams = EzpaySearchByInvoiceNumberParams | EzpaySearchByMerchantOrderNoParams;

type EzpayRevokeParams = {
  invoiceNumber: string;
  invalidReason: string;
};

@Injectable()
export class EzpayClient {
  constructor(private readonly utilityService: UtilityService) {}

  static formCredentials(invoiceGatewayConfig: object): EzpayCredentials {
    if (
      !invoiceGatewayConfig['invoice.merchant_id'] ||
      !invoiceGatewayConfig['invoice.hash_key'] ||
      !invoiceGatewayConfig['invoice.hash_iv']
    ) {
      throw new Error('cannot create ezpay client: no ezpay secret env');
    }

    return {
      merchantId: invoiceGatewayConfig['invoice.merchant_id'],
      hashKey: invoiceGatewayConfig['invoice.hash_key'],
      hashIV: invoiceGatewayConfig['invoice.hash_iv'],
      options: {
        dryRun: ['1', 'true'].includes(invoiceGatewayConfig['invoice.dry_run']),
      },
    };
  }

  endpoint(dryRun: boolean): string {
    return dryRun ? 'https://cinv.ezpay.com.tw/Api' : 'https://inv.ezpay.com.tw/Api';
  }

  buildPostParams(hashKey: string, hashIV: string, payload: Record<string, any>) {
    const postData = querystring.stringify(payload);
    return this.utilityService.encrypt(hashKey, hashIV, postData);
  }

  /**
   * 送出請求並限制等待時間。
   * axios 的 timeout 只計算連線閒置的時間，另外用 CancelToken 設一個總時間上限，
   * 確保不論 ezPay 是完全不回應還是回應得很慢，都會在 timeoutMs 內結束。
   */
  private async post(
    dryRun: boolean,
    path: string,
    merchantId: string,
    postData: string,
    requestOptions?: EzpayRequestOptions,
  ) {
    const timeoutMs = requestOptions?.timeoutMs > 0 ? requestOptions.timeoutMs : EZPAY_REQUEST_TIMEOUT_MS;
    const source = axios.CancelToken.source();
    const timer = setTimeout(() => source.cancel(`ezPay ${path} did not respond within ${timeoutMs}ms`), timeoutMs);

    try {
      return await axios.post(
        `${this.endpoint(dryRun)}/${path}`,
        querystring.stringify({
          MerchantID_: merchantId,
          PostData_: postData,
        }),
        {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          timeout: timeoutMs,
          cancelToken: source.token,
        },
      );
    } catch (error) {
      if (axios.isCancel(error)) {
        throw new Error(error.message);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async issue(
    credentials: EzpayCredentials,
    params: EzpayIssueParams,
    requestOptions?: EzpayRequestOptions,
  ): Promise<EzpayClientResponse> {
    const { merchantId, hashKey, hashIV, options } = credentials;
    const { MerchantOrderNo } = params;

    console.log('Ezpay request information:', {
      merchantId,
      MerchantOrderNo,
      params: JSON.stringify(params),
    });

    const { data } = await this.post(
      options ? options.dryRun : true,
      'invoice_issue',
      merchantId,
      this.buildPostParams(hashKey, hashIV, {
        RespondType: 'JSON',
        Version: '1.4',
        TimeStamp: ~~(dayjs().toDate().getTime() / 1000),
        TransNum: '',
        TaxType: 1,
        Status: 1,
        CreateStatusTime: '',
        TaxRate: 5,
        TaxAmt: 0,
        ...params,
      }),
      requestOptions,
    ).catch(error => {
      console.log('error', merchantId, MerchantOrderNo, error);
      throw error;
    });
    let result = null;
    try {
      result = JSON.parse(data.Result);
    } catch {}
    return {
      Status: data.Status,
      Message: data.Message,
      Result: result,
    };
  }

  async revoke(credentials: EzpayCredentials, params: EzpayRevokeParams, requestOptions?: EzpayRequestOptions) {
    const { merchantId, hashKey, hashIV, options } = credentials;
    const { invoiceNumber, invalidReason } = params;
    const { data } = await this.post(
      options ? options.dryRun : false,
      'invoice_invalid',
      merchantId.toString(),
      this.buildPostParams(hashKey, hashIV, {
        RespondType: 'JSON',
        Version: '1.0',
        TimeStamp: ~~(Date.now() / 1000),
        InvoiceNumber: invoiceNumber,
        InvalidReason: invalidReason,
      }),
      requestOptions,
    );
    return {
      ...data,
      Result: await this.safeParseJSON(data.Result),
    };
  }

  /**
   * 查詢發票。可用「發票號碼 + 隨機碼」（SearchType 0）或「自訂編號 + 發票金額」（SearchType 1）查詢。
   * 查無資料時 Status 為 INV20006。
   */
  async search(
    credentials: EzpayCredentials,
    params: EzpaySearchParams,
    requestOptions?: EzpayRequestOptions,
  ): Promise<EzpayClientResponse> {
    const { merchantId, hashKey, hashIV, options } = credentials;
    const searchFields =
      'merchantOrderNo' in params
        ? {
            SearchType: '1',
            MerchantOrderNo: params.merchantOrderNo,
            TotalAmt: params.totalAmt,
          }
        : {
            InvoiceNumber: params.invoiceNumber,
            RandomNum: params.invoiceRandomNumber,
          };
    const { data } = await this.post(
      options ? options.dryRun : true,
      'invoice_search',
      merchantId,
      this.buildPostParams(hashKey, hashIV, {
        RespondType: 'JSON',
        Version: '1.3',
        TimeStamp: ~~(dayjs().toDate().getTime() / 1000),
        ...searchFields,
      }),
      requestOptions,
    );

    let result = null;
    try {
      result = JSON.parse(data.Result);
    } catch {}
    return {
      Status: data.Status,
      Message: data.Message,
      Result: result,
    };
  }

  async safeParseJSON<T = unknown>(input: string): Promise<T | string> {
    try {
      return JSON.parse(input);
    } catch {
      return input;
    }
  }
}
