import { test } from 'node:test';
import assert from 'node:assert';
import { Asset } from '../src/domain/entities/asset.entity.js';
import { IAssetRepository } from '../src/domain/repositories/asset-repository.interface.js';
import { CreateAssetUseCase } from '../src/application/commands/create-asset.use-case.js';
import { ListAssetsQuery } from '../src/application/queries/list-assets.query.js';

class MockAssetRepository implements IAssetRepository {
  public assets: Asset[] = [];

  async findById(id: string, tenantId?: string): Promise<Asset | null> {
    const asset = this.assets.find(a => a.id === id);
    if (!asset) return null;
    if (tenantId && asset.tenantId !== tenantId && asset.tenantId !== 'default') return null;
    return asset;
  }

  async findByOwnerId(ownerId: string, tenantId?: string): Promise<Asset[]> {
    return this.assets.filter(
      a => a.ownerId === ownerId && (!tenantId || a.tenantId === tenantId || a.tenantId === 'default')
    );
  }

  async save(asset: Asset): Promise<void> {
    this.assets.push(asset);
  }

  async delete(id: string, tenantId?: string): Promise<boolean> {
    const idx = this.assets.findIndex(a => a.id === id && (!tenantId || a.tenantId === tenantId));
    if (idx >= 0) {
      this.assets.splice(idx, 1);
      return true;
    }
    return false;
  }
}

test('Asset Service: Strict tenant isolation and owner scoping', async () => {
  const repo = new MockAssetRepository();
  const createUseCase = new CreateAssetUseCase(repo);
  const listQuery = new ListAssetsQuery(repo);

  // 1. Create asset for Alice in tenant-1
  const createRes1 = await createUseCase.execute({
    name: 'document1.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 1024,
    storagePath: '/uploads/doc1.pdf',
    ownerId: 'user-alice',
    tenantId: 'tenant-1'
  });
  assert.strictEqual(createRes1.isSuccess, true);
  assert.strictEqual(createRes1.getValue().tenantId, 'tenant-1');

  // 2. Create asset for Alice in tenant-2
  const createRes2 = await createUseCase.execute({
    name: 'contract2.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 2048,
    storagePath: '/uploads/doc2.pdf',
    ownerId: 'user-alice',
    tenantId: 'tenant-2'
  });
  assert.strictEqual(createRes2.isSuccess, true);
  assert.strictEqual(createRes2.getValue().tenantId, 'tenant-2');

  // 3. Query assets for Alice in tenant-1 -> Only returns asset from tenant-1
  const list1 = await listQuery.execute({ ownerId: 'user-alice', tenantId: 'tenant-1' });
  assert.strictEqual(list1.isSuccess, true);
  const items1 = list1.getValue();
  assert.strictEqual(items1.length, 1);
  assert.strictEqual(items1[0].name, 'document1.pdf');
  assert.strictEqual(items1[0].tenantId, 'tenant-1');

  // 4. Query assets for Alice in tenant-2 -> Only returns asset from tenant-2
  const list2 = await listQuery.execute({ ownerId: 'user-alice', tenantId: 'tenant-2' });
  assert.strictEqual(list2.isSuccess, true);
  const items2 = list2.getValue();
  assert.strictEqual(items2.length, 1);
  assert.strictEqual(items2[0].name, 'contract2.pdf');
  assert.strictEqual(items2[0].tenantId, 'tenant-2');

  // 5. Query for Bob in tenant-1 -> Empty list
  const listBob = await listQuery.execute({ ownerId: 'user-bob', tenantId: 'tenant-1' });
  assert.strictEqual(listBob.getValue().length, 0);
});

test('Asset Service (VULN-11): Rejects absolute system paths and file URI schemes', async () => {
  const repo = new MockAssetRepository();
  const createUseCase = new CreateAssetUseCase(repo);

  // 1. Absolute system path /etc/passwd
  const res1 = await createUseCase.execute({
    name: 'passwd',
    mimeType: 'text/plain',
    sizeBytes: 500,
    storagePath: '/etc/passwd',
    ownerId: 'user-1'
  });
  assert.strictEqual(res1.isFailure, true);
  assert.match(res1.getError(), /unauthorized system path/);

  // 2. URI scheme file:///etc/shadow
  const res2 = await createUseCase.execute({
    name: 'shadow',
    mimeType: 'text/plain',
    sizeBytes: 500,
    storagePath: 'file:///etc/shadow',
    ownerId: 'user-1'
  });
  assert.strictEqual(res2.isFailure, true);
  assert.match(res2.getError(), /URI scheme/);
});

test('Asset Service (VULN-11 & VULN-12): HTTP API rejects system paths, file URIs, and dangerous MIME types', async () => {
  const { createApp } = await import('../src/app.js');
  const jwt = (await import('jsonwebtoken')).default;
  const { Duplex } = await import('node:stream');
  const http = (await import('node:http')).default;

  const repo = new MockAssetRepository();
  const { app } = createApp(repo);

  function makeHttpRequest(
    expressApp: any,
    method: string,
    urlPath: string,
    body?: any,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; body: any }> {
    return new Promise((resolve) => {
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
  const adminToken = jwt.sign({ sub: 'admin-1', role: 'ADMIN', tenantId: 'tenant-1' }, secret);

  // 1. Rejects absolute path /etc/passwd
  const resEtc = await makeHttpRequest(app, 'POST', '/api/v1/assets', {
    name: 'passwd',
    mimeType: 'text/plain',
    sizeBytes: 1024,
    storagePath: '/etc/passwd'
  }, { Authorization: `Bearer ${adminToken}` });
  assert.strictEqual(resEtc.status, 400);

  // 2. Rejects file:/// URI scheme
  const resUri = await makeHttpRequest(app, 'POST', '/api/v1/assets', {
    name: 'shadow',
    mimeType: 'text/plain',
    sizeBytes: 1024,
    storagePath: 'file:///etc/shadow'
  }, { Authorization: `Bearer ${adminToken}` });
  assert.strictEqual(resUri.status, 400);

  // 3. Rejects dangerous executable MIME types
  const resExe = await makeHttpRequest(app, 'POST', '/api/v1/assets', {
    name: 'malware.exe',
    mimeType: 'application/x-msdownload',
    sizeBytes: 1024,
    storagePath: '/uploads/malware.exe'
  }, { Authorization: `Bearer ${adminToken}` });
  assert.strictEqual(resExe.status, 400);

  // 4. Rejects script MIME type
  const resJs = await makeHttpRequest(app, 'POST', '/api/v1/assets', {
    name: 'payload.js',
    mimeType: 'application/javascript',
    sizeBytes: 1024,
    storagePath: '/uploads/payload.js'
  }, { Authorization: `Bearer ${adminToken}` });
  assert.strictEqual(resJs.status, 400);
});
