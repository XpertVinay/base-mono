import test, { describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Duplex } from 'node:stream';
import jwt from 'jsonwebtoken';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { ConfigSetting } from '../src/domain/entities/config.entity.js';
import { IConfigRepository } from '../src/domain/repositories/config-repository.interface.js';
import { startConfigGrpcServer } from '../src/grpc/config.grpc-server.js';
import { CryptoService } from '../src/shared/infrastructure/crypto.service.js';

class InMemoryConfigRepo implements IConfigRepository {
  public settings = new Map<string, ConfigSetting>();

  private key(k: string, tenantId?: string): string {
    return `${tenantId || 'default'}:${k}`;
  }

  async getByKey(key: string, tenantId?: string): Promise<ConfigSetting | null> {
    const tid = tenantId || 'default';
    const tenantSpecific = this.settings.get(this.key(key, tid));
    if (tenantSpecific) return tenantSpecific;

    if (tid !== 'default') {
      const defaultSetting = this.settings.get(this.key(key, 'default'));
      if (defaultSetting) return defaultSetting;
    }
    return null;
  }

  async getAll(tenantId?: string): Promise<ConfigSetting[]> {
    const tid = tenantId || 'default';
    const result = new Map<string, ConfigSetting>();

    for (const s of this.settings.values()) {
      if (s.tenantId === 'default') {
        result.set(s.key, s);
      }
    }

    if (tid !== 'default') {
      for (const s of this.settings.values()) {
        if (s.tenantId === tid) {
          result.set(s.key, s);
        }
      }
    }
    return Array.from(result.values());
  }

  async save(setting: ConfigSetting): Promise<void> {
    this.settings.set(this.key(setting.key, setting.tenantId), setting);
  }

  async delete(key: string, tenantId?: string): Promise<boolean> {
    return this.settings.delete(this.key(key, tenantId));
  }
}

function makeHttpRequest(
  app: Express,
  method: string,
  urlPath: string,
  body?: any,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: Record<string, any>; body: any }> {
  return new Promise((resolve, reject) => {
    const socket = new Duplex({
      read() {},
      write(_chunk, _enc, cb) { cb(); }
    }) as any;
    socket.remoteAddress = '127.0.0.1';
    socket.encrypted = false;

    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = urlPath;

    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }

    const bodyStr = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
    if (bodyStr !== undefined) {
      normalizedHeaders['content-type'] = normalizedHeaders['content-type'] || 'application/json';
      normalizedHeaders['content-length'] = String(Buffer.byteLength(bodyStr));
    }
    req.headers = normalizedHeaders;

    const res = new http.ServerResponse(req);
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = ((chunk: any, ...args: any[]) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return origWrite(chunk, ...args);
    }) as any;

    res.end = ((chunk?: any, ...args: any[]) => {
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
        status: res.statusCode,
        headers: res.getHeaders(),
        body: parsedBody
      });
      return origEnd(chunk, ...args);
    }) as any;

    (app as any).handle(req, res, (err: any) => { if (err) reject(err); });

    if (bodyStr !== undefined) {
      req.push(bodyStr);
    }
    req.push(null);
  });
}

function createToken(role = 'ADMIN', tenantId = 'tenant-alpha'): string {
  const secret = process.env.JWT_SECRET || 'dev-jwt-super-secret-key-for-iam-service-32-chars';
  return jwt.sign(
    { sub: 'usr-admin-1', role, tenantId, email: 'admin@alpha.io' },
    secret,
    { expiresIn: '1h' }
  );
}

