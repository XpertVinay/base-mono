import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../shared/infrastructure/logger.js';
import { getInternalServiceSecret } from '../shared/infrastructure/config/secrets.config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface InventoryStockInfo {
  productId: string;
  sku: string;
  availableQuantity: number;
  reservedQuantity: number;
  totalQuantity: number;
  unitPrice?: number;
  name?: string;
}

export class InventoryGrpcClient {
  private client: any;
  private readonly defaultTimeoutMs = parseInt(process.env.INVENTORY_GRPC_TIMEOUT_MS || '3000', 10);

  constructor(targetUrl: string = process.env.INVENTORY_GRPC_URL || 'localhost:50059') {
    const protoPath = path.resolve(__dirname, '../proto/inventory.proto');
    const packageDef = protoLoader.loadSync(protoPath, {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true
    });
    const descriptor = grpc.loadPackageDefinition(packageDef) as any;
    this.client = new descriptor.inventory.InventoryService(
      targetUrl,
      grpc.credentials.createInsecure()
    );
  }

  private buildMetadata(tenantId: string): grpc.Metadata {
    const metadata = new grpc.Metadata();
    metadata.set('x-tenant-id', tenantId || 'default');
    try {
      metadata.set('x-internal-secret', getInternalServiceSecret());
    } catch {
      // Ignore if unconfigured in isolated unit test
    }
    return metadata;
  }

  private callOptions(timeoutMs: number = this.defaultTimeoutMs): grpc.CallOptions {
    return { deadline: new Date(Date.now() + timeoutMs) };
  }

  async checkStock(productId: string, quantity: number, tenantId: string = 'default'): Promise<boolean> {
    const metadata = this.buildMetadata(tenantId);

    return new Promise((resolve) => {
      this.client.CheckStock({ productId, quantity }, metadata, this.callOptions(), (err: any, response: any) => {
        if (err) {
          logger.error('gRPC CheckStock call failed (fail-closed)', err, { productId, tenantId });
          return resolve(false);
        }
        const available = response?.data?.available ?? response?.available ?? response?.status ?? false;
        resolve(Boolean(available));
      });
    });
  }

  async getStockInfo(productId: string, tenantId: string = 'default'): Promise<InventoryStockInfo | null> {
    const metadata = this.buildMetadata(tenantId);

    return new Promise((resolve) => {
      this.client.GetStock({ productId }, metadata, this.callOptions(), (err: any, response: any) => {
        if (err || !response?.status || !response?.data) {
          if (err) {
            logger.warn('gRPC GetStock failed', { err: err.message, productId, tenantId });
          }
          return resolve(null);
        }
        const d = response.data;
        resolve({
          productId: d.productId,
          sku: d.sku,
          availableQuantity: Number(d.availableQuantity || 0),
          reservedQuantity: Number(d.reservedQuantity || 0),
          totalQuantity: Number(d.totalQuantity || 0),
          unitPrice: d.unitPrice !== undefined ? Number(d.unitPrice) : undefined,
          name: d.name || undefined
        });
      });
    });
  }

  async reserveStock(productId: string, quantity: number, orderId: string, tenantId: string = 'default'): Promise<boolean> {
    const metadata = this.buildMetadata(tenantId);

    return new Promise((resolve) => {
      this.client.ReserveStock({ productId, quantity, orderId }, metadata, this.callOptions(), (err: any, response: any) => {
        if (err) {
          logger.warn('gRPC ReserveStock call failed', { err: err.message });
          return resolve(false);
        }
        const success = response?.data ? true : (response?.success ?? response?.status ?? false);
        resolve(Boolean(success));
      });
    });
  }

  async releaseStock(productId: string, quantity: number, orderId: string, tenantId: string = 'default'): Promise<boolean> {
    const metadata = this.buildMetadata(tenantId);

    return new Promise((resolve) => {
      this.client.ReleaseStock({ productId, quantity, orderId }, metadata, this.callOptions(), (err: any, response: any) => {
        if (err) {
          logger.warn('gRPC ReleaseStock call failed', { err: err.message });
          return resolve(false);
        }
        resolve(Boolean(response?.success ?? response?.status));
      });
    });
  }

  async reserveItems(
    items: Array<{ productId: string; quantity: number }>,
    orderId: string,
    tenantId: string = 'default'
  ): Promise<boolean> {
    const metadata = this.buildMetadata(tenantId);

    return new Promise((resolve) => {
      this.client.ReserveItems({ orderId, items }, metadata, this.callOptions(), (err: any, response: any) => {
        if (err) {
          logger.warn('gRPC ReserveItems call failed', { err: err.message });
          return resolve(false);
        }
        resolve(Boolean(response?.success ?? response?.status));
      });
    });
  }

  async releaseItems(
    items: Array<{ productId: string; quantity: number }>,
    orderId: string,
    tenantId: string = 'default'
  ): Promise<boolean> {
    const metadata = this.buildMetadata(tenantId);

    return new Promise((resolve) => {
      this.client.ReleaseItems({ orderId, items }, metadata, this.callOptions(), (err: any, response: any) => {
        if (err) {
          logger.warn('gRPC ReleaseItems call failed', { err: err.message });
          return resolve(false);
        }
        resolve(Boolean(response?.success ?? response?.status));
      });
    });
  }
}
