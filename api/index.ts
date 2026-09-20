/**
 * Vercel entry point. Every route is rewritten here by vercel.json, so the
 * whole OAuth surface and the MCP endpoint run in one function.
 *
 * This imports the compiled output rather than the TypeScript sources so the
 * deployed artifact is the same one `npm test` and the local dev server run.
 * Vercel's build step runs `npm run build` before bundling this file.
 */
import { createApp } from "../dist/remote/app.js";
import { loadRemoteConfig } from "../dist/remote/config.js";

const { app } = createApp(loadRemoteConfig());

export default app;
