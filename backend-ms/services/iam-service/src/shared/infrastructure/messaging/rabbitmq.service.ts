import crypto from 'crypto';
import amqp from 'amqplib';
import { z } from 'zod';
import { logger } from '../logger.js';
import { getInternalServiceSecret } from '../config/secrets.config.js';
import { safeCompare } from '../../presentation/gateway-signature.js';

export const domainIntegrationEventSchema = z.object({
  id: z.string().min(1),
  eventName: z.string().min(1),
  aggregateId: z.string().min(1),
  occurredAt: z.string().optional(),
  payload: z.record(z.any()),
  version: z.number().optional().default(1),
  tenantId: z.string().optional()
});

export interface DomainIntegrationEvent<T = any> {
  id: string;
  eventName: string;
  aggregateId: string;
  occurredAt: string;
  payload: T;
  version: number;
  tenantId?: string;
}

export type EventHandler<T = any> = (event: DomainIntegrationEvent<T>) => Promise<void>;

interface BufferedPublishEvent {
  routingKey: string;
  event: DomainIntegrationEvent<any>;
}

function getSafeSecret(): string {
  try {
    return getInternalServiceSecret();
  } catch {
    return '';
  }
}

export class RabbitMQService {
  private static instance: RabbitMQService;
  private connection: any = null;
  private channel: any = null;
  private readonly exchange = 'microservices.events';
  private readonly dlxExchange = 'microservices.dlx';
  private readonly url = process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672';
  private isConnecting = false;
  private publishQueue: BufferedPublishEvent[] = [];
  private readonly maxQueueSize = 1000;

  private constructor() {}

  public static getInstance(): RabbitMQService {
    if (!RabbitMQService.instance) {
      RabbitMQService.instance = new RabbitMQService();
    }
    return RabbitMQService.instance;
  }

  public isConnected(): boolean {
    if (process.env.RABBITMQ_ENABLED === 'false') return true;
    return Boolean(this.connection && this.channel);
  }

  public async connect(): Promise<void> {
    if (process.env.RABBITMQ_ENABLED === 'false') return;
    if (this.connection && this.channel) return;
    if (this.isConnecting) return;

    this.isConnecting = true;
    try {
      logger.info('Connecting to RabbitMQ broker...', { url: this.url.replace(/:[^:@/]+@/, ':***@') });
      this.connection = await amqp.connect(this.url);
      this.channel = await this.connection.createConfirmChannel();

      await this.channel.assertExchange(this.exchange, 'topic', { durable: true });
      await this.channel.assertExchange(this.dlxExchange, 'direct', { durable: true });

      this.connection.on('error', (err: any) => {
        logger.error('RabbitMQ connection error', err);
        this.reconnect();
      });

      this.connection.on('close', () => {
        logger.warn('RabbitMQ connection closed. Attempting reconnect...');
        this.reconnect();
      });

      logger.info('RabbitMQ connected successfully with Publisher Confirms');
      await this.flushPublishQueue();
    } catch (err) {
      logger.error('Failed to connect to RabbitMQ broker', err);
      const timer = setTimeout(() => this.connect(), 5000);
      timer.unref();
    } finally {
      this.isConnecting = false;
    }
  }

  private reconnect(): void {
    this.connection = null;
    this.channel = null;
    const timer = setTimeout(() => this.connect(), 5000);
    timer.unref();
  }

  private async flushPublishQueue(): Promise<void> {
    if (!this.channel || this.publishQueue.length === 0) return;
    const eventsToFlush = [...this.publishQueue];
    this.publishQueue = [];
    logger.info(`Flushing ${eventsToFlush.length} buffered RabbitMQ events`);

    for (const item of eventsToFlush) {
      await this.publish(item.routingKey, item.event);
    }
  }

  private buildSignedHeaders<T>(event: DomainIntegrationEvent<T>, content: Buffer): Record<string, any> {
    const secret = getSafeSecret();
    const headers: Record<string, any> = {
      ...(event.tenantId ? { 'x-tenant-id': event.tenantId } : {})
    };
    if (secret) {
      headers['x-message-signature'] = crypto
        .createHmac('sha256', secret)
        .update(content.toString('utf8'))
        .digest('hex');
    }
    return headers;
  }

