import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

import { LoyverseOAuthProvider } from "../src/remote/provider.js";
import { decrypt, encrypt } from "../src/remote/crypto.js";
import { normaliseScopes, toLoyverseScopes, READ_SCOPE, WRITE_SCOPE } from "../src/remote/scopes.js";
import { MemoryStore } from "./helpers/memory-store.js";

const KEY = randomBytes(32).toString("base64url");

const CLIENT: OAuthClientInformationFull = {
  client_id: "client-1",
  redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
};

const OTHER_CLIENT: OAuthClientInformationFull = {
  client_id: "client-2",
  redirect_uris: ["https://evil.example/callback"],
};

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function loyverseTokens(overrides: Record<string, unknown> = {}) {
  return {
    access_token: "loyverse-access",
    token_type: "Bearer",
    expires_in: 43200,
    refresh_token: "loyverse-refresh",
    scope: "ITEMS_READ",
    ...overrides,
  };
}

function tokenEndpointReturning(...bodies: unknown[]) {
  const fetchImpl = vi.fn();
  for (const body of bodies) {
    fetchImpl.mockResolvedValueOnce(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  }
  return fetchImpl;
}

/** Runs authorize then the Loyverse callback, returning our authorization code. */
async function authorizeAndCallback(
  provider: LoyverseOAuthProvider,
  challenge: string,
  scopes: string[],
  client = CLIENT,
) {
  let upstream = "";
  const res = { redirect: (url: string) => (upstream = url) } as never;

  await provider.authorize(
    client,
    {
      redirectUri: client.redirect_uris[0] as string,
      codeChallenge: challenge,
      scopes,
      state: "client-state",
    },
    res,
  );

  const state = new URL(upstream).searchParams.get("state");
  const target = await provider.handleLoyverseCallback(state as string, "loyverse-code");
  return { upstream, code: new URL(target).searchParams.get("code") as string, target };
}

describe("crypto", () => {
  it("round-trips a Loyverse token", () => {
    expect(decrypt(encrypt("secret-token", KEY), KEY)).toBe("secret-token");
  });

  it("produces different ciphertext each time, so equal tokens are not linkable", () => {
    expect(encrypt("same", KEY)).not.toBe(encrypt("same", KEY));
  });

  it("refuses to decrypt under the wrong key", () => {
    const other = randomBytes(32).toString("base64url");
    expect(() => decrypt(encrypt("secret", KEY), other)).toThrow();
  });

  it("detects tampering with the ciphertext", () => {
    const [iv, body, tag] = encrypt("secret", KEY).split(".");
    const flipped = Buffer.from(body as string, "base64url");
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;
    expect(() => decrypt(`${iv}.${flipped.toString("base64url")}.${tag}`, KEY)).toThrow();
  });
});

describe("scopes", () => {
  it("defaults to read-only when the client asks for nothing", () => {
    expect(normaliseScopes(undefined)).toEqual([READ_SCOPE]);
    expect(normaliseScopes([])).toEqual([READ_SCOPE]);
  });

  it("ignores scopes it does not recognise", () => {
    expect(normaliseScopes(["loyverse:admin", "wat"])).toEqual([READ_SCOPE]);
  });

  it("treats write as implying read", () => {
    expect(normaliseScopes([WRITE_SCOPE])).toContain(READ_SCOPE);
  });

  it("asks Loyverse for no write permissions on a read-only grant", () => {
    const upstream = toLoyverseScopes([READ_SCOPE]);
    expect(upstream.some((s) => s.endsWith("_WRITE"))).toBe(false);
    expect(upstream).toContain("RECEIPTS_READ");
  });

  it("adds the write permissions only when write was granted", () => {
    expect(toLoyverseScopes([READ_SCOPE, WRITE_SCOPE])).toContain("RECEIPTS_WRITE");
  });
});

describe("LoyverseOAuthProvider", () => {
  let store: MemoryStore;

  const build = (fetchImpl: ReturnType<typeof vi.fn>) =>
    new LoyverseOAuthProvider({
      store,
      encryptionKey: KEY,
      loyverse: {
        clientId: "lv-client",
        clientSecret: "lv-secret",
        redirectUri: "https://loyverse-mcp.vercel.app/callback",
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

  beforeEach(async () => {
    store = new MemoryStore();
    await store.saveClient(CLIENT, null);
    await store.saveClient(OTHER_CLIENT, null);
  });

  it("sends the merchant to Loyverse, not to a consent screen of ours", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { verifier: _v, challenge } = pkce();
    const { upstream } = await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    const url = new URL(upstream);
    expect(url.origin + url.pathname).toBe("https://api.loyverse.com/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("lv-client");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toContain("OPENID");
  });

  it("never hands a Loyverse token to the MCP client", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { verifier, challenge } = pkce();
    const { code } = await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    const tokens = await provider.exchangeAuthorizationCode(
      CLIENT,
      code,
      verifier,
      CLIENT.redirect_uris[0],
    );

    expect(tokens.access_token).not.toBe("loyverse-access");
    expect(tokens.refresh_token).not.toBe("loyverse-refresh");
    expect(JSON.stringify(tokens)).not.toContain("loyverse-access");
  });

  it("stores the Loyverse token encrypted, not in the clear", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { challenge } = pkce();
    await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    const grant = [...store.grants.values()][0];
    expect(grant?.loyverse_access_enc).not.toContain("loyverse-access");
    expect(decrypt(grant?.loyverse_access_enc as string, KEY)).toBe("loyverse-access");
  });

  it("rejects an authorization code presented without the PKCE verifier", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { challenge } = pkce();
    const { code } = await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    await expect(
      provider.exchangeAuthorizationCode(CLIENT, code, undefined, CLIENT.redirect_uris[0]),
    ).rejects.toThrow(/PKCE/i);
  });

  it("rejects a wrong PKCE verifier", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { challenge } = pkce();
    const { code } = await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    await expect(
      provider.exchangeAuthorizationCode(CLIENT, code, pkce().verifier, CLIENT.redirect_uris[0]),
    ).rejects.toThrow(/PKCE/i);
  });

  it("refuses a code redeemed by a different client", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { verifier, challenge } = pkce();
    const { code } = await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    await expect(
      provider.exchangeAuthorizationCode(OTHER_CLIENT, code, verifier),
    ).rejects.toThrow(/Unknown authorization code/i);
  });

  it("refuses a code redeemed against a different redirect_uri", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { verifier, challenge } = pkce();
    const { code } = await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    await expect(
      provider.exchangeAuthorizationCode(CLIENT, code, verifier, "https://evil.example/callback"),
    ).rejects.toThrow(/redirect_uri/i);
  });

  it("burns the whole grant when a code is replayed", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { verifier, challenge } = pkce();
    const { code } = await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    const first = await provider.exchangeAuthorizationCode(
      CLIENT,
      code,
      verifier,
      CLIENT.redirect_uris[0],
    );
    await expect(
      provider.exchangeAuthorizationCode(CLIENT, code, verifier, CLIENT.redirect_uris[0]),
    ).rejects.toThrow(/already been used/i);

    // The token from the first, possibly stolen, redemption must be dead too.
    await expect(provider.verifyAccessToken(first.access_token)).rejects.toThrow(/revoked/i);
  });

  it("cannot replay the Loyverse callback for a second code", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens(), loyverseTokens()));
    const { challenge } = pkce();

    let upstream = "";
    await provider.authorize(
      CLIENT,
      { redirectUri: CLIENT.redirect_uris[0] as string, codeChallenge: challenge },
      { redirect: (u: string) => (upstream = u) } as never,
    );
    const state = new URL(upstream).searchParams.get("state") as string;

    await provider.handleLoyverseCallback(state, "loyverse-code");
    await expect(provider.handleLoyverseCallback(state, "loyverse-code")).rejects.toThrow(
      /expired or was already used/i,
    );
  });

  it("carries the client's state back so the client can match the response", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { challenge } = pkce();
    const { target } = await authorizeAndCallback(provider, challenge, [READ_SCOPE]);
    expect(new URL(target).searchParams.get("state")).toBe("client-state");
  });

  it("returns an error to the client when the merchant denies access", async () => {
    const provider = build(tokenEndpointReturning());
    const { challenge } = pkce();

    let upstream = "";
    await provider.authorize(
      CLIENT,
      { redirectUri: CLIENT.redirect_uris[0] as string, codeChallenge: challenge, state: "s" },
      { redirect: (u: string) => (upstream = u) } as never,
    );
    const state = new URL(upstream).searchParams.get("state") as string;

    const target = await provider.handleLoyverseCallback(state, undefined, "access_denied");
    expect(new URL(target).searchParams.get("error")).toBe("access_denied");
    expect(new URL(target).searchParams.has("code")).toBe(false);
  });

  it("issues a token carrying only the scopes that were granted", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { verifier, challenge } = pkce();
    const { code } = await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    const tokens = await provider.exchangeAuthorizationCode(
      CLIENT,
      code,
      verifier,
      CLIENT.redirect_uris[0],
    );
    const info = await provider.verifyAccessToken(tokens.access_token);

    expect(info.scopes).toEqual([READ_SCOPE]);
    expect(info.scopes).not.toContain(WRITE_SCOPE);
  });

  it("will not let a refresh widen scope", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { verifier, challenge } = pkce();
    const { code } = await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    const issued = await provider.exchangeAuthorizationCode(
      CLIENT,
      code,
      verifier,
      CLIENT.redirect_uris[0],
    );
    const refreshed = await provider.exchangeRefreshToken(CLIENT, issued.refresh_token as string, [
      WRITE_SCOPE,
    ]);

    const info = await provider.verifyAccessToken(refreshed.access_token);
    expect(info.scopes).not.toContain(WRITE_SCOPE);
  });

  it("rotates the refresh token, so the old one stops working", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { verifier, challenge } = pkce();
    const { code } = await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    const issued = await provider.exchangeAuthorizationCode(
      CLIENT,
      code,
      verifier,
      CLIENT.redirect_uris[0],
    );
    const old = issued.refresh_token as string;

    await provider.exchangeRefreshToken(CLIENT, old);
    await expect(provider.exchangeRefreshToken(CLIENT, old)).rejects.toThrow(/revoked|Unknown/i);
  });

  it("revoking one token ends the whole connection", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { verifier, challenge } = pkce();
    const { code } = await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    const issued = await provider.exchangeAuthorizationCode(
      CLIENT,
      code,
      verifier,
      CLIENT.redirect_uris[0],
    );
    await provider.revokeToken(CLIENT, { token: issued.refresh_token as string });

    await expect(provider.verifyAccessToken(issued.access_token)).rejects.toThrow(/revoked/i);
  });

  it("rejects a token that was never issued", async () => {
    const provider = build(tokenEndpointReturning());
    await expect(provider.verifyAccessToken("made-up")).rejects.toThrow(/Unknown|revoked/i);
  });

  it("refreshes the Loyverse token when it is close to expiring", async () => {
    const fetchImpl = tokenEndpointReturning(
      loyverseTokens({ expires_in: 30 }),
      loyverseTokens({ access_token: "refreshed-access", refresh_token: "refreshed-refresh" }),
    );
    const provider = build(fetchImpl);
    const { challenge } = pkce();
    await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    const grantId = [...store.grants.keys()][0] as string;
    expect(await provider.loyverseAccessTokenFor(grantId)).toBe("refreshed-access");

    // The refreshed pair must be what is persisted, still encrypted.
    const grant = store.grants.get(grantId);
    expect(decrypt(grant?.loyverse_refresh_enc as string, KEY)).toBe("refreshed-refresh");
  });

  it("does not refresh a Loyverse token that is still fresh", async () => {
    const fetchImpl = tokenEndpointReturning(loyverseTokens({ expires_in: 43200 }));
    const provider = build(fetchImpl);
    const { challenge } = pkce();
    await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    const grantId = [...store.grants.keys()][0] as string;
    expect(await provider.loyverseAccessTokenFor(grantId)).toBe("loyverse-access");
    expect(fetchImpl).toHaveBeenCalledTimes(1); // the initial exchange only
  });

  it("refuses to serve a Loyverse token for a revoked grant", async () => {
    const provider = build(tokenEndpointReturning(loyverseTokens()));
    const { challenge } = pkce();
    await authorizeAndCallback(provider, challenge, [READ_SCOPE]);

    const grantId = [...store.grants.keys()][0] as string;
    await store.revokeGrant(grantId);

    await expect(provider.loyverseAccessTokenFor(grantId)).rejects.toThrow(/revoked/i);
  });
});
