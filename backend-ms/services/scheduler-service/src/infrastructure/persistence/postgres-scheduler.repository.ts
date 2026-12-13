import { ISchedulerRepository } from '../../domain/repositories/scheduler-repository.interface.js';
import { Job, JobStatus } from '../../domain/entities/job.entity.js';
import { dbPool } from '../../shared/infrastructure/database/connection-pool.js';

export class PostgresSchedulerRepository implements ISchedulerRepository {
  async findById(id: string, tenantId?: string): Promise<Job | null> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        'SELECT id, name, cron_expression, status, last_run_at, next_run_at, created_at, tenant_id FROM scheduler.jobs WHERE id = $1 AND tenant_id = $2 LIMIT 1',
        [id, tid]
      );
      if (res.rows.length === 0) return null;
      return this.mapToDomain(res.rows[0]);
    }, { readOnly: true });
  }

  async findByName(name: string, tenantId?: string): Promise<Job | null> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        'SELECT id, name, cron_expression, status, last_run_at, next_run_at, created_at, tenant_id FROM scheduler.jobs WHERE name = $1 AND tenant_id = $2 LIMIT 1',
        [name, tid]
      );
      if (res.rows.length === 0) return null;
      return this.mapToDomain(res.rows[0]);
    }, { readOnly: true });
  }

  async listAll(tenantId?: string): Promise<Job[]> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        'SELECT id, name, cron_expression, status, last_run_at, next_run_at, created_at, tenant_id FROM scheduler.jobs WHERE tenant_id = $1 ORDER BY created_at DESC',
        [tid]
      );
      return res.rows.map(row => this.mapToDomain(row));
    }, { readOnly: true });
  }

  async save(job: Job): Promise<void> {
    const tid = job.tenantId || 'default';
    await dbPool.withTenantContext(tid, async (client) => {
      await client.query(
        `INSERT INTO scheduler.jobs (id, name, cron_expression, status, last_run_at, next_run_at, created_at, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [job.id, job.name, job.cronExpression, job.status, job.lastRunAt, job.nextRunAt, job.createdAt, tid]
      );
    });
  }

  async update(job: Job): Promise<void> {
    const tid = job.tenantId || 'default';
    await dbPool.withTenantContext(tid, async (client) => {
      await client.query(
        `UPDATE scheduler.jobs
         SET name = $2, cron_expression = $3, status = $4, last_run_at = $5, next_run_at = $6
         WHERE id = $1 AND tenant_id = $7`,
        [job.id, job.name, job.cronExpression, job.status, job.lastRunAt, job.nextRunAt, tid]
      );
    });
  }

  async delete(id: string, tenantId?: string): Promise<boolean> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        'DELETE FROM scheduler.jobs WHERE id = $1 AND tenant_id = $2',
        [id, tid]
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  /**
   * Atomically claims due active jobs across tenants using FOR UPDATE SKIP LOCKED
   * so multiple scheduler-service replicas never execute the same scheduled job concurrently.
   */
  async claimDueJobs(workerId: string, leaseSeconds: number = 60, limit: number = 10): Promise<Job[]> {
    const safeLimit = Math.max(1, Math.min(100, limit));
    const safeLease = Math.max(5, Math.min(3600, leaseSeconds));
    return dbPool.withSystemContext(async (client) => {
      const res = await client.query(
        `WITH due AS (
           SELECT id
           FROM scheduler.jobs
           WHERE status IN ('ACTIVE', 'SCHEDULED')
             AND (next_run_at IS NULL OR next_run_at <= NOW())
             AND (locked_until IS NULL OR locked_until < NOW())
           ORDER BY next_run_at ASC NULLS FIRST
           FOR UPDATE SKIP LOCKED
           LIMIT $1
         )
         UPDATE scheduler.jobs j
         SET locked_by = $2,
             locked_until = NOW() + make_interval(secs => $3)
         FROM due
         WHERE j.id = due.id
         RETURNING j.id, j.name, j.cron_expression, j.status, j.last_run_at, j.next_run_at, j.created_at, j.tenant_id`,
        [safeLimit, workerId, safeLease]
      );
      return res.rows.map(row => this.mapToDomain(row));
    });
  }

  async releaseJobLease(id: string, tenantId: string, lastRunAt: Date, nextRunAt?: Date): Promise<void> {
    const tid = tenantId || 'default';
    await dbPool.withTenantContext(tid, async (client) => {
      await client.query(
        `UPDATE scheduler.jobs
         SET locked_by = NULL,
             locked_until = NULL,
             last_run_at = $3,
             next_run_at = COALESCE($4, next_run_at)
         WHERE id = $1 AND tenant_id = $2`,
        [id, tid, lastRunAt, nextRunAt ?? null]
      );
    });
  }

  private mapToDomain(row: any): Job {
    return Job.reconstitute(
      {
        name: row.name,
        cronExpression: row.cron_expression,
        status: row.status as JobStatus,
        lastRunAt: row.last_run_at ? new Date(row.last_run_at) : undefined,
        nextRunAt: row.next_run_at ? new Date(row.next_run_at) : undefined,
        createdAt: row.created_at ? new Date(row.created_at) : new Date(),
        tenantId: row.tenant_id
      },
      row.id
    );
  }
}
