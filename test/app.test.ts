import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/remote/app.js";
import { MemoryStore } from "./helpers/memory-store.js";

/**
 * Drives the real Express app over real HTTP. This is the only test that
 * proves the OAuth router, the bearer middleware and the MCP transport are
 * actually wired to each other rather than merely correct in isolation.
 */

const KEY = randomBytes(32).toString("base64url");
const CLIENT_REDIRECT = "https://claude.ai/api/mcp/auth_callback";

let server: Server;
let origin: string;
let store: MemoryStore;

/** Stands in for Loyverse's token endpoint. */
const loyverseFetch = vi.fn(async () =>
  new Response(
    JSON.stringify({
      access_token: "loyverse-access",
      token_type: "Bearer",
      expires_in: 43200,
      refresh_token: "loyverse-refresh",
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  ),
);

beforeAll(async () => {
  store = new MemoryStore();
  const { app } = createApp(
    {
      // The app is told it lives here; the test reaches it on a local port.
      publicUrl: "http://localhost",
      databaseUrl: "unused",
      encryptionKey: KEY,
      loyverseClientId: "lv-client",
      loyverseClientSecret: "lv-secret",
    },
    { store, fetchImpl: loyverseFetch as unknown as typeof fetch },
  );

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("discovery", () => {
  it("advertises authorization server metadata", async () => {
    const res = await fetch(`${origin}/.well-known/oauth-authorization-server`);
    expect(res.status).toBe(200);

    const meta = (await res.json()) as Record<string, unknown>;
    expect(meta["authorization_endpoint"]).toContain("/authorize");
    expect(meta["token_endpoint"]).toContain("/token");
    expect(meta["registration_endpoint"]).toContain("/register");
    expect(meta["scopes_supported"]).toEqual(["loyverse:read", "loyverse:write"]);
    // Claude will not use an authorization server without PKCE S256.
    expect(meta["code_challenge_methods_supported"]).toContain("S256");
  });

  it("advertises protected resource metadata pointing back at the issuer", async () => {
    const res = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`);
    expect(res.status).toBe(200);

    const meta = (await res.json()) as { authorization_servers?: string[]; resource?: string };
    expect(meta.resource).toContain("/mcp");
    expect(meta.authorization_servers?.length).toBeGreaterThan(0);
  });

  it("serves a landing page naming the connector URL", async () => {
    const body = await (await fetch(`${origin}/`)).text();
    expect(body).toContain("/mcp");
    expect(body).toContain("not affiliated with Loyverse");
  });
});

describe("the MCP endpoint is protected", () => {
  it("refuses an unauthenticated call and points at the metadata", async () => {
    const res = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata");
  });

  it("refuses a bearer token it never issued", async () => {
    const res = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer nonsense" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(401);
  });

  it("rejects GET, since the server is stateless", async () => {
    expect((await fetch(`${origin}/mcp`)).status).toBe(405);
  });
});

describe("end to end: register, authorize, exchange, call", () => {
  async function connect(scope: string) {
    // 1. Dynamic client registration.
    const registration = await fetch(`${origin}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Test client",
        redirect_uris: [CLIENT_REDIRECT],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    expect(registration.status).toBe(201);
    const client = (await registration.json()) as { client_id: string };

    // 2. Authorize. The server should bounce us to Loyverse.
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");

    const authorizeUrl = new URL(`${origin}/authorize`);
    authorizeUrl.searchParams.set("client_id", client.client_id);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("redirect_uri", CLIENT_REDIRECT);
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("scope", scope);
    authorizeUrl.searchParams.set("state", "abc123");

    const authorize = await fetch(authorizeUrl, { redirect: "manual" });
    expect(authorize.status).toBe(302);
    const upstream = new URL(authorize.headers.get("location") as string);
    expect(upstream.host).toBe("api.loyverse.com");

    // 3. Loyverse sends the merchant back to us.
    const callback = new URL(`${origin}/callback`);
    callback.searchParams.set("state", upstream.searchParams.get("state") as string);
    callback.searchParams.set("code", "loyverse-code");

    const back = await fetch(callback, { redirect: "manual" });
    expect(back.status).toBe(302);
    const toClient = new URL(back.headers.get("location") as string);
    expect(toClient.searchParams.get("state")).toBe("abc123");

    // 4. Exchange our code for our token.
    const tokenRes = await fetch(`${origin}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: toClient.searchParams.get("code") as string,
        redirect_uri: CLIENT_REDIRECT,
        client_id: client.client_id,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    return (await tokenRes.json()) as { access_token: string; scope: string };
  }

  async function listTools(accessToken: string) {
    const res = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      }),
    });
    expect(res.status).toBe(200);

    const listed = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const text = await listed.text();
    // Stateless streamable HTTP answers as SSE; the JSON is on a data: line.
    const line = text
      .split("\n")
      .find((l) => l.startsWith("data:"))
      ?.slice(5);
    const payload = JSON.parse(line ?? text) as {
      result: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] };
    };
    return payload.result.tools;
  }

  it("grants read-only by default and hides every write tool", async () => {
    const token = await connect("loyverse:read");
    expect(token.scope).toBe("loyverse:read");

    const tools = await listTools(token.access_token);
    expect(tools.length).toBe(26);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    expect(tools.find((t) => t.name === "loyverse_delete")).toBeUndefined();
    expect(tools.find((t) => t.name === "loyverse_refund_receipt")).toBeUndefined();
  });

  it("exposes the full surface when write was granted", async () => {
    const token = await connect("loyverse:read loyverse:write");
    const tools = await listTools(token.access_token);

    expect(tools.length).toBe(41);
    expect(tools.find((t) => t.name === "loyverse_refund_receipt")).toBeDefined();
  });
});
