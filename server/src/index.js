// API server entry point: applies migrations, then listens.

import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate, sql } from './db.js';

const app = await buildApp();
await migrate(app.log);
await app.listen({ host: config.host, port: config.port });

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    app.log.info(`${sig}: shutting down`);
    await app.close();
    await sql.end({ timeout: 5 });
    process.exit(0);
  });
}
