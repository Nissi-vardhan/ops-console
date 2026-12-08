'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { workspaceBySlug } from '@/lib/workspaces';

// "Needs you" (SC-847): the questions sessions asked Nissi, oldest first. One tap on an option
// (or a typed answer) saves "Nissi: <answer>" on the task and puts the task back to work.

interface Ask {
   id: string;
   identifier: string;
   title: string;
   workspace: string | null;
   question: string;
   options: string[];
   asked_by: string;
   asked_at: string;
}

function waited(iso: string): string {
   const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
   if (min < 60) return `${min} min`;
   const h = Math.floor(min / 60);
   if (h < 24) return `${h} h`;
   const d = Math.floor(h / 24);
   return `${d} day${d === 1 ? '' : 's'}${h % 24 ? ` ${h % 24} h` : ''}`;
}

function AskCard({
   ask,
   orgId,
   onDone,
}: {
   ask: Ask;
   orgId: string;
   onDone: (id: string) => void;
}) {
   const [text, setText] = useState('');
   const [busy, setBusy] = useState(false);
   const product = workspaceBySlug(ask.workspace)?.name ?? ask.workspace ?? '–';
   const days = (Date.now() - new Date(ask.asked_at).getTime()) / 86400000;

   const send = async (option?: string) => {
      setBusy(true);
      const r = await fetch(`/api/ops/asks/${ask.id}/answer`, {
         method: 'POST',
         headers: { 'Content-Type': 'application/json' },
         body: JSON.stringify({ option, text }),
      }).catch(() => null);
      const d = r ? await r.json().catch(() => null) : null;
      setBusy(false);
      if (!r?.ok) return toast.error(d?.error || 'Could not save. Try again.');
      toast.success(`Answered ${ask.identifier}`);
      onDone(ask.id);
   };

   return (
      <li className="rounded-xl border bg-background p-4">
         <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <Link
               href={`/${orgId}/issue/${ask.identifier}`}
               className="font-medium text-foreground hover:underline"
            >
               {ask.identifier}
            </Link>
            <span>· {product}</span>
            {ask.asked_by && <span>· asked by {ask.asked_by}</span>}
            <span className={days >= 2 ? 'font-medium text-red-600 dark:text-red-400' : ''}>
               · waiting {waited(ask.asked_at)}
            </span>
         </div>
         <p className="text-[15px] font-medium leading-snug">{ask.question}</p>
         <p className="mt-0.5 truncate text-xs text-muted-foreground">{ask.title}</p>
         {ask.options.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-2">
               {ask.options.map((o) => (
                  <Button key={o} className="min-w-16" disabled={busy} onClick={() => send(o)}>
                     {o}
                  </Button>
               ))}
            </div>
         )}
         <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
            <Textarea
               value={text}
               onChange={(e) => setText(e.target.value)}
               placeholder={
                  ask.options.length
                     ? 'Add a note (optional), then tap an option or Send'
                     : 'Your answer'
               }
               className="min-h-[44px] flex-1 text-sm"
               rows={2}
            />
            <Button
               size="sm"
               variant="outline"
               disabled={busy || !text.trim()}
               onClick={() => send()}
            >
               Send
            </Button>
         </div>
      </li>
   );
}

export function NeedsYouView() {
   const { orgId } = useParams<{ orgId: string }>();
   const [asks, setAsks] = useState<Ask[] | null>(null);
   const [error, setError] = useState('');

   const load = useCallback(async () => {
      const r = await fetch('/api/ops/asks', { cache: 'no-store' }).catch(() => null);
      if (!r?.ok)
         return setError(r?.status === 403 ? 'Only the owner sees this page.' : 'Could not load.');
      setAsks((await r.json()).asks ?? []);
   }, []);
   useEffect(() => {
      load();
   }, [load]);

   const done = (id: string) => {
      setAsks((a) => (a ?? []).filter((x) => x.id !== id));
      window.dispatchEvent(new Event('ops-asks-changed'));
   };

   return (
      <div className="mx-auto w-full max-w-2xl px-4 py-6">
         <p className="mb-4 text-sm text-muted-foreground">
            Questions the sessions are waiting on you for, oldest first. Your answer goes on the
            task as a note, and the session picks it up from there.
         </p>
         {error && <p className="text-sm text-red-600">{error}</p>}
         {!error && asks === null && <p className="text-sm text-muted-foreground">Loading…</p>}
         {asks && asks.length === 0 && (
            <p className="rounded-xl border bg-background p-6 text-center text-sm text-muted-foreground">
               Nothing is waiting on you.
            </p>
         )}
         {asks && asks.length > 0 && (
            <ul className="flex flex-col gap-3">
               {asks.map((a) => (
                  <AskCard key={a.id} ask={a} orgId={orgId} onDone={done} />
               ))}
            </ul>
         )}
      </div>
   );
}
