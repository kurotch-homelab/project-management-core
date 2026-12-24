CREATE TABLE public.project_history (
  connection_id text NOT NULL CHECK (connection_id <> ''),
  organization_id text NOT NULL CHECK (organization_id <> ''),
  member_id text NOT NULL CHECK (member_id <> ''),
  user_id text NOT NULL CHECK (user_id <> ''),
  project_id text NOT NULL CHECK (project_id <> ''),
  version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  changes jsonb NOT NULL CHECK (jsonb_typeof(changes) = 'object'),
  PRIMARY KEY (connection_id, organization_id, member_id, user_id, project_id)
);
