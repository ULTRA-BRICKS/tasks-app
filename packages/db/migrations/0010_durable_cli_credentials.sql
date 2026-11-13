-- Preserve finite token expiry for existing rows and rollback compatibility.
ALTER TABLE api_tokens ADD COLUMN never_expires INTEGER NOT NULL DEFAULT 0 CHECK (never_expires IN (0, 1));
ALTER TABLE api_tokens ADD COLUMN cli_delivery INTEGER NOT NULL DEFAULT 0 CHECK (cli_delivery IN (0, 1, 2));

-- Only HMAC hashes of pending user codes are stored; no credential or identity is granted here.
CREATE TABLE cli_device_requests (
  hash TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
CREATE INDEX cli_device_requests_expiry ON cli_device_requests(expires_at);

CREATE TABLE cli_credential_deliveries (
  hash TEXT PRIMARY KEY,
  token_id TEXT NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
  payload TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX cli_credential_deliveries_expiry ON cli_credential_deliveries(expires_at);
-- Token deletes cascade here (revocation, password reset); without this they scan the table.
CREATE INDEX cli_credential_deliveries_token ON cli_credential_deliveries(token_id);
