/**
 * scripts/stress-test.ts
 * Concurrent Stress Test Runner for Enterprise Microservices API Gateway.
 *
 * Defaults to the in-process API Gateway harness (tests/e2e/harness/in-process-gateway.ts)
 * and targets health & discovery endpoints (/api/v1/health, /api/v1) with standard
 * browser/CORS and content negotiation headers.
 *
 * Usage:
 *   npm run stress:gateway
 *   npm run stress:gateway -- --requests=500 --concurrency=50
 *   npm run stress:gateway -- --mode=live --url=http://127.0.0.1:4000
 */

import { E2EClient, HttpResponse } from '../tests/e2e/harness/client.js';
import { getInProcessGatewayApp } from '../tests/e2e/harness/in-process-gateway.js';

type TransportMode = 'in-process' | 'live';
type EndpointProfile = 'all' | 'health' | 'discovery';

interface StressConfig {
  mode: TransportMode;
  baseUrl: string;
  totalRequests: number;
  concurrency: number;
  origin: string;
  referer: string;
  userAgent: string;
  endpointProfile: EndpointProfile;
  timeoutMs: number;
}

interface LatencyStats {
  avgMs: number;
  minMs: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

interface RateLimitSample {
  limit: string | null;
  remaining: string | null;
  reset: string | null;
  retryAfter: string | null;
}

interface EndpointMetrics {
  path: string;
  total: number;
  success: number;
  rateLimited: number;
  clientError: number;
  serverError: number;
  networkError: number;
}

interface StressSummary {
  config: StressConfig;
  endpoints: string[];
  totalTimeSec: number;
  rps: number;
  successCount: number;
  rateLimitedCount: number;
  clientErrorCount: number;
  serverErrorCount: number;
  networkErrorCount: number;
  corsHeaderVerifiedCount: number;
  statusCodes: Record<number, number>;
  errorDetails: Record<string, number>;
  sampleRateLimitHeaders: RateLimitSample[];
  perEndpoint: Record<string, EndpointMetrics>;
  latency: LatencyStats;
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ENDPOINT_GROUPS: Record<EndpointProfile, string[]> = {
  all: ['/api/v1/health', '/api/v1'],
  health: ['/api/v1/health'],
  discovery: ['/api/v1']
};

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseArgs(argv: string[]): StressConfig {
  const argMap = new Map<string, string>();
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    if (eqIdx === -1) {
      argMap.set(arg.slice(2), 'true');
    } else {
      argMap.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
    }
  }

  const rawMode = (argMap.get('mode') || process.env.TEST_MODE || 'in-process').toLowerCase();
  const mode: TransportMode = rawMode === 'live' ? 'live' : 'in-process';

  const rawProfile = (argMap.get('endpoints') || process.env.STRESS_ENDPOINTS || 'all').toLowerCase();
  const endpointProfile: EndpointProfile =
    rawProfile === 'health' || rawProfile === 'discovery' ? rawProfile : 'all';

  const origin = argMap.get('origin') || process.env.STRESS_ORIGIN || 'http://localhost:3000';

  return {
    mode,
    baseUrl: argMap.get('url') || process.env.GATEWAY_URL || 'http://127.0.0.1:4000',
    totalRequests: parsePositiveInt(argMap.get('requests') || process.env.STRESS_REQUESTS, 500),
    concurrency: parsePositiveInt(argMap.get('concurrency') || process.env.STRESS_CONCURRENCY, 50),
    origin,
    referer: argMap.get('referer') || process.env.STRESS_REFERER || `${origin.replace(/\/$/, '')}/`,
    userAgent: argMap.get('user-agent') || process.env.STRESS_USER_AGENT || DEFAULT_USER_AGENT,
    endpointProfile,
    timeoutMs: parsePositiveInt(argMap.get('timeout-ms') || process.env.STRESS_TIMEOUT_MS, 10000)
  };
}

/**
 * Builds standard browser/CORS and content negotiation headers so requests
 * satisfy gateway CORS and content-type expectations without spoofing trust headers.
 */
function buildSourceContentHeaders(config: StressConfig): Record<string, string> {
  return {
    Origin: config.origin,
    Referer: config.referer,
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'User-Agent': config.userAgent,
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  };
}

function computeLatencyStats(latencies: number[]): LatencyStats {
  if (latencies.length === 0) {
    return { avgMs: 0, minMs: 0, p50Ms: 0, p90Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...latencies].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, val) => acc + val, 0);
  const percentile = (p: number): number =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;

