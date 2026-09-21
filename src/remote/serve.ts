#!/usr/bin/env node
import express from "express";
import { createApp } from "./app.js";
import { loadRemoteConfig } from "./config.js";

/**
 * Production entry point for the hosted server. Vercel detects the Express
 * app here and runs it; locally, `npm run dev:remote` loads a .env first and
 * then calls straight through to this.
 */
export function buildServer(): express.Express {
  try {
    return createApp(loadRemoteConfig()).app;
  } catch (error) {
    // A missing environment variable would otherwise throw at module load,
    // which the platform reports as an opaque crash with the reason buried in
    // build logs. Answering with the reason makes a half-finished deployment
    // diagnosable from a browser.
    const reason = error instanceof Error ? error.message : String(error);
    const app = express();
    app.disable("x-powered-by");
    // A bare middleware, not app.all("*"): Express 5 rejects that wildcard.
    app.use((_req, res) => {
      res.status(503).type("text/plain").send(`This server is not configured yet.\n\n${reason}\n`);
    });
    return app;
  }
}

export function start(app: express.Express = buildServer()): void {
  const port = Number(process.env["PORT"] ?? 3200);
  app.listen(port, () => {
    console.log(`Loyverse MCP remote server listening on port ${port}`);
  });
}

const app = buildServer();
start(app);

export default app;
