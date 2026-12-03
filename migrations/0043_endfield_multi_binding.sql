ALTER TABLE endfield_bindings ADD COLUMN binding_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE endfield_bindings ADD COLUMN account_id TEXT;

CREATE TABLE IF NOT EXISTS endfield_binding_accounts (
  account_id TEXT NOT NULL PRIMARY KEY,
  uid TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('skland', 'skport')),
  official_uid TEXT CHECK (official_uid IS NULL OR length(trim(official_uid)) > 0),
  cred_enc TEXT NOT NULL,
  token_enc TEXT NOT NULL,
  account_token_enc TEXT,
  device_profile TEXT,
  catalog_synced_at TEXT,
  needs_reauth INTEGER NOT NULL DEFAULT 0 CHECK (needs_reauth IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (uid, provider, account_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ef_accounts_official_uid
  ON endfield_binding_accounts(uid, provider, official_uid)
  WHERE official_uid IS NOT NULL;

CREATE TABLE IF NOT EXISTS endfield_binding_roles (
  uid TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('skland', 'skport')),
  server_id INTEGER NOT NULL,
  role_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  role_nickname TEXT,
  level INTEGER NOT NULL DEFAULT 0,
  server_type TEXT,
  server_name TEXT,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (uid, provider, server_id, role_id),
  FOREIGN KEY (uid, provider, account_id)
    REFERENCES endfield_binding_accounts(uid, provider, account_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ef_roles_account
  ON endfield_binding_roles(account_id, uid, provider);

CREATE TABLE IF NOT EXISTS endfield_binding_versions (
  uid TEXT NOT NULL PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1)
);

UPDATE endfield_bindings
SET account_id = 'legacy:' || provider || ':' || lower(hex(CAST(uid AS BLOB)));

-- Keep a per-binding v3 profile when present. Older bindings can reuse the stored role profile.
INSERT INTO endfield_binding_accounts
  (account_id, uid, provider, cred_enc, token_enc, account_token_enc,
   device_profile, catalog_synced_at, created_at, updated_at)
SELECT b.account_id, b.uid, b.provider, b.cred_enc, b.token_enc, b.account_token_enc,
       CASE WHEN (CASE WHEN json_valid(b.device_profile)
                    THEN json_extract(b.device_profile, '$.version') END) = 3
         THEN trim(b.device_profile)
         ELSE COALESCE(NULLIF(trim(p.device_profile), ''), NULLIF(trim(b.device_profile), ''))
       END,
       NULL, b.created_at, b.updated_at
FROM endfield_bindings AS b
LEFT JOIN endfield_role_device_profiles AS p ON p.role_id = b.role_id;

INSERT INTO endfield_binding_roles
  (uid, provider, server_id, role_id, account_id, role_nickname,
   level, server_type, server_name, is_default, updated_at)
SELECT uid, provider, server_id, role_id, account_id, role_nickname,
       0, NULL, server_name, 0, updated_at
FROM endfield_bindings;

INSERT INTO endfield_binding_versions(uid, version)
SELECT uid, binding_version FROM endfield_bindings;

CREATE TABLE IF NOT EXISTS endfield_binding_flow_receipts (
  flow_key TEXT NOT NULL PRIMARY KEY,
  uid TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ef_flow_receipts_expiry
  ON endfield_binding_flow_receipts(expires_at);

CREATE INDEX IF NOT EXISTS idx_ef_flow_receipts_owner
  ON endfield_binding_flow_receipts(uid);
