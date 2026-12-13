import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Duplex } from 'node:stream';
import jwt from 'jsonwebtoken';
import { StdioMcpTransport } from '../src/infrastructure/mcp/stdio-mcp.transport.js';
import {
  isPrivateOrLoopbackIp,
  validateHostNotPrivateOrLoopback,
  ExternalApiClient
} from '../src/infrastructure/providers/external-api-mcp.adapter.js';
import {
  getAllowedInternalSchemas,
  InternalDatabaseMcpAdapter
} from '../src/infrastructure/providers/internal-database-mcp.adapter.js';
import { CryptoService } from '../src/shared/infrastructure/crypto.service.js';
import { createApp } from '../src/app.js';

test('AI Service (VULN-01): StdioMcpTransport rejects dangerous process flags and shell operators', async () => {
  // 1. Rejects -e flag
  const transportEval = new StdioMcpTransport({
    command: 'node',
    args: ['-e', 'process.exit(1)']
  });
  await assert.rejects(async () => {
    await transportEval.connect();
  }, /Dangerous argument flag '-e' is forbidden/);

  // 2. Rejects --eval flag
  const transportEvalLong = new StdioMcpTransport({
    command: 'node',
    args: ['--eval="console.log(1)"']
  });
  await assert.rejects(async () => {
    await transportEvalLong.connect();
  }, /Dangerous argument flag '--eval' is forbidden/);

  // 3. Rejects -c flag
  const transportPythonC = new StdioMcpTransport({
    command: 'python3',
    args: ['-c', 'import os; os.system("id")']
  });
  await assert.rejects(async () => {
    await transportPythonC.connect();
  }, /Dangerous argument flag '-c' is forbidden/);

  // 4. Rejects shell injection characters (e.g. pipe, semicolon)
  const transportShell = new StdioMcpTransport({
    command: 'node',
    args: ['script.js; cat /etc/passwd']
  });
  await assert.rejects(async () => {
    await transportShell.connect();
  }, /Argument contains forbidden shell operators/);
});

