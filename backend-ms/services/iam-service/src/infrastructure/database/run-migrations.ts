import path from 'path';
import { fileURLToPath } from 'url';
import { dbPool } from '../../shared/infrastructure/database/connection-pool.js';
import { runSchemaMigrations } from '../../shared/infrastructure/database/migration-runner.js';
import { logger } from '../../shared/infrastructure/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function applyIamMigrations(): Promise<void> {
  await runSchemaMigrations({
    serviceName: 'iam-service',
    schemaName: 'iam',
    migrationsDir: path.resolve(__dirname, '../../../migrations')
  });
}

const isCliEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isCliEntry) {
  applyIamMigrations()
    .then(() => dbPool.close())
    .catch((err) => {
      logger.error('Fatal migration error', err);
      process.exit(1);
    });
}
