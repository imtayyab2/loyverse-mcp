#!/usr/bin/env node
import { loadDotEnv } from "../config.js";
import { createApp } from "./app.js";
import { loadRemoteConfig } from "./config.js";

loadDotEnv(".env.remote");
loadDotEnv();

const port = Number(process.env["PORT"] ?? 3200);
const { app } = createApp(loadRemoteConfig());

app.listen(port, () => {
  console.log(`Loyverse MCP remote server listening on http://localhost:${port}`);
  console.log(`MCP endpoint: http://localhost:${port}/mcp`);
});
