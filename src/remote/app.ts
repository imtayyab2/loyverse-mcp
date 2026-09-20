import express, { type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";

import { createServer } from "../server.js";
import { DEFAULT_API_BASE } from "../loyverse/client.js";
import { LoyverseOAuthProvider } from "./provider.js";
import { Store, type OAuthStore } from "./store.js";
import { canWrite, READ_SCOPE, SUPPORTED_SCOPES, WRITE_SCOPE } from "./scopes.js";

export interface RemoteConfig {
  /** Public origin this server is reachable at, e.g. https://loyverse-mcp.vercel.app */
  publicUrl: string;
  databaseUrl: string;
  encryptionKey: string;
  loyverseClientId: string;
  loyverseClientSecret: string;
  loyverseApiBase?: string;
}

/** Injection points, used by the integration tests. Unset in production. */
export interface RemoteDeps {
  store?: OAuthStore;
  fetchImpl?: typeof fetch;
}

export function createApp(config: RemoteConfig, deps: RemoteDeps = {}) {
  const issuer = new URL(config.publicUrl);
  const store = deps.store ?? new Store(config.databaseUrl);
  const provider = new LoyverseOAuthProvider({
    store,
    encryptionKey: config.encryptionKey,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    loyverse: {
      clientId: config.loyverseClientId,
      clientSecret: config.loyverseClientSecret,
      redirectUri: new URL("/callback", issuer).toString(),
    },
  });

  const app = express();
  app.disable("x-powered-by");
  // Exactly one hop: Vercel's edge. `true` would trust any X-Forwarded-For a
  // caller sent, which lets anyone spoof their way past the rate limiting the
  // auth router puts on /register, /authorize and /token.
  app.set("trust proxy", 1);

  // Discovery, registration, /authorize, /token and /revoke.
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: issuer,
      baseUrl: issuer,
      resourceServerUrl: new URL("/mcp", issuer),
      resourceName: "Loyverse",
      serviceDocumentationUrl: new URL("https://github.com/imtayyab2/loyverse-mcp#readme"),
      scopesSupported: [...SUPPORTED_SCOPES],
    }),
  );

  // Where Loyverse sends the merchant back after they approve.
  app.get("/callback", async (req: Request, res: Response) => {
    const { state, code, error } = req.query;
    if (typeof state !== "string") {
      res.status(400).type("text/plain").send("Missing state. Start again from Claude.");
      return;
    }
    try {
      const target = await provider.handleLoyverseCallback(
        state,
        typeof code === "string" ? code : undefined,
        typeof error === "string" ? error : undefined,
      );
      res.redirect(target);
    } catch (err) {
      res
        .status(400)
        .type("text/plain")
        .send(err instanceof Error ? err.message : "Authorization failed.");
    }
  });

  const resourceMetadataUrl = new URL(
    "/.well-known/oauth-protected-resource/mcp",
    issuer,
  ).toString();

  const bearer = requireBearerAuth({
    verifier: provider,
    requiredScopes: [READ_SCOPE],
    resourceMetadataUrl,
  });

  app.post("/mcp", bearer, express.json({ limit: "4mb" }), async (req: Request, res: Response) => {
    const auth = req.auth;
    if (!auth) {
      res.status(401).end();
      return;
    }

    const grantId = auth.extra?.["grantId"];
    if (typeof grantId !== "string") {
      res.status(401).json(jsonRpcError("This token is not bound to a Loyverse account."));
      return;
    }

    try {
      const accessToken = await provider.loyverseAccessTokenFor(grantId);
      const server = createServer(
        {
          accessToken,
          baseUrl: config.loyverseApiBase ?? DEFAULT_API_BASE,
          timeoutMs: 30_000,
        },
        { allowWrites: canWrite(auth.scopes) },
      );

      // Stateless: one server and transport per request, so nothing has to be
      // held between invocations of a serverless function.
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res
          .status(500)
          .json(jsonRpcError(err instanceof Error ? err.message : "Internal error."));
      }
    }
  });

  // Stateless mode supports POST only; be explicit rather than returning a 404.
  for (const method of ["get", "delete"] as const) {
    app[method]("/mcp", (_req: Request, res: Response) => {
      res.status(405).json(jsonRpcError("This server is stateless. Use POST."));
    });
  }

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ ok: true, scopes: SUPPORTED_SCOPES, writeScope: WRITE_SCOPE });
  });

  app.get("/", (_req: Request, res: Response) => {
    res.type("text/html").send(landingPage(issuer.toString()));
  });

  return { app, provider, store };
}

function jsonRpcError(message: string) {
  return { jsonrpc: "2.0", error: { code: -32_000, message }, id: null };
}

function landingPage(origin: string): string {
  const mcpUrl = new URL("/mcp", origin).toString();
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Loyverse MCP Server</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.6 system-ui, sans-serif; max-width: 42rem; margin: 4rem auto; padding: 0 1.5rem; }
  code { background: rgba(127,127,127,.16); padding: .15em .4em; border-radius: .25rem; }
  a { color: inherit; }
</style>
</head>
<body>
<h1>Loyverse MCP Server</h1>
<p>A remote <a href="https://modelcontextprotocol.io">Model Context Protocol</a> server for
the Loyverse point-of-sale API. Add it to Claude as a custom connector using this URL:</p>
<p><code>${mcpUrl}</code></p>
<p>Claude will send you to Loyverse to approve access. This server never sees your Loyverse
password, and the token it holds can be revoked by disconnecting the connector.</p>
<p>Unofficial, and not affiliated with Loyverse.
<a href="https://github.com/imtayyab2/loyverse-mcp#readme">Documentation and privacy policy</a>.</p>
</body>
</html>`;
}
