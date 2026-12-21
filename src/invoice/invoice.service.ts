import dayjs from 'dayjs';
import { EntityManager } from 'typeorm';
import { Injectable, Logger } from '@nestjs/common';
import { InjectEntityManager } from '@nestjs/typeorm';

import { AppService } from '~/app/app.service';
import { OrderInfrastructure } from '~/order/order.infra';
import { PaymentInfrastructure } from '~/payment/payment.infra';
import { PaymentLog } from '~/payment/payment_log.entity';
import { Invoice } from '~/invoice/invoice.entity';

import { EZPAY_REQUEST_TIMEOUT_MS, EzpayClient, EzpayClientResponse, EzpayCredentials } from './ezpay_client';
import { InvoiceInfrastructure } from './invoice.infra';
import { InvoiceInfo } from './invoice.dto';
import { getRoundedListWithCompensation, parseStringSplitValue, RoundMethodsForCompensation } from '~/utils';
import {
  always,
  converge,
  evolve,
  flip,
  identity,
  join,
  map,
  mergeAll,
  mergeRight,
  objOf,
  pipe,
  pluck,
  prepend,
  prop,
  props,
  sum,
} from 'ramda';
import { InvoiceLogInfrastructure } from './invoice_log.infra';
import { InvoiceLog } from './invoice_log.entity';
import {
  EZPAY_DUPLICATE_ORDER_NO,
  EZPAY_INVOICE_NOT_FOUND,
  EZPAY_INVOICE_STATUS_VOIDED,
  INVOICE_MAX_RETRY,
  InvoiceDeferredError,
  buildMerchantOrderNo,
  getNextRetryAt,
  parseEzpayTime,
} from './invoice.retry';

/** 距離這一輪的截止時間少於這個毫秒數時，不再對 ezPay 發出新的請求。 */
const MIN_EZPAY_CALL_MS = 2000;

type InvoiceOptions = {
  appId: string;
  name: string;
  email: string;
  comment: string;
  products: { name: string; price: number; quantity: number }[];
  discounts: { name: string; price: number }[];
  shipping?: { method: string; fee: number };
  isDutyFree?: boolean;
  donationCode?: string;
  phoneBarCode?: string;
  uniformNumber?: string;
  uniformTitle?: string;
  citizenCode?: string;
  kioskPrintFlag?: string;
};

@Injectable()
export class InvoiceService {
  constructor(
    protected readonly logger: Logger,
    private readonly ezpayClient: EzpayClient,
    @InjectEntityManager() private readonly entityManager: EntityManager,
    private readonly invoiceInfra: InvoiceInfrastructure,
    private readonly invoiceLogInfra: InvoiceLogInfrastructure,
    private readonly orderInfra: OrderInfrastructure,
    private readonly paymentInfra: PaymentInfrastructure,
    private readonly appService: AppService,
  ) {}

  public async issueInvoiceDirectly(
    appId: string,
    orderId: string,
    invoiceGatewayId: string,
    invoiceInfo: InvoiceInfo,
    manager: EntityManager,
    options?: { paymentNo?: string; executorMemberId?: string },
  ) {
    const { paymentNo, executorMemberId } = options || {};
    return manager.transaction(async txManager => {
      if (executorMemberId) {
        const sessionUser = JSON.stringify({ 'x-hasura-user-id': executorMemberId });
        await txManager.query(`SET LOCAL "hasura.user" = '${sessionUser}'`);
      }
      return this._issueInvoiceDirectly(appId, orderId, invoiceGatewayId, invoiceInfo, txManager, paymentNo);
    });
  }

