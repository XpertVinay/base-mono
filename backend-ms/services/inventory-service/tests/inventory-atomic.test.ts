import { test } from 'node:test';
import assert from 'node:assert';
import { InventoryItem } from '../src/domain/entities/inventory.entity.js';
import { IInventoryRepository } from '../src/domain/repositories/inventory-repository.interface.js';
import { ReserveInventoryUseCase, ReleaseInventoryUseCase, AddStockUseCase } from '../src/application/use-cases/inventory.use-cases.js';

class MockInventoryRepository implements IInventoryRepository {
  public items = new Map<string, InventoryItem>();

  private key(productId: string, tenantId?: string): string {
    return `${tenantId || 'default'}:${productId}`;
  }

  async findByProductId(productId: string, tenantId?: string): Promise<InventoryItem | null> {
    return this.items.get(this.key(productId, tenantId)) || null;
  }

  async findBySku(sku: string, tenantId?: string): Promise<InventoryItem | null> {
    for (const item of this.items.values()) {
      if (item.sku === sku && item.tenantId === (tenantId || 'default')) return item;
    }
    return null;
  }

  async save(item: InventoryItem): Promise<void> {
    this.items.set(this.key(item.productId, item.tenantId), item);
  }

  async update(item: InventoryItem): Promise<void> {
    this.items.set(this.key(item.productId, item.tenantId), item);
  }

  async reserveAtomic(productId: string, quantity: number, tenantId?: string): Promise<InventoryItem | null> {
    const k = this.key(productId, tenantId);
    const item = this.items.get(k);
    if (!item) return null;
    if (item.availableQuantity < quantity) return null;

    item.reserve(quantity);
    return item;
  }

  async releaseAtomic(productId: string, quantity: number, tenantId?: string): Promise<InventoryItem | null> {
    const k = this.key(productId, tenantId);
    const item = this.items.get(k);
    if (!item) return null;

    item.release(quantity);
    return item;
  }
}

test('Inventory Service: Atomic reservation, release compensation, and tenant isolation', async () => {
  const repo = new MockInventoryRepository();
  const reserveUseCase = new ReserveInventoryUseCase(repo);
  const releaseUseCase = new ReleaseInventoryUseCase(repo);
  const addStockUseCase = new AddStockUseCase(repo);

  // 1. Seed stock for Tenant A and Tenant B
  await addStockUseCase.execute({
    productId: 'prod-laptop',
    sku: 'SKU-LAPTOP-01',
    quantity: 10,
    tenantId: 'tenant-a'
  });

  await addStockUseCase.execute({
    productId: 'prod-laptop',
    sku: 'SKU-LAPTOP-01',
    quantity: 3,
    tenantId: 'tenant-b'
  });

  // Verify stock in Tenant A is 10, Tenant B is 3
  const itemA = await repo.findByProductId('prod-laptop', 'tenant-a');
  const itemB = await repo.findByProductId('prod-laptop', 'tenant-b');
  assert.strictEqual(itemA?.availableQuantity, 10);
  assert.strictEqual(itemB?.availableQuantity, 3);

  // 2. Reserve 4 items in Tenant A -> Succeeded, available becomes 6, reserved 4
  const resA = await reserveUseCase.execute({
    productId: 'prod-laptop',
    quantity: 4,
    tenantId: 'tenant-a'
  });
  assert.strictEqual(resA.isSuccess, true);
  assert.strictEqual(resA.getValue().availableQuantity, 6);
  assert.strictEqual(resA.getValue().reservedQuantity, 4);

  // Verify Tenant B's stock is untouched!
  const itemBAfterA = await repo.findByProductId('prod-laptop', 'tenant-b');
  assert.strictEqual(itemBAfterA?.availableQuantity, 3);

  // 3. Attempt to reserve 5 items in Tenant B (which only has 3) -> Insufficient stock error!
  const resB = await reserveUseCase.execute({
    productId: 'prod-laptop',
    quantity: 5,
    tenantId: 'tenant-b'
  });
  assert.strictEqual(resB.isFailure, true);
  assert.match(resB.getError(), /Insufficient stock/);

  // 4. Saga Compensation: Release 2 items back to Tenant A
  const releaseRes = await releaseUseCase.execute({
    productId: 'prod-laptop',
    quantity: 2,
    tenantId: 'tenant-a'
  });
  assert.strictEqual(releaseRes.isSuccess, true);
  assert.strictEqual(releaseRes.getValue().availableQuantity, 8);
  assert.strictEqual(releaseRes.getValue().reservedQuantity, 2);
});

