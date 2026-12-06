import { IdentityProvider } from "./types";
import logger from "@/lib/logger";

const log = logger.child("Auth");

export const getEnvVar = (key: string): string => {
  const value = window.ENV?.[key] || import.meta.env[key] || "";

  log.trace("env var check:", key, {
    source: window.ENV?.[key]
      ? "window.ENV"
      : import.meta.env[key]
        ? "import.meta.env"
        : "default",
    valueLength: value?.length,
  });

  return value;
};

export const isValidJWT = (token: string): boolean => {
  if (!token || typeof token !== "string") {
    log.debug("JWT validation: empty or non-string token");
    return false;
  }

  const parts = token.split(".");
  const isValid = parts.length === 3 && parts.every((part) => part.length > 0);

  log.debug("JWT validation:", { partsCount: parts.length, isValid });

  return isValid;
};

export const getIdentityProvider = (): IdentityProvider | null => {
  const provider = getEnvVar("VITE_IDENTITY_PROVIDER").toLowerCase();
  const validProviders = ["oauth2-proxy", "auth0", "okta", "stub"];

  if (validProviders.includes(provider)) {
    log.info("Identity provider:", provider);
    return provider as IdentityProvider;
  }

  // No silent fallback. The stub adapter hands the page a development user
  // holding every role, so it is used only when asked for by name. A missing
  // or unknown value ("keycloak" included, removed in Phase 8) stops the UI
  // at its login page with a configuration error instead.
  log.error("Invalid or missing VITE_IDENTITY_PROVIDER", {
    configured: provider,
    validProviders,
  });
  return null;
};

/**
 * The payload of a JWT, decoded WITHOUT verification. Development only: the stub
 * adapter uses it to read a token a developer put in .env. Nothing on the
 * oauth2-proxy path decodes a token any more (Phase 13), which is why the
 * jwt-decode dependency is gone.
 */
export const decodeJwtPayload = (token: string): Record<string, unknown> => {
  const part = token.split(".")[1];
  if (!part) throw new Error("not a JWT");
  const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
};

/** Roles and org in the shape the oauth2-proxy adapter gives the app. */
export const identityFromClaims = (
  claims: Record<string, unknown>,
): { roles: string[]; org_id: string | null } => {
  const realmAccess = claims.realm_access as { roles?: unknown } | undefined;
  return {
    roles: Array.isArray(realmAccess?.roles)
      ? realmAccess.roles.filter((r): r is string => typeof r === "string")
      : [],
    org_id: typeof claims.org_id === "string" ? claims.org_id : null,
  };
};