  private async _issueInvoiceDirectly(
    appId: string,
    orderId: string,
    invoiceGatewayId: string,
    invoiceInfo: InvoiceInfo,
    manager: EntityManager,
    paymentNo?: string,
  ) {
    try {
      const appInvoiceGateway = await this.checkInvoiceGatewayConfig(appId, invoiceGatewayId, manager);
      const ezpayCredentials = EzpayClient.formCredentials(appInvoiceGateway.options);
      const keyMap = {
        number: 'ItemPrice',
        quantity: 'ItemCount',
        amount: 'ItemAmt',
      };
      const orderLog = await this.orderInfra.getOneByOrderId(orderId, manager);
      const merchantOrderNo = orderLog.invoiceOptions['retry']
        ? invoiceInfo.MerchantOrderNo.replace(/-/g, '').substring(0, 20).slice(0, -1) +
          parseInt(orderLog.invoiceOptions['retry'])
        : invoiceInfo.MerchantOrderNo.replace(/-/g, '').substring(0, 20);

      const roundedInvoiceInfo = converge(mergeRight, [
        identity,
        pipe(
          InvoiceService.getProductItemsFromInvoiceString,
          InvoiceService.roundProductList({ name: 'ItemName', unit: 'ItemUnit' })(keyMap),
          InvoiceService.generateInvoiceStringFromProductItems,
        ),
      ])({ ...invoiceInfo, MerchantOrderNo: merchantOrderNo });

      const result = await this.ezpayClient.issue(ezpayCredentials, roundedInvoiceInfo);
      const toUpdateInvoiceOptions =
        result.Status === 'SUCCESS'
          ? {
              invoiceTransNo: result.Result?.['InvoiceTransNo'],
              invoiceRandomNumber: result.Result?.['RandomNum'],
              invoiceNumber: result.Result?.['InvoiceNumber'],
            }
          : {
              reason: result.Message,
            };

      if (paymentNo) {
        const orderLogs = await this.updateOrderAndPaymentLogInvoiceOptionsByPaymentNo(
          paymentNo,
          {
            status: result.Status,
            ...toUpdateInvoiceOptions,
          },
          result.Status === 'SUCCESS' ? dayjs().toDate() : undefined,
          manager,
        );
        this.logger.log(`[PaymentNo: ${paymentNo}] updated order logs ${orderLogs.map(({ id }) => id).join(', ')}`);
      } else {
        const orderLogs = await this.updateOrderAndPaymentLogInvoiceOptionsByOrderId(
          orderId,
          {
            status: result.Status,
            ...toUpdateInvoiceOptions,
          },
          result.Status === 'SUCCESS' ? dayjs().toDate() : undefined,
          manager,
        );
        this.logger.log(`[OrderId: ${orderId}] updated order logs ${orderLogs.map(({ id }) => id).join(', ')}`);
      }

      await this.insertInvoiceLog(
        merchantOrderNo,
        result.Status,
        result.Message,
        orderId,
        appInvoiceGateway.id,
        result.Result?.['InvoiceNumber'],
        result.Result?.['InvoiceTransNo'],
        result.Result?.['RandomNum'],
        result.Result,
        manager,
      );

      if (result.Status === 'SUCCESS') {
        await this.insertInvoice(
          orderId,
          result.Result?.['InvoiceNumber'],
          result.Result?.['TotalAmt'],
          { ...result, Result: { ...roundedInvoiceInfo, ...result.Result } },
          manager,
        );
      }

      return result;
    } catch (error) {
      if (paymentNo) {
        await this.updateOrderAndPaymentLogInvoiceOptionsByPaymentNo(
          paymentNo,
          {
            status: 'LODESTAR_FAIL',
            reason: error.message,
          },
          undefined,
          manager,
        );
      }
      throw error;
    }
  }

  /**
   * 依付款紀錄自動開立發票（InvoiceRunner 使用）。
   *
   * 每筆付款自成一個交易（外層已有交易時為 savepoint），失敗只回復這一筆，
   * 失敗紀錄則寫在交易之外，不會跟著被回復。
   * deadline（毫秒時間戳）是這一輪必須結束的時間，用來限制對 ezPay 的等待。
   */
  public async issueInvoiceByPayment(payment: PaymentLog, manager: EntityManager, options?: { deadline?: number }) {
    const { no: paymentNo } = payment;

    try {
      await manager.transaction(txManager => this._issueInvoiceByPayment(payment, txManager, options?.deadline));
    } catch (error) {
      if (error instanceof InvoiceDeferredError) {
        this.logger.log(error.message);
        return;
      }
      await manager.transaction(txManager =>
        this.updateOrderAndPaymentLogInvoiceOptionsByPaymentNo(
          paymentNo,
          {
            status: 'LODESTAR_FAIL',
            reason: error.message,
          },
          undefined,
          txManager,
        ),
      );
      throw error;
    }
  }

