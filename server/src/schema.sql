BEGIN IMMEDIATE;
CREATE TABLE gateways (
    id TEXT PRIMARY KEY NOT NULL,
    key_hash BLOB UNIQUE NOT NULL CHECK(length(key_hash) = 32),
    client_id TEXT UNIQUE NOT NULL,
    last_seen INTEGER,
    polls INTEGER NOT NULL DEFAULT 0,
    mqtt_reported INTEGER NOT NULL DEFAULT 0,
    wake_polls INTEGER NOT NULL DEFAULT 0,
    sightings INTEGER NOT NULL DEFAULT 0,
    session INTEGER NOT NULL DEFAULT 0,
    wake_seq INTEGER NOT NULL DEFAULT 0,
    return_until INTEGER NOT NULL DEFAULT 0
) STRICT;
PRAGMA user_version = 1;
COMMIT;
