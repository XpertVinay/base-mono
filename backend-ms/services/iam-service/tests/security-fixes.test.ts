import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { InMemoryUserRepository } from '../src/infrastructure/persistence/in-memory-user.repository.js';
import { User } from '../src/domain/entities/user.entity.js';
import { Tenant } from '../src/domain/entities/tenant.entity.js';
import { ITenantRepository } from '../src/domain/repositories/tenant-repository.interface.js';
import { JwtTokenService } from '../src/infrastructure/security/jwt-token.service.js';
import { validateSafeUrl, isPrivateOrBlockedHost } from '../src/infrastructure/oidc/generic-oidc.adapter.js';
import { decodeJwtParts } from '../src/infrastructure/oidc/oidc-crypto.util.js';
import { RefreshTokenUseCase } from '../src/application/commands/refresh-token.use-case.js';
import { PasswordVO } from '../src/domain/value-objects/password.vo.js';
import { Duplex } from 'node:stream';

class MockTenantRepo implements ITenantRepository {
  public tenants = new Map<string, Tenant>();
  constructor() {
    this.tenants.set('default', Tenant.create({ slug: 'default', name: 'Default Tenant' }, 'default'));
    this.tenants.set('tenant-victim', Tenant.create({ slug: 'victim', name: 'Victim Tenant' }, 'tenant-victim'));
  }
  async findById(id: string) { return this.tenants.get(id) || null; }
  async findBySlug(slug: string) {
    return Array.from(this.tenants.values()).find((t) => t.slug === slug.toLowerCase()) || null;
  }
  async findByIdOrSlug(idOrSlug: string) {
    return (await this.findById(idOrSlug)) || (await this.findBySlug(idOrSlug));
  }
  async listAll() { return Array.from(this.tenants.values()); }
  async save(tenant: Tenant) { this.tenants.set(tenant.id, tenant); }
  async update(tenant: Tenant) { this.tenants.set(tenant.id, tenant); }
  async delete(id: string) { return this.tenants.delete(id); }
}

async function invokeApp(
  app: any,
  method: string,
  urlPath: string,
  options: { headers?: Record<string, string>; body?: any } = {}
): Promise<{ status: number; headers: Record<string, any>; json: any }> {
  return new Promise((resolve, reject) => {
    const socket = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } }) as any;
    socket.remoteAddress = '127.0.0.1';
    socket.encrypted = false;

    const req: any = new http.IncomingMessage(socket);
    req.method = method;
    req.url = urlPath;

    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.headers || {})) {
      normalizedHeaders[k.toLowerCase()] = v;
    }

    let bodyStr: string | undefined;
    if (options.body !== undefined) {
      bodyStr = JSON.stringify(options.body);
      normalizedHeaders['content-type'] = normalizedHeaders['content-type'] || 'application/json';
      normalizedHeaders['content-length'] = String(Buffer.byteLength(bodyStr));
    }
    req.headers = normalizedHeaders;

    const res: any = new http.ServerResponse(req);
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = ((chunk: any, ...args: any[]) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return origWrite(chunk, ...args);
    }) as any;

    res.end = ((chunk?: any, ...args: any[]) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const headerSep = raw.indexOf('\r\n\r\n');
      const bodyPart = headerSep >= 0 && raw.startsWith('HTTP/') ? raw.slice(headerSep + 4) : raw;
      let parsedJson: any = null;
      try { parsedJson = JSON.parse(bodyPart); } catch {}
      resolve({ status: res.statusCode, headers: res.getHeaders(), json: parsedJson });
      return origEnd(chunk, ...args);
    }) as any;

    res.on('error', reject);
    app(req, res);

    if (bodyStr !== undefined) {
      req.push(Buffer.from(bodyStr));
    }
    req.push(null);
  });
}

import http from 'node:http';