  private async _issueInvoiceByPayment(payment: PaymentLog, manager: EntityManager, deadline?: number) {
    const { order, no: paymentNo, options, price, invoiceOptions: invoiceInfo } = payment;

    // 鎖住這筆付款，避免另一個 InvoiceRunner 同時處理同一筆；已被鎖住或已開立就略過
    const lockedPayment = await manager.getRepository(PaymentLog).findOne({
      where: { no: paymentNo },
      lock: { mode: 'pessimistic_write', onLocked: 'skip_locked' },
    });
    if (!lockedPayment) {
      this.logger.log(`[PaymentNo: ${paymentNo}] is being processed elsewhere, skipped`);
      return;
    }
    if (lockedPayment.invoiceIssuedAt || lockedPayment.invoiceOptions?.['status'] === 'SUCCESS') {
      this.logger.log(`[PaymentNo: ${paymentNo}] invoice already issued, skipped`);
      return;
    }

    const paymentLogs = await this.paymentInfra.getPaymentLogsByOrderIds([order.id], manager);
    const invoices = await this.invoiceInfra.getInvoicesByOrderIds([order.id], manager);
    const { orderProducts, orderDiscounts, shipping, invoiceOptions } = order;
    const orderProductsPrice = orderProducts.map(prod => prod.price);
    const paymentLogsPrice = paymentLogs.map(log => log.price);
    const invoicePrice = invoices.map(invoice => invoice.price);
    if (sum(paymentLogsPrice) > sum(orderProductsPrice)) {
      this.logger.log(
        `Issues Invoice Failed: the total amount exceeds by ${order.id} in payments ${paymentLogs.map(log => log.no)}`,
      );
      return;
    }
    if (sum(invoicePrice) >= sum(orderProductsPrice)) {
      this.logger.log(
        `Issues Invoice Failed: the total amount exceeds by ${order.id} in invoices ${invoices.map(
          invoice => invoice.no,
        )}`,
      );
      return;
    }
    const { member } = order;
    const appId = member.appId;
    const card4No = options?.card4No;
    const comment = invoiceInfo?.invoiceComment;
    const invoiceComment = `${comment ? comment : card4No ? `信用卡末四碼 ${card4No}` : options?.paymentType || ''}`;

    const appSettings = await this.appService.getAppSettings(appId, manager);
    const appInvoiceGateway = await this.checkInvoiceGatewayConfig(appId, payment.invoiceGatewayId, manager);

    this.logger.log(`issuing invoice of paymentNo: ${paymentNo}`);

    const ezpayCredentials = EzpayClient.formCredentials(appInvoiceGateway.options);
    // retry = 已記錄的嘗試次數，也就是這一次嘗試的序號（0 = 第一次）
    const attempt = parseInt(lockedPayment.invoiceOptions?.['retry']) || 0;

    // 重試會換新的自訂編號。換之前先向 ezPay 確認先前用過的編號是否其實已開出發票
    // （例如上次請求逾時、或開立後行程中斷而沒有留下紀錄），避免重複開立。
    for (let previousAttempt = 0; previousAttempt < attempt; previousAttempt += 1) {
      const previousMerchantOrderNo = buildMerchantOrderNo(paymentNo, previousAttempt);
      const existingInvoice = await this.findInvoiceAtGateway(
        ezpayCredentials,
        previousMerchantOrderNo,
        price,
        paymentNo,
        deadline,
      );
      if (existingInvoice) {
        await this.settleExistingInvoice(
          paymentNo,
          price,
          previousMerchantOrderNo,
          appInvoiceGateway.id,
          existingInvoice,
          manager,
        );
        return;
      }
    }

    const merchantOrderNo = buildMerchantOrderNo(paymentNo, attempt);

    const { invServiceResponse } = await this.issueInvoice(
      appInvoiceGateway.options,
      price,
      merchantOrderNo,
      this.getEzpayTimeout(paymentNo, deadline),
      {
        appId,
        name: invoiceOptions['name'] || member.name,
        email: invoiceOptions['email'] || member.email,
        comment: invoiceComment,
        products: orderProducts.map(v => ({
          name: v.name.replace(/\|/g, '｜'),
          price: v.price,
          quantity: 1,
        })),
        discounts: orderDiscounts.map(v => ({
          name: v.name.replace(/\|/g, '｜'),
          price: v.price,
        })),
        shipping: shipping
          ? {
              method: shipping?.shippingMethod?.replace(/\|/g, '｜'),
              fee: Number(shipping?.fee) || 0,
            }
          : undefined,
        isDutyFree: appSettings['feature.duty_free.enable'] === '1',
        donationCode: invoiceOptions['donationCode'],
        phoneBarCode: invoiceOptions['phoneBarCode'],
        uniformNumber: invoiceOptions['uniformNumber'],
        uniformTitle: invoiceOptions['uniformTitle'],
        citizenCode: invoiceOptions['citizenCode'],
        kioskPrintFlag: invoiceOptions['kioskPrintFlag'],
      },
    );

    if (invServiceResponse.Status === EZPAY_DUPLICATE_ORDER_NO) {
      // ezPay 表示這個編號已經用過：可能是先前的請求其實已開出發票，只是我們沒有收到結果
      const existingInvoice = await this.findInvoiceAtGateway(
        ezpayCredentials,
        merchantOrderNo,
        price,
        paymentNo,
        deadline,
      );
      if (existingInvoice) {
        await this.settleExistingInvoice(
          paymentNo,
          price,
          merchantOrderNo,
          appInvoiceGateway.id,
          existingInvoice,
          manager,
        );
        return;
      }
    }

    const invoiceNumber = invServiceResponse.Result?.['InvoiceNumber'];
    const invoiceTransNo = invServiceResponse.Result?.['InvoiceTransNo'];
    const invoiceRandomNumber = invServiceResponse.Result?.['RandomNum'];

    const toUpdateInvoiceOptions =
      invServiceResponse.Status === 'SUCCESS'
        ? {
            invoiceTransNo: invoiceTransNo,
            invoiceRandomNumber: invoiceRandomNumber,
            invoiceNumber: invoiceNumber,
          }
        : {
            reason: invServiceResponse.Message,
          };

    const orderLogs = await this.updateOrderAndPaymentLogInvoiceOptionsByPaymentNo(
      paymentNo,
      {
        status: invServiceResponse.Status,
        ...toUpdateInvoiceOptions,
      },
      invServiceResponse.Status === 'SUCCESS' ? dayjs().toDate() : undefined,
      manager,
    );
    this.logger.log(`[PaymentNo: ${paymentNo}] updated order logs ${orderLogs.map(({ id }) => id).join(', ')}`);

    await this.insertInvoiceLog(
      merchantOrderNo,
      invServiceResponse.Status,
      invServiceResponse.Message,
      orderLogs[0].id,
      appInvoiceGateway.id,
      invoiceNumber,
      invoiceTransNo,
      invoiceRandomNumber,
      invServiceResponse,
      manager,
    );

    if (invServiceResponse.Status === 'SUCCESS') {
      const orderId = orderLogs[0].id;
      if (orderId && invoiceNumber) {
        await this.insertInvoice(orderId, invoiceNumber, price, invServiceResponse, manager);
        this.logger.log(`Invoice ${invoiceNumber} issued with order_log_id ${orderId}`);
      }
    }
  }

