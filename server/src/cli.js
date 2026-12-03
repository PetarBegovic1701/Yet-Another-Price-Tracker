// Token management:
//   node src/cli.js token create <name>   prints a new token (shown only once)
//   node src/cli.js token list
//   node src/cli.js token revoke <id>
// In Docker: docker compose exec api node src/cli.js token create phone

import { createToken, listTokens, revokeToken } from './auth.js';
import { migrate, sql } from './db.js';

const [, , group, cmd, arg] = process.argv;
const usage = 'Usage: node src/cli.js token create <name> | token list | token revoke <id>';

try {
  await migrate({ info: () => {} });
  if (group !== 'token') throw new Error(usage);
  if (cmd === 'create') {
    if (!arg) throw new Error('Give the token a name, for example: token create phone');
    const t = await createToken(arg);
    console.log(`Token for "${t.name}" (id ${t.id}). It is shown only now; store it safely:\n\n  ${t.token}\n`);
  } else if (cmd === 'list') {
    const rows = await listTokens();
    if (!rows.length) console.log('No tokens yet.');
    for (const r of rows) {
      const state = r.revoked_at ? `revoked ${r.revoked_at.toISOString()}` : `last used ${r.last_used_at ? r.last_used_at.toISOString() : 'never'}`;
      console.log(`${r.id}  ${r.name.padEnd(16)} ${state}`);
    }
  } else if (cmd === 'revoke') {
    if (!arg) throw new Error('Give the token id (see: token list).');
    console.log((await revokeToken(arg)) ? 'Revoked.' : 'No active token with that id.');
  } else {
    throw new Error(usage);
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await sql.end();
}
