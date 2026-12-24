CREATE TABLE public.report_jobs (
  scope text NOT NULL,
  client_id text NOT NULL,
  extension_id text NOT NULL,
  period text NOT NULL,
  id uuid NOT NULL,
  setting_version integer NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','completed','denied','failed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (scope, client_id, extension_id, id),
  UNIQUE (scope, client_id, extension_id, period, id),
  FOREIGN KEY (scope, client_id, extension_id) REFERENCES public.client_extensions
);
CREATE INDEX report_jobs_period ON public.report_jobs (scope, client_id, extension_id, period, created_at DESC);

CREATE TABLE public.report_originals (
  scope text NOT NULL,
  client_id text NOT NULL,
  extension_id text NOT NULL,
  period text NOT NULL,
  job_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  included integer NOT NULL CHECK (included >= 0),
  excluded integer NOT NULL CHECK (excluded >= 0),
  body text NOT NULL,
  PRIMARY KEY (scope, client_id, extension_id, period, version),
  UNIQUE (scope, client_id, extension_id, job_id),
  FOREIGN KEY (scope, client_id, extension_id, period, job_id)
    REFERENCES public.report_jobs (scope, client_id, extension_id, period, id)
);