  /** 這次 ezPay 請求可以等待的時間；這一輪剩餘時間不足時丟出 InvoiceDeferredError，留到下一輪。 */
  private getEzpayTimeout(paymentNo: string, deadline?: number): number {
    if (!deadline) {
      return EZPAY_REQUEST_TIMEOUT_MS;
    }
    const remaining = deadline - Date.now();
    if (remaining < MIN_EZPAY_CALL_MS) {
      throw new InvoiceDeferredError(paymentNo);
    }
    return Math.min(EZPAY_REQUEST_TIMEOUT_MS, remaining);
  }

  /**
   * 用「自訂編號 + 發票金額」向 ezPay 查詢是否已有發票。
   * 有（含已作廢）回傳查詢結果，查無資料回傳 null；無法確認時丟出錯誤，由呼叫端停止這次嘗試，
   * 不在不確定的情況下開立新發票。
   */
  private async findInvoiceAtGateway(
    ezpayCredentials: EzpayCredentials,
    merchantOrderNo: string,
    amount: number,
    paymentNo: string,
    deadline?: number,
  ): Promise<EzpayClientResponse | null> {
    const response = await this.ezpayClient.search(
      ezpayCredentials,
      { merchantOrderNo, totalAmt: Math.round(Number(amount)) },
      { timeoutMs: this.getEzpayTimeout(paymentNo, deadline) },
    );
    if (response.Status === EZPAY_INVOICE_NOT_FOUND) {
      return null;
    }
    if (response.Status !== 'SUCCESS' || !response.Result?.InvoiceNumber) {
      throw new Error(
        `cannot confirm with ezPay whether ${merchantOrderNo} already has an invoice: ${response.Status} ${response.Message}`,
      );
    }
    return response;
  }

