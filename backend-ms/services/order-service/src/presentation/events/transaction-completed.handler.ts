import { DomainIntegrationEvent } from '../../shared/infrastructure/messaging/rabbitmq.service.js';
import { IOrderRepository } from '../../domain/repositories/order-repository.interface.js';
import { logger } from '../../shared/infrastructure/logger.js';

export interface TransactionCompletedPayload {
  transactionId: string;
  referenceId: string;
  status: string;
  amount: number;
  currency?: string;
  tenantId?: string;
}

export interface IIntegrationEventHandler<T = any> {
  readonly eventName: string;
  readonly queueName: string;
  handle(event: DomainIntegrationEvent<T>): Promise<void>;
}

/**
 * SRP: Dedicated handler solely responsible for marking orders PAID upon transaction success.
 */
export class TransactionCompletedOrderHandler implements IIntegrationEventHandler<TransactionCompletedPayload> {
  readonly eventName = 'transactions.transaction_completed';
  readonly queueName = 'order-service-transactions';

  constructor(private readonly repo: IOrderRepository) {}

  async handle(event: DomainIntegrationEvent<TransactionCompletedPayload>): Promise<void> {
    const payload = event.payload;
    if (payload?.status !== 'SUCCESS' || !payload.referenceId) {
      return;
    }

    const tenantId = event.tenantId || payload.tenantId;
    const order = await this.repo.findById(payload.referenceId, tenantId);
    if (!order) {
      logger.warn(`[TransactionCompletedOrderHandler] Order ${payload.referenceId} not found in tenant ${tenantId}`);
      return;
    }

    // Verify payment amount matches order total amount
    if (payload.amount === undefined || Math.abs(payload.amount - order.totalAmount) >= 0.001) {
      logger.error(`[TransactionCompletedOrderHandler] Payment amount mismatch for order ${order.id}. Expected ${order.totalAmount}, received ${payload.amount}`);
      return;
    }

    // Verify payment currency matches order currency
    if (payload.currency && payload.currency !== order.currency) {
      logger.error(`[TransactionCompletedOrderHandler] Payment currency mismatch for order ${order.id}. Expected ${order.currency}, received ${payload.currency}`);
      return;
    }

    // Verify order is currently PENDING
    if (order.status !== 'PENDING') {
      logger.warn(`[TransactionCompletedOrderHandler] Order ${order.id} is in status ${order.status}, expected PENDING`);
      return;
    }

    try {
      order.markPaid();
      await this.repo.update(order);
      logger.info(`[TransactionCompletedOrderHandler] Order ${order.id} marked as PAID via RabbitMQ event`);
    } catch (err: any) {
      logger.error(`[TransactionCompletedOrderHandler] Failed to mark order ${order.id} as PAID: ${err.message}`);
    }
  }
}