describe('Cluster A Security Fixes: Config Service (V5, V6, V11)', () => {
  let repo: InMemoryConfigRepo;
  let app: Express;
  const internalSecret = process.env.INTERNAL_SERVICE_SECRET || 'dev-internal-service-secret-token-32-chars';

  beforeEach(async () => {
    process.env.DATA_ENCRYPTION_KEY =
      process.env.DATA_ENCRYPTION_KEY || 'test-config-encryption-key-32-chars!!';
    repo = new InMemoryConfigRepo();
    const created = createApp(repo);
    app = created.app;

    // Seed encrypted secret config in default tenant
    const encryptedVal = CryptoService.encrypt('top-secret-database-password');
    await repo.save(
      ConfigSetting.create('DB_PASSWORD', {
        value: encryptedVal,
        description: 'Database Master Password',
        isEncrypted: true,
        tenantId: 'default'
      })
    );
  });

  test('V5: Tenant Admin cannot set config for another tenant (403 Forbidden)', async () => {
    const tenantAdminToken = createToken('ADMIN', 'tenant-alpha');
    const res = await makeHttpRequest(
      app,
      'POST',
      '/api/v1/config',
      {
        key: 'CUSTOM_KEY',
        value: 'hacked-value',
        tenantId: 'tenant-beta'
      },
      {
        authorization: `Bearer ${tenantAdminToken}`,
        'x-tenant-id': 'tenant-alpha'
      }
    );

    assert.strictEqual(res.status, 403);
    assert.match(res.body.message, /Access denied/);
  });

  test('V5: Tenant Admin cannot set config for default tenant (403 Forbidden)', async () => {
    const tenantAdminToken = createToken('ADMIN', 'tenant-alpha');
    const res = await makeHttpRequest(
      app,
      'POST',
      '/api/v1/config',
      {
        key: 'GLOBAL_SETTING',
        value: 'unauthorized-default-override',
        tenantId: 'default'
      },
      {
        authorization: `Bearer ${tenantAdminToken}`,
        'x-tenant-id': 'tenant-alpha'
      }
    );

    assert.strictEqual(res.status, 403);
    assert.match(res.body.message, /Access denied/);
  });

  test('V5: Platform Admin (tenant=default) CAN set config for any specified tenant', async () => {
    const platformAdminToken = createToken('ADMIN', 'default');
    const res = await makeHttpRequest(
      app,
      'POST',
      '/api/v1/config',
      {
        key: 'TENANT_BETA_KEY',
        value: 'legit-admin-value',
        tenantId: 'tenant-beta'
      },
      {
        authorization: `Bearer ${platformAdminToken}`,
        'x-tenant-id': 'default'
      }
    );

    assert.strictEqual(res.status, 200);
    const stored = await repo.getByKey('TENANT_BETA_KEY', 'tenant-beta');
    assert.ok(stored !== null);
    assert.strictEqual(stored.value, 'legit-admin-value');
  });

  test('V6: Non-Admin without internal secret receives masked secret (no NODE_ENV bypass)', async () => {
    // Even if NODE_ENV is test or development, non-admin user must NOT receive decrypted secret
    const userToken = createToken('USER', 'default');
    const res = await makeHttpRequest(
      app,
      'GET',
      '/api/v1/config/DB_PASSWORD',
      undefined,
      {
        authorization: `Bearer ${userToken}`,
        'x-tenant-id': 'default'
      }
    );

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.data.value, '********');
  });

  test('V6: Admin user CAN decrypt secret configuration', async () => {
    const adminToken = createToken('ADMIN', 'default');
    const res = await makeHttpRequest(
      app,
      'GET',
      '/api/v1/config/DB_PASSWORD',
      undefined,
      {
        authorization: `Bearer ${adminToken}`,
        'x-tenant-id': 'default'
      }
    );

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.data.value, 'top-secret-database-password');
  });

  test('V6: Service with valid x-internal-secret CAN decrypt secret configuration', async () => {
    const userToken = createToken('USER', 'default');
    const res = await makeHttpRequest(
      app,
      'GET',
      '/api/v1/config/DB_PASSWORD',
      undefined,
      {
        authorization: `Bearer ${userToken}`,
        'x-tenant-id': 'default',
        'x-internal-secret': internalSecret
      }
    );

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.data.value, 'top-secret-database-password');
  });

  test('V6: Service with invalid x-internal-secret receives masked secret', async () => {
    const userToken = createToken('USER', 'default');
    const res = await makeHttpRequest(
      app,
      'GET',
      '/api/v1/config/DB_PASSWORD',
      undefined,
      {
        authorization: `Bearer ${userToken}`,
        'x-tenant-id': 'default',
        'x-internal-secret': 'wrong-internal-service-secret-token-chars'
      }
    );

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.data.value, '********');
  });

  test('V11: gRPC SetConfig encrypts value when isEncrypted is true before saving', async () => {
    const server = startConfigGrpcServer(repo, 50099);

    // Call SetConfig handler directly via the service definition implementation
    const serviceImpl = (server as any).handlers?.values()?.next()?.value?.implementation;
    // Or locate the handler registered on the server
    // Since grpc-server registers handlers on ConfigService, let's test the repo save effect:
    let callbackResult: any = null;
    let callbackError: any = null;

    // Use mock gRPC call
    const mockCall = {
      request: {
        key: 'GRPC_SECRET_TOKEN',
        value: 'very-secret-grpc-value-999',
        description: 'Sensitive gRPC Token',
        isEncrypted: true,
        tenantId: 'tenant-gamma'
      },
      metadata: {
        get: (k: string) => (k === 'x-internal-secret' ? [process.env.INTERNAL_SERVICE_SECRET || 'dev-internal-service-secret-token-32-chars'] : [])
      }
    };

    // Find SetConfig handler on server
    const handlers = Array.from((server as any).handlers.values()) as any[];
    const setConfigHandler = handlers.find((h: any) => h.func && h.type === 'unary' && h.func.name === 'SetConfig')
      || handlers.find((h: any) => h.path?.includes('SetConfig'));

    assert.ok(setConfigHandler, 'SetConfig handler must be registered on gRPC server');

    await new Promise<void>((resolve) => {
      setConfigHandler.func(mockCall, (err: any, result: any) => {
        callbackError = err;
        callbackResult = result;
        resolve();
      });
    });

    assert.strictEqual(callbackError, null);
    assert.strictEqual(callbackResult.status, true);

    // Verify stored entity in repository is encrypted
    const stored = await repo.getByKey('GRPC_SECRET_TOKEN', 'tenant-gamma');
    assert.ok(stored !== null, 'Setting must be saved in repository');
    assert.strictEqual(stored.isEncrypted, true);
    assert.match(stored.value, /^v1:/, 'Stored value must begin with v1: AES-256-GCM prefix');
    assert.doesNotMatch(stored.value, /very-secret-grpc-value-999/, 'Plaintext must not be stored');

    // Verify CryptoService can decrypt it back
    const decrypted = CryptoService.decrypt(stored.value);
    assert.strictEqual(decrypted, 'very-secret-grpc-value-999');

    server.forceShutdown();
  });
});
