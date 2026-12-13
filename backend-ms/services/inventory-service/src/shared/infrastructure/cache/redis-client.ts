import net from 'node:net';
import tls from 'node:tls';
import { logger } from '../logger.js';

interface PendingCommand {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ParsedRespResult {
  value: any;
  nextOffset: number;
}

function encodeRespCommand(args: Array<string | number>): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const str = String(arg);
    const byteLen = Buffer.byteLength(str, 'utf8');
    parts.push(Buffer.from(`$${byteLen}\r\n`, 'utf8'));
    parts.push(Buffer.from(str, 'utf8'));
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(parts);
}

function parseRespFrame(buf: Buffer, offset: number = 0): ParsedRespResult | null {
  if (offset >= buf.length) return null;
  const lineEnd = buf.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;

  const prefix = String.fromCharCode(buf[offset]);
  const header = buf.toString('utf8', offset + 1, lineEnd);

  if (prefix === '+') {
    return { value: header, nextOffset: lineEnd + 2 };
  }
  if (prefix === '-') {
    return { value: new Error(header), nextOffset: lineEnd + 2 };
  }
  if (prefix === ':') {
    return { value: parseInt(header, 10), nextOffset: lineEnd + 2 };
  }
  if (prefix === '$') {
    const len = parseInt(header, 10);
    if (len === -1) {
      return { value: null, nextOffset: lineEnd + 2 };
    }
    const payloadStart = lineEnd + 2;
    const payloadEnd = payloadStart + len;
    if (buf.length < payloadEnd + 2) return null;
    const strVal = buf.toString('utf8', payloadStart, payloadEnd);
    return { value: strVal, nextOffset: payloadEnd + 2 };
  }
  if (prefix === '*') {
    const count = parseInt(header, 10);
    if (count === -1) {
      return { value: null, nextOffset: lineEnd + 2 };
    }
    const items: any[] = [];
    let cursor = lineEnd + 2;
    for (let i = 0; i < count; i++) {
      const child = parseRespFrame(buf, cursor);
      if (!child) return null;
      items.push(child.value);
      cursor = child.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }

  throw new Error(`Unsupported RESP prefix: ${prefix}`);
}

interface RedisConnectionConfig {
  host: string;
  port: number;
  password?: string;
  username?: string;
  db: number;
  useTls: boolean;
}

function parseRedisConfig(): RedisConnectionConfig | null {
  if (process.env.REDIS_ENABLED === 'false') {
    return null;
  }
  const urlStr = process.env.REDIS_URL?.trim();
  if (urlStr) {
    try {
      const u = new URL(urlStr);
      const dbPath = u.pathname && u.pathname.length > 1 ? parseInt(u.pathname.slice(1), 10) : 0;
      return {
        host: u.hostname || 'localhost',
        port: parseInt(u.port || '6379', 10),
        username: u.username ? decodeURIComponent(u.username) : undefined,
        password: u.password ? decodeURIComponent(u.password) : undefined,
        db: Number.isFinite(dbPath) ? dbPath : 0,
        useTls: u.protocol === 'rediss:'
      };
    } catch {
      return null;
    }
  }
  if (process.env.REDIS_HOST?.trim()) {
    return {
      host: process.env.REDIS_HOST.trim(),
      port: parseInt(process.env.REDIS_PORT || '6379', 10),
      username: process.env.REDIS_USERNAME || undefined,
      password: process.env.REDIS_PASSWORD || undefined,
      db: parseInt(process.env.REDIS_DB || '0', 10),
      useTls: process.env.REDIS_TLS === 'true'
    };
  }
  return null;
}

const INCR_WINDOW_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  return {current, tonumber(ARGV[1])}
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`.trim();

/**
 * Zero-dependency RESP2 Redis client with connection pooling / single multiplexed socket,
 * command timeouts, and fail-safe graceful degradation when Redis is unavailable.
 */
export class RedisCacheClient {
  private static instance: RedisCacheClient;
  private socket: net.Socket | tls.TLSSocket | null = null;
  private connectingPromise: Promise<boolean> | null = null;
  private connected = false;
  private cooldownUntil = 0;
  private recvBuffer = Buffer.alloc(0);
  private pendingQueue: PendingCommand[] = [];
  private readonly commandTimeoutMs = parseInt(process.env.REDIS_COMMAND_TIMEOUT_MS || '250', 10);

  private constructor() {}

  public static getInstance(): RedisCacheClient {
    if (!RedisCacheClient.instance) {
      RedisCacheClient.instance = new RedisCacheClient();
    }
    return RedisCacheClient.instance;
  }

  public isEnabled(): boolean {
    return parseRedisConfig() !== null;
  }

  public isReady(): boolean {
    return this.connected && this.socket !== null && !this.socket.destroyed;
  }

  private async ensureConnected(): Promise<boolean> {
    const cfg = parseRedisConfig();
    if (!cfg) return false;
    if (this.isReady()) return true;
    if (Date.now() < this.cooldownUntil) return false;
    if (this.connectingPromise) return this.connectingPromise;

    this.connectingPromise = new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        this.connectingPromise = null;
        if (!ok) {
          this.cooldownUntil = Date.now() + 10_000;
          this.cleanupSocket(new Error('Redis connection unavailable'));
        }
        resolve(ok);
      };

      const sock = cfg.useTls
        ? tls.connect({ host: cfg.host, port: cfg.port, rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false' })
        : net.createConnection({ host: cfg.host, port: cfg.port });

      sock.setKeepAlive(true, 10_000);
      sock.setNoDelay(true);
      sock.unref();

      const connectTimer = setTimeout(() => finish(false), 1500);
      connectTimer.unref();

      sock.on('connect', async () => {
        clearTimeout(connectTimer);
        this.socket = sock;
        this.connected = true;
        try {
          if (cfg.password) {
            const authArgs = cfg.username ? ['AUTH', cfg.username, cfg.password] : ['AUTH', cfg.password];
            await this.sendRawCommand(authArgs);
          }
          if (cfg.db > 0) {
            await this.sendRawCommand(['SELECT', cfg.db]);
          }
          finish(true);
        } catch (err) {
          logger.warn('Redis handshake failed', { error: err instanceof Error ? err.message : String(err) });
          finish(false);
        }
      });

      sock.on('data', (chunk: Buffer) => {
        this.recvBuffer = Buffer.concat([this.recvBuffer, chunk]);
        this.drainResponses();
      });

      sock.on('error', (err) => {
        clearTimeout(connectTimer);
        logger.warn('Redis socket error', { error: err.message });
        this.cooldownUntil = Date.now() + 10_000;
        this.cleanupSocket(err);
        finish(false);
      });

      sock.on('close', () => {
        clearTimeout(connectTimer);
        this.cleanupSocket(new Error('Redis socket closed'));
        finish(false);
      });
    });

    return this.connectingPromise;
  }

  private drainResponses(): void {
    try {
      while (this.pendingQueue.length > 0 && this.recvBuffer.length > 0) {
        const parsed = parseRespFrame(this.recvBuffer, 0);
        if (!parsed) break;
        this.recvBuffer = this.recvBuffer.subarray(parsed.nextOffset);
        const cmd = this.pendingQueue.shift()!;
        clearTimeout(cmd.timer);
        if (parsed.value instanceof Error) {
          cmd.reject(parsed.value);
        } else {
          cmd.resolve(parsed.value);
        }
      }
    } catch (err) {
      this.cleanupSocket(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private cleanupSocket(err: Error): void {
    this.connected = false;
    this.recvBuffer = Buffer.alloc(0);
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
    this.socket = null;
    while (this.pendingQueue.length > 0) {
      const cmd = this.pendingQueue.shift()!;
      clearTimeout(cmd.timer);
      cmd.reject(err);
    }
  }

  private sendRawCommand(args: Array<string | number>): Promise<any> {
    if (!this.socket || this.socket.destroyed || !this.connected) {
      return Promise.reject(new Error('Redis socket not connected'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pendingQueue.findIndex((p) => p.timer === timer);
        if (idx >= 0) this.pendingQueue.splice(idx, 1);
        reject(new Error('Redis command timeout'));
      }, this.commandTimeoutMs);
      timer.unref();

      this.pendingQueue.push({ resolve, reject, timer });
      try {
        this.socket!.write(encodeRespCommand(args));
      } catch (err) {
        clearTimeout(timer);
        const idx = this.pendingQueue.findIndex((p) => p.timer === timer);
        if (idx >= 0) this.pendingQueue.splice(idx, 1);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public async command(args: Array<string | number>): Promise<any> {
    const ok = await this.ensureConnected();
    if (!ok) return null;
    try {
      return await this.sendRawCommand(args);
    } catch {
      return null;
    }
  }

  public async ping(): Promise<boolean> {
    if (!this.isEnabled()) return false;
    const res = await this.command(['PING']);
    return res === 'PONG';
  }

  public async get(key: string): Promise<string | null> {
    const res = await this.command(['GET', key]);
    return typeof res === 'string' ? res : null;
  }

  public async getJson<T = any>(key: string): Promise<T | null> {
    const raw = await this.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  public async setEx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    const res = await this.command(['SET', key, value, 'EX', Math.max(1, Math.floor(ttlSeconds))]);
    return res === 'OK';
  }

  public async setJsonEx(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
    return this.setEx(key, JSON.stringify(value), ttlSeconds);
  }

  public async setNxEx(key: string, value: string, ttlSeconds: number): Promise<boolean | null> {
    const ok = await this.ensureConnected();
    if (!ok) return null;
    try {
      const res = await this.sendRawCommand(['SET', key, value, 'EX', Math.max(1, Math.floor(ttlSeconds)), 'NX']);
      return res === 'OK';
    } catch {
      return null;
    }
  }

  public async del(...keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const res = await this.command(['DEL', ...keys]);
    return typeof res === 'number' ? res : 0;
  }

  public async incrWindow(key: string, windowMs: number): Promise<{ count: number; ttlMs: number } | null> {
    const res = await this.command(['EVAL', INCR_WINDOW_LUA, 1, key, Math.max(100, Math.floor(windowMs))]);
    if (!Array.isArray(res) || res.length < 2) return null;
    const count = Number(res[0]);
    const ttlMs = Math.max(0, Number(res[1]));
    if (!Number.isFinite(count) || !Number.isFinite(ttlMs)) return null;
    return { count, ttlMs };
  }

  public async close(): Promise<void> {
    if (this.socket && !this.socket.destroyed) {
      try {
        await this.sendRawCommand(['QUIT']).catch(() => {});
      } catch {
        // ignore
      }
      this.socket.end();
    }
    this.cleanupSocket(new Error('Redis client closed'));
  }
}

export const redisClient = RedisCacheClient.getInstance();
