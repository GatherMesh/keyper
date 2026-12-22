CREATE TABLE IF NOT EXISTS documents (
    path TEXT PRIMARY KEY NOT NULL,
    parent TEXT NOT NULL,
    data TEXT NOT NULL CHECK(json_valid(data))
) STRICT;
CREATE INDEX IF NOT EXISTS documents_parent ON documents(parent);
CREATE TABLE IF NOT EXISTS accounts (
    uid TEXT PRIMARY KEY NOT NULL,
    email TEXT UNIQUE NOT NULL COLLATE NOCASE,
    password TEXT NOT NULL,
    display_name TEXT,
    invited_by TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS sessions (
    token_hash BLOB PRIMARY KEY NOT NULL,
    uid TEXT NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
    expires INTEGER NOT NULL,
    authenticated INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS sessions_uid ON sessions(uid);
CREATE TABLE IF NOT EXISTS gateway_bindings (
    client_id TEXT PRIMARY KEY NOT NULL REFERENCES gateways(client_id) ON DELETE CASCADE,
    org_id TEXT NOT NULL,
    gateway_id TEXT NOT NULL,
    key_id TEXT NOT NULL,
    UNIQUE(org_id, gateway_id)
) STRICT;
CREATE TABLE IF NOT EXISTS firmware_images (
    id TEXT PRIMARY KEY NOT NULL,
    payload BLOB NOT NULL,
    factory BLOB
) STRICT;
