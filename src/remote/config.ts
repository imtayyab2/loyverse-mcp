import { LoyverseConfigError } from "../loyverse/errors.js";
import type { RemoteConfig } from "./app.js";

/**
 * Fails loudly at startup rather than at the first merchant's authorization,
 * because a half-configured OAuth server produces errors that look like
 * Loyverse's fault rather than ours.
 */
export function loadRemoteConfig(env: NodeJS.ProcessEnv = process.env): RemoteConfig {
  const publicUrl = required(env, "PUBLIC_URL");
  const encryptionKey = required(env, "TOKEN_ENCRYPTION_KEY");

  if (encryptionKey.length < 32) {
    throw new LoyverseConfigError(
      "TOKEN_ENCRYPTION_KEY is too short. Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('base64url'))\"",
    );
  }
  if (!publicUrl.startsWith("https://") && !publicUrl.startsWith("http://localhost")) {
    throw new LoyverseConfigError(
      "PUBLIC_URL must be an https URL. OAuth redirect URIs are rejected over plain http.",
    );
  }

  return {
    publicUrl: publicUrl.replace(/\/+$/, ""),
    databaseUrl: required(env, "DATABASE_URL"),
    encryptionKey,
    loyverseClientId: required(env, "LOYVERSE_CLIENT_ID"),
    loyverseClientSecret: required(env, "LOYVERSE_CLIENT_SECRET"),
    ...(env["LOYVERSE_API_BASE"] ? { loyverseApiBase: env["LOYVERSE_API_BASE"] } : {}),
  };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new LoyverseConfigError(
      `${name} is not set. See .env.remote.example for what the hosted server needs.`,
    );
  }
  return value;
}
