CREATE TABLE public.monthly_contracts (
    connection_id text NOT NULL CHECK (connection_id <> ''),
    organization_id text NOT NULL CHECK (organization_id <> ''),
    member_id text NOT NULL CHECK (member_id <> ''),
    client_id text NOT NULL CHECK (client_id <> ''),
    month text NOT NULL CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    minimum_seconds bigint CHECK (minimum_seconds BETWEEN 0 AND 9007199254740991),
    maximum_seconds bigint CHECK (maximum_seconds BETWEEN 0 AND 9007199254740991),
    version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (connection_id, organization_id, member_id, client_id, month),
    CHECK (minimum_seconds <= maximum_seconds)
);
