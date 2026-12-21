import { EntityManager } from 'typeorm';
import { DynamicModule, Injectable, Logger } from '@nestjs/common';
import { InjectEntityManager } from '@nestjs/typeorm';

import { EZPAY_REQUEST_TIMEOUT_MS } from '~/invoice/ezpay_client';
import { InvoiceService } from '~/invoice/invoice.service';
import { InvoiceModule } from '~/invoice/invoice.module';
import { PaymentModule } from '~/payment/payment.module';
import { PaymentInfrastructure } from '~/payment/payment.infra';
import { ShutdownService } from '~/utility/shutdown/shutdown.service';
import { DistributedLockService } from '~/utility/lock/distributed_lock.service';
import { UtilityService } from '~/utility/utility.service';

import { Runner } from './runner';
import { RunnerInfrastructure } from './runner.infra';
import ZabbixHeartBeater from './helper/ZabbixHeartBeater';

/** Runner.run() 在 interval * 1.1 後會強制結束行程（見 runner.ts）。 */
const RUNNER_TIMEOUT_FACTOR = 1.1;
/** 截止前保留給寫回資料庫與收尾的時間。 */
const RUN_DEADLINE_MARGIN_MS = 3000;
const DEFAULT_INTERVAL_MS = 30000;

@Injectable()
export class InvoiceRunner extends Runner {
  static forRoot(): DynamicModule {
    return {
      module: InvoiceRunner,
      imports: [PaymentModule, InvoiceModule],
    };
  }

  constructor(
    protected readonly logger: Logger,
    protected readonly distributedLockService: DistributedLockService,
    protected readonly shutdownService: ShutdownService,
    private readonly paymentInfra: PaymentInfrastructure,
    private readonly invoiceService: InvoiceService,
    private readonly utilityService: UtilityService,
    @InjectEntityManager() private readonly entityManager: EntityManager,
    protected readonly runnerInfrastructure: RunnerInfrastructure,
  ) {
    super(InvoiceRunner.name, logger, distributedLockService, shutdownService, runnerInfrastructure, entityManager);
  }

  async execute(entityManager?: EntityManager): Promise<void> {
    await this.checkAndCallHeartbeat();

    // 這一輪必須在 Runner 的逾時機制啟動前結束；剩餘時間不足以再等一次 ezPay 時，其餘付款留到下一輪
    const deadline =
      Date.now() + (this.interval || DEFAULT_INTERVAL_MS) * RUNNER_TIMEOUT_FACTOR - RUN_DEADLINE_MARGIN_MS;
    const errors: Array<{ error: any }> = [];
    // 不再把整批包在同一個交易裡：每筆付款的結果各自寫入，
    // 行程中斷或其中一筆失敗時，不會連同批其他付款已開立的紀錄一起消失
    const cb = async (manager: EntityManager) => {
      const paymentLogs = await this.paymentInfra.getShouldIssueInvoicePaymentLogs(await this.getBatchSize(), manager);

      for (const paymentLog of paymentLogs) {
        const { no: paymentNo } = paymentLog;

        if (deadline - Date.now() < EZPAY_REQUEST_TIMEOUT_MS + RUN_DEADLINE_MARGIN_MS) {
          this.logger.log(`InvoiceRunner time budget used up, leaving the remaining payments to the next run`);
          break;
        }

        if (paymentLog.invoiceOptions?.invoices && paymentLog.invoiceOptions?.invoices?.length > 0) {
          for (const invoice of paymentLog.invoiceOptions.invoices) {
            try {
              await this.invoiceService.issueInvoiceDirectly(
                paymentLog.order.appId,
                paymentLog.orderId,
                paymentLog.invoiceGatewayId,
                invoice,
                this.entityManager,
                { paymentNo },
              );
            } catch (error) {
              errors.push({ error: error.message });
              this.logger.error({
                error: JSON.stringify(error),
                title: '開立發票失敗',
                message: `paymentNo: ${paymentNo}`,
              });
            }
          }
        } else {
          try {
            await this.invoiceService.issueInvoiceByPayment(paymentLog, manager, { deadline });
          } catch (error) {
            errors.push({ error: error.message });
            this.logger.error({
              error: JSON.stringify(error),
              title: '開立發票失敗',
              message: `paymentNo: ${paymentNo}`,
            });
          }
        }
        await this.utilityService.sleep(1000);
      }
    };

    await cb(entityManager || this.entityManager);

    if (errors.length > 0) {
      throw new Error(JSON.stringify(errors));
    }
  }

  async checkAndCallHeartbeat(): Promise<void> {
    new ZabbixHeartBeater().beat();
  }
}