test('Security Remediations (Cluster A - IAM Service)', async (t) => {
  const userRepo = new InMemoryUserRepository();
  const tenantRepo = new MockTenantRepo();
  const { app } = createApp({ userRepo, tenantRepo });

  await t.test('V2: Public registration strictly forces USER role even if ADMIN requested', async () => {
    const res = await invokeApp(app, 'POST', '/api/v1/iam/register', {
      headers: { 'x-tenant-id': 'default' },
      body: {
        email: 'hacker-candidate@test.com',
        password: 'Password123!',
        name: 'Hacker',
        role: 'ADMIN' // Malicious attempt to escalate privileges
      }
    });

    assert.equal(res.status, 201);
    const registeredUser = await userRepo.findByEmail('hacker-candidate@test.com', 'default');
    assert.ok(registeredUser, 'User must exist');
    assert.equal(registeredUser.role, 'USER', 'Role must strictly be USER, never ADMIN');
  });

  await t.test('V4: Tenant admin cannot delete other tenants via backoffice (requires platform admin)', async () => {
    // Seed tenant admin for tenant-other
    const pwdHash = await PasswordVO.create('Password123!');
    const tenantAdmin = User.create({
      tenantId: 'tenant-other',
      email: 'tenantadmin@other.com',
      passwordHash: pwdHash,
      name: 'Tenant Admin',
      role: 'ADMIN',
      authMethod: 'LOCAL'
    }, 'usr-tenant-admin');
    await userRepo.save(tenantAdmin);

    // Sign token for tenant admin (scoped to tenant-other, NOT default)
    const privKey = process.env.JWT_PRIVATE_KEY!;
    const tenantAdminToken = jwt.sign(
      { sub: tenantAdmin.id, email: tenantAdmin.email, role: 'ADMIN', tenantId: 'tenant-other' },
      privKey,
      { algorithm: 'RS256', expiresIn: '1h' }
    );

    // Attempt to delete 'tenant-victim'
    const res = await invokeApp(app, 'DELETE', '/api/v1/iam/backoffice/tenants/tenant-victim', {
      headers: { authorization: `Bearer ${tenantAdminToken}` }
    });

    assert.equal(res.status, 403, 'Tenant admin from other tenant must be rejected with 403 FORBIDDEN');
    assert.equal(res.json?.errors?.[0]?.code, 'FORBIDDEN');
    assert.ok(await tenantRepo.findById('tenant-victim'), 'Victim tenant must NOT be deleted');
  });

  await t.test('V7: Enforce RS256 algorithm pinning and reject HS256 fallback', () => {
    const tokenService = new JwtTokenService();
    const forgedToken = jwt.sign(
      { sub: 'user-1', tenantId: 'default', type: 'refresh' },
      'dev-jwt-super-secret-key-for-iam-service-32-chars',
      { algorithm: 'HS256', expiresIn: '1h' }
    );

    assert.throws(() => {
      tokenService.verifyRefreshToken(forgedToken);
    }, /algorithm mismatch/i);
  });

  await t.test('V8: SSRF URL validation blocks internal and loopback IP addresses', () => {
    assert.equal(isPrivateOrBlockedHost('localhost'), true);
    assert.equal(isPrivateOrBlockedHost('127.0.0.1'), true);
    assert.equal(isPrivateOrBlockedHost('169.254.169.254'), true);
    assert.equal(isPrivateOrBlockedHost('10.0.1.20'), true);
    assert.equal(isPrivateOrBlockedHost('172.16.5.1'), true);
    assert.equal(isPrivateOrBlockedHost('192.168.1.100'), true);
    assert.equal(isPrivateOrBlockedHost('::1'), true);

    // Public domains must be allowed
    assert.equal(isPrivateOrBlockedHost('accounts.google.com'), false);
    assert.equal(isPrivateOrBlockedHost('login.microsoftonline.com'), false);

    assert.throws(() => {
      validateSafeUrl('http://169.254.169.254/latest/meta-data/');
    }, /SSRF security violation/);

    assert.throws(() => {
      validateSafeUrl('http://127.0.0.1:5432/');
    }, /SSRF security violation/);
  });

  await t.test('V9: RefreshTokenUseCase rejects tokens missing session ID (sid)', async () => {
    const tokenService = new JwtTokenService();
    const useCase = new RefreshTokenUseCase(userRepo, tenantRepo, tokenService);

    const pwdHash = await PasswordVO.create('Password123!');
    const validUser = User.create({
      tenantId: 'default',
      email: 'validuser@default.com',
      passwordHash: pwdHash,
      name: 'Valid User',
      role: 'USER',
      authMethod: 'LOCAL'
    }, 'usr-1');
    await userRepo.save(validUser);

    // Create a refresh token without sid
    const privKey = process.env.JWT_PRIVATE_KEY!;
    const tokenWithoutSid = jwt.sign(
      { sub: 'usr-1', tenantId: 'default', type: 'refresh', jti: 'jti-123' },
      privKey,
      { algorithm: 'RS256', expiresIn: '1h' }
    );

    const result = await useCase.execute({ refreshToken: tokenWithoutSid });
    assert.equal(result.isFailure, true);
    assert.match(result.getError(), /sid required/i);
  });

  await t.test('V17: decodeJwtParts handles malformed JSON segments safely', () => {
    const badHeaderToken = 'not_valid_json.eyJhIjoxfQ.sig';
    assert.throws(() => {
      decodeJwtParts(badHeaderToken);
    }, /Malformed JWT/);
  });
});