  return {
    avgMs: sum / sorted.length,
    minMs: sorted[0] ?? 0,
    p50Ms: percentile(0.5),
    p90Ms: percentile(0.9),
    p95Ms: percentile(0.95),
    p99Ms: percentile(0.99),
    maxMs: sorted[sorted.length - 1] ?? 0
  };
}

function createEndpointTracker(paths: string[]): Record<string, EndpointMetrics> {
  const tracker: Record<string, EndpointMetrics> = {};
  for (const path of paths) {
    tracker[path] = {
      path,
      total: 0,
      success: 0,
      rateLimited: 0,
      clientError: 0,
      serverError: 0,
      networkError: 0
    };
  }
  return tracker;
}

async function executeStressTest(config: StressConfig): Promise<StressSummary> {
  const endpoints = ENDPOINT_GROUPS[config.endpointProfile];
  const headers = buildSourceContentHeaders(config);

  const client = new E2EClient(
    config.mode === 'in-process'
      ? {
          app: getInProcessGatewayApp(),
          defaultHeaders: headers,
          timeoutMs: config.timeoutMs,
          retries: 0
        }
      : {
          baseUrl: config.baseUrl,
          defaultHeaders: headers,
          timeoutMs: config.timeoutMs,
          retries: 1
        }
  );

  // Override process.env.TEST_MODE locally for E2EClient.ensureTransport when mode=live
  if (config.mode === 'live') {
    process.env.TEST_MODE = 'live';
  }

  const latencies: number[] = [];
  const statusCodes: Record<number, number> = {};
  const errorDetails: Record<string, number> = {};
  const sampleRateLimitHeaders: RateLimitSample[] = [];
  const perEndpoint = createEndpointTracker(endpoints);

  let nextIndex = 0;
  let successCount = 0;
  let rateLimitedCount = 0;
  let clientErrorCount = 0;
  let serverErrorCount = 0;
  let networkErrorCount = 0;
  let corsHeaderVerifiedCount = 0;

  const workerCount = Math.min(config.concurrency, config.totalRequests);
  const startTime = Date.now();

  async function worker(): Promise<void> {
    while (nextIndex < config.totalRequests) {
      const idx = nextIndex++;
      if (idx >= config.totalRequests) break;

      const targetPath = endpoints[idx % endpoints.length] ?? '/api/v1/health';
      const epStats = perEndpoint[targetPath]!;
      epStats.total++;

      const reqStart = Date.now();
      let res: HttpResponse<unknown>;
      try {
        res = await client.get<unknown>(targetPath, { headers });
      } catch (err: unknown) {
        const elapsed = Date.now() - reqStart;
        latencies.push(elapsed);
        const msg = err instanceof Error ? err.message : String(err);
        errorDetails[msg] = (errorDetails[msg] || 0) + 1;
        networkErrorCount++;
        epStats.networkError++;
        continue;
      }

      latencies.push(res.durationMs);
      statusCodes[res.status] = (statusCodes[res.status] || 0) + 1;

      if (res.headers['access-control-allow-origin']) {
        corsHeaderVerifiedCount++;
      }

      if (res.ok) {
        successCount++;
        epStats.success++;
      } else if (res.status === 429) {
        rateLimitedCount++;
        epStats.rateLimited++;
        if (sampleRateLimitHeaders.length < 3) {
          sampleRateLimitHeaders.push({
            limit: res.headers['x-ratelimit-limit'] ?? null,
            remaining: res.headers['x-ratelimit-remaining'] ?? null,
            reset: res.headers['x-ratelimit-reset'] ?? null,
            retryAfter: res.headers['retry-after'] ?? null
          });
        }
      } else if (res.status >= 500 && res.status < 600) {
        serverErrorCount++;
        epStats.serverError++;
      } else if (res.status >= 400 && res.status < 500) {
        clientErrorCount++;
        epStats.clientError++;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const totalTimeSec = Math.max((Date.now() - startTime) / 1000, 0.001);

  return {
    config,
    endpoints,
    totalTimeSec,
    rps: config.totalRequests / totalTimeSec,
    successCount,
    rateLimitedCount,
    clientErrorCount,
    serverErrorCount,
    networkErrorCount,
    corsHeaderVerifiedCount,
    statusCodes,
    errorDetails,
    sampleRateLimitHeaders,
    perEndpoint,
    latency: computeLatencyStats(latencies)
  };
}

function pct(count: number, total: number): string {
  return `${((count / Math.max(total, 1)) * 100).toFixed(1)}%`;
}

function printReport(summary: StressSummary): void {
  const { config, latency } = summary;
  const total = config.totalRequests;

  console.log('\n======================================================');
  console.log('Backend-MS API Gateway Stress Test Report');
  console.log('======================================================');
  console.log(`Mode:                   ${config.mode}`);
  if (config.mode === 'live') {
    console.log(`Target Base URL:        ${config.baseUrl}`);
  }
  console.log(`Endpoints:              ${summary.endpoints.join(', ')}`);
  console.log(`Origin / Referer:       ${config.origin} | ${config.referer}`);
  console.log(`Total Requests:         ${total}`);
  console.log(`Concurrency Workers:    ${Math.min(config.concurrency, total)}`);
  console.log(`Total Time Taken:       ${summary.totalTimeSec.toFixed(3)} s`);
  console.log(`Throughput:             ${summary.rps.toFixed(2)} RPS`);
  console.log('------------------------------------------------------');
  console.log(`2xx Successful:         ${summary.successCount} (${pct(summary.successCount, total)})`);
  console.log(`CORS Header Verified:   ${summary.corsHeaderVerifiedCount} (${pct(summary.corsHeaderVerifiedCount, total)})`);
  console.log(`429 Rate-Limited:       ${summary.rateLimitedCount} (${pct(summary.rateLimitedCount, total)})`);
  console.log(`4xx Client Errors:      ${summary.clientErrorCount} (${pct(summary.clientErrorCount, total)})`);
  console.log(`5xx Server Errors:      ${summary.serverErrorCount} (${pct(summary.serverErrorCount, total)})`);
  console.log(`Network / Exceptions:   ${summary.networkErrorCount} (${pct(summary.networkErrorCount, total)})`);
  console.log('------------------------------------------------------');
  console.log('Per-Endpoint Breakdown:');
  for (const ep of Object.values(summary.perEndpoint)) {
    console.log(
      `  ${ep.path.padEnd(18)} total=${ep.total} ok=${ep.success} 429=${ep.rateLimited} 4xx=${ep.clientError} 5xx=${ep.serverError} err=${ep.networkError}`
    );
  }
  console.log('------------------------------------------------------');
  console.log('Latency Distribution (ms):');
  console.log(
    `  avg=${latency.avgMs.toFixed(2)} | min=${latency.minMs} | p50=${latency.p50Ms} | p90=${latency.p90Ms} | p95=${latency.p95Ms} | p99=${latency.p99Ms} | max=${latency.maxMs}`
  );
  console.log('------------------------------------------------------');
  console.log(`Status Codes:           ${JSON.stringify(summary.statusCodes)}`);
  if (summary.sampleRateLimitHeaders.length > 0) {
    console.log(`Sample 429 Headers:     ${JSON.stringify(summary.sampleRateLimitHeaders[0])}`);
  }
  if (Object.keys(summary.errorDetails).length > 0) {
    console.log(`Error Details:          ${JSON.stringify(summary.errorDetails)}`);
  }
  console.log('======================================================\n');
}

async function main(): Promise<void> {
  const config = parseArgs(process.argv.slice(2));
  const summary = await executeStressTest(config);
  printReport(summary);

  if (summary.serverErrorCount > 0 || summary.networkErrorCount > 0 || summary.clientErrorCount > 0) {
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error('Stress test failed:', err);
  process.exit(1);
});