  /**
   * ezPay 已有這筆付款的發票：不再開立，把既有發票記回系統。
   * 已作廢的發票不自動重開（作廢是人為操作，原因未知），停止重試並留下紀錄等人工確認。
   */
  private async settleExistingInvoice(
    paymentNo: string,
    price: number,
    merchantOrderNo: string,
    appInvoiceGatewayId: string,
    existingInvoice: EzpayClientResponse,
    manager: EntityManager,
  ): Promise<void> {
    const { InvoiceNumber, InvoiceTransNo, RandomNum, InvoiceStatus, CreateTime } = existingInvoice.Result;

    if (InvoiceStatus === EZPAY_INVOICE_STATUS_VOIDED) {
      const reason = `ezPay 已有作廢的發票 ${InvoiceNumber}（自訂編號 ${merchantOrderNo}），未自動重開，請人工確認`;
      await this.updateOrderAndPaymentLogInvoiceOptionsByPaymentNo(
        paymentNo,
        { status: EZPAY_DUPLICATE_ORDER_NO, reason },
        undefined,
        manager,
        { giveUp: true },
      );
      return;
    }

    const orderLogs = await this.updateOrderAndPaymentLogInvoiceOptionsByPaymentNo(
      paymentNo,
      {
        status: 'SUCCESS',
        invoiceTransNo: InvoiceTransNo,
        invoiceRandomNumber: RandomNum,
        invoiceNumber: InvoiceNumber,
        recoveredAt: dayjs().toISOString(),
      },
      parseEzpayTime(CreateTime) || dayjs().toDate(),
      manager,
    );
    const orderId = orderLogs[0]?.id;
    this.logger.warn(
      `[PaymentNo: ${paymentNo}] invoice ${InvoiceNumber} was already issued at ezPay as ${merchantOrderNo}; recorded without issuing again`,
    );
    if (!orderId) {
      return;
    }

    await this.insertInvoiceLog(
      merchantOrderNo,
      'SUCCESS',
      'recovered by invoice_search',
      orderId,
      appInvoiceGatewayId,
      InvoiceNumber,
      InvoiceTransNo,
      RandomNum,
      existingInvoice,
      manager,
    );

    const recordedInvoices = await this.invoiceInfra.getInvoicesByOrderIds([orderId], manager);
    if (!recordedInvoices.some(invoice => invoice.no === InvoiceNumber)) {
      await this.insertInvoice(orderId, InvoiceNumber, price, existingInvoice, manager);
    }
  }

  public async searchInvoice(
    appId: string,
    invoiceGatewayId: string,
    invoiceNumber: string,
    invoiceRandomNumber: string,
    manager: EntityManager,
  ) {
    const appInvoiceGateway = await this.checkInvoiceGatewayConfig(appId, invoiceGatewayId, manager);

    const ezpayCredentials = EzpayClient.formCredentials(appInvoiceGateway.options);
    return this.ezpayClient.search(ezpayCredentials, { invoiceNumber, invoiceRandomNumber });
  }

  public async revokeInvoice(
    appId: string,
    invoiceGatewayId: string,
    invoiceNumber: string,
    invalidReason: string,
    manager: EntityManager,
    executorMemberId?: string,
  ) {
    const appInvoiceGateway = await this.checkInvoiceGatewayConfig(appId, invoiceGatewayId, manager);

    const ezpayCredentials = EzpayClient.formCredentials(appInvoiceGateway.options);
    const result = await this.ezpayClient.revoke(ezpayCredentials, { invoiceNumber, invalidReason });
    if (result.Status === 'SUCCESS') {
      await manager.transaction(async txManager => {
        if (executorMemberId) {
          const sessionUser = JSON.stringify({ 'x-hasura-user-id': executorMemberId });
          await txManager.query(`SET LOCAL "hasura.user" = '${sessionUser}'`);
        }
        await this.updateInvoiceRevokedAt(invoiceNumber, txManager);
      });
    }

    return result;
  }

  private static getProductItemsFromInvoiceString = (invoiceInfo: InvoiceInfo) => {
    const keys = ['ItemName', 'ItemCount', 'ItemPrice', 'ItemAmt', 'ItemUnit', 'ItemTaxType'];
    return pipe(
      converge(prepend, [always(join('|')(keys)), props(keys)]),
      parseStringSplitValue('|'),
      (evolve as any)({ ItemCount: Number, ItemPrice: Number, ItemAmt: Number }),
    )(invoiceInfo);
  };