  private publishWithConfirm(
    exchangeName: string,
    routingKey: string,
    content: Buffer,
    options: amqp.Options.Publish
  ): Promise<boolean> {
    return new Promise((resolve) => {
      if (!this.channel) return resolve(false);
      try {
        this.channel.publish(exchangeName, routingKey, content, options, (err: any) => {
          if (err) {
            logger.error(`RabbitMQ broker NACK for routing key '${routingKey}'`, err);
            return resolve(false);
          }
          resolve(true);
        });
      } catch (err) {
        logger.error(`RabbitMQ publish error for '${routingKey}'`, err);
        resolve(false);
      }
    });
  }

  public async publishConfirmed<T>(routingKey: string, event: DomainIntegrationEvent<T>): Promise<boolean> {
    if (process.env.RABBITMQ_ENABLED === 'false') return true;
    if (!this.channel) {
      await this.connect();
    }
    if (!this.channel) {
      return false;
    }
    const content = Buffer.from(JSON.stringify(event));
    const headers = this.buildSignedHeaders(event, content);
    const confirmed = await this.publishWithConfirm(this.exchange, routingKey, content, {
      persistent: true,
      contentType: 'application/json',
      messageId: event.id,
      timestamp: Date.now(),
      headers
    });
    if (confirmed) {
      logger.info(`Confirmed publish to RabbitMQ: ${routingKey}`, {
        eventId: event.id,
        aggregateId: event.aggregateId,
        tenantId: event.tenantId
      });
    }
    return confirmed;
  }

  public async publish<T>(routingKey: string, event: DomainIntegrationEvent<T>): Promise<void> {
    try {
      if (!this.channel && process.env.RABBITMQ_ENABLED !== 'false') {
        await this.connect();
      }
      if (!this.channel) {
        if (this.publishQueue.length < this.maxQueueSize) {
          this.publishQueue.push({ routingKey, event });
          logger.warn('RabbitMQ channel not ready. Event buffered in memory queue for dispatch upon connection', {
            routingKey,
            eventId: event.id,
            queueDepth: this.publishQueue.length
          });
        } else {
          logger.error('RabbitMQ fallback queue capacity reached. Event dropped', {
            routingKey,
            eventId: event.id
          });
        }
        return;
      }

      const content = Buffer.from(JSON.stringify(event));
      const headers = this.buildSignedHeaders(event, content);
      const confirmed = await this.publishWithConfirm(this.exchange, routingKey, content, {
        persistent: true,
        contentType: 'application/json',
        messageId: event.id,
        timestamp: Date.now(),
        headers
      });

      if (confirmed) {
        logger.info(`Published event to RabbitMQ: ${routingKey}`, {
          eventId: event.id,
          aggregateId: event.aggregateId,
          tenantId: event.tenantId
        });
      }
    } catch (err) {
      logger.error(`Failed to publish event ${routingKey}`, err);
    }
  }

