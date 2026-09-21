/**
 * Package entry point, and the file the hosting platform runs.
 *
 * This is the hosted HTTP server. The stdio command-line server, which is what
 * the npm `bin` and the desktop extension use, lives in cli.ts.
 *
 * The split is not arbitrary: Vercel's Express detection resolves the function
 * handler to the built `index.js`, so the web server has to be what that name
 * compiles to. Importing serve.js starts it listening.
 */
import app from "./remote/serve.js";

export default app;
