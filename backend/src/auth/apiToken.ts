import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import sql, { adminSql, DEMO_MODE } from '../db.js';

/** Access keys for assistants and scripts (migration 115). A key acts as the user who created it,
 *  but only on the routes its scopes list below. Everything else answers 403, including login,
 *  the key management itself and every admin route, so a leaked key can at worst edit a shopping
 *  list. Off on the demo: no routes, and the auth gate never looks a key up there. */

export const API_TOKEN_PREFIX = 'vds_';

/** What each scope may call. Kept deliberately small; a new use case gets its own scope. */
const SCOPES: Record<string, { method: string; path: RegExp }[]> = {
  einkaufsliste: [
    { method: 'GET', path: /^\/api\/shopping-lists$/ },
    { method: 'GET', path: /^\/api\/shopping-list$/ },
    { method: 'POST', path: /^\/api\/shopping-list$/ },
    { method: 'PATCH', path: /^\/api\/shopping-list\/\d+$/ },
  ],
};
export const KNOWN_SCOPES = Object.keys(SCOPES);

export function hashApiToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function apiTokenAllows(scopes: string[], method: string, url: string): boolean {
  return scopes.some(s => (SCOPES[s] ?? []).some(r => r.method === method && r.path.test(url)));
}

export interface ApiTokenHit { id: number; userId: number; name: string; scopes: string[] }

/** The live (not revoked) key behind a presented secret, or null. Stamps last_used_at. */
export async function findApiToken(token: string): Promise<ApiTokenHit | null> {
  if (DEMO_MODE || !token.startsWith(API_TOKEN_PREFIX)) return null;
  const [row] = await adminSql`
    UPDATE api_token SET last_used_at = NOW()
    WHERE token_hash = ${hashApiToken(token)} AND revoked_at IS NULL
    RETURNING id, user_id, name, scopes`;
  return row ? { id: row.id as number, userId: row.user_id as number, name: row.name as string, scopes: row.scopes as string[] } : null;
}

/** Mint a key for a user. The secret is returned once and never stored. */
export async function createApiToken(userId: number, name: string, scopes: string[] = ['einkaufsliste']):
  Promise<{ id: number; token: string; prefix: string }> {
  const token = API_TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  const prefix = token.slice(0, API_TOKEN_PREFIX.length + 6);
  const [row] = await sql`
    INSERT INTO api_token (user_id, name, token_hash, prefix, scopes)
    VALUES (${userId}, ${name}, ${hashApiToken(token)}, ${prefix}, ${scopes})
    RETURNING id`;
  return { id: row.id as number, token, prefix };
}

/** Manage your own keys. Reachable only with a normal login: no scope lists these routes. */
export function apiTokenRoutes(app: FastifyInstance): void {
  if (DEMO_MODE) return;

  app.get('/api/me/api-tokens', async (req) => {
    const rows = await sql`
      SELECT id, name, prefix, scopes, created_at, last_used_at
      FROM api_token WHERE user_id = ${req.user!.id} AND revoked_at IS NULL ORDER BY created_at`;
    return { tokens: rows };
  });

  app.post('/api/me/api-tokens', async (req, reply) => {
    const b = (req.body ?? {}) as { name?: string; scopes?: string[] };
    const name = (b.name ?? '').trim().slice(0, 80);
    if (!name) return reply.code(400).send({ error: 'name required' });
    const scopes = Array.isArray(b.scopes) && b.scopes.length ? b.scopes : ['einkaufsliste'];
    if (!scopes.every(s => KNOWN_SCOPES.includes(s))) return reply.code(400).send({ error: 'unknown scope' });
    return createApiToken(req.user!.id, name, scopes);
  });

  app.delete('/api/me/api-tokens/:id', async (req, reply) => {
    const id = Number((req.params as { id?: string }).id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad id' });
    await sql`UPDATE api_token SET revoked_at = NOW() WHERE id = ${id} AND user_id = ${req.user!.id} AND revoked_at IS NULL`;
    return { ok: true };
  });
}
