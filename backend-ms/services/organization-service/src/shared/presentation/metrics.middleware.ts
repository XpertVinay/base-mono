import { Request, Response, NextFunction, RequestHandler } from 'express';

const DEFAULT_HTTP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const DEFAULT_MAX_SERIES = 500;

interface HttpRequestCounterEntry {
  method: string;
  route: string;
  statusCode: string;
  count: number;
}

interface HttpDurationEntry {
  method: string;
  route: string;
  buckets: number[];
  sum: number;
  count: number;
}

interface CustomLabeledEntry {
  labels: Record<string, string>;
  value: number;
}

interface CustomHistogramEntry {
  labels: Record<string, string>;
  bucketCounts: number[];
  sum: number;
  count: number;
}

export interface MetricsCollectorOptions {
  maxSeries?: number;
  buckets?: number[];
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return '';
  const formatted = entries
    .map(([k, v]) => `${k}="${escapeLabelValue(String(v))}"`)
    .join(',');
  return `{${formatted}}`;
}

function buildLabelKey(labels: Record<string, string>): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k]}`)
    .join('|');
}

function normalizePathSegments(rawUrl: string): string {
  const pathOnly = (rawUrl.split('?')[0] || '/').replace(/\/+/g, '/');
  if (pathOnly === '/') return '/';

  const normalized = pathOnly
    .split('/')
    .map((segment) => {
      if (!segment) return '';
      // UUID v1-v5
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) {
        return ':id';
      }
      // Numeric IDs
      if (/^\d+$/.test(segment)) {
        return ':id';
      }
      // Long hex hashes / object IDs
      if (/^[0-9a-f]{16,}$/i.test(segment)) {
        return ':id';
      }
      // Prefixed entity IDs (e.g., ord_9182371, usr-1234, alt-001) containing digits
      if (/^[a-z]{2,8}[_-][a-z0-9_-]{2,}$/i.test(segment) && /\d/.test(segment)) {
        return ':id';
      }
      return segment;
    })
    .join('/');

  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized || '/';
}

/**
 * Resolves a bounded, low-cardinality route label for Express requests.
 */
export function normalizeMetricRoute(req: Request): string {
  const baseUrl = typeof req.baseUrl === 'string' ? req.baseUrl : '';
  const routePath = (req as any).route?.path;
  if (typeof routePath === 'string') {
    const combined = `${baseUrl}${routePath}`.replace(/\/+/g, '/');
    return combined.length > 1 && combined.endsWith('/') ? combined.slice(0, -1) : combined || '/';
  }

  const rawUrl = req.originalUrl || req.url || req.path || '/';
  return normalizePathSegments(rawUrl);
}

/**
 * Lightweight, zero-dependency Prometheus OpenMetrics collector and Express middleware.
 * Tracks HTTP golden signals (requests, duration histogram, in-flight) and Node.js runtime metrics.
 */
export class PrometheusMetricsRegistry {
  private readonly serviceName: string;
  private readonly maxSeries: number;
  private readonly buckets: number[];
  private readonly extraCollectors: Array<() => string> = [];

  private httpRequestsInFlight = 0;
  private readonly httpRequestCounts = new Map<string, HttpRequestCounterEntry>();
  private readonly httpDurations = new Map<string, HttpDurationEntry>();
  private readonly customCounters = new Map<
    string,
    { help: string; values: Map<string, CustomLabeledEntry> }
  >();
  private readonly customGauges = new Map<
    string,
    { help: string; values: Map<string, CustomLabeledEntry> }
  >();
  private readonly customHistograms = new Map<
    string,
    { help: string; buckets: number[]; values: Map<string, CustomHistogramEntry> }
  >();

  constructor(serviceName: string, options: MetricsCollectorOptions = {}) {
    this.serviceName = serviceName;
    this.maxSeries = options.maxSeries ?? DEFAULT_MAX_SERIES;
    this.buckets = [...(options.buckets ?? DEFAULT_HTTP_BUCKETS)].sort((a, b) => a - b);
  }

  /**
   * Registers an additional Prometheus text-exposition collector to append during scrapes.
   */
  registerExtraCollector(collector: () => string): void {
    this.extraCollectors.push(collector);
  }

  /**
   * Records a completed HTTP request into counter and latency histogram series.
   */
  recordHttpRequest(method: string, route: string, statusCode: number, durationSeconds: number): void {
    const normMethod = (method || 'GET').toUpperCase();
    const safeDuration = Number.isFinite(durationSeconds) && durationSeconds >= 0 ? durationSeconds : 0;
    const statusStr = String(statusCode || 200);

    // Bound route cardinality to prevent memory exhaustion under 404/fuzzing scans
    let boundedRoute = route || '/';
    const durKeyCandidate = `${normMethod}|${boundedRoute}`;
    if (!this.httpDurations.has(durKeyCandidate) && this.httpDurations.size >= this.maxSeries) {
      boundedRoute = '__other__';
    }

    const reqKey = `${normMethod}|${boundedRoute}|${statusStr}`;
    let countEntry = this.httpRequestCounts.get(reqKey);
    if (!countEntry) {
      if (this.httpRequestCounts.size >= this.maxSeries * 4) {
        const fallbackKey = `${normMethod}|__other__|${statusStr}`;
        countEntry = this.httpRequestCounts.get(fallbackKey);
        if (!countEntry) {
          countEntry = { method: normMethod, route: '__other__', statusCode: statusStr, count: 0 };
          this.httpRequestCounts.set(fallbackKey, countEntry);
        }
      } else {
        countEntry = { method: normMethod, route: boundedRoute, statusCode: statusStr, count: 0 };
        this.httpRequestCounts.set(reqKey, countEntry);
      }
    }
    countEntry.count += 1;

    const durKey = `${normMethod}|${boundedRoute}`;
    let durEntry = this.httpDurations.get(durKey);
    if (!durEntry) {
      durEntry = {
        method: normMethod,
        route: boundedRoute,
        buckets: new Array(this.buckets.length + 1).fill(0),
        sum: 0,
        count: 0
      };
      this.httpDurations.set(durKey, durEntry);
    }

    for (let i = 0; i < this.buckets.length; i++) {
      if (safeDuration <= this.buckets[i]) {
        durEntry.buckets[i] += 1;
      }
    }
    // +Inf bucket
    durEntry.buckets[this.buckets.length] += 1;
    durEntry.sum += safeDuration;
    durEntry.count += 1;
  }

  /**
   * Increments a custom Prometheus counter metric.
   */
  incCounter(name: string, help: string, labels: Record<string, string> = {}, delta = 1): void {
    let family = this.customCounters.get(name);
    if (!family) {
      family = { help, values: new Map() };
      this.customCounters.set(name, family);
    }
    const mergedLabels = { service: this.serviceName, ...labels };
    const key = buildLabelKey(mergedLabels);
    let entry = family.values.get(key);
    if (!entry) {
      if (family.values.size >= this.maxSeries) return;
      entry = { labels: mergedLabels, value: 0 };
      family.values.set(key, entry);
    }
    entry.value += delta;
  }

  /**
   * Sets a custom Prometheus gauge metric.
   */
  setGauge(name: string, help: string, value: number, labels: Record<string, string> = {}): void {
    let family = this.customGauges.get(name);
    if (!family) {
      family = { help, values: new Map() };
      this.customGauges.set(name, family);
    }
    const mergedLabels = { service: this.serviceName, ...labels };
    const key = buildLabelKey(mergedLabels);
    if (!family.values.has(key) && family.values.size >= this.maxSeries) return;
    family.values.set(key, { labels: mergedLabels, value });
  }

  /**
   * Observes a value into a custom Prometheus histogram metric.
   */
  observeHistogram(
    name: string,
    help: string,
    value: number,
    labels: Record<string, string> = {},
    buckets: number[] = this.buckets
  ): void {
    let family = this.customHistograms.get(name);
    if (!family) {
      family = { help, buckets: [...buckets].sort((a, b) => a - b), values: new Map() };
      this.customHistograms.set(name, family);
    }
    const safeVal = Number.isFinite(value) && value >= 0 ? value : 0;
    const mergedLabels = { service: this.serviceName, ...labels };
    const key = buildLabelKey(mergedLabels);
    let entry = family.values.get(key);
    if (!entry) {
      if (family.values.size >= this.maxSeries) return;
      entry = {
        labels: mergedLabels,
        bucketCounts: new Array(family.buckets.length + 1).fill(0),
        sum: 0,
        count: 0
      };
      family.values.set(key, entry);
    }
    for (let i = 0; i < family.buckets.length; i++) {
      if (safeVal <= family.buckets[i]) {
        entry.bucketCounts[i] += 1;
      }
    }
    entry.bucketCounts[family.buckets.length] += 1;
    entry.sum += safeVal;
    entry.count += 1;
  }

  /**
   * Express middleware that instruments HTTP request count, latency, and in-flight concurrency.
   * Works on both TCP HTTP sockets and in-memory Duplex bridges (e.g. express-grpc-bridge).
   */
  middleware(): RequestHandler {
    return (req: Request, res: Response, next: NextFunction): void => {
      if (req.path === '/metrics') {
        next();
        return;
      }
      const startNs = process.hrtime.bigint();
      this.httpRequestsInFlight += 1;
      let settled = false;

      const finalize = () => {
        if (settled) return;
        settled = true;
        this.httpRequestsInFlight = Math.max(0, this.httpRequestsInFlight - 1);
        const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1e9;
        const route = normalizeMetricRoute(req);
        this.recordHttpRequest(req.method, route, res.statusCode || 200, durationSeconds);
      };

      const origEnd = res.end.bind(res);
      res.end = ((...args: any[]) => {
        finalize();
        return origEnd(...args);
      }) as typeof res.end;

      res.once('finish', finalize);
      res.once('close', finalize);
      next();
    };
  }

  /**
   * Express route handler serving Prometheus text exposition format (version 0.0.4).
   */
  metricsHandler(): RequestHandler {
    return (_req: Request, res: Response): void => {
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).send(this.renderMetrics());
    };
  }

  /**
   * Renders all collected HTTP, Node.js process, custom, and extra metrics in Prometheus text format.
   */
  renderMetrics(): string {
    const lines: string[] = [];
    const svcLabel = `service="${escapeLabelValue(this.serviceName)}"`;

    // 1. HTTP Requests Total
    lines.push('# HELP http_requests_total Total number of HTTP requests handled');
    lines.push('# TYPE http_requests_total counter');
    if (this.httpRequestCounts.size === 0) {
      lines.push(`http_requests_total{${svcLabel},method="GET",route="/health",status_code="200"} 0`);
    } else {
      for (const entry of this.httpRequestCounts.values()) {
        lines.push(
          `http_requests_total${formatLabels({
            service: this.serviceName,
            method: entry.method,
            route: entry.route,
            status_code: entry.statusCode
          })} ${entry.count}`
        );
      }
    }

    // 2. HTTP Request Duration Histogram
    lines.push('# HELP http_request_duration_seconds Duration of HTTP requests in seconds');
    lines.push('# TYPE http_request_duration_seconds histogram');
    for (const entry of this.httpDurations.values()) {
      for (let i = 0; i < this.buckets.length; i++) {
        lines.push(
          `http_request_duration_seconds_bucket${formatLabels({
            service: this.serviceName,
            method: entry.method,
            route: entry.route,
            le: String(this.buckets[i])
          })} ${entry.buckets[i]}`
        );
      }
      lines.push(
        `http_request_duration_seconds_bucket${formatLabels({
          service: this.serviceName,
          method: entry.method,
          route: entry.route,
          le: '+Inf'
        })} ${entry.buckets[this.buckets.length]}`
      );
      lines.push(
        `http_request_duration_seconds_sum${formatLabels({
          service: this.serviceName,
          method: entry.method,
          route: entry.route
        })} ${entry.sum.toFixed(6)}`
      );
      lines.push(
        `http_request_duration_seconds_count${formatLabels({
          service: this.serviceName,
          method: entry.method,
          route: entry.route
        })} ${entry.count}`
      );
    }

    // 3. In-flight HTTP requests
    lines.push('# HELP http_requests_in_flight Current number of in-flight HTTP requests');
    lines.push('# TYPE http_requests_in_flight gauge');
    lines.push(`http_requests_in_flight{${svcLabel}} ${this.httpRequestsInFlight}`);

    // 4. Process & Node.js Runtime Metrics
    const cpu = process.cpuUsage();
    const cpuUserSec = cpu.user / 1e6;
    const cpuSystemSec = cpu.system / 1e6;
    const mem = process.memoryUsage();

    lines.push('# HELP process_cpu_user_seconds_total Total user CPU time spent in seconds');
    lines.push('# TYPE process_cpu_user_seconds_total counter');
    lines.push(`process_cpu_user_seconds_total{${svcLabel}} ${cpuUserSec.toFixed(6)}`);

    lines.push('# HELP process_cpu_system_seconds_total Total system CPU time spent in seconds');
    lines.push('# TYPE process_cpu_system_seconds_total counter');
    lines.push(`process_cpu_system_seconds_total{${svcLabel}} ${cpuSystemSec.toFixed(6)}`);

    lines.push('# HELP process_cpu_seconds_total Total user and system CPU time spent in seconds');
    lines.push('# TYPE process_cpu_seconds_total counter');
    lines.push(`process_cpu_seconds_total{${svcLabel}} ${(cpuUserSec + cpuSystemSec).toFixed(6)}`);

    lines.push('# HELP process_resident_memory_bytes Resident memory size in bytes');
    lines.push('# TYPE process_resident_memory_bytes gauge');
    lines.push(`process_resident_memory_bytes{${svcLabel}} ${mem.rss}`);

    lines.push('# HELP nodejs_heap_size_total_bytes Process heap size from V8 in bytes');
    lines.push('# TYPE nodejs_heap_size_total_bytes gauge');
    lines.push(`nodejs_heap_size_total_bytes{${svcLabel}} ${mem.heapTotal}`);

    lines.push('# HELP nodejs_heap_size_used_bytes Process heap space used from V8 in bytes');
    lines.push('# TYPE nodejs_heap_size_used_bytes gauge');
    lines.push(`nodejs_heap_size_used_bytes{${svcLabel}} ${mem.heapUsed}`);

    lines.push('# HELP nodejs_external_memory_bytes Node.js external memory size in bytes');
    lines.push('# TYPE nodejs_external_memory_bytes gauge');
    lines.push(`nodejs_external_memory_bytes{${svcLabel}} ${mem.external}`);

    lines.push('# HELP process_uptime_seconds Process uptime in seconds');
    lines.push('# TYPE process_uptime_seconds gauge');
    lines.push(`process_uptime_seconds{${svcLabel}} ${process.uptime().toFixed(3)}`);

    lines.push('# HELP nodejs_version_info Node.js version info');
    lines.push('# TYPE nodejs_version_info gauge');
    lines.push(`nodejs_version_info${formatLabels({ service: this.serviceName, version: process.version })} 1`);

    // 5. Custom Counters
    for (const [name, family] of this.customCounters.entries()) {
      lines.push(`# HELP ${name} ${family.help}`);
      lines.push(`# TYPE ${name} counter`);
      for (const entry of family.values.values()) {
        lines.push(`${name}${formatLabels(entry.labels)} ${entry.value}`);
      }
    }

    // 6. Custom Gauges
    for (const [name, family] of this.customGauges.entries()) {
      lines.push(`# HELP ${name} ${family.help}`);
      lines.push(`# TYPE ${name} gauge`);
      for (const entry of family.values.values()) {
        lines.push(`${name}${formatLabels(entry.labels)} ${entry.value}`);
      }
    }

    // 7. Custom Histograms
    for (const [name, family] of this.customHistograms.entries()) {
      lines.push(`# HELP ${name} ${family.help}`);
      lines.push(`# TYPE ${name} histogram`);
      for (const entry of family.values.values()) {
        for (let i = 0; i < family.buckets.length; i++) {
          lines.push(
            `${name}_bucket${formatLabels({ ...entry.labels, le: String(family.buckets[i]) })} ${entry.bucketCounts[i]}`
          );
        }
        lines.push(
          `${name}_bucket${formatLabels({ ...entry.labels, le: '+Inf' })} ${entry.bucketCounts[family.buckets.length]}`
        );
        lines.push(`${name}_sum${formatLabels(entry.labels)} ${entry.sum.toFixed(6)}`);
        lines.push(`${name}_count${formatLabels(entry.labels)} ${entry.count}`);
      }
    }

    // 8. Extra Domain Collectors (e.g. AuditService domain counters)
    for (const collector of this.extraCollectors) {
      const extraOutput = collector().trim();
      if (extraOutput) {
        lines.push(extraOutput);
      }
    }

    return lines.join('\n') + '\n';
  }

  /**
   * Resets in-memory HTTP and custom metrics (useful in deterministic unit tests).
   */
  reset(): void {
    this.httpRequestsInFlight = 0;
    this.httpRequestCounts.clear();
    this.httpDurations.clear();
    this.customCounters.clear();
    this.customGauges.clear();
    this.customHistograms.clear();
  }
}

/**
 * Factory helper creating a service-scoped Prometheus metrics collector.
 */
export function createServiceMetrics(
  serviceName: string,
  options?: MetricsCollectorOptions
): PrometheusMetricsRegistry {
  return new PrometheusMetricsRegistry(serviceName, options);
}
