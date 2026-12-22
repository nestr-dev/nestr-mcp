/**
 * OAuth Authorization Code Flow with PKCE
 *
 * Handles the OAuth flow where the MCP server acts as the OAuth client
 * and users authenticate directly with Nestr.
 *
 * PKCE Support:
 * - MCP clients send PKCE parameters (code_challenge) to this server
 * - We verify the code_verifier against the stored code_challenge
 * - Towards Nestr we are the client, with a verifier of our own per authorization.
 *   Nestr doesn't require PKCE of us, but enforces it once we send a challenge, so
 *   a code only works for the authorization it was issued for
 */

import { randomBytes, createHash } from "node:crypto";
import { getOAuthConfig } from "./config.js";
import { signedConsentParams } from "./consent.js";
import {
  getStore,
  type PendingAuthWithPKCE,
  type StoredOAuthSession,
} from "./store.js";
import { cidTag } from "../util/request-context.js";

/**
 * Pending OAuth authorization request
 * @deprecated Use PendingAuthWithPKCE from store.ts
 */
export interface PendingAuth {
  state: string;
  redirectUri: string;
  createdAt: number;
  // Where to redirect after successful auth (for browser-based flow)
  finalRedirect?: string;
}

/**
 * OAuth token response from Nestr
 */
export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  token_type: string;
  expires_in: number;
  scope?: string;
}

/**
 * Stored OAuth session after successful authentication
 * @deprecated Use StoredOAuthSession from store.ts
 */
export type OAuthSession = StoredOAuthSession;

// Buffer time before token expiration to trigger refresh (60 seconds)
const TOKEN_EXPIRY_BUFFER_MS = 60 * 1000;

/**
 * Generate a cryptographically secure random string
 */
function generateRandomString(length: number): string {
  return randomBytes(length).toString("base64url").slice(0, length);
}

/**
 * Generate PKCE code verifier (43-128 characters)
 */
export function generateCodeVerifier(): string {
  return generateRandomString(64);
}

/**
 * Generate PKCE code challenge from verifier (S256 method)
 */
export function generateCodeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/**
 * The PKCE parameters for Nestr's authorization URL. The method has to be named:
 * without it Nestr assumes `plain`.
 */
function upstreamChallenge(verifier: string) {
  return { code_challenge: generateCodeChallenge(verifier), code_challenge_method: "S256" };
}

/**
 * Generate an authorization code to give to a client (256 bits)
 */
