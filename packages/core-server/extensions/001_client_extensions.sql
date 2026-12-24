CREATE TABLE public.client_extensions (
  scope text NOT NULL,
  client_id text NOT NULL,
  extension_id text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  PRIMARY KEY (scope, client_id, extension_id)
);

CREATE TABLE public.extension_history (
  scope text NOT NULL,
  client_id text NOT NULL,
  extension_id text NOT NULL,
  id uuid PRIMARY KEY,
  month text NOT NULL CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  surface text NOT NULL CHECK (surface IN ('screen','api','job')),
  state text NOT NULL CHECK (state IN ('queued','completed','denied','failed')),
  version integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (scope, client_id, extension_id)
    REFERENCES public.client_extensions (scope, client_id, extension_id)
);
CREATE INDEX extension_history_client ON public.extension_history (scope, client_id, created_at DESC);
