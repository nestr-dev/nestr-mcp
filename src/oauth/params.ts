/**
 * Validation of the `resource` (RFC 8707) and `scope` parameters that clients
 * send to our OAuth endpoints.
 */

import { getOAuthConfig } from "./config.js";

/** An OAuth error response body (RFC 6749 §5.2). */
export interface OAuthParamError {
  error: "invalid_target" | "invalid_scope";
  error_description: string;
}

/**
 * Canonical form for comparing resource identifiers. URL parsing lowercases the
 * scheme and host and drops a default port; a trailing slash is ignored because
 * clients differ on it.
 */
function normalizeResource(value: string): string | undefined {
  try {
    const url = new URL(value);
    url.pathname = url.pathname.replace(/\/+$/, "");
    return url.href;
  } catch {
    return undefined;
  }
}

/**
 * Check a request's `resource` parameter, which may be repeated (an array).
 * Every value must identify this server, and must match `authorized`, the
 * resource stored with the authorization request, when there is one.
 *
 * Returns the resource identifier, or undefined when the client sent none:
 * older clients don't, and RFC 6749 treats an empty parameter as omitted.
 */
export function validateResource(
  resource: unknown,
  authorized?: string
): { resource?: string } | OAuthParamError {
  const values = (Array.isArray(resource) ? resource : [resource]).filter(
    (value) => value !== undefined && value !== ""
  );
  if (values.length === 0) return {};

  const { resourceIdentifier } = getOAuthConfig();
  const allowed = [resourceIdentifier, authorized ?? resourceIdentifier].map(normalizeResource);
  const valid = values.every((value) => {
    const normalized = typeof value === "string" ? normalizeResource(value) : undefined;
    return normalized !== undefined && allowed.every((entry) => entry === normalized);
  });
  if (!valid) {
    return {
      error: "invalid_target",
      error_description: `resource must be ${resourceIdentifier}`,
    };
  }
  return { resource: resourceIdentifier };
}

/**
 * Reduce a requested scope to the scopes we support. Unknown ones are dropped
 * rather than refused, because MCP clients add scopes such as `offline_access`
 * on their own. When nothing known is left the request is refused: falling back
 * to the default would grant more than the client asked for.
 *
 * Returns no scope when none was requested, so callers apply their default.
 */
export function validateScope(scope: unknown): { scope?: string } | OAuthParamError {
  if (scope === undefined || scope === "") return {};

  const { scopes } = getOAuthConfig();
  const requested = typeof scope === "string" ? scope.split(" ") : [];
  const known = scopes.filter((supported) => requested.includes(supported));
  if (known.length === 0) {
    return {
      error: "invalid_scope",
      error_description: `Supported scopes: ${scopes.join(" ")}`,
    };
  }
  return { scope: known.join(" ") };
}