test('AI Service (VULN-02): SSRF Prevention blocks private, loopback, and link-local IP addresses', async () => {
  // 1. Loopback addresses
  assert.equal(isPrivateOrLoopbackIp('localhost'), true);
  assert.equal(isPrivateOrLoopbackIp('127.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackIp('127.10.20.30'), true);
  assert.equal(isPrivateOrLoopbackIp('::1'), true);

  // 2. Link-local (AWS/cloud metadata)
  assert.equal(isPrivateOrLoopbackIp('169.254.169.254'), true);
  assert.equal(isPrivateOrLoopbackIp('169.254.1.1'), true);

  // 3. RFC 1918 Private networks
  assert.equal(isPrivateOrLoopbackIp('10.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackIp('172.16.0.5'), true);
  assert.equal(isPrivateOrLoopbackIp('172.31.255.255'), true);
  assert.equal(isPrivateOrLoopbackIp('192.168.1.1'), true);

  // 4. Public IP must NOT be blocked
  assert.equal(isPrivateOrLoopbackIp('8.8.8.8'), false);
  assert.equal(isPrivateOrLoopbackIp('93.184.216.34'), false);

  // 5. Host validation function rejects loopback and link-local
  await assert.rejects(async () => {
    await validateHostNotPrivateOrLoopback('127.0.0.1');
  }, /Blocked request to private\/loopback host/);

  await assert.rejects(async () => {
    await validateHostNotPrivateOrLoopback('169.254.169.254');
  }, /Blocked request to private\/loopback host/);

  // 6. ExternalApiClient request throws for link-local
  const client = new ExternalApiClient();
  await assert.rejects(async () => {
    await client.request({ url: 'http://169.254.169.254/latest/meta-data/' });
  }, /Blocked request to private\/loopback host/);
});

test('AI Service (VULN-03): Internal database tools block iam schema, sensitive tables, and unauthorized roles', async () => {
  // 1. Default allowed schemas must NOT include 'iam'
  const allowed = getAllowedInternalSchemas();
  assert.equal(allowed.includes('iam'), false);
  assert.equal(allowed.includes('orders'), true);
  assert.equal(allowed.includes('transactions'), true);

  // 2. InternalDatabaseMcpAdapter rejects standard USER role
  const mockGateway: any = {
    listTables: async () => [],
    describeTable: async () => [],
    executeReadOnlyQuery: async () => ({ rows: [], rowCount: 0, fields: [], executedSql: '' })
  };
  const adapter = new InternalDatabaseMcpAdapter(mockGateway);

  const userContext: any = {
    tenantId: 'tenant-1',
    actorId: 'user-normal',
    actorRole: 'USER',
    provider: { category: 'DATABASE', transportType: 'INTERNAL', slug: 'internal-db' }
  };

  await assert.rejects(async () => {
    await adapter.callTool(userContext, 'list_tables', {});
  }, /Access denied: internal-database tools require SUPER_ADMIN or ADMIN role/);

  // 3. ADMIN / SUPER_ADMIN role is permitted
  const adminContext: any = {
    tenantId: 'tenant-1',
    actorId: 'admin-super',
    actorRole: 'ADMIN',
    provider: { category: 'DATABASE', transportType: 'INTERNAL', slug: 'internal-db' }
  };

  const res = await adapter.callTool(adminContext, 'list_tables', {});
  assert.equal(res.isError, false);
});

test('AI Service (VULN-08): HTTP endpoints /tools/call and /orchestrate enforce ADMIN role restriction', async () => {
  const ai = createApp({ useInMemoryStore: true });
  const jwtSecret = process.env.JWT_SECRET || 'dev-jwt-super-secret-key-for-iam-service-32-chars';
  const userToken = jwt.sign(
    { sub: 'user-normal', email: 'user@test.local', role: 'USER', tenantId: 'tenant-1' },
    jwtSecret
  );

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

  // 1. Unauthenticated /tools/call -> 401
  const unauthRes = await makeHttpRequest(ai.app, 'POST', '/api/v1/ai/tools/call', {
    qualifiedName: 'builtin-search.query_internal',
    arguments: { query: 'test' }
  });
  assert.equal(unauthRes.status, 401);

  // 2. USER role /tools/call -> 403 Forbidden
  const userRes = await makeHttpRequest(
    ai.app,
    'POST',
    '/api/v1/ai/tools/call',
    { qualifiedName: 'builtin-search.query_internal', arguments: { query: 'test' } },
    { Authorization: `Bearer ${userToken}` }
  );
  assert.equal(userRes.status, 403);

  // 3. USER role /orchestrate -> 403 Forbidden
  const userOrchRes = await makeHttpRequest(
    ai.app,
    'POST',
    '/api/v1/ai/orchestrate',
    { mode: 'sequential', steps: [] },
    { Authorization: `Bearer ${userToken}` }
  );
  assert.equal(userOrchRes.status, 403);
});

test('AI Service (VULN-17): CryptoService requires non-empty secret key and rejects missing secrets', () => {
  const origKey = process.env.MCP_ENCRYPTION_KEY;
  const origJwt = process.env.JWT_SECRET;
  const origOidc = process.env.OIDC_ENCRYPTION_KEY;

  try {
    delete process.env.MCP_ENCRYPTION_KEY;
    delete process.env.JWT_SECRET;
    delete process.env.OIDC_ENCRYPTION_KEY;

    // Must fail without fallback to insecure default
    assert.throws(() => {
      CryptoService.encrypt('sensitive-token');
    }, /Missing encryption key/);
  } finally {
    if (origKey !== undefined) process.env.MCP_ENCRYPTION_KEY = origKey;
    if (origJwt !== undefined) process.env.JWT_SECRET = origJwt;
    if (origOidc !== undefined) process.env.OIDC_ENCRYPTION_KEY = origOidc;
  }
});
