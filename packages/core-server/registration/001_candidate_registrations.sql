CREATE TABLE public.candidate_registrations (
  scope_key text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL CHECK (ends_at > starts_at),
  project_id text NOT NULL,
  client_id text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'confirmed')),
  PRIMARY KEY (scope_key, starts_at, ends_at)
);
