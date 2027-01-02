-- Adds report materials and generation by the owner's devices. Existing jobs keep their rows and
-- read as drafts made from bullets. Apply after sync/003_device_pairing.sql to use materials.
-- The only clock of reports. Everything that depends on the time asks it, also the day and the periods of automatic drafts,
-- so servers whose own clocks differ still agree. Tests replace this one function.
CREATE FUNCTION public.report_clock() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT clock_timestamp()';

-- The finished periods to start by that time. A day is due at 05:00 on the next one, a month at 05:00 on the first.
-- After an interruption the last seven days are made up for, and a month within its first seven days.
CREATE FUNCTION public.report_periods(now timestamptz, zone text)
RETURNS TABLE (period text, first timestamptz, until timestamptz) LANGUAGE sql STABLE AS $$
  WITH today AS (SELECT ((now AT TIME ZONE zone) - interval '5 hours')::date AS day)
  SELECT to_char(day - n, 'YYYY-MM-DD'), (day - n)::timestamp AT TIME ZONE zone, (day - n + 1)::timestamp AT TIME ZONE zone
  FROM today, generate_series(1, 7) AS n
  UNION ALL
  SELECT to_char(day - interval '1 month', 'YYYY-MM'), date_trunc('month', day - interval '1 month') AT TIME ZONE zone,
    date_trunc('month', day::timestamp) AT TIME ZONE zone
  FROM today WHERE extract(day FROM day) <= 7
$$;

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
  received_at timestamptz NOT NULL DEFAULT public.report_clock(),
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

-- The connection of an owner that could not be used. Until it is due again, no server asks for it on behalf of its jobs.
CREATE TABLE public.report_outages (
  scope text PRIMARY KEY,
  reason text NOT NULL,
  next_attempt_at timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts > 0),
  worker uuid,
  worker_until timestamptz
);

-- An automatic draft is planned for its period first, and becomes an ordinary pending job when it starts. It is skipped
-- when its time has passed.
ALTER TABLE public.report_jobs DROP CONSTRAINT report_jobs_state_check;
ALTER TABLE public.report_jobs ADD CONSTRAINT report_jobs_state_check
  CHECK (state IN ('planned','pending','completed','denied','failed','skipped'));
ALTER TABLE public.report_jobs
  ADD COLUMN method text NOT NULL DEFAULT 'bullets' CHECK (method IN ('bullets','ai')),
  ADD COLUMN origin text NOT NULL DEFAULT 'owner' CHECK (origin IN ('owner','auto')),
  ADD COLUMN reason text,
  ADD COLUMN provider text CHECK (provider IN ('claude','codex')),
  -- What a pending job needs next: a server that prepares it, the text of a device, or a server that saves it.
  ADD COLUMN stage text NOT NULL DEFAULT 'prepare' CHECK (stage IN ('prepare','write','save')),
  -- The ticket of whoever works on the job now, a server or the run of a device. Each time it is taken gets a new one.
  -- Only its holder can change the job, and only until it ends.
  ADD COLUMN worker uuid,
  ADD COLUMN worker_until timestamptz,
  -- Since when it waits to be started, written or saved. It is given up after a week.
  ADD COLUMN waiting_since timestamptz NOT NULL DEFAULT public.report_clock(),
  -- The turn of a waiting job. Whoever works on jobs takes the one that has been due longest. A failure moves it back,
  -- further each time, so that no job can stand in the way of the others.
  ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT public.report_clock(),
  ADD COLUMN attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- Failures in a row for each cause, and the versions of the extension that are known to be broken for this job.
  ADD COLUMN faults jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN halted text[] NOT NULL DEFAULT '{}',
  ADD COLUMN planned_at timestamptz,
  ADD COLUMN started_at timestamptz,
  -- What the draft was made from: IDs, workspaces, projects and days. Never the text.
  ADD COLUMN basis jsonb,
  ADD COLUMN summary jsonb;
CREATE INDEX report_jobs_turn ON public.report_jobs (next_attempt_at, created_at) WHERE state IN ('planned','pending');
CREATE INDEX report_jobs_started ON public.report_jobs (scope, started_at) WHERE started_at IS NOT NULL;
-- Whatever becomes of it, a period gets one automatic draft.
CREATE UNIQUE INDEX report_jobs_planned ON public.report_jobs (scope, client_id, extension_id, period) WHERE planned_at IS NOT NULL;
ALTER TABLE public.report_jobs ALTER COLUMN created_at SET DEFAULT public.report_clock();

-- The registered time a revision was checked against, if that was done after the original was made.
ALTER TABLE public.report_revisions ADD COLUMN time jsonb;

-- One attempt of one device at one text. Its ID is the job ID the device sees, and the ticket of the job while it is running.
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
  deadline timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'running'
    CHECK (state IN ('running','received','completed','refused','failed','lapsed','discarded')),
  error text,
  result_digest bytea,
  output text,
  started_at timestamptz NOT NULL DEFAULT public.report_clock(),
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
  created_at timestamptz NOT NULL DEFAULT public.report_clock(),
  PRIMARY KEY (scope, client_id, extension_id, prompt_digest)
);
