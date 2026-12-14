import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { assertCanStart, loadConfig } from './config.ts';
import { migrate } from './db/migrations.ts';
import { openDatabase } from './db/open.ts';
import { resolveKek } from './llm/crypto.ts';

function main(): void {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
    assertCanStart(config);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }

  const db = openDatabase(join(config.dataDir, 'budget.db'));
  const schemaVersion = migrate(db);

  let kek: Buffer;
  try {
    kek = resolveKek({ appSecret: config.appSecret, dataDir: config.dataDir, warn: (m) => console.warn(m) });
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }

  if (config.exposedToNetwork && !config.authRequired) {
    console.warn('Warning: Server is open to your network with no login.');
  }

  const app = createApp({
    db,
    distDir: fileURLToPath(new URL('../dist', import.meta.url)),
    authRequired: config.authRequired,
    kek,
  });

  serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
    console.log(`ynbb server on http://${config.host}:${info.port} (schema version ${schemaVersion})`);
  });
}

main();
