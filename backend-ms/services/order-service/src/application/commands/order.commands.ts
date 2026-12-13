import crypto from 'node:crypto';
import { UseCase } from '../../shared/application/use-case.interface.js';
import { Result } from '../../shared/domain/result.js';
import { IOrderRepository } from '../../domain/repositories/order-repository.interface.js';
import { Order } from '../../domain/entities/order.entity.js';
import { rabbitmq } from '../../shared/infrastructure/messaging/rabbitmq.service.js';
import { InventoryGrpcClient } from '../../grpc/inventory-grpc.client.js';
import { OrderDto } from '../../shared/contracts/index.js';

export interface CreateOrderInput {
  userId: string;
  tenantId?: string;
  items: Array<{ productId: string; productName: string; quantity: number; unitPrice: number }>;
  currency?: string;
}

export class CreateOrderUseCase implements UseCase<CreateOrderInput, OrderDto> {
  constructor(
    private readonly repo: IOrderRepository,
    private readonly inventoryClient: InventoryGrpcClient
  ) {}

  async execute(input: CreateOrderInput): Promise<Result<OrderDto>> {
    try {
      const tenantId = input.tenantId || 'default';

      // 1. Pre-check stock and authoritative unit pricing when available from inventory-service
      for (const item of input.items) {
        if (typeof (this.inventoryClient as any).getStockInfo === 'function') {
          const info = await this.inventoryClient.getStockInfo(item.productId, tenantId);
          if (info) {
            if (info.availableQuantity < item.quantity) {
              return Result.fail(`Product '${item.productName}' is out of stock`);
            }
            if (info.unitPrice && info.unitPrice > 0 && Math.abs(info.unitPrice - item.unitPrice) > 0.001) {
              return Result.fail(
                `Authoritative unit price mismatch for '${item.productName}'. Expected ${info.unitPrice}`
              );
            }
            continue;
          }
        }
        const available = await this.inventoryClient.checkStock(item.productId, item.quantity, tenantId);
        if (!available) {
          return Result.fail(`Product '${item.productName}' is out of stock`);
        }
      }

      // 2. Build domain order & prepare outbox integration event
      const order = Order.create(input.userId, input.items, input.currency || 'USD', undefined, tenantId);
      const orderCreatedEvent = {
        id: crypto.randomUUID(),
        eventName: 'orders.order_created',
        aggregateId: order.id,
        occurredAt: new Date().toISOString(),
        payload: {
          orderId: order.id,
          tenantId: order.tenantId,
          userId: order.userId,
          totalAmount: order.totalAmount,
          currency: order.currency,
          items: order.items
        },
        version: 1,
        tenantId: order.tenantId
      };

      // 3. Reserve inventory (prefer atomic batch RPC; compensate or cancel if reservation fails)
      const useBatchReserve = typeof (this.inventoryClient as any).reserveItems === 'function';
      if (useBatchReserve) {
        const reservedAll = await this.inventoryClient.reserveItems(
          input.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
          order.id,
          tenantId
        );
        if (!reservedAll) {
          order.cancel('Stock reservation failed');
          await this.repo.save(order);
          return Result.fail('Stock reservation failed for one or more products');
        }
      } else {
        await this.repo.save(order);
        const reservedItems: Array<{ productId: string; quantity: number }> = [];
        let reservationFailed = false;
        let failureReason = '';

        for (const item of input.items) {
          const reservedOk = await this.inventoryClient.reserveStock(item.productId, item.quantity, order.id, tenantId);
          if (!reservedOk) {
            reservationFailed = true;
            failureReason = `Stock reservation failed for product '${item.productName}'`;
            break;
          }
          reservedItems.push({ productId: item.productId, quantity: item.quantity });
        }

        if (reservationFailed) {
          order.cancel(failureReason);
          await this.repo.update(order);

          for (const item of reservedItems) {
            try {
              await this.inventoryClient.releaseStock(item.productId, item.quantity, order.id, tenantId);
            } catch {
              // Logged inside client
            }
          }

          return Result.fail(failureReason);
        }
      }

      // 4. Persist order + outbox atomically (or compensate inventory if DB persistence fails)
      if (useBatchReserve) {
        try {
          if (this.repo.saveWithOutbox) {
            await this.repo.saveWithOutbox(order, [
              {
                id: orderCreatedEvent.id,
                tenantId: order.tenantId,
                aggregateId: order.id,
                routingKey: 'orders.order_created',
                eventName: 'orders.order_created',
                payload: orderCreatedEvent.payload,
                version: 1
              }
            ]);
          } else {
            await this.repo.save(order);
            await rabbitmq.publish('orders.order_created', orderCreatedEvent);
          }
        } catch (persistErr) {
          await this.inventoryClient
            .releaseItems(
              input.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
              order.id,
              tenantId
            )
            .catch(() => {});
          throw persistErr;
        }
      } else {
        await rabbitmq.publish('orders.order_created', orderCreatedEvent);
      }

      return Result.ok(this.mapDto(order));
    } catch (err: any) {
      return Result.fail(err.message || 'Failed to create order');
    }
  }

