import { NextResponse } from 'next/server';
import { requireStaff } from '@/lib/ops-guard';
import { openAskCount, openAsks } from '@/lib/ops-asks';

// GET /api/ops/asks — the open questions waiting on Nissi, oldest first (SC-847).
// ?count=1 returns only { count } (the nav badge). Owner/admin, or the ops key (e.g. a daily
// Lark summary from n8n).
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
   const denied = await requireStaff(request);
   if (denied) return denied;
   if (new URL(request.url).searchParams.get('count') === '1')
      return NextResponse.json({ count: await openAskCount() });
   return NextResponse.json({ asks: await openAsks() });
}
