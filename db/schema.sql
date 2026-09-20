-- Schema for the remote (hosted) Loyverse MCP server.
--
-- Nothing here stores a usable secret in the clear. Tokens we issue are stored
-- only as SHA-256 hashes, so a database leak cannot be replayed against us, and
-- the Loyverse tokens we hold on a merchant's behalf are encrypted with
-- AES-256-GCM under a key that lives in the environment, not the database.

create table if not exists oauth_clients (
  client_id           text primary key,
  client_secret_hash  text,                    -- null for public clients
  metadata            jsonb not null,          -- full OAuthClientInformationFull
  created_at          timestamptz not null default now()
);

-- An authorization in flight: created when the MCP client hits /authorize, read
-- back when Loyverse redirects to /callback. Short-lived by design.
create table if not exists oauth_pending (
  id             text primary key,
  client_id      text not null references oauth_clients(client_id) on delete cascade,
  redirect_uri   text not null,
  code_challenge text not null,
  client_state   text,
  scopes         text[] not null,
  resource       text,
  expires_at     timestamptz not null
);

-- The durable link between a merchant's Loyverse account and this server.
-- Survives token refreshes on both sides.
create table if not exists oauth_grants (
  id                   text primary key,
  client_id            text not null references oauth_clients(client_id) on delete cascade,
  merchant_id          text,
  scopes               text[] not null,
  loyverse_access_enc  text not null,
  loyverse_refresh_enc text,
  loyverse_expires_at  timestamptz,
  created_at           timestamptz not null default now(),
  revoked_at           timestamptz
);

-- Single-use authorization codes. `used_at` is set on redemption rather than
-- the row being deleted, so a replay is detectable instead of merely failing.
create table if not exists oauth_codes (
  code_hash      text primary key,
  grant_id       text not null references oauth_grants(id) on delete cascade,
  client_id      text not null,
  redirect_uri   text not null,
  code_challenge text not null,
  scopes         text[] not null,
  resource       text,
  expires_at     timestamptz not null,
  used_at        timestamptz
);

-- Access and refresh tokens we issue, stored as hashes only.
create table if not exists oauth_tokens (
  token_hash text primary key,
  grant_id   text not null references oauth_grants(id) on delete cascade,
  kind       text not null check (kind in ('access', 'refresh')),
  scopes     text[] not null,
  resource   text,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists oauth_tokens_grant_idx on oauth_tokens (grant_id);
create index if not exists oauth_codes_grant_idx on oauth_codes (grant_id);
create index if not exists oauth_pending_expiry_idx on oauth_pending (expires_at);
