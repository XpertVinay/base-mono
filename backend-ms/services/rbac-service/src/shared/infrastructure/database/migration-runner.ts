import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { dbPool } from './connection-pool.js';
import { logger } from '../logger.js';

export interface RunSchemaMigrationsOptions {
  serviceName: string;
  schemaName: string;
  migrationsDir: string;
}

/**
 * Applies SQL migrations inside an exclusive PostgreSQL advisory lock,
 * tracking applied filenames and SHA-256 checksums in `<schemaName>.schema_migrations`.
 */
export async function runSchemaMigrations(options: RunSchemaMigrationsOptions): Promise<void> {
  const { serviceName, schemaName, migrationsDir } = options;
  logger.info(`Starting database migrations for ${serviceName}...`);

  if (!fs.existsSync(migrationsDir)) {
    logger.info(`No migrations directory found for ${serviceName}, skipping.`);
    return;
  }

  if (!/^[a-z_][a-z0-9_]*$/.test(schemaName)) {
    throw new Error(`Invalid migration schema name: '${schemaName}'`);
  }

  const pool = dbPool.getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${serviceName}-migrations`]);

    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schemaName}`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${schemaName}.schema_migrations (
        filename VARCHAR(255) PRIMARY KEY,
        checksum VARCHAR(64) NOT NULL,
        applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    const appliedRes = await client.query<{ filename: string; checksum: string }>(
      `SELECT filename, checksum FROM ${schemaName}.schema_migrations`
    );
    const appliedMap = new Map(appliedRes.rows.map((r) => [r.filename, r.checksum]));

    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    for (const file of files) {
      const filePath = path.join(migrationsDir, file);
      const sql = fs.readFileSync(filePath, 'utf8');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');

      const existingChecksum = appliedMap.get(file);
      if (existingChecksum) {
        if (existingChecksum !== checksum) {
          const msg = `Migration checksum mismatch for ${serviceName}/${file} (recorded=${existingChecksum}, current=${checksum})`;
          if (process.env.MIGRATION_STRICT_CHECKSUM === 'true') {
            throw new Error(msg);
          }
          logger.warn(msg);
        }
        continue;
      }

      logger.info(`Applying migration: ${serviceName}/${file}`);
      await client.query(sql);
      await client.query(
        `INSERT INTO ${schemaName}.schema_migrations (filename, checksum) VALUES ($1, $2)`,
        [file, checksum]
      );
      logger.info(`Successfully applied: ${serviceName}/${file}`);
    }

    await client.query('COMMIT');
    logger.info(`Migrations completed cleanly for ${serviceName}.`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error(`Failed to apply migrations for ${serviceName}`, err);
    throw err;
  } finally {
    client.release();
  }
}
