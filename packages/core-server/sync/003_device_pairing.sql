-- Adds version 2 intervals, registration by the owner and workspaces. Nothing existing is rewritten:
-- an event without a workspace is still a version 1 sample of the second at captured_at.
ALTER TABLE public.device_events
  ADD COLUMN ended_at text COLLATE "C",
  ADD COLUMN workspace text COLLATE "C",
  ADD CHECK (num_nonnulls(ended_at, workspace) IN (0, 2)),
  ADD CHECK (ended_at > captured_at COLLATE "C"),
  ADD CHECK (char_length(workspace) BETWEEN 1 AND 200);

CREATE INDEX device_interval_time ON public.device_events (device_id, captured_at COLLATE "C")
  INCLUDE (position, ended_at, workspace) WHERE workspace IS NOT NULL;

ALTER TABLE public.sync_devices
  ADD COLUMN name text CHECK (char_length(name) BETWEEN 1 AND 60),
  ADD COLUMN platform text CHECK (platform IN ('windows', 'macos')),
  ADD COLUMN registered_at timestamptz,
  ADD COLUMN last_seen_at timestamptz,
  ADD COLUMN app_version text CHECK (char_length(app_version) BETWEEN 1 AND 40),
  ADD COLUMN pending bigint CHECK (pending BETWEEN 0 AND 9007199254740991);

-- Only digests are stored. A used code keeps the digest it registered, so the same request can be answered again.
CREATE TABLE public.device_pairings (
  code_digest bytea PRIMARY KEY CHECK (octet_length(code_digest) = 32),
  owner_issuer text NOT NULL,
  owner_subject text NOT NULL,
  connection_id text NOT NULL,
  organization_id text NOT NULL,
  user_id text NOT NULL,
  member_id text NOT NULL,
  device_id text REFERENCES public.sync_devices (device_id),
  expires_at timestamptz NOT NULL,
  used_digest bytea CHECK (octet_length(used_digest) = 32),
  CHECK (used_digest IS NULL OR device_id IS NOT NULL)
);
CREATE INDEX device_pairings_owner ON public.device_pairings (owner_issuer, owner_subject);

-- The workspaces each device has sent, kept up to date with its events.
CREATE TABLE public.device_workspaces (
  device_id text NOT NULL REFERENCES public.sync_devices (device_id),
  workspace text COLLATE "C" NOT NULL CHECK (char_length(workspace) BETWEEN 1 AND 200),
  first_capture text COLLATE "C" NOT NULL,
  latest_capture text COLLATE "C" NOT NULL,
  PRIMARY KEY (device_id, workspace)
);

-- The owner's choice for a workspace, shared by all devices of the same scope.
CREATE TABLE public.workspace_assignments (
  owner_issuer text NOT NULL,
  owner_subject text NOT NULL,
  connection_id text NOT NULL,
  organization_id text NOT NULL,
  user_id text NOT NULL,
  member_id text NOT NULL,
  workspace text COLLATE "C" NOT NULL CHECK (char_length(workspace) BETWEEN 1 AND 200),
  project_id text,
  excluded boolean NOT NULL DEFAULT false,
  version bigint NOT NULL CHECK (version > 0),
  PRIMARY KEY (owner_issuer, owner_subject, connection_id, organization_id, user_id, member_id, workspace)
);
