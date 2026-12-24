CREATE TABLE public.sync_devices (
    device_id text PRIMARY KEY CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
    credential_digest bytea NOT NULL UNIQUE CHECK (octet_length(credential_digest) = 32),
    expires_at timestamptz,
    revoked_at timestamptz,
    received_through bigint NOT NULL DEFAULT 0 CHECK (received_through BETWEEN 0 AND 9007199254740991)
);

CREATE TABLE public.device_events (
    device_id text NOT NULL REFERENCES public.sync_devices (device_id),
    position bigint NOT NULL CHECK (position BETWEEN 1 AND 9007199254740991),
    event_id text NOT NULL CHECK (event_id ~ '^[A-Za-z0-9_-]{1,64}$'),
    captured_at text NOT NULL,
    PRIMARY KEY (device_id, position),
    UNIQUE (device_id, event_id)
);