  public async subscribe<T>(
    serviceQueueName: string,
    routingKeys: string[],
    handler: EventHandler<T>
  ): Promise<void> {
    try {
      if (!this.channel) {
        await this.connect();
      }
      if (!this.channel) {
        const timer = setTimeout(() => this.subscribe(serviceQueueName, routingKeys, handler), 5000);
        timer.unref();
        return;
      }

      const dlqName = `${serviceQueueName}.dlq`;
      await this.channel.assertQueue(dlqName, { durable: true });
      await this.channel.bindQueue(dlqName, this.dlxExchange, serviceQueueName);
      await this.channel.bindQueue(dlqName, this.dlxExchange, dlqName);

      // Exponential backoff retry queues (5s -> 30s -> 120s) dead-lettering directly back to serviceQueueName
      const retryDelaysMs = [5000, 30000, 120000];
      for (let i = 0; i < retryDelaysMs.length; i++) {
        const retryQueueName = `${serviceQueueName}.retry.${i + 1}`;
        await this.channel.assertQueue(retryQueueName, {
          durable: true,
          messageTtl: retryDelaysMs[i],
          deadLetterExchange: '',
          deadLetterRoutingKey: serviceQueueName
        });
        await this.channel.bindQueue(retryQueueName, this.dlxExchange, retryQueueName);
      }

      const q = await this.channel.assertQueue(serviceQueueName, {
        durable: true,
        deadLetterExchange: this.dlxExchange,
        deadLetterRoutingKey: dlqName
      });

      for (const key of routingKeys) {
        await this.channel.bindQueue(q.queue, this.exchange, key);
        logger.info(`Bound queue '${serviceQueueName}' to exchange '${this.exchange}' with routing key '${key}'`);
      }

      const prefetchCount = parseInt(process.env.RABBITMQ_PREFETCH || '10', 10);
      await this.channel.prefetch(prefetchCount);

      await this.channel.consume(
        q.queue,
        async (msg: any) => {
          if (!msg) return;
          try {
            const signature = msg.properties?.headers?.['x-message-signature'];
            const secret = getSafeSecret();
            if (signature && secret) {
              const expected = crypto
                .createHmac('sha256', secret)
                .update(msg.content.toString())
                .digest('hex');
              if (!safeCompare(String(signature), expected)) {
                logger.error(`Cryptographic signature mismatch for message on queue ${serviceQueueName}. Routing to DLQ.`);
                this.channel?.nack(msg, false, false);
                return;
              }
            } else if (process.env.NODE_ENV === 'production' && !signature) {
              logger.error(`Unsigned AMQP message rejected on queue ${serviceQueueName}. Routing to DLQ.`);
              this.channel?.nack(msg, false, false);
              return;
            }

            let rawEvent: unknown;
            try {
              rawEvent = JSON.parse(msg.content.toString());
            } catch (parseErr) {
              logger.error(`Malformed JSON payload received on ${serviceQueueName}. Routing to DLQ.`, parseErr);
              this.channel?.nack(msg, false, false);
              return;
            }

            const parsed = domainIntegrationEventSchema.safeParse(rawEvent);
            if (!parsed.success) {
              logger.error(`Message schema validation failed on queue ${serviceQueueName}. Routing to DLQ.`, {
                errors: parsed.error.errors
              });
              this.channel?.nack(msg, false, false);
              return;
            }

            const event: DomainIntegrationEvent<T> = parsed.data as DomainIntegrationEvent<T>;
            const headerTenantId = msg.properties?.headers?.['x-tenant-id'];
            if (!event.tenantId && headerTenantId) {
              event.tenantId = String(headerTenantId);
            }
            logger.info(`Received event ${event.eventName} on queue ${serviceQueueName}`, {
              eventId: event.id,
              aggregateId: event.aggregateId,
              tenantId: event.tenantId
            });
            await handler(event);
            this.channel?.ack(msg);
          } catch (handlerErr: any) {
            const currentRetry = Number(msg.properties?.headers?.['x-retry-count'] || 0);
            if (currentRetry < retryDelaysMs.length && this.channel) {
              const nextRetry = currentRetry + 1;
              const retryRoutingKey = `${serviceQueueName}.retry.${nextRetry}`;
              const headers = {
                ...(msg.properties?.headers || {}),
                'x-retry-count': nextRetry,
                'x-last-error': String(handlerErr?.message || handlerErr || 'Handler failed').slice(0, 500)
              };
              const queued = await this.publishWithConfirm(this.dlxExchange, retryRoutingKey, msg.content, {
                persistent: true,
                contentType: msg.properties?.contentType || 'application/json',
                messageId: msg.properties?.messageId,
                headers
              });
              if (queued) {
                logger.warn(
                  `Handler failed on ${serviceQueueName}; scheduled retry ${nextRetry}/${retryDelaysMs.length} via ${retryRoutingKey}`,
                  { error: handlerErr?.message }
                );
                this.channel.ack(msg);
                return;
              }
            }
            logger.error(`Handler failed for message on queue ${serviceQueueName} after ${currentRetry} retries. Routing to DLQ`, handlerErr);
            this.channel?.nack(msg, false, false);
          }
        },
        { noAck: false }
      );
    } catch (err) {
      logger.error(`Failed to setup subscription on queue ${serviceQueueName}`, err);
    }
  }

  public async close(): Promise<void> {
    try {
      if (this.channel) await this.channel.close();
      if (this.connection) await this.connection.close();
      logger.info('RabbitMQ connection closed cleanly');
    } catch (err) {
      logger.error('Error closing RabbitMQ connection', err);
    }
  }
}

export const rabbitmq = RabbitMQService.getInstance();
