/**
 * The upstream half of the flow: this server is an authorization server to
 * Claude, and an OAuth client to Loyverse.
 *
 * Endpoints are from the Authorization section of the official Loyverse API
 * reference, vendored at docs/loyverse-openapi.yaml.
 */

export const LOYVERSE_AUTHORIZE_URL = "https://api.loyverse.com/oauth/authorize";
export const LOYVERSE_TOKEN_URL = "https://api.loyverse.com/oauth/token";

export interface LoyverseOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface LoyverseTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
}

export function buildAuthorizeUrl(
  config: LoyverseOAuthConfig,
  scopes: string[],
  state: string,
): string {
  const url = new URL(LOYVERSE_AUTHORIZE_URL);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", config.redirectUri);
  // Loyverse expects the scope list space separated.
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("state", state);
  return url.toString();
}

export async function exchangeCode(
  config: LoyverseOAuthConfig,
  code: string,
  fetchImpl: typeof fetch = fetch,
): Promise<LoyverseTokenResponse> {
  return post(
    {
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: config.redirectUri,
      code,
      grant_type: "authorization_code",
    },
    fetchImpl,
  );
}

export async function refreshLoyverseToken(
  config: LoyverseOAuthConfig,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<LoyverseTokenResponse> {
  return post(
    {
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    },
    fetchImpl,
  );
}

async function post(
  body: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<LoyverseTokenResponse> {
  const response = await fetchImpl(LOYVERSE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(body).toString(),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Loyverse token endpoint returned ${response.status}: ${text.slice(0, 300)}`);
  }
  const parsed = JSON.parse(text) as LoyverseTokenResponse;
  if (!parsed.access_token) {
    throw new Error("Loyverse token endpoint returned no access_token.");
  }
  return parsed;
}

/**
 * The merchant id from an OPENID id_token, used to recognise a returning
 * merchant. Only the payload is read; Loyverse signs it, and we are reading it
 * over a TLS connection we just made to them, so this is not a trust boundary.
 */
export function merchantIdFromIdToken(idToken: string | undefined): string | undefined {
  if (!idToken) return undefined;
  const payload = idToken.split(".")[1];
  if (!payload) return undefined;
  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      sub?: string;
    };
    return decoded.sub;
  } catch {
    return undefined;
  }
}
