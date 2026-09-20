import { neon } from "@neondatabase/serverless";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

type Sql = ReturnType<typeof neon>;

export interface PendingAuthorization {
  id: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  client_state: string | null;
  scopes: string[];
  resource: string | null;
}

export interface Grant {
  id: string;
  client_id: string;
  merchant_id: string | null;
  scopes: string[];
  loyverse_access_enc: string;
  loyverse_refresh_enc: string | null;
  loyverse_expires_at: string | null;
  revoked_at: string | null;
}

export interface AuthCode {
  code_hash: string;
  grant_id: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scopes: string[];
  resource: string | null;
  expires_at: string;
  used_at: string | null;
}

export interface TokenRecord {
  token_hash: string;
  grant_id: string;
  kind: "access" | "refresh";
  scopes: string[];
  resource: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}

/**
 * What the OAuth provider needs from persistence. The provider depends on this
 * rather than on Postgres, so the protocol rules can be tested in memory
 * without a database standing between the test and the behaviour.
 */
export interface OAuthStore {
  getClient(clientId: string): Promise<OAuthClientInformationFull | undefined>;
  saveClient(client: OAuthClientInformationFull, secretHash: string | null): Promise<void>;
  savePending(pending: PendingAuthorization, ttlSeconds: number): Promise<void>;
  takePending(id: string): Promise<PendingAuthorization | undefined>;
  createGrant(grant: Omit<Grant, "revoked_at">): Promise<void>;
  getGrant(id: string): Promise<Grant | undefined>;
  updateGrantTokens(
    id: string,
    accessEnc: string,
    refreshEnc: string | null,
    expiresAt: string | null,
  ): Promise<void>;
  revokeGrant(id: string): Promise<void>;
  saveCode(code: Omit<AuthCode, "used_at" | "expires_at">, ttlSeconds: number): Promise<void>;
  getCode(codeHash: string): Promise<AuthCode | undefined>;
  consumeCode(codeHash: string): Promise<boolean>;
  saveToken(token: Omit<TokenRecord, "revoked_at">): Promise<void>;
  getToken(tokenHash: string): Promise<TokenRecord | undefined>;
  revokeToken(tokenHash: string): Promise<void>;
}

/**
 * Every query the remote server makes. Kept behind one class so the OAuth
 * provider reads as a protocol implementation rather than SQL.
 */
export class Store implements OAuthStore {
  private readonly sql: Sql;

  constructor(connectionString: string) {
    this.sql = neon(connectionString);
  }

