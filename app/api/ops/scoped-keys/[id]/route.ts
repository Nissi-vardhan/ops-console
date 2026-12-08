import { NextResponse } from 'next/server';
import { requireStaff } from '@/lib/ops-guard';
import { revokeScopedKey } from '@/lib/ops-scoped-keys';

// DELETE /api/ops/scoped-keys/:id — revoke a scoped key (stops at once). Owner/admin or the ops key.
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
   const denied = await requireStaff(request);
   if (denied) return denied;
   return (await revokeScopedKey((await params).id))
      ? NextResponse.json({ ok: true })
      : NextResponse.json({ error: 'key not found or already revoked' }, { status: 404 });
}
