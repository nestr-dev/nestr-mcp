/**
 * Validation of the `resource` (RFC 8707) and `scope` parameters that clients
 * send to our OAuth endpoints.
 */

import { getOAuthConfig } from "./config.js";

/** An OAuth error response body (RFC 6749 §5.2). */
export interface OAuthParamError {
  error: "invalid_target" | "invalid_request";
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

/** The URLs that identify this server: the MCP endpoint and its read-only one. */
function ourResources(): string[] {
  const base = getOAuthConfig().resourceIdentifier.replace(/\/+$/, "");
  return [base, `${base}/readonly`];
}

/**
 * Check a request's `resource` parameter, which may be repeated (an array).
 * Every value must identify this server, and must be among `authorized`, the
 * resources stored with the authorization request, when there are any.
 *
 * Returns the normalized values, or none when the client sent none: older
 * clients don't, and RFC 6749 treats an empty parameter as omitted.
 */
export function validateResource(
  resource: unknown,
  authorized?: string[]
): { resource?: string[] } | OAuthParamError {
  const values = (Array.isArray(resource) ? resource : [resource]).filter(
    (value) => value !== undefined && value !== ""
  );
  if (values.length === 0) return {};

  const ours = ourResources();
  const known = ours.map(normalizeResource);
  const accepted: string[] = [];
  for (const value of values) {
    const normalized = typeof value === "string" ? normalizeResource(value) : undefined;
    if (!normalized || !known.includes(normalized)) {
      return { error: "invalid_target", error_description: `resource must be ${ours.join(" or ")}` };
    }
    if (authorized && !authorized.includes(normalized)) {
      return { error: "invalid_target", error_description: "resource differs from the authorization request" };
    }
    accepted.push(normalized);
  }
  return { resource: accepted };
}

/**
 * The scope to ask Nestr for. Unknown scopes are dropped, because MCP clients add
 * ones such as `offline_access` on their own. When nothing known is left, the
 * client's registered scope applies, and otherwise the default; the user still
 * approves the result on Nestr's consent page.
 */
export function resolveScope(requested?: string, registered?: string): string {
  const { scopes } = getOAuthConfig();
  if (!requested) return scopes.join(" ");
  const known = (scope = "") => {
    const tokens = scope.split(" ");
    return scopes.filter((supported) => tokens.includes(supported));
  };
  return [known(requested), known(registered), scopes].find((list) => list.length > 0)!.join(" ");
}

/**
 * Refuse named parameters that are not plain strings: a repeated or bracketed
 * parameter parses to an array or object. Absent (or JSON null) is fine.
 */
export function checkStringParams(
  params: Record<string, unknown>,
  names: string[]
): OAuthParamError | undefined {
  const invalid = names.find((name) => params[name] != null && typeof params[name] !== "string");
  if (!invalid) return undefined;
  return { error: "invalid_request", error_description: `${invalid} must be a single string` };
}

/** Quote untrusted input for a log line: newlines escaped, length capped. */
export function quoteForLog(value: unknown): string {
  return (JSON.stringify(value) ?? "undefined").slice(0, 100);
}