  private static roundProductList = compensationKeyMap => keyMap => products => {
    // make it flexible in the future
    const roundMap: RoundMethodsForCompensation = {
      itemNumberRoundMethod: 'ceil',
      itemQuantityRoundMethod: 'ceil',
      totalRoundMethod: 'round',
    };

    const getTargetKeysFromKeyMap = keyMap => flip(props)(keyMap) as any;

    const getCompensatedItems: <T>(items: T[]) => T[] = items => {
      const getTargetCompensationItemKeys = getTargetKeysFromKeyMap(compensationKeyMap);

      const { roundedList, compensationItem } = getRoundedListWithCompensation(roundMap)(keyMap)(items);

      return roundedList.concat(
        compensationItem
          ? {
              ...roundedList[0],
              [getTargetCompensationItemKeys(['name'])]: '化整溢價補償',
              [getTargetCompensationItemKeys(['unit'])]: '筆',
              [getTargetCompensationItemKeys(['taxType'])]: '3',
              ...compensationItem,
            }
          : [],
      ) as any;
    };

    const roundedProducts = getCompensatedItems(products);

    return roundedProducts;
  };

  private static generateInvoiceStringFromProductItems = products => {
    const keys = ['ItemName', 'ItemCount', 'ItemPrice', 'ItemAmt', 'ItemUnit', 'ItemTaxType'];
    return mergeAll(map(converge(objOf, [identity, pipe(flip(pluck as any)(products), join('|'))]))(keys));
  };

  private async issueInvoice(
    invoiceGatewayConfig: object,
    amount: number,
    merchantOrderNo: string,
    timeoutMs: number,
    options: InvoiceOptions,
  ) {
    let invoiceAttrs: { [key: string]: any } = {};
    if (options.donationCode) {
      invoiceAttrs = {
        Category: 'B2C',
        LoveCode: options.donationCode,
        PrintFlag: 'N',
      };
    } else if (options.phoneBarCode) {
      invoiceAttrs = {
        Category: 'B2C',
        CarrierType: '0',
        CarrierNum: options.phoneBarCode,
        PrintFlag: 'N',
      };
    } else if (options.uniformNumber) {
      invoiceAttrs = {
        Category: 'B2B',
        BuyerUBN: options.uniformNumber,
        BuyerName: options.uniformTitle,
        PrintFlag: 'Y',
      };
    } else if (options.citizenCode) {
      invoiceAttrs = {
        Category: 'B2C',
        CarrierType: '1',
        CarrierNum: options.citizenCode,
        PrintFlag: 'N',
      };
    } else if (options.kioskPrintFlag) {
      invoiceAttrs = {
        Category: 'B2C',
        PrintFlag: 'N',
        CarrierType: '2',
        KioskPrintFlag: '1',
        CarrierNum: `${options.appId}-${options.email}`,
      };
    } else if (options.email) {
      invoiceAttrs = {
        Category: 'B2C',
        PrintFlag: 'Y',
        BuyerEmail: options.email,
      };
    }

    // confirm the tax amount
    const TaxRate = options.isDutyFree ? 0 : 0.05;
    const unTaxedAmount = amount / (1 + TaxRate);

    const TaxAmt = Math.round(amount - unTaxedAmount);
    const Amt = amount - TaxAmt;

    const taxOptions = options.isDutyFree
      ? {
          TaxType: 3,
          TaxRate: 0,
          AmtFree: Amt,
        }
      : {};

    const keyMap = {
      number: 'price',
      quantity: 'quantity',
      amount: 'amount',
    };

    const roundedProducts = InvoiceService.roundProductList({ name: 'name', unit: 'unit' })(keyMap)(
      options.products,
    ) as any;

    const ItemAmt = [
      ...roundedProducts.map(product => {
        return invoiceAttrs.Category === 'B2B'
          ? Math.round(Number(product.price) / (1 + TaxRate))
          : Number(product.price);
      }),
      ...options.discounts.map(discount =>
        invoiceAttrs.Category === 'B2B' ? -Math.round(Number(discount.price) / (1 + TaxRate)) : -discount.price,
      ),
      ...(options.shipping?.method
        ? invoiceAttrs.Category === 'B2B'
          ? [Math.round(options.shipping.fee / (1 + TaxRate))]
          : [options.shipping.fee]
        : []),
    ].join('|');
    const ItemPrice = [
      ...roundedProducts.map(product => {
        return invoiceAttrs.Category === 'B2B'
          ? Math.round(Number(product.price) / (1 + TaxRate))
          : Number(product.price);
      }),
      ...options.discounts.map(discount =>
        invoiceAttrs.Category === 'B2B' ? -Math.round(Number(discount.price) / (1 + TaxRate)) : -discount.price,
      ),
      ...(options.shipping?.method
        ? invoiceAttrs.Category === 'B2B'
          ? [Math.round(options.shipping.fee / (1 + TaxRate))]
          : [options.shipping.fee]
        : []),
    ].join('|');
    const ItemCount = [
      ...roundedProducts.map(prop('quantity')),
      ...options.discounts.map(_ => 1),
      ...(options.shipping?.method ? [1] : []),
    ].join('|');

    const ItemName = [
      ...roundedProducts.map(product => product.name.substring(0, 25) + ` x${product.quantity}`),
      ...options.discounts.map(discount => discount.name.substring(0, 30)),
      ...(options.shipping?.method ? [`運費 - ${options.shipping.method}`.substring(0, 30)] : []),
    ].join('|');

    const ItemUnit = Array(roundedProducts.length + options.discounts.length)
      .fill('個')
      .concat(options.shipping?.method ? ['筆'] : [])
      .join('|');

    const ezpayCredentials = EzpayClient.formCredentials(invoiceGatewayConfig);
    const invServiceResponse = await this.ezpayClient.issue(
      ezpayCredentials,
      {
        ItemAmt,
        ItemCount,
        ItemName,
        ItemPrice,
        ItemUnit,
        Amt: Math.round(Amt),
        TotalAmt: Math.round(amount),
        TaxAmt,
        BuyerName: options.name || '',
        BuyerEmail: options.email || '',
        PrintFlag: 'Y',
        Comment: options.comment,
        MerchantOrderNo: merchantOrderNo,
        ...invoiceAttrs,
        ...taxOptions,
      },
      { timeoutMs },
    );
    return {
      Amt,
      invServiceResponse,
    };
  }

