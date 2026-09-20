import type { Response } from "express";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

import type { OAuthStore } from "./store.js";
import { encrypt, decrypt, hashToken, newId, newSecret, verifyPkceS256 } from "./crypto.js";
import {
  buildAuthorizeUrl,
  exchangeCode,
  merchantIdFromIdToken,
  refreshLoyverseToken,
  type LoyverseOAuthConfig,
  type LoyverseTokenResponse,
} from "./loyverse-oauth.js";
import { normaliseScopes, toLoyverseScopes } from "./scopes.js";

const AUTH_CODE_TTL_SECONDS = 60;
const PENDING_TTL_SECONDS = 600;
const ACCESS_TOKEN_TTL_SECONDS = 3600;
const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30;
/** Refresh the Loyverse token this long before it actually expires. */
const REFRESH_SKEW_SECONDS = 120;

export interface ProviderOptions {
  store: OAuthStore;
  loyverse: LoyverseOAuthConfig;
  /** Key for encrypting the Loyverse tokens we hold at rest. */
  encryptionKey: string;
  fetchImpl?: typeof fetch;
}

/**
 * An authorization server for Claude, and an OAuth client to Loyverse.
 *
 * Claude never sees a Loyverse token. It gets tokens minted here, which are
 * exchanged for the merchant's Loyverse credentials on each request. That
 * indirection is what lets a token be revoked, scoped down to read-only, or
 * expire without touching the merchant's Loyverse account.
 */
export class LoyverseOAuthProvider implements OAuthServerProvider {
  private readonly store: OAuthStore;
  private readonly loyverse: LoyverseOAuthConfig;
  private readonly encryptionKey: string;
  private readonly fetchImpl: typeof fetch;

  /**
   * Take PKCE validation into this class rather than letting the router do it.
   *
   * The flag is named for the usual case, where an upstream authorization
   * server validates. Here we are the party that stored the challenge, so
   * "skip local" means the router hands us the verifier and
   * exchangeAuthorizationCode checks it. One implementation, exercised by the
   * unit tests and by the live endpoint alike, rather than two that could
   * drift apart.
   */
  readonly skipLocalPkceValidation = true;

