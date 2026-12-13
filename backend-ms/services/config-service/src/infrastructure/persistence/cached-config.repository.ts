import crypto from 'node:crypto';
import { IConfigRepository } from '../../domain/repositories/config-repository.interface.js';
import { ConfigSetting } from '../../domain/entities/config.entity.js';
import { ConfigCache } from '../cache/config-cache.js';
import { redisClient } from '../../shared/infrastructure/cache/redis-client.js';

export class CachedConfigRepository implements IConfigRepository {
  constructor(
    private readonly inner: IConfigRepository,
    private readonly cache: ConfigCache<ConfigSetting | null> = new ConfigCache<ConfigSetting | null>({
      ttlMs: 60_000,
      maxEntries: 1000
    })
  ) {}

  private cacheKey(key: string, tenantId?: string): string {
    const tid = tenantId || 'default';
    return `${tid}:${key}`;
  }

  private async getDefaultEpoch(): Promise<string> {
    if (!redisClient.isEnabled()) return '0';
    return (await redisClient.get('config:ver:default')) || '0';
  }

  async getByKey(key: string, tenantId?: string): Promise<ConfigSetting | null> {
    const k = this.cacheKey(key, tenantId);
    const cached = this.cache.get(k);
    if (cached !== undefined) {
      return cached;
    }

    const tid = tenantId || 'default';
    if (redisClient.isEnabled()) {
      const epoch = await this.getDefaultEpoch();
      const redisKey = `config:${epoch}:${tid}:${key}`;
      const raw = await redisClient.getJson<{
        found: boolean;
        key?: string;
        tenantId?: string;
        value?: string;
        description?: string;
        isEncrypted?: boolean;
        updatedAt?: string;
      }>(redisKey);
      if (raw) {
        const hydrated = raw.found && raw.key
          ? ConfigSetting.create(raw.key, {
              tenantId: raw.tenantId || tid,
              value: raw.value || '',
              description: raw.description,
              isEncrypted: Boolean(raw.isEncrypted),
              updatedAt: raw.updatedAt ? new Date(raw.updatedAt) : new Date()
            })
          : null;
        this.cache.set(k, hydrated);
        return hydrated;
      }
    }

    const setting = await this.inner.getByKey(key, tenantId);
    this.cache.set(k, setting);

    if (redisClient.isEnabled()) {
      const epoch = await this.getDefaultEpoch();
      const redisKey = `config:${epoch}:${tid}:${key}`;
      await redisClient.setJsonEx(
        redisKey,
        setting
          ? {
              found: true,
              key: setting.key,
              tenantId: setting.tenantId,
              value: setting.value,
              description: setting.description,
              isEncrypted: setting.isEncrypted,
              updatedAt: setting.updatedAt.toISOString()
            }
          : { found: false },
        60
      );
    }

    return setting;
  }

  async getAll(tenantId?: string): Promise<ConfigSetting[]> {
    return this.inner.getAll(tenantId);
  }

  async save(setting: ConfigSetting): Promise<void> {
    await this.inner.save(setting);
    const tid = setting.tenantId || 'default';
    if (tid === 'default') {
      // Invalidate all tenant entries for this key to maintain inheritance consistency
      this.cache.deleteMatching((k) => k.endsWith(':' + setting.key));
      if (redisClient.isEnabled()) {
        await redisClient.setEx('config:ver:default', crypto.randomUUID(), 86400);
      }
    } else {
      this.cache.delete(`${tid}:${setting.key}`);
      if (redisClient.isEnabled()) {
        const epoch = await this.getDefaultEpoch();
        await redisClient.del(`config:${epoch}:${tid}:${setting.key}`);
      }
    }
  }

  async delete(key: string, tenantId?: string): Promise<boolean> {
    const deleted = await this.inner.delete(key, tenantId);
    const tid = tenantId || 'default';
    if (tid === 'default') {
      // Invalidate all tenant entries for this key to maintain inheritance consistency
      this.cache.deleteMatching((k) => k.endsWith(':' + key));
      if (redisClient.isEnabled()) {
        await redisClient.setEx('config:ver:default', crypto.randomUUID(), 86400);
      }
    } else {
      this.cache.delete(`${tid}:${key}`);
      if (redisClient.isEnabled()) {
        const epoch = await this.getDefaultEpoch();
        await redisClient.del(`config:${epoch}:${tid}:${key}`);
      }
    }
    return deleted;
  }

  getCache(): ConfigCache<ConfigSetting | null> {
    return this.cache;
  }
}
