import { NextResponse } from 'next/server';
import { requireStaff } from '@/lib/ops-guard';
import { createScopedKey, listScopedKeys, SCOPES, type Scope } from '@/lib/ops-scoped-keys';

// /api/ops/scoped-keys (SC-852). GET: the keys (prefix only). POST { name, scope }: a new key;
// the full token is in the response ONCE. Owner/admin or the ops key.
export async function GET(request: Request) {
   const denied = await requireStaff(request);
   if (denied) return denied;
   return NextResponse.json({ keys: await listScopedKeys(), scopes: SCOPES });
}

export async function POST(request: Request) {
   const denied = await requireStaff(request);
   if (denied) return denied;
   const b = (await request.json().catch(() => ({}))) as { name?: string; scope?: string };
   const name = typeof b.name === 'string' ? b.name.trim().slice(0, 80) : '';
   if (!name) return NextResponse.json({ error: 'name is required' }, { status: 400 });
   if (!b.scope || !(b.scope in SCOPES))
      return NextResponse.json(
         { error: `scope must be one of: ${Object.keys(SCOPES).join(', ')}` },
         { status: 400 }
      );
   return NextResponse.json(await createScopedKey(name, b.scope as Scope), { status: 201 });
}
