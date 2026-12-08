import { NextResponse } from 'next/server';
import { requireStaff } from '@/lib/ops-guard';
import { openAskCount, openAsks } from '@/lib/ops-asks';
import { scopedKeyOk } from '@/lib/ops-scoped-keys';

// GET /api/ops/asks — the open questions waiting on Nissi, oldest first (SC-847).
// ?count=1 returns only { count } (the nav badge). Owner/admin, or the ops key (e.g. a daily
// Lark summary from n8n), or a scoped 'asks:read' key.
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
   // A scoped 'asks:read' key (SC-852, the n8n digest) may read this and nothing else.
   if (!(await scopedKeyOk(request, 'asks:read'))) {
      const denied = await requireStaff(request);
      if (denied) return denied;
   }
   if (new URL(request.url).searchParams.get('count') === '1')
      return NextResponse.json({ count: await openAskCount() });
   return NextResponse.json({ asks: await openAsks() });
}
