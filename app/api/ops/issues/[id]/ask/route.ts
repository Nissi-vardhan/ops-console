import { NextResponse } from 'next/server';
import { requireRole, issueAccessDenied } from '@/lib/ops-guard';
import { resolveOpsIssueId } from '@/lib/ops-data';
import { AskError, createAsk } from '@/lib/ops-asks';

// POST /api/ops/issues/:id/ask { question, options?: string[] | "Yes,No", session? }
// Asks Nissi one short question on this task (SC-847). The task becomes blocked, waiting on Nissi,
// and the question shows on the /needs-you page until she answers.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
   const denied = await requireRole(request, 'member');
   if (denied) return denied;
   const id = await resolveOpsIssueId((await params).id);
   if (!id) return NextResponse.json({ error: 'Task not found' }, { status: 404 });
   const forbidden = await issueAccessDenied(id);
   if (forbidden) return forbidden;
   const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
   try {
      return NextResponse.json({ ask: await createAsk(id, body) }, { status: 201 });
   } catch (e) {
      if (e instanceof AskError)
         return NextResponse.json({ error: e.message }, { status: e.status });
      throw e;
   }
}