  // --- clients -------------------------------------------------------------

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const rows = (await this.sql`
      select metadata from oauth_clients where client_id = ${clientId}
    `) as { metadata: OAuthClientInformationFull }[];
    return rows[0]?.metadata;
  }

  async saveClient(client: OAuthClientInformationFull, secretHash: string | null): Promise<void> {
    await this.sql`
      insert into oauth_clients (client_id, client_secret_hash, metadata)
      values (${client.client_id}, ${secretHash}, ${JSON.stringify(client)})
      on conflict (client_id) do update
        set metadata = excluded.metadata, client_secret_hash = excluded.client_secret_hash
    `;
  }

  // --- authorization in flight --------------------------------------------

  async savePending(pending: PendingAuthorization, ttlSeconds: number): Promise<void> {
    await this.sql`
      insert into oauth_pending (id, client_id, redirect_uri, code_challenge, client_state, scopes, resource, expires_at)
      values (
        ${pending.id}, ${pending.client_id}, ${pending.redirect_uri}, ${pending.code_challenge},
        ${pending.client_state}, ${pending.scopes}, ${pending.resource},
        now() + make_interval(secs => ${ttlSeconds})
      )
    `;
  }

  /** Reads and removes in one statement, so a replayed callback finds nothing. */
  async takePending(id: string): Promise<PendingAuthorization | undefined> {
    const rows = (await this.sql`
      delete from oauth_pending
      where id = ${id} and expires_at > now()
      returning id, client_id, redirect_uri, code_challenge, client_state, scopes, resource
    `) as PendingAuthorization[];
    return rows[0];
  }

  // --- grants --------------------------------------------------------------

  async createGrant(grant: Omit<Grant, "revoked_at">): Promise<void> {
    await this.sql`
      insert into oauth_grants (id, client_id, merchant_id, scopes, loyverse_access_enc, loyverse_refresh_enc, loyverse_expires_at)
      values (
        ${grant.id}, ${grant.client_id}, ${grant.merchant_id}, ${grant.scopes},
        ${grant.loyverse_access_enc}, ${grant.loyverse_refresh_enc}, ${grant.loyverse_expires_at}
      )
    `;
  }

  async getGrant(id: string): Promise<Grant | undefined> {
    const rows = (await this.sql`
      select id, client_id, merchant_id, scopes, loyverse_access_enc, loyverse_refresh_enc,
             loyverse_expires_at, revoked_at
      from oauth_grants where id = ${id}
    `) as Grant[];
    return rows[0];
  }

  async updateGrantTokens(
    id: string,
    accessEnc: string,
    refreshEnc: string | null,
    expiresAt: string | null,
  ): Promise<void> {
    await this.sql`
      update oauth_grants
      set loyverse_access_enc = ${accessEnc},
          loyverse_refresh_enc = coalesce(${refreshEnc}, loyverse_refresh_enc),
          loyverse_expires_at = ${expiresAt}
      where id = ${id}
    `;
  }

  async revokeGrant(id: string): Promise<void> {
    await this.sql`update oauth_grants set revoked_at = now() where id = ${id}`;
    await this.sql`update oauth_tokens set revoked_at = now() where grant_id = ${id} and revoked_at is null`;
  }

  // --- authorization codes -------------------------------------------------

  /** `expires_at` is set by the database from `ttlSeconds`, not by the caller. */
  async saveCode(
    code: Omit<AuthCode, "used_at" | "expires_at">,
    ttlSeconds: number,
  ): Promise<void> {
    await this.sql`
      insert into oauth_codes (code_hash, grant_id, client_id, redirect_uri, code_challenge, scopes, resource, expires_at)
      values (
        ${code.code_hash}, ${code.grant_id}, ${code.client_id}, ${code.redirect_uri},
        ${code.code_challenge}, ${code.scopes}, ${code.resource},
        now() + make_interval(secs => ${ttlSeconds})
      )
    `;
  }

  async getCode(codeHash: string): Promise<AuthCode | undefined> {
    const rows = (await this.sql`
      select code_hash, grant_id, client_id, redirect_uri, code_challenge, scopes, resource,
             expires_at, used_at
      from oauth_codes where code_hash = ${codeHash}
    `) as AuthCode[];
    return rows[0];
  }

  /**
   * Marks a code used, returning false if it was already spent. The update is
   * conditional so two concurrent redemptions cannot both succeed.
   */
  async consumeCode(codeHash: string): Promise<boolean> {
    const rows = (await this.sql`
      update oauth_codes set used_at = now()
      where code_hash = ${codeHash} and used_at is null and expires_at > now()
      returning code_hash
    `) as { code_hash: string }[];
    return rows.length > 0;
  }

  // --- issued tokens -------------------------------------------------------

  async saveToken(token: Omit<TokenRecord, "revoked_at">): Promise<void> {
    await this.sql`
      insert into oauth_tokens (token_hash, grant_id, kind, scopes, resource, expires_at)
      values (${token.token_hash}, ${token.grant_id}, ${token.kind}, ${token.scopes}, ${token.resource}, ${token.expires_at})
    `;
  }

  async getToken(tokenHash: string): Promise<TokenRecord | undefined> {
    const rows = (await this.sql`
      select token_hash, grant_id, kind, scopes, resource, expires_at, revoked_at
      from oauth_tokens where token_hash = ${tokenHash}
    `) as TokenRecord[];
    return rows[0];
  }

  async revokeToken(tokenHash: string): Promise<void> {
    await this.sql`update oauth_tokens set revoked_at = now() where token_hash = ${tokenHash}`;
  }

  /** Housekeeping. Safe to call from a cron route or never. */
  async purgeExpired(): Promise<void> {
    await this.sql`delete from oauth_pending where expires_at < now()`;
    await this.sql`delete from oauth_codes where expires_at < now() - interval '1 day'`;
    await this.sql`delete from oauth_tokens where expires_at is not null and expires_at < now() - interval '30 days'`;
  }
}