test('Inventory Service (VULN-06): Release cannot exceed reservedQuantity and preserves stock invariant', async () => {
  const repo = new MockInventoryRepository();
  const releaseUseCase = new ReleaseInventoryUseCase(repo);
  const addStockUseCase = new AddStockUseCase(repo);

  await addStockUseCase.execute({
    productId: 'prod-invariant',
    sku: 'SKU-INV-01',
    quantity: 10,
    tenantId: 'tenant-inv'
  });

  // Currently: available = 10, reserved = 0, total = 10
  // Attempting to release 50 items when reserved = 0
  const overRelease = await releaseUseCase.execute({
    productId: 'prod-invariant',
    quantity: 50,
    tenantId: 'tenant-inv'
  });

  assert.strictEqual(overRelease.isSuccess, true);
  // availableQuantity must NOT inflate to 60! It must remain 10 because reserved was 0.
  assert.strictEqual(overRelease.getValue().availableQuantity, 10);
  assert.strictEqual(overRelease.getValue().reservedQuantity, 0);
  assert.strictEqual(
    overRelease.getValue().availableQuantity + overRelease.getValue().reservedQuantity,
    overRelease.getValue().totalQuantity
  );
});

test('Inventory Service (VULN-14): Restrict /reserve and /release to internal services or ADMIN role', async () => {
  const { createApp } = await import('../src/app.js');
  const jwt = (await import('jsonwebtoken')).default;
  const { Duplex } = await import('node:stream');
  const http = (await import('node:http')).default;

  const repo = new MockInventoryRepository();
  const { app } = createApp(repo);

  function makeHttpRequest(
    expressApp: any,
    method: string,
    urlPath: string,
    body?: any,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const socket = new Duplex({
        read() {},
        write(_chunk, _enc, cb) { cb(); }
      }) as any;
      socket.remoteAddress = '127.0.0.1';

      const httpReq = new http.IncomingMessage(socket);
      httpReq.method = method;
      httpReq.url = urlPath;

      const normalizedHeaders: Record<string, string> = { host: 'localhost' };
      for (const [k, v] of Object.entries(headers)) {
        normalizedHeaders[k.toLowerCase()] = v;
      }

      const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
      if (bodyStr !== undefined) {
        normalizedHeaders['content-type'] = 'application/json';
        normalizedHeaders['content-length'] = Buffer.byteLength(bodyStr).toString();
      }
      httpReq.headers = normalizedHeaders;

      const httpRes = new http.ServerResponse(httpReq);
      httpRes.assignSocket(socket);

      const chunks: Buffer[] = [];
      const origWrite = httpRes.write.bind(httpRes);
      const origEnd = httpRes.end.bind(httpRes);

      httpRes.write = ((chunk: any, ...args: any[]) => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return origWrite(chunk, ...args);
      }) as any;

      httpRes.end = ((chunk?: any, ...args: any[]) => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsedBody: any = null;
        const headerSep = raw.indexOf('\r\n\r\n');
        const bodyPart = headerSep >= 0 && raw.startsWith('HTTP/') ? raw.slice(headerSep + 4) : raw;
        try {
          parsedBody = bodyPart ? JSON.parse(bodyPart) : null;
        } catch {
          parsedBody = bodyPart;
        }
        resolve({
          status: httpRes.statusCode,
          body: parsedBody
        });
        return origEnd(chunk, ...args);
      }) as any;

      if (bodyStr !== undefined) {
        httpReq.push(bodyStr);
      }
      httpReq.push(null);

      expressApp.handle(httpReq, httpRes);
    });
  }

  const secret = process.env.JWT_SECRET || 'dev-jwt-super-secret-key-for-iam-service-32-chars';
  const userToken = jwt.sign({ sub: 'user-normal', role: 'USER', tenantId: 'tenant-1' }, secret);
  const adminToken = jwt.sign({ sub: 'admin-super', role: 'ADMIN', tenantId: 'tenant-1' }, secret);

  // 1. Regular USER token cannot call /reserve -> 403 Forbidden
  const userReserveRes = await makeHttpRequest(app, 'POST', '/api/v1/inventory/reserve', {
    productId: 'prod-laptop',
    quantity: 1
  }, { Authorization: `Bearer ${userToken}` });
  assert.strictEqual(userReserveRes.status, 403);

  // 2. Regular USER token cannot call /release -> 403 Forbidden
  const userReleaseRes = await makeHttpRequest(app, 'POST', '/api/v1/inventory/release', {
    productId: 'prod-laptop',
    quantity: 1
  }, { Authorization: `Bearer ${userToken}` });
  assert.strictEqual(userReleaseRes.status, 403);

  // 3. ADMIN token CAN access /reserve and /release
  const adminReserveRes = await makeHttpRequest(app, 'POST', '/api/v1/inventory/reserve', {
    productId: 'non-existent-product',
    quantity: 1
  }, { Authorization: `Bearer ${adminToken}` });
  // It shouldn't be 403; it reaches the controller use-case (returns 400 for non-existent item)
  assert.notStrictEqual(adminReserveRes.status, 403);

  // 4. Internal service with x-internal-secret can access
  const internalSecret = process.env.INTERNAL_SERVICE_SECRET || 'dev-internal-service-secret-token-32-chars';
  const internalRes = await makeHttpRequest(app, 'POST', '/api/v1/inventory/reserve', {
    productId: 'non-existent-product',
    quantity: 1
  }, {
    'x-internal-secret': internalSecret,
    'x-user-id': 'order-service',
    'x-user-role': 'SERVICE',
    'x-tenant-id': 'tenant-1'
  });
  assert.notStrictEqual(internalRes.status, 403);
});
