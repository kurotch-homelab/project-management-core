CREATE TABLE public.mcp_settings (
  scope text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 0
);

CREATE TABLE public.mcp_connections (
  id uuid PRIMARY KEY,
  scope text NOT NULL REFERENCES public.mcp_settings(scope),
  token_hash text UNIQUE NOT NULL,
  name text NOT NULL,
  clients jsonb NOT NULL
);

CREATE INDEX mcp_connections_scope ON public.mcp_connections(scope);
