// Applies database migrations and exits: npm run migrate
import { migrate, sql } from './db.js';

await migrate();
await sql.end();
console.log('Migrations are up to date.');