  /**
   * 把開立結果寫回 order_log 與 payment_log，並累計嘗試次數（retry）。
   * 失敗時一併寫入 nextRetryAt：InvoiceRunner 在那之前不會再處理這筆付款，
   * 讓重試分散在數小時內，而不是在幾分鐘內用完。giveUp 表示這筆不應再自動重試。
   */
  private updateOrderAndPaymentLogInvoiceOptionsByPaymentNo(
    paymentNo: string,
    invoiceOptions: any,
    invoiceIssueAt: Date,
    entityManager?: EntityManager,
    updateOptions?: { giveUp?: boolean },
  ) {
    const isFailed = invoiceOptions?.status !== 'SUCCESS';
    const countRetry = (currentRetry: any): number =>
      updateOptions?.giveUp
        ? Math.max(INVOICE_MAX_RETRY, parseInt(currentRetry) || 0)
        : currentRetry
        ? parseInt(currentRetry) + 1
        : 1;

    const cb = async (manager: EntityManager) => {
      const orderLogs = await this.orderInfra.getManyByPaymentNo(paymentNo, manager);
      const paymentLog = await this.paymentInfra.getOneByNo(paymentNo, manager);

      for (const orderLog of orderLogs) {
        const retry = countRetry(orderLog.invoiceOptions['retry']);
        orderLog.invoiceOptions = {
          ...orderLog.invoiceOptions,
          ...invoiceOptions,
          retry,
          nextRetryAt: isFailed ? getNextRetryAt(retry) : undefined,
        };
        orderLog.invoiceIssuedAt = invoiceIssueAt;
      }
      const retry = countRetry(paymentLog.invoiceOptions['retry']);
      paymentLog.invoiceOptions = {
        ...paymentLog.invoiceOptions,
        ...invoiceOptions,
        retry,
        nextRetryAt: isFailed ? getNextRetryAt(retry) : undefined,
      };
      paymentLog.invoiceIssuedAt = invoiceIssueAt;

      if (isFailed && retry >= INVOICE_MAX_RETRY) {
        // 不會再自動重試，這筆已付款的訂單沒有發票，需要有人處理
        this.logger.error({
          title: '發票開立已停止重試',
          message: `paymentNo: ${paymentNo}, status: ${invoiceOptions?.status}, reason: ${invoiceOptions?.reason}`,
        });
      }

      await this.paymentInfra.save(paymentLog, manager);
      return await this.orderInfra.save(orderLogs, manager);
    };
    return entityManager ? cb(entityManager) : this.entityManager.transaction(cb);
  }

