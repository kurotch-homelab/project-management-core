CREATE TABLE public.report_revisions (
  scope text NOT NULL,
  client_id text NOT NULL,
  extension_id text NOT NULL,
  period text NOT NULL,
  original_version integer NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  body text,
  approved_at timestamptz,
  CHECK ((revision = 1 AND body IS NULL AND approved_at IS NOT NULL)
      OR (revision > 1 AND body IS NOT NULL)),
  PRIMARY KEY (scope, client_id, extension_id, period, original_version, revision),
  FOREIGN KEY (scope, client_id, extension_id, period, original_version)
    REFERENCES public.report_originals (scope, client_id, extension_id, period, version)
);