export function generateAuthorizationCode(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Generate OAuth state parameter
 */
export function generateState(): string {
  return generateRandomString(32);
}

/**
 * Parameters for creating an authorization request
 */
export interface AuthorizationRequestParams {
  clientId: string;
  /** The name the client registered with, shown on Nestr's consent page */
  clientName?: string;
  redirectUri: string;
  scope?: string;
  /** Validated `resource` values (RFC 8707), kept to check the token request against */
  resource?: string[];
  /** The client's own state, returned to it with the code */
  state?: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  /** Identifier for the MCP client (e.g., "claude-code", "cursor") for token metadata */
  clientConsumer?: string;
  /**
   * Version string from MCP `clientInfo.version` (the structured handshake field).
   * Forwarded as `client_version` on the authorize URL so the upstream OAuth
   * server can record outdated installs without us having to roundtrip on alias.
   */
  clientVersion?: string;
  /**
   * Stable per-install id, forwarded as `client_instance_id` on the authorize
   * URL. Nestr keeps one token row per (user, client, consumer, scope, instance),
   * so two installs of the same MCP client for one user each keep their own
   * row instead of the second login replacing the first one's tokens.
   * Nestr reads it only here (it rides the auth code into the token row and is
   * carried over on refresh), so it is not sent at the token exchange.
   */
  clientInstanceId?: string;
  /** GA4 client_id for cross-domain analytics tracking */
  gaClientId?: string;
}

/**
 * Create a new pending auth request and return the authorization URL
 *
 * Supports PKCE: We store the code_challenge and verify it when the client
 * exchanges the code. Towards Nestr we use a separate verifier of our own.
 */
export async function createAuthorizationRequest(
  redirectUri: string,
  finalRedirect?: string
): Promise<{ authUrl: string; state: string }>;
export async function createAuthorizationRequest(
  params: AuthorizationRequestParams
): Promise<{ authUrl: string; state: string }>;
export async function createAuthorizationRequest(
  redirectUriOrParams: string | AuthorizationRequestParams,
  finalRedirect?: string
): Promise<{ authUrl: string; state: string }> {
  const config = getOAuthConfig();
  const store = getStore();

  // Handle legacy signature (redirectUri, finalRedirect)
  if (typeof redirectUriOrParams === "string") {
    if (!config.clientId) {
      throw new Error(
        "NESTR_OAUTH_CLIENT_ID environment variable is required for OAuth flow"
      );
    }

    const state = generateState();
    const upstreamVerifier = generateCodeVerifier();

    // Store pending auth
    await store.storePendingAuth({
      state,
      upstreamVerifier,
      redirectUri: redirectUriOrParams,
      clientId: config.clientId,
      createdAt: Date.now(),
    });

    // Build authorization URL
    const urlParams = new URLSearchParams({
      response_type: "code",
      client_id: config.clientId,
      redirect_uri: redirectUriOrParams,
      state,
      scope: config.scopes.join(" "),
      ...upstreamChallenge(upstreamVerifier),
      // No MCP client here: the token goes to our own landing page. Say so, or
      // Nestr would warn about an unknown app on our own sign-in button.
      ...signedConsentParams({
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        state,
        clientName: "Nestr MCP",
        redirectUri: redirectUriOrParams,
      }),
    });

    const authUrl = `${config.authorizationEndpoint}?${urlParams}`;
    return { authUrl, state };
  }

  // New signature with full params (for dynamic client registration)
  const params = redirectUriOrParams;
  // Always our own: with a client's value, a second request using the same state
  // would replace the first and receive its code.
  const state = generateState();
  const upstreamVerifier = generateCodeVerifier();

  // Store pending auth with PKCE info
  // redirectUri here is the MCP CLIENT's redirect_uri (where we redirect with the code)
  await store.storePendingAuth({
    state,
    clientState: params.state ?? null,
    upstreamVerifier,
    redirectUri: params.redirectUri, // MCP client's callback URL
    clientId: params.clientId,
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: params.codeChallengeMethod,
    createdAt: Date.now(),
    scope: params.scope,
    resource: params.resource,
    clientConsumer: params.clientConsumer,
    clientVersion: params.clientVersion,
    gaClientId: params.gaClientId,
  });

  // Build authorization URL for Nestr, with our own PKCE challenge, not the client's
  // Use our configured client_id to talk to Nestr
  // IMPORTANT: We tell Nestr to redirect back to OUR callback, not the MCP client's
  const nestrClientId = config.clientId || params.clientId;

  // We need our own callback URL to be passed here, not the MCP client's
  // The caller should pass ourCallbackUrl in a separate field if needed
  // For now, we construct it - this will be overridden by http.ts
  const urlParams = new URLSearchParams({
    response_type: "code",
    client_id: nestrClientId,
    redirect_uri: params.redirectUri, // Will be overridden by caller with our callback URL
    state,
    scope: params.scope || config.scopes.join(" "),
    ...upstreamChallenge(upstreamVerifier),
    ...signedConsentParams({
      clientId: nestrClientId,
      clientSecret: config.clientSecret,
      state,
      clientName: params.clientName,
      redirectUri: params.redirectUri, // The MCP client's, where the user ends up
    }),
  });

  // Pass client_consumer to Nestr for token metadata (identifies MCP client like claude-code, cursor)
  if (params.clientConsumer) {
    urlParams.set("client_consumer", params.clientConsumer);
  }
  // Pass client_version so the upstream OAuth server can record the version
  // alongside the consumer (slashme-online PR #1392). Different versions of
  // the same consumer share a token row but are distinguishable in metadata.
  if (params.clientVersion) {
    urlParams.set("client_version", params.clientVersion);
  }
  if (params.clientInstanceId) {
    urlParams.set("client_instance_id", params.clientInstanceId);
  }

  const authUrl = `${config.authorizationEndpoint}?${urlParams}`;
  return { authUrl, state };
}

/**
 * Get and remove a pending auth request
 */
export async function getPendingAuth(state: string): Promise<PendingAuthWithPKCE | undefined> {
  return getStore().consumePendingAuth(state);
}

/**
 * Verify PKCE code_verifier against stored code_challenge
 *
 * @param codeVerifier - The code_verifier from the token request
 * @param codeChallenge - The stored code_challenge from the auth request
 * @param method - The code_challenge_method (only S256 is supported)
 * @returns true if verification passes
 */
export function verifyPKCE(
  codeVerifier: string,
  codeChallenge: string,
  method: string = "S256"
): boolean {
  if (method !== "S256") {
    // Only S256 is supported per OAuth 2.1
    return false;
  }

  // Generate challenge from verifier and compare
  const computedChallenge = generateCodeChallenge(codeVerifier);
  return computedChallenge === codeChallenge;
}

/**
 * Exchange authorization code for tokens
 *
 * @param codeVerifier - Our PKCE verifier. Leave out when the authorization had no
 *   challenge: Nestr refuses a verifier it has no challenge for.
 */
export async function exchangeCodeForTokens(
  code: string,
  redirectUri: string,
  codeVerifier?: string
): Promise<TokenResponse> {
  const config = getOAuthConfig();

  if (!config.clientId) {
    throw new Error("NESTR_OAUTH_CLIENT_ID is required");
  }

  const body: Record<string, string> = {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: config.clientId,
    ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
  };

  // Add client secret (required by Nestr)
  if (config.clientSecret) {
    body.client_secret = config.clientSecret;
  }

  const response = await fetch(config.tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Token exchange failed: ${response.status} - ${errorText}`);
  }

  return response.json() as Promise<TokenResponse>;
}

/**
 * Refresh an access token using refresh token
 */
export async function refreshAccessToken(
  refreshToken: string
): Promise<TokenResponse> {
  const config = getOAuthConfig();

  if (!config.clientId) {
    throw new Error("NESTR_OAUTH_CLIENT_ID is required");
  }

  const body: Record<string, string> = {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: config.clientId,
  };

  if (config.clientSecret) {
    body.client_secret = config.clientSecret;
  }

  const response = await fetch(config.tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Token refresh failed: ${response.status} - ${errorText}`);
  }

  return response.json() as Promise<TokenResponse>;
}

