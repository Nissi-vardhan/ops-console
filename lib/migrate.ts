import { getPool } from '@/lib/db';
import { WORKSPACES } from '@/lib/workspaces';
import { seedAutomationsOnce } from '@/lib/ops-automations';

// Idempotent schema for the standalone ops-console DB (opsdb). Runs on server
// boot via instrumentation.ts. This is the OPS half only — split out of the
// tracker so ops.shortcastle.com owns its own data + accounts.
const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Ops accounts (independent of the tracker). Copied over with existing bcrypt
-- hashes at migration time; managed here going forward.
CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  username      text NOT NULL,
  avatar_url    text,
  plan          text NOT NULL DEFAULT 'free',
  role          text NOT NULL DEFAULT 'member',   -- owner | admin | member | viewer
  ops_access    boolean NOT NULL DEFAULT false,
  must_change_password boolean NOT NULL DEFAULT false,
  active        boolean NOT NULL DEFAULT true,
  created_by    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
UPDATE users SET role = 'owner', ops_access = true WHERE lower(email) = 'nissi@shortcastle.com';
UPDATE users SET role = 'admin' WHERE lower(email) IN ('arun@shortcastle.com', 'raghu@shortcastle.com') AND role = 'member';

CREATE TABLE IF NOT EXISTS ops_projects (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL,
  description      text DEFAULT '',
  status_id        text NOT NULL DEFAULT 'to-do',
  priority_id      text NOT NULL DEFAULT 'no-priority',
  lead_id          uuid REFERENCES users(id) ON DELETE SET NULL,
  health           text NOT NULL DEFAULT 'on-track',
  percent_complete integer NOT NULL DEFAULT 0,
  start_date       date,
  target_date      date,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE SEQUENCE IF NOT EXISTS ops_issue_seq START 1;
CREATE TABLE IF NOT EXISTS ops_issues (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq          bigint NOT NULL DEFAULT nextval('ops_issue_seq'),
  identifier   text UNIQUE,
  title        text NOT NULL,
  description  text NOT NULL DEFAULT '',
  status_id    text NOT NULL DEFAULT 'to-do',
  priority_id  text NOT NULL DEFAULT 'no-priority',
  assignee_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  project_id   uuid REFERENCES ops_projects(id) ON DELETE SET NULL,
  label_ids    text[] NOT NULL DEFAULT '{}',
  rank         text NOT NULL DEFAULT '0|hzzzzz:',
  due_date     date,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  progress     text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ops_issues_status ON ops_issues(status_id);
CREATE INDEX IF NOT EXISTS idx_ops_issues_project ON ops_issues(project_id);

CREATE TABLE IF NOT EXISTS ops_services (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL,
  kind            text NOT NULL DEFAULT 'service',
  url             text,
  owner           text,
  notes           text NOT NULL DEFAULT '',
  expires_at      date,
  last_rotated_at date,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ops_docs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title       text NOT NULL,
  body        text NOT NULL DEFAULT '',
  category    text NOT NULL DEFAULT 'Doc',
  pinned      boolean NOT NULL DEFAULT false,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Full-text search GIN indexes for cross-session "recall" (lib/ops-recall.ts).
-- The to_tsvector expression here MUST match the query's expression verbatim
-- (same regconfig, same column order, same coalesce) or Postgres won't use the
-- index — it then plans an index scan instead of a per-row seq-scan recompute.
CREATE INDEX IF NOT EXISTS idx_ops_docs_fts ON ops_docs
  USING gin (to_tsvector('english', title || ' ' || coalesce(body,'') || ' ' || coalesce(category,'')));
CREATE INDEX IF NOT EXISTS idx_ops_issues_fts ON ops_issues
  USING gin (to_tsvector('english', coalesce(identifier,'') || ' ' || title || ' ' || coalesce(description,'') || ' ' || coalesce(progress,'')));

CREATE TABLE IF NOT EXISTS ops_cadences (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  audience    text NOT NULL DEFAULT '',
  channels    text NOT NULL DEFAULT '',
  status      text NOT NULL DEFAULT 'draft',
  issue_id    uuid REFERENCES ops_issues(id) ON DELETE SET NULL,
  touches     jsonb NOT NULL DEFAULT '[]',
  blockers    jsonb NOT NULL DEFAULT '[]',
  notes       text NOT NULL DEFAULT '',
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ops_embeddings (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_kind  text NOT NULL,
  source_id    uuid NOT NULL,
  ref          text NOT NULL DEFAULT '',
  title        text NOT NULL DEFAULT '',
  category     text NOT NULL DEFAULT '',
  chunk_ix     int  NOT NULL DEFAULT 0,
  content      text NOT NULL DEFAULT '',
  source_hash  text NOT NULL,
  embedding    jsonb NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_kind, source_id, chunk_ix)
);
CREATE INDEX IF NOT EXISTS idx_ops_emb_source ON ops_embeddings(source_kind, source_id);

CREATE TABLE IF NOT EXISTS app_json (
  key        text PRIMARY KEY,
  value      jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Compiled end-of-day updates (one per IST calendar day). content = the clean,
-- copy-ready summary; raw = the deterministic per-task digest it was built from.
CREATE TABLE IF NOT EXISTS ops_daily_updates (
  day          date PRIMARY KEY,
  content      text NOT NULL DEFAULT '',
  raw          text NOT NULL DEFAULT '',
  data         jsonb,   -- structured {sections:[{heading,summary,detail[]}], pending[]}
  edited       boolean NOT NULL DEFAULT false,  -- true once a human saved edits to content
  generated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE ops_daily_updates ADD COLUMN IF NOT EXISTS data jsonb;
ALTER TABLE ops_daily_updates ADD COLUMN IF NOT EXISTS edited boolean NOT NULL DEFAULT false;

-- Google-gated public share links for docs. One link per doc; allowed_emails is
-- the Google-account allow-list a viewer must sign in as to read the doc.
CREATE TABLE IF NOT EXISTS ops_doc_shares (
  token          text PRIMARY KEY,
  doc_id         uuid NOT NULL REFERENCES ops_docs(id) ON DELETE CASCADE,
  allowed_emails text[] NOT NULL DEFAULT '{}',
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (doc_id)
);

-- Feedback threads on docs (and tasks). target_kind = 'doc' | 'issue'. Each
-- comment is attributed by name so Nissi can see who wrote what; reviewers on a
-- shared doc are attributed by their (Google) email.
CREATE TABLE IF NOT EXISTS ops_comments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  target_kind  text NOT NULL,
  target_id    text NOT NULL,
  author_name  text NOT NULL DEFAULT '',
  author_email text NOT NULL DEFAULT '',
  body         text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ops_comments_target ON ops_comments(target_kind, target_id, created_at);

-- File attachments for docs (PDFs etc). Bytes live in object storage (MinIO);
-- this row holds the metadata + object key. Scoped to a doc so the share page
-- can gate access to just that doc's files.
CREATE TABLE IF NOT EXISTS ops_attachments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_id       uuid REFERENCES ops_docs(id) ON DELETE CASCADE,
  filename     text NOT NULL,
  content_type text NOT NULL DEFAULT 'application/octet-stream',
  size         bigint NOT NULL DEFAULT 0,
  object_key   text NOT NULL,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ops_attachments_doc ON ops_attachments(doc_id);

-- The task "Journey": each ops_issue records its work as ordered, checkable steps
-- across 5 phases (plan -> prepare -> execute -> verify -> done). Every step keeps
-- its own completion history (done_at/done_by) so the log is "every step, stored".
CREATE TABLE IF NOT EXISTS ops_task_steps (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id   uuid NOT NULL REFERENCES ops_issues(id) ON DELETE CASCADE,
  phase      text NOT NULL DEFAULT 'plan',    -- plan | prepare | execute | verify | done
  seq        integer NOT NULL DEFAULT 0,      -- order within the phase
  title      text NOT NULL,
  status     text NOT NULL DEFAULT 'pending', -- pending | doing | done | skipped
  note       text NOT NULL DEFAULT '',
  done_at    timestamptz,
  done_by    text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ops_task_steps_issue ON ops_task_steps(issue_id, phase, seq);

-- Denormalised board pointer: the earliest phase with an incomplete step (or
-- 'done' when all steps are complete, NULL when a task has no journey yet).
ALTER TABLE ops_issues ADD COLUMN IF NOT EXISTS current_phase text;

-- Tag a project to one of the fixed workspaces (see lib/workspaces.ts).
ALTER TABLE ops_projects ADD COLUMN IF NOT EXISTS workspace text;

-- Workspace scoping across the console: issues, docs and cadences each carry
-- their own workspace tag (mirroring projects), so a workspace view scopes the
-- whole console. Idempotent ALTERs.
ALTER TABLE ops_issues ADD COLUMN IF NOT EXISTS workspace text;
ALTER TABLE ops_docs ADD COLUMN IF NOT EXISTS workspace text;
ALTER TABLE ops_cadences ADD COLUMN IF NOT EXISTS workspace text;

-- Backfill each issue's workspace from its project once (only where the issue is
-- still untagged and the project has a workspace). Idempotent.
UPDATE ops_issues i SET workspace = p.workspace FROM ops_projects p
  WHERE i.project_id = p.id AND i.workspace IS NULL AND p.workspace IS NOT NULL;

-- Doc review workflow: one stage per doc (review | changes | approved), set by
-- reviewers (on the shared link) or the owner. ops_doc_reviews is the history —
-- every stage change, with the "request changes" note, attributed by name/email.
CREATE TABLE IF NOT EXISTS ops_doc_reviews (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_id       uuid NOT NULL REFERENCES ops_docs(id) ON DELETE CASCADE,
  stage        text NOT NULL,                 -- review | changes | approved
  note         text NOT NULL DEFAULT '',
  author_name  text NOT NULL DEFAULT '',
  author_email text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ops_doc_reviews_doc ON ops_doc_reviews(doc_id, created_at);
ALTER TABLE ops_docs ADD COLUMN IF NOT EXISTS review_stage text;

-- Many-to-many links between docs and tasks (a runbook ↔ the task it documents),
-- surfaced on both the doc detail and the task detail.
CREATE TABLE IF NOT EXISTS ops_doc_links (
  doc_id     uuid NOT NULL REFERENCES ops_docs(id) ON DELETE CASCADE,
  issue_id   uuid NOT NULL REFERENCES ops_issues(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, issue_id)
);
CREATE INDEX IF NOT EXISTS idx_ops_doc_links_issue ON ops_doc_links(issue_id);

-- Append-only daily standup: each session posts what it worked on (via the ops
-- standup CLI), and the nightly daily-update agent compiles the day's entries.
CREATE TABLE IF NOT EXISTS ops_standup (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  day        date NOT NULL,
  session    text NOT NULL DEFAULT '',
  author     text NOT NULL DEFAULT '',
  text       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ops_standup_day ON ops_standup(day, created_at);
-- Full session id + cwd so a past update can hand back a claude --resume command.
ALTER TABLE ops_standup ADD COLUMN IF NOT EXISTS session_id text;
ALTER TABLE ops_standup ADD COLUMN IF NOT EXISTS cwd text;

-- Workspace tags for n8n workflows. Workflows are read LIVE from n8n (no ops
-- row), so their workspace tag persists here keyed by the n8n workflow id.
CREATE TABLE IF NOT EXISTS ops_workflow_workspace (
  workflow_id text PRIMARY KEY,
  workspace   text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Per-workspace membership + RBAC. A user is a member of a workspace (can access
-- it) with a per-workspace role. Owner always has access to everything and is
-- not gated by this table. The one-time seed below gives a fresh database's users
-- all six original workspaces; after that, access is managed only via the UI.
CREATE TABLE IF NOT EXISTS ops_workspace_members (
  workspace  text NOT NULL,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       text NOT NULL DEFAULT 'member',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace, user_id)
);
CREATE INDEX IF NOT EXISTS idx_ops_workspace_members_user ON ops_workspace_members(user_id);

-- One-time seed: on a FRESH database, every user with ops_access becomes a member
-- of all six original workspaces, carrying their global users.role as the
-- workspace role. It used to run on every boot, which re-granted access removed
-- in the UI after each deploy; now it runs only while the membership table is
-- empty and leaves a marker, so later boots never touch memberships. New users
-- get their workspaces from the Users → Manage dialog.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_json WHERE key = 'migr:workspace-members-seeded') THEN
    IF NOT EXISTS (SELECT 1 FROM ops_workspace_members) THEN
      INSERT INTO ops_workspace_members (workspace, user_id, role)
      SELECT w.slug, u.id, u.role
      FROM (VALUES
        ('chesslang'), ('prolearnr'), ('bytechess'),
        ('chessmethod'), ('trainerdb'), ('shortcastle')
      ) AS w(slug)
      CROSS JOIN users u
      WHERE u.ops_access = true
      ON CONFLICT (workspace, user_id) DO NOTHING;
    END IF;
    INSERT INTO app_json (key, value) VALUES ('migr:workspace-members-seeded', 'true');
  END IF;
END $$;

-- Interns: tracked people with NO console login (not rows in users). Nissi sends
-- each one a daily task message by hand and gets an end-of-day summary back on
-- Lark; the console records the assignment, messages sent, the EOD summaries and
-- Nissi's reviews — each with the real time it happened (the at column, backfillable;
-- shown in IST). One open task per intern, enforced by the partial index.
CREATE TABLE IF NOT EXISTS ops_interns (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  workspace  text NOT NULL DEFAULT 'trainerdb',
  active     boolean NOT NULL DEFAULT true,
  notes      text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ops_interns_name ON ops_interns (lower(name));
CREATE TABLE IF NOT EXISTS ops_intern_tasks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intern_id    uuid NOT NULL REFERENCES ops_interns(id) ON DELETE CASCADE,
  issue_id     uuid NOT NULL REFERENCES ops_issues(id) ON DELETE CASCADE,
  backlog_code text NOT NULL DEFAULT '',
  priority     text NOT NULL DEFAULT '',            -- P0 | P1 | P2 (from the backlog)
  assigned_at  timestamptz NOT NULL DEFAULT now(),
  closed_at    timestamptz
);
-- (was: one open task per intern; removed 19 Oct 2026, SC-404 — see LARK_INBOX_SQL)
CREATE TABLE IF NOT EXISTS ops_intern_events (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intern_task_id uuid NOT NULL REFERENCES ops_intern_tasks(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('sent', 'start', 'eod', 'review')),
  at             timestamptz NOT NULL DEFAULT now(),  -- when it happened
  body           text NOT NULL DEFAULT '',
  file           text NOT NULL DEFAULT '',
  rating         smallint CHECK (rating BETWEEN 1 AND 5),
  outcome        text CHECK (outcome IN ('continue', 'changes', 'approve')),
  doc_id         uuid REFERENCES ops_docs(id) ON DELETE SET NULL,
  created_by     text NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now()    -- when it was recorded
);
CREATE INDEX IF NOT EXISTS idx_ops_intern_events_task ON ops_intern_events (intern_task_id, at);

-- Legacy 'tester' account is gone for good; stray role values fall back to
-- viewer and the CHECKs keep it that way.
DELETE FROM users WHERE lower(username) = 'tester' OR lower(email) LIKE 'tester@%';
UPDATE users SET role = 'viewer' WHERE role NOT IN ('owner', 'admin', 'member', 'viewer');
UPDATE ops_workspace_members SET role = 'viewer' WHERE role NOT IN ('owner', 'admin', 'member', 'viewer');
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_role_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('owner', 'admin', 'member', 'viewer'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ops_ws_role_check') THEN
    ALTER TABLE ops_workspace_members ADD CONSTRAINT ops_ws_role_check CHECK (role IN ('owner', 'admin', 'member', 'viewer'));
  END IF;
END $$;
`;

// Per-workspace task ids: OPS-<n> → <prefix>-<n> (same number, product prefix,
// e.g. OPS-15 → CLO-15). The original id is kept in legacy_identifier so old
// links, notes and session records that say OPS-<n> still resolve. Only rows
// still named OPS-<n> with a known workspace are touched, so this is a no-op
// after the first boot; later workspace moves re-key in updateOpsIssue.
const prefixCase = WORKSPACES.map((w) => `WHEN '${w.slug}' THEN '${w.prefix}'`).join(' ');
const IDENTIFIER_SQL = `
ALTER TABLE ops_issues ADD COLUMN IF NOT EXISTS legacy_identifier text;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ops_issues_legacy_identifier
  ON ops_issues (upper(legacy_identifier)) WHERE legacy_identifier IS NOT NULL;
UPDATE ops_issues
   SET legacy_identifier = identifier,
       identifier = (CASE workspace ${prefixCase} END) || '-' || substring(identifier FROM 5)
 WHERE identifier ~ '^OPS-[0-9]+$'
   AND workspace IN (${WORKSPACES.map((w) => `'${w.slug}'`).join(', ')});

-- Chesslang One (added 2026-09-24) starts with Chesslang's members — once, via a
-- marker, so access removed later in the UI isn't re-granted on every boot.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_json WHERE key = 'migr:chesslang-one-members') THEN
    INSERT INTO ops_workspace_members (workspace, user_id, role)
    SELECT 'chesslang-one', user_id, role FROM ops_workspace_members WHERE workspace = 'chesslang'
    ON CONFLICT (workspace, user_id) DO NOTHING;
    INSERT INTO app_json (key, value) VALUES ('migr:chesslang-one-members', 'true');
  END IF;
END $$;
`;

// Trio + ownership on tasks (2026-10-08). trio = Nissi · Arun · Jarvis work,
// separable from every other session's; owner_session = the Claude session
// doing it; requested_by = nissi | arun | jarvis; waiting_on = nissi | arun while
// blocked on them. The [TRIO]-title backfill runs once (marker), so turning trio
// off later sticks.
const TASK_META_SQL = `
ALTER TABLE ops_issues ADD COLUMN IF NOT EXISTS trio boolean NOT NULL DEFAULT false;
ALTER TABLE ops_issues ADD COLUMN IF NOT EXISTS owner_session text;
ALTER TABLE ops_issues ADD COLUMN IF NOT EXISTS requested_by text;
ALTER TABLE ops_issues ADD COLUMN IF NOT EXISTS waiting_on text;
CREATE INDEX IF NOT EXISTS idx_ops_issues_trio ON ops_issues (updated_at DESC) WHERE trio;
CREATE INDEX IF NOT EXISTS idx_ops_issues_updated ON ops_issues (updated_at DESC);
-- Parent / sub-tasks (2026-10-13, SC-299): one piece of work done by several
-- sessions = one parent task with a sub-task per session. One level only.
ALTER TABLE ops_issues ADD COLUMN IF NOT EXISTS parent_id uuid REFERENCES ops_issues(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_ops_issues_parent ON ops_issues (parent_id) WHERE parent_id IS NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_json WHERE key = 'migr:trio-title-backfill') THEN
    UPDATE ops_issues SET trio = true WHERE title ILIKE '[TRIO]%' AND NOT trio;
    INSERT INTO app_json (key, value) VALUES ('migr:trio-title-backfill', 'true');
  END IF;
END $$;
`;

// Automation tab (2026-10-08, SC-255): what runs while nobody is watching.
// automations = the registry (seeded once from AUTOMATIONS.md §3, edited in the
// UI); automation_runs = run history the console keeps itself for 90 days
// (n8n keeps ~15 h); n8n_workflows = cached workflow meta (active, schedule,
// timezone); automation_status_log = status changes ("while you were away");
// automation_risks = AUTOMATIONS.md §5 checklist.
const AUTOMATION_SQL = `
CREATE TABLE IF NOT EXISTS automations (
  id            text PRIMARY KEY,
  product       text NOT NULL,
  category      text NOT NULL DEFAULT 'General',
  name          text NOT NULL,
  what          text NOT NULL DEFAULT '',
  trigger_text  text NOT NULL DEFAULT '',
  kind          text NOT NULL DEFAULT 'event' CHECK (kind IN ('schedule', 'event', 'manual')),
  cadence_min   integer,
  customer      text NOT NULL DEFAULT 'no' CHECK (customer IN ('yes', 'group', 'no')),
  money         text NOT NULL DEFAULT '',
  where_text    text NOT NULL DEFAULT '',
  n8n_ids       text[] NOT NULL DEFAULT '{}',
  feed          text NOT NULL DEFAULT '',
  watched_by    text NOT NULL DEFAULT '',
  owner         text NOT NULL DEFAULT '',
  intended_off  boolean NOT NULL DEFAULT false,
  doc_status    text NOT NULL DEFAULT '',
  notes         text NOT NULL DEFAULT '',
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_automations_n8n ON automations USING gin (n8n_ids);
CREATE TABLE IF NOT EXISTS automation_runs (
  id            bigserial PRIMARY KEY,
  source        text NOT NULL,
  source_ref    text NOT NULL,
  automation_id text REFERENCES automations(id) ON DELETE SET NULL,
  workflow_id   text,
  started_at    timestamptz NOT NULL,
  finished_at   timestamptz,
  status        text NOT NULL,
  error_text    text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, source_ref)
);
CREATE INDEX IF NOT EXISTS idx_automation_runs_wf ON automation_runs (workflow_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_runs_auto ON automation_runs (automation_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_runs_started ON automation_runs (started_at DESC);
CREATE TABLE IF NOT EXISTS n8n_workflows (
  id            text PRIMARY KEY,
  name          text NOT NULL DEFAULT '',
  active        boolean NOT NULL DEFAULT false,
  crons         text[] NOT NULL DEFAULT '{}',
  tz            text NOT NULL DEFAULT '',
  saves_success boolean NOT NULL DEFAULT true,
  archived      boolean NOT NULL DEFAULT false,
  refreshed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS automation_status_log (
  id            bigserial PRIMARY KEY,
  automation_id text NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  at            timestamptz NOT NULL DEFAULT now(),
  from_status   text NOT NULL DEFAULT '',
  to_status     text NOT NULL,
  reason        text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_automation_status_log_at ON automation_status_log (at DESC);
CREATE TABLE IF NOT EXISTS automation_risks (
  id         text PRIMARY KEY,
  priority   text NOT NULL,
  risk       text NOT NULL,
  impact     text NOT NULL DEFAULT '',
  owner      text NOT NULL DEFAULT '',
  decision   text NOT NULL DEFAULT '',
  done_at    timestamptz,
  done_by    text NOT NULL DEFAULT '',
  note       text NOT NULL DEFAULT ''
);
`;

// Intern API (2026-10-14, TDB-67): an intern works his assigned tasks and his
// KB docs through a personal API key (no console login). Task PDFs attach to the
// task; his KB docs live in the workspace KB marked as his and start "in review";
// his task updates (start / progress / stuck / unstuck / close) are logged and
// mirrored to his Lark group. Ratings/reviews stay internal (ops_intern_events).
const INTERN_API_SQL = `
ALTER TABLE ops_attachments ADD COLUMN IF NOT EXISTS issue_id uuid REFERENCES ops_issues(id) ON DELETE CASCADE;
ALTER TABLE ops_attachments ADD COLUMN IF NOT EXISTS intern_id uuid REFERENCES ops_interns(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_ops_attachments_issue ON ops_attachments(issue_id) WHERE issue_id IS NOT NULL;
ALTER TABLE ops_docs ADD COLUMN IF NOT EXISTS author_intern_id uuid REFERENCES ops_interns(id) ON DELETE SET NULL;
-- Docs an owner explicitly shares with interns (others stay internal, approved or not).
ALTER TABLE ops_docs ADD COLUMN IF NOT EXISTS intern_visible boolean NOT NULL DEFAULT false;
ALTER TABLE ops_interns ADD COLUMN IF NOT EXISTS lark_webhook text NOT NULL DEFAULT '';
ALTER TABLE ops_interns ADD COLUMN IF NOT EXISTS lark_secret text NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS ops_intern_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intern_id    uuid NOT NULL REFERENCES ops_interns(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,
  prefix       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE TABLE IF NOT EXISTS ops_intern_updates (
  id         bigserial PRIMARY KEY,
  intern_id  uuid NOT NULL REFERENCES ops_interns(id) ON DELETE CASCADE,
  issue_id   uuid NOT NULL REFERENCES ops_issues(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('start', 'progress', 'stuck', 'unstuck', 'close')),
  text       text NOT NULL DEFAULT '',
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ops_intern_updates_issue ON ops_intern_updates(issue_id, at);
`;

// Lark group inbox (2026-10-14, TDB-72): a Lark app bot in each intern's group
// pushes every message to /api/lark/events. Messages are kept here and noted on
// the intern's task (the last task posted with `ops lark --task`, else his open one).
const LARK_INBOX_SQL = `
ALTER TABLE ops_interns ADD COLUMN IF NOT EXISTS lark_chat_id text NOT NULL DEFAULT '';
ALTER TABLE ops_interns ADD COLUMN IF NOT EXISTS lark_task_id uuid REFERENCES ops_issues(id) ON DELETE SET NULL;
CREATE TABLE IF NOT EXISTS ops_lark_messages (
  id          bigserial PRIMARY KEY,
  event_id    text NOT NULL UNIQUE,
  message_id  text NOT NULL DEFAULT '',
  chat_id     text NOT NULL,
  chat_name   text NOT NULL DEFAULT '',
  intern_id   uuid REFERENCES ops_interns(id) ON DELETE SET NULL,
  issue_id    uuid REFERENCES ops_issues(id) ON DELETE SET NULL,
  sender_id   text NOT NULL DEFAULT '',
  sender_name text NOT NULL DEFAULT '',
  msg_type    text NOT NULL DEFAULT 'text',
  text        text NOT NULL DEFAULT '',
  sent_at     timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ops_lark_messages_chat ON ops_lark_messages(chat_id, sent_at);
CREATE INDEX IF NOT EXISTS idx_ops_lark_messages_intern ON ops_lark_messages(intern_id, sent_at);
-- KB staging/production (2026-10-16, SC-356): production = review_stage 'approved'; an edit to a
-- production doc is a staged draft (draft_of = that doc) that replaces it when promoted.
ALTER TABLE ops_docs ADD COLUMN IF NOT EXISTS draft_of uuid REFERENCES ops_docs(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ops_docs_draft_of ON ops_docs(draft_of) WHERE draft_of IS NOT NULL;
-- Ask (SC-368): team questions answered from the KB. Unanswered ones are KB gaps for Nissi.
-- SC-404 (19 Oct): interns can hold several open tasks; a task can still have only one open assignment.
DROP INDEX IF EXISTS idx_ops_intern_tasks_one_open;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ops_intern_tasks_issue_open ON ops_intern_tasks (issue_id) WHERE closed_at IS NULL;
CREATE TABLE IF NOT EXISTS ops_kb_questions (
  id          bigserial PRIMARY KEY,
  question    text NOT NULL,
  workspace   text NOT NULL DEFAULT 'all',
  staging     boolean NOT NULL DEFAULT false,
  answered    boolean NOT NULL DEFAULT false,
  answer      text NOT NULL DEFAULT '',
  source_ids  uuid[] NOT NULL DEFAULT '{}',
  asked_by    text NOT NULL DEFAULT '',
  resolved_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ops_kb_questions_gaps ON ops_kb_questions(created_at DESC) WHERE NOT answered AND resolved_at IS NULL;-- Review corrections (21 Oct 2026): a reviewer can fix a review's rating and notes, even after the
-- task closed. The first correction keeps the original rating/notes; edited_* say who and when.
ALTER TABLE ops_intern_events ADD COLUMN IF NOT EXISTS edited_at timestamptz;
ALTER TABLE ops_intern_events ADD COLUMN IF NOT EXISTS edited_by text NOT NULL DEFAULT '';
ALTER TABLE ops_intern_events ADD COLUMN IF NOT EXISTS original jsonb;-- Intern login (SC-430, 21 Oct 2026): a username + password per intern for the limited page on the
-- intern host. Nissi creates/resets it; password_set_at changes on every reset or disable, which
-- signs out existing sessions.
ALTER TABLE ops_interns ADD COLUMN IF NOT EXISTS login_name text;
ALTER TABLE ops_interns ADD COLUMN IF NOT EXISTS password_hash text;
ALTER TABLE ops_interns ADD COLUMN IF NOT EXISTS password_set_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ops_interns_login ON ops_interns (lower(login_name)) WHERE login_name IS NOT NULL;-- KB audiences (SC-436, 22 Oct 2026): one KB, each article labelled for who reads it.
-- 'support' = product facts the bots may say (served by /api/kb); 'marketing' = positioning, personas,
-- demo scripts, competitor notes, campaign ideas — for the team only, never served to bots.
ALTER TABLE ops_docs ADD COLUMN IF NOT EXISTS kb_audience text NOT NULL DEFAULT 'support';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ops_docs_kb_audience_check') THEN
    ALTER TABLE ops_docs ADD CONSTRAINT ops_docs_kb_audience_check CHECK (kb_audience IN ('support', 'marketing'));
  END IF;
END $$;
ALTER TABLE ops_kb_questions ADD COLUMN IF NOT EXISTS audience text NOT NULL DEFAULT 'support';-- KB push keys (SC-437, 22 Oct 2026): an outside team pushes its own KB articles into ONE
-- workspace. A key can only create/update KB docs there (always staging; an update to a live
-- article becomes a staged edit). Owners create and revoke keys; only the hash is stored.
CREATE TABLE IF NOT EXISTS ops_kb_push_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace    text NOT NULL,
  label        text NOT NULL DEFAULT '',
  prefix       text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  created_by   text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
-- The pusher's own id for an article, so pushing the same ref again updates it.
ALTER TABLE ops_docs ADD COLUMN IF NOT EXISTS external_ref text;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ops_docs_external_ref
  ON ops_docs (workspace, external_ref) WHERE external_ref IS NOT NULL AND draft_of IS NULL;
`;

// Member keys for the Task API (TDB-277, 13 Nov 2026): an employee with a console account
// (e.g. Sai) uses the same /v1 API as interns, scoped to one workspace and to the tasks
// assigned to him in the console. No intern record, ratings or timing stats.
const MEMBER_API_SQL = `
CREATE TABLE IF NOT EXISTS ops_user_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace    text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  prefix       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
ALTER TABLE ops_intern_updates ALTER COLUMN intern_id DROP NOT NULL;
ALTER TABLE ops_intern_updates ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE CASCADE;
`;

// "Needs you" (SC-847, 8 Dec 2026): a session asks Nissi one short question on a task, with
// answer options; Nissi answers on the /needs-you page. Each row is also the answer log.
const ASKS_SQL = `
CREATE TABLE IF NOT EXISTS ops_asks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id      uuid NOT NULL REFERENCES ops_issues(id) ON DELETE CASCADE,
  question      text NOT NULL,
  options       text[] NOT NULL DEFAULT '{}',
  asked_by      text NOT NULL DEFAULT '',
  asked_at      timestamptz NOT NULL DEFAULT now(),
  answer_option text,
  answer_text   text,
  answered_by   text,
  answered_at   timestamptz
);
CREATE INDEX IF NOT EXISTS idx_ops_asks_open ON ops_asks(asked_at) WHERE answered_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ops_asks_issue ON ops_asks(issue_id);
`;

// Scoped keys (SC-852, 8 Dec 2026): narrow, read-only keys for automations (e.g. the n8n
// "Needs you" digest), instead of handing out the full ops key. Stored hashed; revocable.
const SCOPED_KEYS_SQL = `
CREATE TABLE IF NOT EXISTS ops_scoped_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  scope        text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  prefix       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
`;

let migrated = false;

export async function runMigrations(): Promise<void> {
   if (migrated) return;
   const pool = getPool();
   await pool.query(SCHEMA_SQL);
   await pool.query(IDENTIFIER_SQL);
   await pool.query(TASK_META_SQL);
   await pool.query(AUTOMATION_SQL);
   await pool.query(INTERN_API_SQL);
   await pool.query(LARK_INBOX_SQL);
   await pool.query(MEMBER_API_SQL);
   await pool.query(ASKS_SQL);
   await pool.query(SCOPED_KEYS_SQL);
   await seedAutomationsOnce();
   migrated = true;
   console.log('[migrate] ops schema ensured');
}
