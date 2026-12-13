import path from 'path';
import { fileURLToPath } from 'url';
import { dbPool } from '../../shared/infrastructure/database/connection-pool.js';
import { runSchemaMigrations } from '../../shared/infrastructure/database/migration-runner.js';
import { logger } from '../../shared/infrastructure/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

runSchemaMigrations({
  serviceName: 'notification-service',
  schemaName: 'notification',
  migrationsDir: path.resolve(__dirname, '../../../migrations')
})
  .then(() => dbPool.close())
  .catch((err) => {
    logger.error('Fatal migration error', err);
    process.exit(1);
  });