/**
 * Store an OAuth session (persisted to store)
 * @param sessionId - The session identifier (used as key for token lookup)
 * @param tokens - The OAuth token response from Nestr
 * @param userId - Optional Nestr user ID for analytics (GA4 user_id)
 */
export async function storeOAuthSession(
  sessionId: string,
  tokens: TokenResponse,
  userId?: string
): Promise<void> {
  await getStore().storeSession(sessionId, {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + tokens.expires_in * 1000,
    scope: tokens.scope,
    userId,
  });
}

/**
 * Per-process single-flight map for token refreshes, keyed by sessionId.
 *
 * OAuth servers commonly one-shot or rotate refresh tokens, so N concurrent
 * refreshes for the same session leave N-1 refreshes failing with
 * invalid_grant and the surviving one sometimes racing into the store. We
 * coalesce so only the first caller actually hits /token; the rest await the
 * same promise. Cross-pod races still exist but are much rarer than in-pod
 * bursts from parallel tool calls.
 */
const refreshInFlight = new Map<string, Promise<OAuthSession | undefined>>();

async function refreshAndReload(
  sessionId: string,
  refreshToken: string
): Promise<OAuthSession | undefined> {
  const store = getStore();
  let lastError: string | undefined;
  // Retry once after a short delay to handle transient failures
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      console.log(`${cidTag()}[Refresh] attempt=${attempt + 1} sessionKey=...${sessionId.slice(-6)}`);
      const tokens = await refreshAccessToken(refreshToken);
      // Store the new tokens *and* a success record under the same key.
      // sessionId here is the original access token used to look up the row;
      // storeOAuthSession overwrites both accessToken/refreshToken fields.
      await store.storeSession(sessionId, {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: Date.now() + tokens.expires_in * 1000,
        scope: tokens.scope,
        // Preserve userId from the existing session if present
        userId: (await store.getSession(sessionId))?.userId,
        lastRefreshAttempt: { at: Date.now(), success: true },
      });
      return await store.getSession(sessionId);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt === 0) {
        console.warn(`${cidTag()}[Refresh] attempt 1 failed, retrying in 1s: ${lastError}`);
        await new Promise(resolve => setTimeout(resolve, 1000));
      } else {
        console.error(`${cidTag()}[Refresh] failed after 2 attempts: ${lastError}`);
        // Refresh permanently failed. Record the failure on the session so
        // nestr_diagnose can report it, then remove (but only after a small
        // delay-window where diagnose can still see it). We just remove —
        // diagnose reads from the in-memory MCP session instead, which is
        // updated via the onRefreshAttempt callback.
        await store.removeSession(sessionId);
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Get an OAuth session, refreshing if needed
 */
export async function getOAuthSession(
  sessionId: string
): Promise<OAuthSession | undefined> {
  const store = getStore();
  const session = await store.getSession(sessionId);

  if (!session) {
    return undefined;
  }

  // Token is still valid — happy path, no refresh needed.
  if (Date.now() < session.expiresAt - TOKEN_EXPIRY_BUFFER_MS) {
    return session;
  }

  if (!session.refreshToken) {
    await store.removeSession(sessionId);
    return undefined;
  }

  // Single-flight: if a refresh for this sessionId is already in flight,
  // await its result instead of kicking off a competing one.
  const existing = refreshInFlight.get(sessionId);
  if (existing) {
    return existing;
  }

  const promise = refreshAndReload(sessionId, session.refreshToken)
    .finally(() => refreshInFlight.delete(sessionId));
  refreshInFlight.set(sessionId, promise);
  return promise;
}

/**
 * Remove an OAuth session
 */
export async function removeOAuthSession(sessionId: string): Promise<void> {
  await getStore().removeSession(sessionId);
}
