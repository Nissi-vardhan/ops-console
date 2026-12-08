import { query, queryOne } from '@/lib/db';
import { appendIssueProgress } from '@/lib/ops-data';

// "Needs you" (SC-847): one short question per task for Nissi, with answer options.
// Asking marks the task blocked / waiting on Nissi; answering writes "Nissi: <answer>" as a task
// note, keeps the answer on the ask row (the log) and moves the task back to in progress.

export class AskError extends Error {
   constructor(
      message: string,
      public status = 400
   ) {
      super(message);
   }
}

export interface OpenAsk {
   id: string;
   issue_id: string;
   identifier: string;
   title: string;
   workspace: string | null;
   question: string;
   options: string[];
   asked_by: string;
   asked_at: string;
}

export async function createAsk(
   issueId: string,
   input: { question?: unknown; options?: unknown; session?: unknown }
): Promise<OpenAsk> {
   const question = typeof input.question === 'string' ? input.question.trim() : '';
   if (question.length < 5) throw new AskError('question is required (one short sentence)');
   if (question.length > 300) throw new AskError('keep the question under 300 characters');
   const raw = Array.isArray(input.options)
      ? input.options
      : typeof input.options === 'string'
        ? input.options.split(',')
        : [];
   const options = raw
      .map((o) => String(o).trim())
      .filter(Boolean)
      .slice(0, 6);
   if (options.some((o) => o.length > 40))
      throw new AskError('each option must be under 40 characters');
   const session = typeof input.session === 'string' ? input.session.slice(0, 80) : '';
   // One open question per task: a new ask replaces the old one.
   await query('DELETE FROM ops_asks WHERE issue_id = $1 AND answered_at IS NULL', [issueId]);
   const row = await queryOne<{ id: string }>(
      'INSERT INTO ops_asks (issue_id, question, options, asked_by) VALUES ($1, $2, $3, $4) RETURNING id',
      [issueId, question, options, session]
   );
   await query(
      "UPDATE ops_issues SET status_id = 'blocked', waiting_on = 'nissi', updated_at = now() WHERE id = $1",
      [issueId]
   );
   await appendIssueProgress(
      issueId,
      `Asked Nissi: ${question}${options.length ? ` [${options.join(' / ')}]` : ''}`,
      null,
      session || null
   );
   return (await openAsks()).find((a) => a.id === row!.id)!;
}

export async function openAsks(): Promise<OpenAsk[]> {
   return query<OpenAsk>(
      `SELECT a.id, a.issue_id::text, i.identifier, i.title, i.workspace, a.question, a.options,
              a.asked_by, a.asked_at
         FROM ops_asks a JOIN ops_issues i ON i.id = a.issue_id
        WHERE a.answered_at IS NULL
        ORDER BY a.asked_at ASC`
   );
}

export async function openAskCount(): Promise<number> {
   const r = await queryOne<{ n: string }>(
      'SELECT COUNT(*)::text AS n FROM ops_asks WHERE answered_at IS NULL'
   );
   return Number(r?.n ?? 0);
}

export async function answerAsk(
   askId: string,
   input: { option?: unknown; text?: unknown },
   by: string
): Promise<{ identifier: string; note: string }> {
   if (!/^[0-9a-f-]{36}$/i.test(askId)) throw new AskError('not found', 404);
   const ask = await queryOne<{ issue_id: string; options: string[]; answered_at: string | null }>(
      'SELECT issue_id::text, options, answered_at FROM ops_asks WHERE id = $1',
      [askId]
   );
   if (!ask) throw new AskError('not found', 404);
   if (ask.answered_at) throw new AskError('already answered', 409);
   const option = typeof input.option === 'string' ? input.option.trim() : '';
   const text = typeof input.text === 'string' ? input.text.trim().slice(0, 2000) : '';
   if (option && !ask.options.includes(option)) throw new AskError('unknown option');
   if (!option && !text) throw new AskError('pick an option or write an answer');
   await query(
      `UPDATE ops_asks SET answer_option = $2, answer_text = $3, answered_by = $4, answered_at = now()
        WHERE id = $1`,
      [askId, option || null, text || null, by]
   );
   const note = `Nissi: ${[option, text].filter(Boolean).join(' — ')}`;
   // Back to work, unless someone has already moved the task on.
   await query(
      `UPDATE ops_issues SET status_id = 'in-progress', waiting_on = NULL, updated_at = now()
        WHERE id = $1 AND status_id = 'blocked' AND waiting_on = 'nissi'`,
      [ask.issue_id]
   );
   const issue = await appendIssueProgress(ask.issue_id, note, null, 'needs-you');
   return { identifier: issue?.identifier ?? '', note };
}
