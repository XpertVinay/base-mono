#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const servicesDir = path.join(rootDir, 'services');
const canonicalService = 'order-service';

const ALL_SERVICE_CHASSIS_FILES = [
  'src/shared/infrastructure/config/secrets.config.ts',
  'src/shared/infrastructure/config/multi-tenancy.config.ts',
  'src/shared/infrastructure/crypto.service.ts',
  'src/shared/infrastructure/logger.ts',
  'src/shared/presentation/auth.middleware.ts',
  'src/shared/presentation/error-handler.middleware.ts',
  'src/shared/presentation/gateway-signature.ts',
  'src/shared/presentation/metrics.middleware.ts',
  'src/shared/presentation/rate-limiter.middleware.ts',
  'src/shared/presentation/request-context.ts',
  'src/shared/presentation/standard-response.ts',
  'src/shared/presentation/tenant.middleware.ts'
];

const DOMAIN_SERVICE_CHASSIS_FILES = [
  'src/shared/infrastructure/grpc-auth.interceptor.ts',
  'src/shared/infrastructure/database/connection-pool.ts',
  'src/shared/infrastructure/database/migration-runner.ts',
  'src/shared/infrastructure/messaging/rabbitmq.service.ts'
];

const OPTIONAL_ALL_SERVICE_FILES = [
  'src/shared/infrastructure/cache/redis-client.ts',
  'src/shared/infrastructure/telemetry.ts'
];

const OPTIONAL_DOMAIN_SERVICE_FILES = [
  'src/shared/infrastructure/messaging/outbox-publisher.ts'
];

function sha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function main() {
  const syncMode = process.argv.includes('--sync');
  const services = fs
    .readdirSync(servicesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(servicesDir, d.name, 'package.json')))
    .map((d) => d.name)
    .sort();

  if (!services.includes(canonicalService)) {
    console.error(`Canonical service '${canonicalService}' not found`);
    process.exit(1);
  }

  const canonicalBase = path.join(servicesDir, canonicalService);
  const allFiles = [
    ...ALL_SERVICE_CHASSIS_FILES,
    ...OPTIONAL_ALL_SERVICE_FILES.filter((f) => fs.existsSync(path.join(canonicalBase, f)))
  ];
  const domainFiles = [
    ...DOMAIN_SERVICE_CHASSIS_FILES,
    ...OPTIONAL_DOMAIN_SERVICE_FILES.filter((f) => fs.existsSync(path.join(canonicalBase, f)))
  ];

  let driftCount = 0;
  let syncedCount = 0;

  for (const svc of services) {
    if (svc === canonicalService) continue;
    const targetFiles = svc === 'api-gateway' ? allFiles : [...allFiles, ...domainFiles];

    for (const relPath of targetFiles) {
      const srcFile = path.join(canonicalBase, relPath);
      const dstFile = path.join(servicesDir, svc, relPath);

      if (!fs.existsSync(srcFile)) {
        console.error(`Missing canonical chassis file: ${srcFile}`);
        process.exit(1);
      }

      const srcHash = sha256(srcFile);
      const dstExists = fs.existsSync(dstFile);
      const dstHash = dstExists ? sha256(dstFile) : null;

      if (srcHash !== dstHash) {
        if (syncMode) {
          fs.mkdirSync(path.dirname(dstFile), { recursive: true });
          fs.copyFileSync(srcFile, dstFile);
          syncedCount++;
          console.log(`SYNCED ${svc}/${relPath}`);
        } else {
          driftCount++;
          console.error(`DRIFT: ${svc}/${relPath} (${dstExists ? 'differs' : 'missing'})`);
        }
      }
    }
  }

  if (syncMode) {
    console.log(`Chassis sync complete. Updated ${syncedCount} file(s) from ${canonicalService}.`);
    return;
  }

  if (driftCount > 0) {
    console.error(`Chassis parity check FAILED: ${driftCount} drifted file(s). Run 'npm run chassis:sync'.`);
    process.exit(1);
  }

  console.log(`Chassis parity OK across all ${services.length} services.`);
}

main();
