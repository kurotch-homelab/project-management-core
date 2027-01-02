-- Adds report materials and generation by the owner's devices. Existing jobs keep their rows and
-- read as drafts made from bullets. Apply after sync/003_device_pairing.sql to use materials.
CREATE TABLE public.report_materials (
  scope text NOT NULL,
  id text COLLATE "C" NOT NULL CHECK (id ~ '^[0-9a-f]{64}$'),
  device_id text NOT NULL,
  workspace text COLLATE "C" NOT NULL CHECK (char_length(workspace) BETWEEN 1 AND 200),
  at timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('request','reply','commit')),
  session text NOT NULL,
  -- NULL after the owner deleted it. The ID stays until it expires, so another device cannot bring the text back.
  text text CHECK (char_length(text) BETWEEN 1 AND 4000),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (scope, id)
);
CREATE INDEX report_materials_time ON public.report_materials (scope, at);
CREATE INDEX report_materials_workspace ON public.report_materials (scope, workspace);
CREATE INDEX report_materials_age ON public.report_materials (at);

-- The devices that offered to write, and with what.
CREATE TABLE public.report_generators (
  device_id text PRIMARY KEY,
  scope text NOT NULL,
  providers text[] NOT NULL,
  claimed_at timestamptz NOT NULL
);

CREATE TABLE public.report_preferences (
  scope text PRIMARY KEY,
  provider text NOT NULL CHECK (provider IN ('claude','codex')),
  version integer NOT NULL CHECK (version > 0)
);

-- Automatic drafts are on for a client with reports unless a row says otherwise.
CREATE TABLE public.report_automation (
  scope text NOT NULL,
  client_id text NOT NULL,
  extension_id text NOT NULL,
  enabled boolean NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  PRIMARY KEY (scope, client_id, extension_id)
);

-- One row per period that was started automatically, whatever became of it.
CREATE TABLE public.report_automatic_periods (
  scope text NOT NULL,
  client_id text NOT NULL,
  extension_id text NOT NULL,
  period text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (scope, client_id, extension_id, period)
);

ALTER TABLE public.report_jobs
  ADD COLUMN method text NOT NULL DEFAULT 'bullets' CHECK (method IN ('bullets','ai')),
  ADD COLUMN origin text NOT NULL DEFAULT 'owner' CHECK (origin IN ('owner','auto')),
  ADD COLUMN reason text,
  ADD COLUMN provider text CHECK (provider IN ('claude','codex')),
  -- One server at a time works on a job, without holding its row in the meantime.
  ADD COLUMN worker uuid,
  ADD COLUMN worker_until timestamptz,
  ADD COLUMN retry_at timestamptz,
  -- What the draft was made from: IDs, workspaces, projects and days. Never the text.
  ADD COLUMN basis jsonb,
  ADD COLUMN summary jsonb;
CREATE INDEX report_jobs_waiting ON public.report_jobs (scope, created_at) WHERE state = 'pending';

-- One attempt of one device at one text. Its ID is the job ID the device sees.
CREATE TABLE public.report_runs (
  id uuid PRIMARY KEY,
  scope text NOT NULL,
  client_id text NOT NULL,
  extension_id text NOT NULL,
  job_id uuid NOT NULL,
  device_id text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('claude','codex')),
  step text NOT NULL,
  step_digest text NOT NULL,
  final boolean NOT NULL,
  max_output integer NOT NULL CHECK (max_output > 0),
  basis jsonb NOT NULL,
  summary jsonb NOT NULL,
  lease_digest bytea NOT NULL CHECK (octet_length(lease_digest) = 32),
  lease_until timestamptz NOT NULL,
  deadline timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'running'
    CHECK (state IN ('running','received','completed','refused','failed','lapsed','discarded')),
  error text,
  result_digest bytea,
  output text,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (scope, client_id, extension_id, job_id) REFERENCES public.report_jobs (scope, client_id, extension_id, id)
);
CREATE UNIQUE INDEX report_runs_job ON public.report_runs (scope, client_id, extension_id, job_id) WHERE state IN ('running','received');
CREATE UNIQUE INDEX report_runs_device ON public.report_runs (device_id) WHERE state = 'running';
CREATE INDEX report_runs_history ON public.report_runs (scope, client_id, extension_id, job_id, started_at);

-- Texts on the way to a draft, found again by the exact prompt that produced them.
CREATE TABLE public.report_summaries (
  scope text NOT NULL,
  client_id text NOT NULL,
  extension_id text NOT NULL,
  prompt_digest text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (scope, client_id, extension_id, prompt_digest)
);