  constructor(options: ProviderOptions) {
    this.store = options.store;
    this.loyverse = options.loyverse;
    this.encryptionKey = options.encryptionKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId) => this.store.getClient(clientId),
      registerClient: async (client) => {
        const full = client as OAuthClientInformationFull;
        await this.store.saveClient(
          full,
          full.client_secret ? hashToken(full.client_secret) : null,
        );
        return full;
      },
    };
  }

  /**
   * Rather than showing our own consent screen, hand the merchant to Loyverse.
   * They are the only party that can meaningfully approve access to their till,
   * and they already have an account there.
   */
  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    const scopes = normaliseScopes(params.scopes);
    const pendingId = newId();

    await this.store.savePending(
      {
        id: pendingId,
        client_id: client.client_id,
        redirect_uri: params.redirectUri,
        code_challenge: params.codeChallenge,
        client_state: params.state ?? null,
        scopes,
        resource: params.resource?.href ?? null,
      },
      PENDING_TTL_SECONDS,
    );

    // OPENID gives us an id_token, which is the only way to tell one merchant
    // from another when they reconnect.
    const upstreamScopes = ["OPENID", ...toLoyverseScopes(scopes)];
    res.redirect(buildAuthorizeUrl(this.loyverse, upstreamScopes, pendingId));
  }

  /**
   * Loyverse redirects here after the merchant approves. Completes the pending
   * authorization and sends the merchant back to Claude with our own code.
   * Returns the URL to redirect to.
   */
  async handleLoyverseCallback(state: string, code: string | undefined, error?: string): Promise<string> {
    const pending = await this.store.takePending(state);
    if (!pending) {
      throw new Error("This authorization link has expired or was already used. Start again from Claude.");
    }

    const redirect = new URL(pending.redirect_uri);
    if (pending.client_state) redirect.searchParams.set("state", pending.client_state);

    if (error || !code) {
      redirect.searchParams.set("error", error ?? "access_denied");
      redirect.searchParams.set("error_description", "Loyverse did not grant access.");
      return redirect.toString();
    }

    const tokens = await exchangeCode(this.loyverse, code, this.fetchImpl);
    const grantId = newId();

    await this.store.createGrant({
      id: grantId,
      client_id: pending.client_id,
      merchant_id: merchantIdFromIdToken(tokens.id_token) ?? null,
      scopes: pending.scopes,
      loyverse_access_enc: encrypt(tokens.access_token, this.encryptionKey),
      loyverse_refresh_enc: tokens.refresh_token
        ? encrypt(tokens.refresh_token, this.encryptionKey)
        : null,
      loyverse_expires_at: expiryFrom(tokens),
    });

    const authCode = newSecret();
    await this.store.saveCode(
      {
        code_hash: hashToken(authCode),
        grant_id: grantId,
        client_id: pending.client_id,
        redirect_uri: pending.redirect_uri,
        code_challenge: pending.code_challenge,
        scopes: pending.scopes,
        resource: pending.resource,
      },
      AUTH_CODE_TTL_SECONDS,
    );

    redirect.searchParams.set("code", authCode);
    return redirect.toString();
  }

  async challengeForAuthorizationCode(
    _client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const record = await this.store.getCode(hashToken(authorizationCode));
    if (!record) throw new InvalidGrantError("Unknown authorization code.");
    return record.code_challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const codeHash = hashToken(authorizationCode);
    const record = await this.store.getCode(codeHash);

    if (!record || record.client_id !== client.client_id) {
      throw new InvalidGrantError("Unknown authorization code.");
    }
    if (record.used_at) {
      // A replayed code means the first redemption may have been stolen.
      await this.store.revokeGrant(record.grant_id);
      throw new InvalidGrantError("This authorization code has already been used.");
    }
    if (new Date(record.expires_at).getTime() < Date.now()) {
      throw new InvalidGrantError("This authorization code has expired.");
    }
    if (redirectUri && redirectUri !== record.redirect_uri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request.");
    }
    if (!codeVerifier || !verifyPkceS256(codeVerifier, record.code_challenge)) {
      throw new InvalidGrantError("PKCE verification failed.");
    }
    if (!(await this.store.consumeCode(codeHash))) {
      throw new InvalidGrantError("This authorization code has already been used.");
    }

    return this.issueTokens(record.grant_id, record.scopes, resource?.href ?? record.resource);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const record = await this.store.getToken(hashToken(refreshToken));
    if (!record || record.kind !== "refresh" || record.revoked_at) {
      throw new InvalidGrantError("Unknown or revoked refresh token.");
    }
    if (record.expires_at && new Date(record.expires_at).getTime() < Date.now()) {
      throw new InvalidGrantError("This refresh token has expired.");
    }

    const grant = await this.store.getGrant(record.grant_id);
    if (!grant || grant.revoked_at) throw new InvalidGrantError("This grant has been revoked.");

    // A refresh may narrow scope but never widen it.
    const granted = scopes?.length
      ? scopes.filter((s) => record.scopes.includes(s))
      : record.scopes;

    // Rotate: the presented refresh token is spent.
    await this.store.revokeToken(record.token_hash);
    return this.issueTokens(record.grant_id, granted, resource?.href ?? record.resource);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const record = await this.store.getToken(hashToken(token));
    if (!record || record.kind !== "access" || record.revoked_at) {
      throw new InvalidTokenError("Unknown or revoked access token.");
    }
    if (record.expires_at && new Date(record.expires_at).getTime() < Date.now()) {
      throw new InvalidTokenError("Access token expired.");
    }
    const grant = await this.store.getGrant(record.grant_id);
    if (!grant || grant.revoked_at) throw new InvalidTokenError("This grant has been revoked.");

    return {
      token,
      clientId: grant.client_id,
      scopes: record.scopes,
      ...(record.expires_at
        ? { expiresAt: Math.floor(new Date(record.expires_at).getTime() / 1000) }
        : {}),
      ...(record.resource ? { resource: new URL(record.resource) } : {}),
      extra: { grantId: record.grant_id, merchantId: grant.merchant_id },
    };
  }

  async revokeToken(
    _client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    const record = await this.store.getToken(hashToken(request.token));
    if (!record) return; // Already gone. Revocation is idempotent by spec.
    // Revoking either token kind ends the session, which is what a user
    // pressing "disconnect" means, and it releases the Loyverse credentials.
    await this.store.revokeGrant(record.grant_id);
  }

  /**
   * The Loyverse access token for a grant, refreshed if it is close to expiry.
   * This is the bridge between an inbound MCP request and the Loyverse API.
   */
  async loyverseAccessTokenFor(grantId: string): Promise<string> {
    const grant = await this.store.getGrant(grantId);
    if (!grant || grant.revoked_at) throw new InvalidTokenError("This grant has been revoked.");

    const expiresAt = grant.loyverse_expires_at
      ? new Date(grant.loyverse_expires_at).getTime()
      : undefined;
    const stale = expiresAt !== undefined && expiresAt - REFRESH_SKEW_SECONDS * 1000 < Date.now();

    if (!stale || !grant.loyverse_refresh_enc) {
      return decrypt(grant.loyverse_access_enc, this.encryptionKey);
    }

    const refreshed = await refreshLoyverseToken(
      this.loyverse,
      decrypt(grant.loyverse_refresh_enc, this.encryptionKey),
      this.fetchImpl,
    );
    await this.store.updateGrantTokens(
      grantId,
      encrypt(refreshed.access_token, this.encryptionKey),
      refreshed.refresh_token ? encrypt(refreshed.refresh_token, this.encryptionKey) : null,
      expiryFrom(refreshed),
    );
    return refreshed.access_token;
  }

  private async issueTokens(
    grantId: string,
    scopes: string[],
    resource: string | null,
  ): Promise<OAuthTokens> {
    const accessToken = newSecret();
    const refreshToken = newSecret();
    const now = Date.now();

    await this.store.saveToken({
      token_hash: hashToken(accessToken),
      grant_id: grantId,
      kind: "access",
      scopes,
      resource,
      expires_at: new Date(now + ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString(),
    });
    await this.store.saveToken({
      token_hash: hashToken(refreshToken),
      grant_id: grantId,
      kind: "refresh",
      scopes,
      resource,
      expires_at: new Date(now + REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString(),
    });

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }
}

function expiryFrom(tokens: LoyverseTokenResponse): string | null {
  if (!tokens.expires_in) return null;
  return new Date(Date.now() + tokens.expires_in * 1000).toISOString();
}
