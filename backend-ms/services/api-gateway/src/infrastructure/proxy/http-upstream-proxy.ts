import http from 'node:http';
import https from 'node:https';
import type { ServiceKey, DispatchRequest, DispatchResponse } from '../../grpc/grpc-gateway.client.js';
import { GRPC_SERVICE_DEFINITIONS } from '../../grpc/grpc-gateway.client.js';
import { CircuitBreakerRegistry, CircuitBreakerStatusSnapshot } from './circuit-breaker.js';

export interface HttpServiceDefinition {
  key: ServiceKey;
  serviceName: string;
  envVar: string;
  defaultUrl: string;
}

export const HTTP_SERVICE_DEFINITIONS: Record<ServiceKey, HttpServiceDefinition> = {
  iam: { key: 'iam', serviceName: 'iam-service', envVar: 'IAM_SERVICE_URL', defaultUrl: 'http://localhost:4001' },
  assets: { key: 'assets', serviceName: 'asset-service', envVar: 'ASSET_SERVICE_URL', defaultUrl: 'http://localhost:4002' },
  config: { key: 'config', serviceName: 'config-service', envVar: 'CONFIG_SERVICE_URL', defaultUrl: 'http://localhost:4003' },
  notifications: { key: 'notifications', serviceName: 'notification-service', envVar: 'NOTIFICATION_SERVICE_URL', defaultUrl: 'http://localhost:4004' },
  scheduler: { key: 'scheduler', serviceName: 'scheduler-service', envVar: 'SCHEDULER_SERVICE_URL', defaultUrl: 'http://localhost:4005' },
  orders: { key: 'orders', serviceName: 'order-service', envVar: 'ORDER_SERVICE_URL', defaultUrl: 'http://localhost:4006' },
  transactions: { key: 'transactions', serviceName: 'transaction-service', envVar: 'TRANSACTION_SERVICE_URL', defaultUrl: 'http://localhost:4007' },
  search: { key: 'search', serviceName: 'search-service', envVar: 'SEARCH_SERVICE_URL', defaultUrl: 'http://localhost:4008' },
  inventory: { key: 'inventory', serviceName: 'inventory-service', envVar: 'INVENTORY_SERVICE_URL', defaultUrl: 'http://localhost:4009' },
  ai: { key: 'ai', serviceName: 'ai-service', envVar: 'AI_SERVICE_URL', defaultUrl: 'http://localhost:4010' },
  audit: { key: 'audit', serviceName: 'audit-service', envVar: 'AUDIT_SERVICE_URL', defaultUrl: 'http://localhost:4011' },
  organizations: { key: 'organizations', serviceName: 'organization-service', envVar: 'ORGANIZATION_SERVICE_URL', defaultUrl: 'http://localhost:4012' },
  rbac: { key: 'rbac', serviceName: 'rbac-service', envVar: 'RBAC_SERVICE_URL', defaultUrl: 'http://localhost:4013' }
};

export interface HttpHealthResult {
  status: 'UP' | 'DEGRADED' | 'DOWN';
  latencyMs: number;
  protocol: 'http2';
  target: string;
  service?: string;
  error?: string;
}

export class HttpUpstreamProxyManager {
  private readonly targets = new Map<ServiceKey, string>();
  private readonly circuitBreakers: CircuitBreakerRegistry<ServiceKey>;
  private readonly httpAgent: http.Agent;
  private readonly httpsAgent: https.Agent;

  constructor(targetOverrides?: Partial<Record<ServiceKey, string>>) {
    const keys = Object.keys(GRPC_SERVICE_DEFINITIONS) as ServiceKey[];
    this.circuitBreakers = new CircuitBreakerRegistry<ServiceKey>(keys);
    this.httpAgent = new http.Agent({
      keepAlive: true,
      keepAliveMsecs: 15_000,
      maxSockets: parseInt(process.env.HTTP_PROXY_MAX_SOCKETS || '128', 10),
      maxFreeSockets: parseInt(process.env.HTTP_PROXY_MAX_FREE_SOCKETS || '32', 10)
    });
    this.httpsAgent = new https.Agent({
      keepAlive: true,
      keepAliveMsecs: 15_000,
      maxSockets: parseInt(process.env.HTTP_PROXY_MAX_SOCKETS || '128', 10),
      maxFreeSockets: parseInt(process.env.HTTP_PROXY_MAX_FREE_SOCKETS || '32', 10)
    });

    for (const def of Object.values(HTTP_SERVICE_DEFINITIONS)) {
      const target = (targetOverrides?.[def.key] || process.env[def.envVar] || def.defaultUrl).replace(/\/+$/, '');
      this.targets.set(def.key, target);
    }
  }

  public getTarget(key: ServiceKey): string {
    return this.targets.get(key) || HTTP_SERVICE_DEFINITIONS[key].defaultUrl;
  }

  public getServiceMap(): Record<string, string> {
    const map: Record<string, string> = {};
    for (const [k, target] of this.targets.entries()) {
      map[k] = target;
    }
    return map;
  }

