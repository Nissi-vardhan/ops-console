import { NextResponse } from 'next/server';
import { getOpsUser } from '@/lib/ops-session';
import { AskError, answerAsk } from '@/lib/ops-asks';

// POST /api/ops/asks/:askId/answer { option?, text? } — Nissi answers (SC-847).
// Signed-in owner only: no session or ops key can answer on her behalf.
export async function POST(request: Request, { params }: { params: Promise<{ askId: string }> }) {
   const me = await getOpsUser();
   if (!me) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
   if (me.role !== 'owner') return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
   const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
   try {
      return NextResponse.json(
         await answerAsk((await params).askId, body, me.username || me.email)
      );
   } catch (e) {
      if (e instanceof AskError)
         return NextResponse.json({ error: e.message }, { status: e.status });
      throw e;
   }
}
