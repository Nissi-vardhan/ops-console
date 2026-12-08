import { createHash, randomBytes } from 'crypto';
import { query, queryOne } from '@/lib/db';

// Scoped keys (SC-852): each key can do exactly one thing, named by its scope. Used for
// automations that must not hold the full ops key. Only the hash is stored.
export const SCOPES = {
   'asks:read': 'GET /api/ops/asks (open questions waiting on Nissi, and their count)',
} as const;
export type Scope = keyof typeof SCOPES;

const PREFIX = 'opss_';
const sha = (t: string) => createHash('sha256').update(t).digest('hex');

export async function createScopedKey(name: string, scope: Scope) {
   const token = PREFIX + randomBytes(24).toString('base64url');
   const prefix = token.slice(0, PREFIX.length + 6);
   const r = await queryOne<{ id: string }>(
      'INSERT INTO ops_scoped_keys (name, scope, token_hash, prefix) VALUES ($1, $2, $3, $4) RETURNING id',
      [name, scope, sha(token), prefix]
   );
   return { id: r!.id, name, scope, prefix, token };
}

export async function listScopedKeys() {
   return query<{
      id: string;
      name: string;
      scope: string;
      prefix: string;
      created_at: string;
      last_used_at: string | null;
      revoked_at: string | null;
   }>(
      'SELECT id, name, scope, prefix, created_at, last_used_at, revoked_at FROM ops_scoped_keys ORDER BY created_at DESC'
   );
}

export async function revokeScopedKey(id: string): Promise<boolean> {
   if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
   const r = await query<{ id: string }>(
      'UPDATE ops_scoped_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id',
      [id]
   );
   return r.length > 0;
}

/** True when the request carries a live scoped key for exactly this scope. */
export async function scopedKeyOk(request: Request, scope: Scope): Promise<boolean> {
   const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
   if (!token.startsWith(PREFIX) || token.length < 20) return false;
   const row = await queryOne<{ id: string; last_used_at: string | null }>(
      'SELECT id, last_used_at FROM ops_scoped_keys WHERE token_hash = $1 AND scope = $2 AND revoked_at IS NULL',
      [sha(token), scope]
   );
   if (!row) return false;
   if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > 60_000)
      await query('UPDATE ops_scoped_keys SET last_used_at = now() WHERE id = $1', [row.id]);
   return true;
}