  private updateOrderAndPaymentLogInvoiceOptionsByOrderId(
    orderId: string,
    invoiceOptions: any,
    invoiceIssueAt: Date,
    entityManager?: EntityManager,
  ) {
    const cb = async (manager: EntityManager) => {
      const orderLog = await this.orderInfra.getOneByOrderId(orderId, manager);

      for (const paymentLog of orderLog.paymentLogs) {
        paymentLog.invoiceOptions = {
          ...paymentLog.invoiceOptions,
          ...invoiceOptions,
          retry: paymentLog.invoiceOptions['retry'] ? parseInt(paymentLog.invoiceOptions['retry']) + 1 : 1,
        };
        paymentLog.invoiceIssuedAt = invoiceIssueAt;
        await this.paymentInfra.save(paymentLog, manager);
      }
      orderLog.invoiceOptions = {
        ...orderLog.invoiceOptions,
        ...invoiceOptions,
        retry: orderLog.invoiceOptions['retry'] ? parseInt(orderLog.invoiceOptions['retry']) + 1 : 1,
      };
      orderLog.invoiceIssuedAt = invoiceIssueAt;

      return await this.orderInfra.save(orderLog, manager);
    };
    return entityManager ? cb(entityManager) : this.entityManager.transaction(cb);
  }

  private async insertInvoice(
    orderId: string,
    invoiceNumber: string,
    price: number,
    invoiceResponse: EzpayClientResponse,
    manager: EntityManager,
  ): Promise<void> {
    const invoice = new Invoice();

    invoice.orderId = orderId;
    invoice.no = invoiceNumber;
    invoice.price = price;
    invoice.options = { ...invoiceResponse };

    delete invoice.createdAt;

    await this.invoiceInfra.save(invoice, manager);
  }

  private async insertInvoiceLog(
    merchantOrderNo: string,
    status: string,
    message: string,
    orderId: string,
    appInvoiceGatewayId: string,
    invoiceNumber: string,
    invoiceTransNo: string,
    invoiceRandomNumber: string,
    options: object,
    manager: EntityManager,
  ) {
    const invoiceLog = new InvoiceLog();

    invoiceLog.merchantOrderNo = merchantOrderNo;
    invoiceLog.status = status;
    invoiceLog.message = message ?? '';
    invoiceLog.orderId = orderId;
    invoiceLog.appInvoiceGatewayId = appInvoiceGatewayId;
    invoiceLog.invoiceNumber = invoiceNumber;
    invoiceLog.invoiceTransNo = invoiceTransNo;
    invoiceLog.invoiceRandomNumber = invoiceRandomNumber;
    invoiceLog.options = options;
    try {
      // 另開一層交易（savepoint）：寫入紀錄失敗時只回復這一步，
      // 否則 Postgres 會把整個交易標為失敗，連已開立的發票都記不回系統
      await manager.transaction(txManager => this.invoiceLogInfra.save(invoiceLog, txManager));
    } catch (err) {
      this.logger.log('Invoice Log Save Error: ', JSON.stringify(err));
    }
  }

  private async updateInvoiceRevokedAt(invoiceNumber: string, manager: EntityManager): Promise<void> {
    const invoice = manager.getRepository(Invoice);

    await invoice.update({ no: invoiceNumber }, { revokedAt: new Date() });
  }

  private isAllowUseInvoiceModule(invoiceGatewayConfig: object | null, appModules: Array<string>): boolean {
    return Boolean(
      invoiceGatewayConfig &&
        invoiceGatewayConfig['invoice.merchant_id'] &&
        invoiceGatewayConfig['invoice.hash_key'] &&
        invoiceGatewayConfig['invoice.hash_iv'] &&
        appModules.includes('invoice'),
    );
  }

  private async checkInvoiceGatewayConfig(appId: string, invoiceGatewayId: string, manager: EntityManager) {
    const appInvoiceGateway = await this.invoiceInfra.getAppInvoiceGateway(appId, invoiceGatewayId, manager);
    const appModules = await this.appService.getAppModules(appId, manager);

    if (!appInvoiceGateway || !this.isAllowUseInvoiceModule(appInvoiceGateway.options, appModules)) {
      throw new Error(`App: ${appId} invoice module is not enabled or missing settings/secrets.`);
    }

    return appInvoiceGateway;
  }
}
