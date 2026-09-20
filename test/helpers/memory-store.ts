import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import type {
  AuthCode,
  Grant,
  OAuthStore,
  PendingAuthorization,
  TokenRecord,
} from "../../src/remote/store.js";

/**
 * In-memory OAuthStore for tests. Mirrors the semantics the SQL relies on:
 * takePending removes, and consumeCode succeeds exactly once.
 */
export class MemoryStore implements OAuthStore {
  readonly clients = new Map<string, OAuthClientInformationFull>();
  readonly pending = new Map<string, PendingAuthorization & { expires_at: number }>();
  readonly grants = new Map<string, Grant>();
  readonly codes = new Map<string, AuthCode>();
  readonly tokens = new Map<string, TokenRecord>();

  async getClient(clientId: string) {
    return this.clients.get(clientId);
  }

  async saveClient(client: OAuthClientInformationFull, _secretHash: string | null = null) {
    this.clients.set(client.client_id, client);
  }

  async savePending(pending: PendingAuthorization, ttlSeconds: number) {
    this.pending.set(pending.id, { ...pending, expires_at: Date.now() + ttlSeconds * 1000 });
  }

  async takePending(id: string) {
    const found = this.pending.get(id);
    if (!found) return undefined;
    this.pending.delete(id);
    if (found.expires_at < Date.now()) return undefined;
    return found;
  }

  async createGrant(grant: Omit<Grant, "revoked_at">) {
    this.grants.set(grant.id, { ...grant, revoked_at: null });
  }

  async getGrant(id: string) {
    return this.grants.get(id);
  }

  async updateGrantTokens(
    id: string,
    accessEnc: string,
    refreshEnc: string | null,
    expiresAt: string | null,
  ) {
    const grant = this.grants.get(id);
    if (!grant) return;
    grant.loyverse_access_enc = accessEnc;
    if (refreshEnc) grant.loyverse_refresh_enc = refreshEnc;
    grant.loyverse_expires_at = expiresAt;
  }

  async revokeGrant(id: string) {
    const grant = this.grants.get(id);
    if (grant) grant.revoked_at = new Date().toISOString();
    for (const token of this.tokens.values()) {
      if (token.grant_id === id && !token.revoked_at) token.revoked_at = new Date().toISOString();
    }
  }

  async saveCode(code: Omit<AuthCode, "used_at" | "expires_at">, ttlSeconds: number) {
    this.codes.set(code.code_hash, {
      ...code,
      expires_at: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
      used_at: null,
    });
  }

  async getCode(codeHash: string) {
    return this.codes.get(codeHash);
  }

  async consumeCode(codeHash: string) {
    const code = this.codes.get(codeHash);
    if (!code || code.used_at || new Date(code.expires_at).getTime() < Date.now()) return false;
    code.used_at = new Date().toISOString();
    return true;
  }

  async saveToken(token: Omit<TokenRecord, "revoked_at">) {
    this.tokens.set(token.token_hash, { ...token, revoked_at: null });
  }

  async getToken(tokenHash: string) {
    return this.tokens.get(tokenHash);
  }

  async revokeToken(tokenHash: string) {
    const token = this.tokens.get(tokenHash);
    if (token) token.revoked_at = new Date().toISOString();
  }
}