  private mapDto(order: Order): OrderDto {
    return {
      id: order.id,
      userId: order.userId,
      status: order.status,
      items: order.items,
      totalAmount: order.totalAmount,
      currency: order.currency,
      createdAt: order.createdAt.toISOString(),
      updatedAt: order.updatedAt.toISOString()
    };
  }
}

export class CancelOrderUseCase implements UseCase<{ orderId: string; userId: string; role: string; tenantId?: string }, OrderDto> {
  constructor(
    private readonly repo: IOrderRepository,
    private readonly inventoryClient?: InventoryGrpcClient
  ) {}

  async execute(input: { orderId: string; userId: string; role: string; tenantId?: string }): Promise<Result<OrderDto>> {
    const order = await this.repo.findById(input.orderId, input.tenantId);
    if (!order) return Result.fail('Order not found');

    if (input.tenantId && order.tenantId !== input.tenantId && input.role !== 'ADMIN') {
      return Result.fail('Forbidden: Tenant mismatch');
    }

    if (order.userId !== input.userId && input.role !== 'ADMIN') {
      return Result.fail('Forbidden to cancel this order');
    }

    order.cancel();
    const cancelEvent = {
      id: crypto.randomUUID(),
      eventName: 'orders.order_cancelled',
      aggregateId: order.id,
      occurredAt: new Date().toISOString(),
      payload: {
        orderId: order.id,
        tenantId: order.tenantId,
        userId: order.userId,
        items: order.items
      },
      version: 1,
      tenantId: order.tenantId
    };

    if (this.repo.updateWithOutbox) {
      await this.repo.updateWithOutbox(order, [
        {
          id: cancelEvent.id,
          tenantId: order.tenantId,
          aggregateId: order.id,
          routingKey: 'orders.order_cancelled',
          eventName: 'orders.order_cancelled',
          payload: cancelEvent.payload,
          version: 1
        }
      ]);
    } else {
      await this.repo.update(order);
      await rabbitmq.publish('orders.order_cancelled', cancelEvent);
    }

    // Release reserved inventory upon cancellation
    if (this.inventoryClient) {
      if (typeof (this.inventoryClient as any).releaseItems === 'function') {
        await this.inventoryClient
          .releaseItems(
            order.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
            order.id,
            order.tenantId
          )
          .catch(() => {});
      } else {
        for (const item of order.items) {
          try {
            await this.inventoryClient.releaseStock(item.productId, item.quantity, order.id, order.tenantId);
          } catch {
            // Logged inside client
          }
        }
      }
    }

    return Result.ok({
      id: order.id,
      userId: order.userId,
      status: order.status,
      items: order.items,
      totalAmount: order.totalAmount,
      currency: order.currency,
      createdAt: order.createdAt.toISOString(),
      updatedAt: order.updatedAt.toISOString()
    });
  }
}

export class GetOrderByIdQuery implements UseCase<{ orderId: string; userId: string; role: string; tenantId?: string }, OrderDto> {
  constructor(private readonly repo: IOrderRepository) {}

  async execute(input: { orderId: string; userId: string; role: string; tenantId?: string }): Promise<Result<OrderDto>> {
    const order = await this.repo.findById(input.orderId, input.tenantId);
    if (!order) return Result.fail('Order not found');

    if (input.tenantId && order.tenantId !== input.tenantId && input.role !== 'ADMIN') {
      return Result.fail('Forbidden: Tenant mismatch');
    }

    if (order.userId !== input.userId && input.role !== 'ADMIN') {
      return Result.fail('Forbidden: You do not own this order');
    }

    return Result.ok({
      id: order.id,
      userId: order.userId,
      status: order.status,
      items: order.items,
      totalAmount: order.totalAmount,
      currency: order.currency,
      createdAt: order.createdAt.toISOString(),
      updatedAt: order.updatedAt.toISOString()
    });
  }
}

export class ListMyOrdersQuery implements UseCase<{ userId: string; tenantId?: string }, OrderDto[]> {
  constructor(private readonly repo: IOrderRepository) {}

  async execute(input: { userId: string; tenantId?: string }): Promise<Result<OrderDto[]>> {
    const orders = await this.repo.findByUserId(input.userId, input.tenantId);
    return Result.ok(
      orders.map(o => ({
        id: o.id,
        userId: o.userId,
        status: o.status,
        items: o.items,
        totalAmount: o.totalAmount,
        currency: o.currency,
        createdAt: o.createdAt.toISOString(),
        updatedAt: o.updatedAt.toISOString()
      }))
    );
  }
}