  public getCircuitBreakerStatus(key: ServiceKey): CircuitBreakerStatusSnapshot | undefined {
    return this.circuitBreakers.getStatus(key);
  }

  public async dispatch(
    key: ServiceKey,
    request: DispatchRequest,
    extraHeaders?: Record<string, string>,
    timeoutMs: number = parseInt(process.env.HTTP_UPSTREAM_TIMEOUT_MS || process.env.GRPC_REQUEST_TIMEOUT_MS || '15000', 10)
  ): Promise<DispatchResponse> {
    const baseUrl = this.targets.get(key);
    if (!baseUrl) {
      throw new Error(`HTTP upstream target for service '${key}' is not registered`);
    }

    const { isHalfOpenProbe } = this.circuitBreakers.beforeRequest(key);

    const parsedBase = new URL(baseUrl);
    const reqPath = request.path.startsWith('/') ? request.path : `/${request.path}`;
    const targetUrl = new URL(reqPath, parsedBase);
    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;

    const outgoingHeaders: Record<string, string> = {
      ...request.headers,
      ...extraHeaders
    };

    if (request.body && request.body.length > 0 && !outgoingHeaders['content-length']) {
      outgoingHeaders['content-length'] = String(request.body.length);
    }

    return new Promise<DispatchResponse>((resolve, reject) => {
      let settled = false;
      const upstreamReq = transport.request(
        targetUrl,
        {
          method: request.method,
          headers: outgoingHeaders,
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          timeout: timeoutMs
        },
        (upstreamRes) => {
          const chunks: Buffer[] = [];
          upstreamRes.on('data', (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          upstreamRes.on('end', () => {
            if (settled) return;
            settled = true;
            const statusCode = upstreamRes.statusCode || 200;
            const body = Buffer.concat(chunks);
            const normalizedHeaders: Record<string, string> = {};
            for (const [hdrKey, hdrVal] of Object.entries(upstreamRes.headers)) {
              if (hdrVal === undefined) continue;
              normalizedHeaders[hdrKey.toLowerCase()] = Array.isArray(hdrVal) ? hdrVal.join(', ') : String(hdrVal);
            }

            if (statusCode >= 500) {
              this.circuitBreakers.recordFailure(key, isHalfOpenProbe);
            } else {
              this.circuitBreakers.recordSuccess(key);
            }

            resolve({
              statusCode,
              headers: normalizedHeaders,
              body
            });
          });
        }
      );

      upstreamReq.on('timeout', () => {
        if (settled) return;
        settled = true;
        upstreamReq.destroy();
        this.circuitBreakers.recordFailure(key, isHalfOpenProbe);
        const timeoutErr: any = new Error(`Upstream HTTP request to '${key}' timed out after ${timeoutMs}ms`);
        timeoutErr.isTimeout = true;
        reject(timeoutErr);
      });

      upstreamReq.on('error', (err) => {
        if (settled) return;
        settled = true;
        this.circuitBreakers.recordFailure(key, isHalfOpenProbe);
        reject(err);
      });

      if (request.body && request.body.length > 0) {
        upstreamReq.write(request.body);
      }
      upstreamReq.end();
    });
  }

  public async healthCheck(key: ServiceKey, timeoutMs: number = 2000): Promise<HttpHealthResult> {
    const baseUrl = this.targets.get(key);
    const start = Date.now();
    if (!baseUrl) {
      return {
        status: 'DOWN',
        latencyMs: Date.now() - start,
        protocol: 'http2',
        target: '',
        error: `No HTTP target registered for '${key}'`
      };
    }

    const readyUrl = new URL('/ready', baseUrl);
    const isHttps = readyUrl.protocol === 'https:';
    const transport = isHttps ? https : http;

    return new Promise((resolve) => {
      let settled = false;
      const req = transport.request(
        readyUrl,
        {
          method: 'GET',
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          timeout: timeoutMs
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => {
            if (settled) return;
            settled = true;
            const latencyMs = Date.now() - start;
            if ((res.statusCode || 500) < 300) {
              resolve({
                status: 'UP',
                latencyMs,
                protocol: 'http2',
                target: baseUrl,
                service: HTTP_SERVICE_DEFINITIONS[key].serviceName
              });
            } else {
              resolve({
                status: 'DEGRADED',
                latencyMs,
                protocol: 'http2',
                target: baseUrl,
                service: HTTP_SERVICE_DEFINITIONS[key].serviceName,
                error: `HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString('utf8').slice(0, 200)}`
              });
            }
          });
        }
      );

      req.on('timeout', () => {
        if (settled) return;
        settled = true;
        req.destroy();
        resolve({
          status: 'DOWN',
          latencyMs: Date.now() - start,
          protocol: 'http2',
          target: baseUrl,
          error: `Health check timed out after ${timeoutMs}ms`
        });
      });

      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        resolve({
          status: 'DOWN',
          latencyMs: Date.now() - start,
          protocol: 'http2',
          target: baseUrl,
          error: err.message
        });
      });

      req.end();
    });
  }

  public closeAll(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }
}
