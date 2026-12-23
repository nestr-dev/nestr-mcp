#!/usr/bin/env node
/**
 * Nestr MCP Server - HTTP entry point
 *
 * For hosted deployment at mcp.nestr.io
 *
 * Serves:
 *   GET  /                                    - Landing page with documentation
 *   GET  /.well-known/oauth-protected-resource - OAuth protected resource metadata (RFC 9728)
 *   GET  /.well-known/oauth-authorization-server - OAuth authorization server metadata (RFC 8414)
 *   POST /oauth/register                      - Dynamic client registration (RFC 7591)
 *   GET  /oauth/authorize                     - Initiates OAuth flow, redirects to Nestr
 *   GET  /oauth/callback                      - Handles OAuth callback from Nestr
 *   POST /oauth/device                        - Device authorization endpoint (RFC 8628)
 *   POST /oauth/token                         - Token endpoint (proxies to Nestr with PKCE verification)
 *   POST /mcp                                 - MCP protocol endpoint (Streamable HTTP)
 *   GET  /mcp                                 - SSE stream for server-initiated messages
 *   DELETE /mcp                               - Session termination
 *   GET  /health                              - Health check endpoint
 *
 * Authentication:
 *   - API Key: X-Nestr-API-Key header
 *   - OAuth:   Authorization: Bearer <token> header
 *
 * Response format:
 *   By default, POST /mcp returns SSE streams (text/event-stream).
 *   Send Accept: application/json (without text/event-stream) on the
 *   initialization request to get plain JSON responses for the entire session.
 */

import express, { Request, Response, NextFunction } from "express";
import { randomUUID, randomBytes } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "./server.js";
import { toolDefinitions, PUBLIC_TOOL_NAMES, READONLY_TOOL_NAMES } from "./tools/index.js";
import { NestrClient, NestrApiError, tokenFingerprint, unwrapList } from "./api/client.js";
import { bearerIsReadOnly } from "./api/readonly-bearer.js";
import { withoutAgentEmail } from "./api/agent-email-availability.js";
import {
  getProtectedResourceMetadata,
  getAuthorizationServerMetadata,
  getOAuthConfig,
} from "./oauth/config.js";
import {
  createAuthorizationRequest,
  getPendingAuth,
  exchangeCodeForTokens,
  storeOAuthSession,
  verifyPKCE,
  generateAuthorizationCode,
  getOAuthSession,
} from "./oauth/flow.js";
import {
  initStore,
  getStore,
  type RegisteredClient,
} from "./oauth/store.js";
import {
  tagOAuthClientInfo,
  deriveOAuthBaseUrl,
} from "./oauth/client-info.js";
import {
  constantTimeCompare,
  validateRedirectUri,
} from "./oauth/storage.js";
import {
  checkStringParams,
  quoteForLog,
  resolveScope,
  validateResource,
  type OAuthParamError,
} from "./oauth/params.js";
import { analytics, type AnalyticsContext } from "./analytics/index.js";
import "./analytics/ga4.js";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { VERSION } from "./version.js";
import { runWithContext, cidTag } from "./util/request-context.js";
import { tryDecodeJwtAge } from "./util/diagnose.js";
import type { AuthFlow } from "./api/client.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const GTM_ID = process.env.GTM_ID || process.env.NESTR_GTM_ID;

const GTM_ID_REGEX = /^GTM-[A-Z0-9]+$/;

export function isValidGtmId(id: string | undefined): id is string {
  return !!id && GTM_ID_REGEX.test(id);
}

/**
 * The cookie banner's script. Tag Manager's consent tag wants to load it from
 * unpkg.com, unversioned; the CSP blocks that and the page loads this copy.
 */
export const COOKIE_CONSENT_SCRIPT = {
  src: "/vendor/cookie-consent-1.0.0/cookie-consent.min.js",
  integrity: "sha384-9LlRaprv2GUPgqlFWDo3cX/0Gry8GtnKWDHlB0uhnt3Mrt43CdjHdWC06pK4lJpB",
};

export function escapeHtml(text: string): string {
  const htmlEscapes: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return text.replace(/[&<>"']/g, (char) => htmlEscapes[char]);
}

const DEFAULT_TRUST_PROXY_HOPS = 1;

/**
 * Number of reverse proxies in front of the server, from TRUST_PROXY_HOPS.
 * Express takes req.ip (and so the rate-limit key) from the X-Forwarded-For
 * entry this many places from the right (1 = the rightmost). It must match the real number of
 * proxies: a higher value lets a client choose its own IP by sending XFF.
 * Only a non-negative integer is accepted; `true` (trust every hop) never is.
 */
export function parseTrustProxyHops(raw: string | undefined): number {
  const value = raw?.trim();
  if (!value) return DEFAULT_TRUST_PROXY_HOPS;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    if (Number.isSafeInteger(hops)) return hops;
  }
  console.warn(
    `Invalid TRUST_PROXY_HOPS: ${JSON.stringify(raw)}. Expected a non-negative integer; using ${DEFAULT_TRUST_PROXY_HOPS}.`,
  );
  return DEFAULT_TRUST_PROXY_HOPS;
}

export const app = express();

app.set("trust proxy", parseTrustProxyHops(process.env.TRUST_PROXY_HOPS));
// Parse `a[]=x` and `a[b]=x` in a query as the form parser does in a body, so
// both kinds of OAuth request get the same parameter checks.
app.set("query parser", "extended");

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://www.googletagmanager.com"],
      // Analytics only (it uses the region1 host for visitors in the EU). Ad
      // and pixel hosts are left out on purpose: they don't belong here.
      connectSrc: ["'self'", "https://www.google-analytics.com", "https://region1.google-analytics.com"],
      imgSrc: ["'self'", "https://www.googletagmanager.com", "data:"],
      frameSrc: ["https://www.googletagmanager.com"],
    },
  },
}));

// CORS for browser-based MCP clients (e.g., claude.ai)
// Placed before express.json() so OPTIONS preflight requests skip body parsing
app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  const allowedOrigins = [
    "https://claude.ai",
    "https://claude.com",
  ];
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Nestr-API-Key, Mcp-Session-Id");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
});

app.use(express.json({ limit: "1mb" }));

const oauthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "too_many_requests", error_description: "Too many requests, please try again later" },
});

// Separate from oauthLimiter, so that a sign-in doesn't count twice
const callbackLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "too_many_requests", error_description: "Too many requests, please try again later" },
});

const tokenLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "too_many_requests", error_description: "Too many token requests, please try again later" },
});

const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "too_many_requests", error_description: "Too many registration requests" },
});

// Serve static files from web directory (index: false so "/" goes to route handler for GTM injection)
const webDir = path.join(__dirname, "..", "web");
// MCP clients show the logo (serverInfo.icons) on their own pages; helmet blocks that by default
app.get("/logo.png", (_req, res, next) => {
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  next();
});
app.use(express.static(webDir, { index: false }));

// Redirect /index.html to / for consistent GTM injection
app.get("/index.html", (_req, res) => res.redirect("/"));

// Health check (returns 503 during shutdown so k8s stops routing traffic)
app.get("/health", (_req, res) => {
  if (shuttingDown) {
    res.status(503).json({ status: "shutting_down", service: "nestr-mcp" });
    return;
  }
  res.json({ status: "ok", service: "nestr-mcp", version: VERSION });
});

// Landing page (with optional GTM injection)
app.get("/", (_req, res) => {
  const indexPath = path.join(webDir, "index.html");

  if (!isValidGtmId(GTM_ID)) {
    if (GTM_ID) {
      console.warn(`Invalid GTM_ID format: ${GTM_ID}. Expected format: GTM-XXXXXXX`);
    }
    res.sendFile(indexPath);
    return;
  }

  try {
    let html = fs.readFileSync(indexPath, "utf-8");

    // Deny consent before Tag Manager loads. The container's consent tag sets
    // its own default, which grants ad_storage and replaces ours, so without a
    // saved choice (the cc-settings cookie) also send an update: that one wins.
    // The banner's script reads its settings from cc_wrapper_config, so load it
    // at the moment the consent tag sets that.
    const gtmScript = `<script>(function(w,d,s,l,i,k){w[l]=w[l]||[];function gtag(){w[l].push(arguments);}
var no={ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied',
analytics_storage:'denied',personalization_storage:'denied'};
gtag('consent','default',no);
if(!/(^|; )cc-settings=/.test(d.cookie))gtag('consent','update',no);
Object.defineProperty(w,k,{configurable:true,set:function(v){
Object.defineProperty(w,k,{configurable:true,writable:true,value:v});
var c=d.createElement(s);c.src='${COOKIE_CONSENT_SCRIPT.src}';c.integrity='${COOKIE_CONSENT_SCRIPT.integrity}';
c.onload=function(){var e=d.getElementById('cookie-settings-link');if(e)e.hidden=false;};d.head.appendChild(c);}});
w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});
var f=d.getElementsByTagName(s)[0],j=d.createElement(s);j.async=true;
j.src='https://www.googletagmanager.com/gtm.js?id='+i;f.parentNode.insertBefore(j,f);
})(window,document,'script','dataLayer','${GTM_ID}','cc_wrapper_config');</script>`;

    const gtmNoscript = `<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${GTM_ID}"
height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>`;

    html = html.replace("<!-- __GTM_SCRIPT__ -->", gtmScript);
    html = html.replace("<!-- __GTM_NOSCRIPT__ -->", gtmNoscript);
    // The banner's script opens its settings from any data-cc="c-settings" element
    html = html.replace(
      "<!-- __COOKIE_SETTINGS__ -->",
      `<span id="cookie-settings-link" hidden> | <a href="#cookie-settings" data-cc="c-settings">Cookie settings</a></span>`,
    );

    res.setHeader("Content-Type", "text/html");
    res.send(html);
  } catch (error) {
    console.error("Error serving landing page:", error);
    res.sendFile(indexPath);
  }
});

// OAuth Protected Resource Metadata (RFC 9728)
// This endpoint tells MCP clients how to authenticate with this server
app.get("/.well-known/oauth-protected-resource", (req, res) => {
  const baseUrl = getServerBaseUrl(req);
  const metadata = getProtectedResourceMetadata(baseUrl);
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "public, max-age=3600"); // Cache for 1 hour
  res.json(metadata);
});

// OAuth Authorization Server Metadata (RFC 8414)
// Returns our OAuth server configuration (we proxy to Nestr)
app.get("/.well-known/oauth-authorization-server", (req, res) => {
  const baseUrl = getServerBaseUrl(req);
  const metadata = getAuthorizationServerMetadata(baseUrl);
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.json(metadata);
});

// OpenAI Apps domain verification challenge
// Token is set via OPENAI_CHALLENGE_TOKEN env var during app submission
app.get("/.well-known/openai-apps-challenge", (_req, res) => {
  const token = process.env.OPENAI_CHALLENGE_TOKEN;
  if (!token) {
    res.status(404).json({ error: "Challenge token not configured" });
    return;
  }
  res.type("text/plain").send(token);
});

/**
 * Dynamic Client Registration Endpoint (RFC 7591)
 *
 * Allows MCP clients to register themselves without pre-configuration.
 * This enables seamless connection from any MCP client (like Claude Code).
 */
app.post("/oauth/register", registerLimiter, express.json(), async (req: Request, res: Response) => {
  try {
    const store = getStore();
    const {
      client_name,
      redirect_uris,
      grant_types,
      response_types,
      token_endpoint_auth_method,
      scope,
    } = req.body;

    const invalidParam = checkStringParams(req.body, ["client_name", "scope", "token_endpoint_auth_method"]);
    if (invalidParam) {
      res.status(400).json({ ...invalidParam, error: "invalid_client_metadata" });
      return;
    }

    // Limit total registered clients to prevent unbounded growth
    const MAX_REGISTERED_CLIENTS = 1000;
    if (await store.getClientCount() >= MAX_REGISTERED_CLIENTS) {
      res.status(503).json({
        error: "server_error",
        error_description: "Maximum number of registered clients reached",
      });
      return;
    }

    // RFC 7591: redirect_uris is only required for redirect-based grants.
    // Device-code-only clients (headless agents) never redirect and may omit it.
    const requestedGrantTypes: string[] =
      Array.isArray(grant_types) && grant_types.length > 0
        ? grant_types
        : ["authorization_code", "refresh_token"];
    const usesRedirectGrant =
      requestedGrantTypes.includes("authorization_code") || requestedGrantTypes.includes("implicit");

    if (redirect_uris !== undefined && !Array.isArray(redirect_uris)) {
      res.status(400).json({
        error: "invalid_client_metadata",
        error_description: "redirect_uris must be an array",
      });
      return;
    }
    const redirectUris: string[] = redirect_uris ?? [];
    if (usesRedirectGrant && redirectUris.length === 0) {
      res.status(400).json({
        error: "invalid_client_metadata",
        error_description: "redirect_uris is required and must be a non-empty array for redirect-based grant types",
      });
      return;
    }

    // Validate redirect URIs (must be localhost or HTTPS)
    for (const uri of redirectUris) {
      try {
        const parsed = new URL(uri);
        const isLocalhost = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
        const isHttps = parsed.protocol === "https:";

        if (!isLocalhost && !isHttps) {
          res.status(400).json({
            error: "invalid_redirect_uri",
            error_description: `Redirect URI must be localhost or HTTPS: ${uri}`,
          });
          return;
        }
      } catch {
        res.status(400).json({
          error: "invalid_redirect_uri",
          error_description: `Invalid redirect URI: ${uri}`,
        });
        return;
      }
    }

    // Generate client credentials. RFC 7591: do not issue credentials the
    // client cannot use, so public clients (auth method "none") get no secret.
    const clientId = `mcp-${randomUUID()}`;
    const tokenEndpointAuthMethod = token_endpoint_auth_method || "client_secret_post";
    const clientSecret =
      tokenEndpointAuthMethod === "none" ? undefined : randomBytes(32).toString("base64url");

    // Create registered client
    const client: RegisteredClient = {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      client_name: client_name || "MCP Client",
      redirect_uris: redirectUris,
      grant_types: requestedGrantTypes,
      response_types: response_types || ["code"],
      token_endpoint_auth_method: tokenEndpointAuthMethod,
      // May differ from the request: RFC 7591 §3.2.1, the response says what was registered
      scope: resolveScope(scope),
      registered_at: Date.now(),
    };

    // Store the client
    await store.registerClient(client);

    // Return registration response (RFC 7591)
    res.status(201).json({
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      grant_types: client.grant_types,
      response_types: client.response_types,
      token_endpoint_auth_method: client.token_endpoint_auth_method,
      scope: client.scope,
    });
  } catch (error) {
    console.error("Client registration error:", error);
    res.status(500).json({
      error: "server_error",
      error_description: error instanceof Error ? error.message : "Registration failed",
    });
  }
});

/**
 * Helper to get the server's base URL from the request
 */
function getServerBaseUrl(req: Request): string {
  const protocol = req.protocol;
  const host = req.hostname;
  // Include port if non-standard
  const port = req.get("host")?.split(":")[1];
  const portSuffix = port && !["80", "443"].includes(port) ? `:${port}` : "";
  return `${protocol}://${host}${portSuffix}`;
}

/**
 * Helper to build the OAuth callback URL
 */
function getCallbackUrl(req: Request): string {
  return `${getServerBaseUrl(req)}/oauth/callback`;
}

/**
 * Send an authorization error to the client (RFC 6749 §4.1.2.1).
 * Only call this with a redirect_uri that was validated against the registration.
 */
function redirectAuthorizationError(
  req: Request,
  res: Response,
  redirectUri: string,
  state: string | undefined,
  { error, error_description }: OAuthParamError,
): void {
  const url = new URL(redirectUri);
  url.searchParams.set("error", error);
  url.searchParams.set("error_description", error_description);
  if (state) url.searchParams.set("state", state);
  url.searchParams.set("iss", getServerBaseUrl(req));
  res.redirect(url.toString());
}

/**
 * OAuth Authorization Endpoint
 *
 * Initiates the OAuth flow by redirecting the user to Nestr's authorization page.
 * After user authorizes, Nestr redirects back to /oauth/callback.
 *
 * Query params (standard OAuth 2.0 / MCP):
 *   - client_id: Registered client ID (required for MCP clients)
 *   - redirect_uri: Where to redirect after auth (required)
 *   - response_type: Must be "code"
 *   - scope: Requested scopes; unknown ones are dropped
 *   - resource: (optional) RFC 8707 resource indicator, must be this server
 *   - state: CSRF protection state
 *   - code_challenge: PKCE challenge (required by MCP spec)
 *   - code_challenge_method: Must be "S256"
 *   - client_consumer: (optional) Identifier for the MCP client (e.g., "claude-code", "cursor")
 *   - _ga_client_id: (optional) GA4 client_id for cross-domain analytics
 */
app.get("/oauth/authorize", oauthLimiter, async (req: Request, res: Response) => {
  const config = getOAuthConfig();
  const store = getStore();

  const invalidParam = checkStringParams(req.query, [
    "client_id", "redirect_uri", "response_type", "scope", "state", "code_challenge",
    "code_challenge_method", "client_consumer", "client_version", "_ga_client_id",
  ]);
  if (invalidParam) {
    res.status(400).json(invalidParam);
    return;
  }

  // Extract OAuth parameters
  const clientId = req.query.client_id as string | undefined;
  const redirectUri = req.query.redirect_uri as string | undefined;
  const responseType = req.query.response_type as string | undefined;
  const scope = req.query.scope as string | undefined;
  const state = req.query.state as string | undefined;
  const codeChallenge = req.query.code_challenge as string | undefined;
  const codeChallengeMethod = req.query.code_challenge_method as string | undefined;
  const clientConsumer = req.query.client_consumer as string | undefined;
  // MCP `clientInfo.version` forwarded from the initialize handshake. Slashme-online
  // persists it on the issued token row (see PR #1392) for triage / outdated-install
  // detection. We just plumb the URL param through.
  const clientVersion = req.query.client_version as string | undefined;

  const checkedResource = validateResource(req.query.resource);

  // GA4 analytics: use provided client_id or generate new one for tracking
  const gaClientId = (req.query._ga_client_id as string | undefined) ||
    (analytics.isEnabled() ? analytics.generateClientId() : undefined);

  // If this is an MCP client request (has client_id), use full OAuth flow
  if (clientId) {
    // Validate client
    const client = await store.getClient(clientId);
    if (!client) {
      res.status(400).json({
        error: "invalid_client",
        error_description: `Unknown client_id: ${clientId}. This client registration is no longer known to the server. Remove the Nestr connector from your MCP client and add it again to register a new one.`,
      });
      return;
    }

    // Validate redirect_uri
    if (!redirectUri) {
      res.status(400).json({
        error: "invalid_request",
        error_description: "redirect_uri is required",
      });
      return;
    }

    if (!validateRedirectUri(client, redirectUri)) {
      res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: "redirect_uri does not match registered URIs",
      });
      return;
    }

    if ("error" in checkedResource) {
      redirectAuthorizationError(req, res, redirectUri, state, checkedResource);
      return;
    }

    // Validate response_type
    if (responseType !== "code") {
      res.status(400).json({
        error: "unsupported_response_type",
        error_description: "Only response_type=code is supported",
      });
      return;
    }

    // PKCE is required by MCP spec
    if (!codeChallenge) {
      res.status(400).json({
        error: "invalid_request",
        error_description: "code_challenge is required (PKCE)",
      });
      return;
    }

    if (codeChallengeMethod && codeChallengeMethod !== "S256") {
      res.status(400).json({
        error: "invalid_request",
        error_description: "Only code_challenge_method=S256 is supported",
      });
      return;
    }

    try {
      // Store the MCP client's redirect_uri and PKCE challenge
      // We'll redirect to the MCP client after Nestr's callback
      const ourCallbackUrl = getCallbackUrl(req);

      // Use client_consumer from URL if provided, otherwise fall back to client_name
      // from dynamic registration. This ensures tokens are properly tagged with the
      // MCP client identity (e.g., "claude-desktop", "cursor") for deduplication.
      // Normalize to lowercase for consistent matching with API layer.
      const effectiveClientConsumer = (clientConsumer || client.client_name)?.toLowerCase();

      const { authUrl } = await createAuthorizationRequest({
        clientId,
        clientName: client.client_name,
        redirectUri, // MCP client's redirect_uri (stored for later)
        scope: resolveScope(scope, client.scope),
        resource: checkedResource.resource,
        state,
        codeChallenge,
        codeChallengeMethod: codeChallengeMethod || "S256",
        clientConsumer: effectiveClientConsumer,
        clientVersion,
        // The registration's own client_id is this install's id: every install
        // registers itself, and no two installs share a registration. Derived
        // server-side only; a client_instance_id the caller sends is ignored.
        clientInstanceId: client.client_id,
        gaClientId,
      });

      // Override the redirect_uri in the auth URL to use OUR callback
      // (Nestr should redirect back to us, then we redirect to MCP client)
      const authUrlObj = new URL(authUrl);
      authUrlObj.searchParams.set("redirect_uri", ourCallbackUrl);

      // Pass GA4 client_id to Nestr for cross-domain tracking (app.nestr.io will read it)
      // Also add UTM params for attribution fallback
      if (gaClientId) {
        authUrlObj.searchParams.set("_ga_client_id", gaClientId);
        authUrlObj.searchParams.set("utm_source", "mcp");
        authUrlObj.searchParams.set("utm_medium", "oauth");
        authUrlObj.searchParams.set("utm_campaign", effectiveClientConsumer || "nestr-mcp");
      }

      // Track OAuth flow start (wrapped to never break OAuth)
      if (gaClientId) {
        try {
          analytics.trackOAuthStart(
            { clientId: gaClientId, transport: "http" },
            { clientConsumer: effectiveClientConsumer }
          );
        } catch (e) { console.error("[Analytics] Error:", e); }
      }

      console.log(`OAuth: MCP client ${clientId} initiating auth flow${effectiveClientConsumer ? ` (consumer: ${effectiveClientConsumer})` : ""}`);
      res.redirect(authUrlObj.toString());
      return;
    } catch (error) {
      console.error("OAuth authorize error:", error);
      res.status(500).json({
        error: "server_error",
        error_description: error instanceof Error ? error.message : "Failed to initiate OAuth flow",
      });
      return;
    }
  }

  // Without a client there is no validated redirect_uri to send the error to
  if ("error" in checkedResource) {
    res.status(400).json(checkedResource);
    return;
  }

  // Legacy flow (browser-based, no client_id)
  if (!config.clientId) {
    res.status(500).json({
      error: "oauth_not_configured",
      message: "OAuth is not configured. Set NESTR_OAUTH_CLIENT_ID environment variable.",
    });
    return;
  }

  try {
    const finalRedirect = redirectUri;
    const callbackUrl = getCallbackUrl(req);

    const { authUrl } = await createAuthorizationRequest(callbackUrl, finalRedirect);

    // Add GA4 tracking params to auth URL for browser flow
    const authUrlObj = new URL(authUrl);
    if (gaClientId) {
      authUrlObj.searchParams.set("_ga_client_id", gaClientId);
      authUrlObj.searchParams.set("utm_source", "mcp");
      authUrlObj.searchParams.set("utm_medium", "oauth");
      authUrlObj.searchParams.set("utm_campaign", "browser-flow");

      try {
        analytics.trackOAuthStart(
          { clientId: gaClientId, transport: "http" },
          { clientConsumer: "browser" }
        );
      } catch (e) { console.error("[Analytics] Error:", e); }
    }

    console.log(`OAuth: Browser user initiating auth flow`);
    res.redirect(gaClientId ? authUrlObj.toString() : authUrl);
  } catch (error) {
    console.error("OAuth authorize error:", error);
    res.status(500).json({
      error: "oauth_error",
      message: error instanceof Error ? error.message : "Failed to initiate OAuth flow",
    });
  }
});

/**
 * OAuth Callback Endpoint
 *
 * Handles the redirect from Nestr after user authorizes.
 * Exchanges the authorization code for tokens.
 *
 * Query params:
 *   - code: Authorization code from Nestr
 *   - state: State parameter to prevent CSRF
 *   - error: Error code if authorization failed
 *   - error_description: Human-readable error description
 */
app.get("/oauth/callback", callbackLimiter, async (req: Request, res: Response) => {
  const { code, state, error, error_description } = req.query;

  // Handle OAuth errors
  if (error && !checkStringParams(req.query, ["error", "error_description"])) {
    console.error(`OAuth error: ${error} - ${error_description}`);
    const safeError = escapeHtml(String(error_description || error));
    res.status(400).send(`
      <!DOCTYPE html>
      <html>
        <head><title>Authorization Failed</title></head>
        <body style="font-family: system-ui; padding: 40px; text-align: center;">
          <h1>Authorization Failed</h1>
          <p>${safeError}</p>
          <p><a href="/">Return to home</a></p>
        </body>
      </html>
    `);
    return;
  }

  // Validate required params
  if (!code || !state || typeof code !== "string" || typeof state !== "string") {
    res.status(400).send(`
      <!DOCTYPE html>
      <html>
        <head><title>Invalid Callback</title></head>
        <body style="font-family: system-ui; padding: 40px; text-align: center;">
          <h1>Invalid Callback</h1>
          <p>Missing or invalid parameters (code or state).</p>
          <p><a href="/">Return to home</a></p>
        </body>
      </html>
    `);
    return;
  }

  // A code counts once, whatever state it arrives with. This is a second layer:
  // under another state Nestr also refuses it, because our verifier won't match.
  if (!(await getStore().claimUpstreamCode(code))) {
    console.warn("OAuth: callback refused, this code was already received");
    res.status(400).send(`
      <!DOCTYPE html>
      <html>
        <head><title>Already Used</title></head>
        <body style="font-family: system-ui; padding: 40px; text-align: center;">
          <h1>Already Used</h1>
          <p>This authorization was already used. Please sign in again.</p>
          <p><a href="/">Return to home</a></p>
        </body>
      </html>
    `);
    return;
  }

  // Get pending auth request
  const pending = await getPendingAuth(state);
  if (!pending) {
    res.status(400).send(`
      <!DOCTYPE html>
      <html>
        <head><title>Session Expired</title></head>
        <body style="font-family: system-ui; padding: 40px; text-align: center;">
          <h1>Session Expired</h1>
          <p>Your authorization session has expired. Please try again.</p>
          <p><a href="/oauth/authorize">Start Over</a></p>
        </body>
      </html>
    `);
    return;
  }

  try {
    // Every request from a registered client has a challenge; the browser flow never has
    if (pending.codeChallenge) {
      console.log(`OAuth: Redirecting code to MCP client ${pending.clientId}`);

      // The client gets a code of ours; Nestr's code and our verifier stay here
      const clientCode = generateAuthorizationCode();
      await getStore().storePkceForCode(clientCode, {
        upstreamCode: code,
        upstreamVerifier: pending.upstreamVerifier,
        clientId: pending.clientId,
        redirectUri: pending.redirectUri,
        codeChallenge: pending.codeChallenge,
        codeChallengeMethod: pending.codeChallengeMethod || "S256",
        resource: pending.resource,
      });

      const clientRedirect = new URL(pending.redirectUri);
      clientRedirect.searchParams.set("code", clientCode);
      const clientState = pending.clientState === undefined ? state : pending.clientState;
      if (clientState) clientRedirect.searchParams.set("state", clientState);
      clientRedirect.searchParams.set("iss", getServerBaseUrl(req));

      res.redirect(clientRedirect.toString());
      return;
    }

    // Legacy browser flow: exchange code for tokens ourselves
    console.log("OAuth: Exchanging authorization code for tokens (browser flow)");
    const callbackUrl = getCallbackUrl(req);
    const tokens = await exchangeCodeForTokens(code, callbackUrl, pending.upstreamVerifier);

    // Try to fetch user_id for analytics (non-blocking)
    let userId: string | undefined;
    try {
      const tempClient = new NestrClient({ apiKey: tokens.access_token, baseUrl: process.env.NESTR_API_BASE });
      const currentUser = await tempClient.getCurrentUser();
      userId = currentUser._id;
    } catch (userError) {
      // Non-fatal: user_id is optional for analytics
      console.log("OAuth: Could not fetch user info for analytics:", userError);
    }

    // Key the session by access_token so getSession(authToken) can find it later.
    // This enables tokenProvider to do server-side token refresh for browser flow users.
    await storeOAuthSession(tokens.access_token, tokens, userId);

    // Track OAuth completion (wrapped to never break OAuth)
    if (pending.gaClientId) {
      try {
        analytics.trackOAuthComplete(
          { clientId: pending.gaClientId, userId, transport: "http" },
          { isNewUser: false } // TODO: Could detect new user by checking account age
        );
      } catch (e) { console.error("[Analytics] Error:", e); }
    }

    console.log(`OAuth: Successfully authenticated${userId ? ` (user: ${userId})` : ""}`);

    // Redirect to landing page with token in hash fragment (not sent to server logs)
    // The landing page JavaScript will detect this and display the token in context
    const encodedToken = encodeURIComponent(tokens.access_token);
    res.redirect(`/#token=${encodedToken}`);
  } catch (error) {
    console.error("OAuth callback error:", error);
    const safeErrorMsg = escapeHtml(
      error instanceof Error ? error.message : "Failed to exchange authorization code for tokens"
    );
    res.status(500).send(`
      <!DOCTYPE html>
      <html>
        <head><title>Token Exchange Failed</title></head>
        <body style="font-family: system-ui; padding: 40px; text-align: center;">
          <h1>Token Exchange Failed</h1>
          <p>${safeErrorMsg}</p>
          <p><a href="/oauth/authorize">Try Again</a></p>
        </body>
      </html>
    `);
  }
});

/**
 * Device Authorization Endpoint (RFC 8628)
 *
 * Initiates the device authorization flow for CLI tools and headless environments.
 * The client receives a device_code and user_code, displays the user_code to the user,
 * and polls the token endpoint until the user completes authorization.
 *
 * Request body:
 *   - client_id: The registered client ID
 *   - scope: (optional) Requested scopes; unknown ones are dropped
 *   - resource: (optional) RFC 8707 resource indicator, must be this server
 *   - client_consumer: (optional) Identifier for the MCP client (e.g., "claude-code", "cursor")
 *
 * Response:
 *   - device_code: Code for the device to poll with
 *   - user_code: Short code for user to enter
 *   - verification_uri: URL for user to visit
 *   - verification_uri_complete: URL with user_code embedded (optional)
 *   - expires_in: Lifetime of codes in seconds
 *   - interval: Minimum polling interval in seconds
 */
app.post("/oauth/device", oauthLimiter, express.urlencoded({ extended: true }), async (req: Request, res: Response) => {
  const config = getOAuthConfig();

  try {
    const params = req.body ?? {};
    const { client_id, scope, resource, client_consumer, client_version } = params;

    const invalidParam = checkStringParams(params, ["client_id", "scope", "client_consumer", "client_version"]);
    if (invalidParam) {
      res.status(400).json(invalidParam);
      return;
    }

    // Require client_id
    if (!client_id) {
      res.status(400).json({
        error: "invalid_request",
        error_description: "Missing required parameter: client_id",
      });
      return;
    }

    // Validate client_id: must be a registered dynamic client or the server's own client
    let registeredClientName: string | undefined;
    let registeredScope: string | undefined;
    if (client_id.startsWith("mcp-")) {
      const client = await getStore().getClient(client_id);
      if (!client) {
        res.status(401).json({
          error: "invalid_client",
          error_description: "Unknown client",
        });
        return;
      }
      registeredClientName = client.client_name;
      registeredScope = client.scope;
    } else if (client_id !== config.clientId) {
      res.status(401).json({
        error: "invalid_client",
        error_description: "Unknown client",
      });
      return;
    }

    const checkedResource = validateResource(resource);
    if ("error" in checkedResource) {
      res.status(400).json(checkedResource);
      return;
    }

    // Use client_consumer from request if provided, otherwise fall back to client_name
    // from dynamic registration. This ensures tokens are properly tagged with the
    // MCP client identity (e.g., "claude-desktop", "cursor") for deduplication.
    // Normalize to lowercase for consistent matching with API layer.
    const effectiveClientConsumer = (client_consumer || registeredClientName)?.toLowerCase();

    // Proxy to Nestr's device authorization endpoint
    const body: Record<string, string> = {
      client_id: config.clientId!, // Use our registered client_id with Nestr
      scope: resolveScope(scope, registeredScope),
    };

    // Pass client_consumer to Nestr for token metadata
    if (effectiveClientConsumer) {
      body.client_consumer = effectiveClientConsumer;
    }
    // Pass client_version (MCP `clientInfo.version`) for triage / outdated-install detection.
    if (client_version) {
      body.client_version = client_version;
    }
    // Per-install id, as in /oauth/authorize: only for a dynamic registration.
    // The server's own client_id is shared by every caller, so it never is one.
    // Nestr stores it on the device code; polling does not need to resend it.
    if (client_id.startsWith("mcp-")) {
      body.client_instance_id = client_id;
    }

    console.log(`OAuth Device: Requesting device code from Nestr${effectiveClientConsumer ? ` (consumer: ${effectiveClientConsumer})` : ""}${client_version ? ` v${client_version}` : ""}`);

    const response = await fetch(config.deviceAuthorizationEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(body),
    });

    const responseData = await response.json();
    res.status(response.status).json(responseData);
  } catch (error) {
    console.error("OAuth device authorization error:", error);
    res.status(500).json({
      error: "server_error",
      error_description: error instanceof Error ? error.message : "Failed to initiate device authorization",
    });
  }
});

/**
 * Client credentials from an HTTP Basic Authorization header (RFC 6749 §2.3.1).
 * Clients registered with client_secret_basic send their client_id only here.
 */
function getBasicCredentials(req: Request): { clientId?: string; clientSecret?: string } {
  const match = /^Basic\s+(\S+)$/i.exec(req.get("authorization") ?? "");
  if (!match) return {};
  const decoded = Buffer.from(match[1], "base64").toString("utf-8");
  const separator = decoded.indexOf(":");
  if (separator < 0) return {};
  return { clientId: decoded.slice(0, separator), clientSecret: decoded.slice(separator + 1) };
}

/**
 * OAuth Token Endpoint (Proxy to Nestr with PKCE verification)
 *
 * Proxies token requests to Nestr's OAuth server.
 * Verifies the client's PKCE locally, and uses a verifier of our own towards Nestr.
 *
 * Supports:
 *   - grant_type=authorization_code (exchange code for tokens, with PKCE verification)
 *   - grant_type=refresh_token (refresh expired tokens)
 *   - grant_type=urn:ietf:params:oauth:grant-type:device_code (device flow polling)
 *
 * Optional parameters:
 *   - resource: RFC 8707 resource indicator, must be this server (all grant types)
 *   - client_consumer: Identifier for the MCP client (e.g., "claude-code", "cursor")
 *     Passed to Nestr for token metadata to differentiate tokens by consuming client.
 */
app.post("/oauth/token", tokenLimiter, express.urlencoded({ extended: true }), async (req: Request, res: Response) => {
  const config = getOAuthConfig();

  try {
    // Get form body params (Express leaves the body undefined when there is none)
    const params = req.body ?? {};
    const {
      grant_type,
      code,
      redirect_uri,
      refresh_token,
      client_id,
      client_secret,
      code_verifier,
      resource,
      client_consumer,
      client_version,
    } = params;

    const invalidParam = checkStringParams(params, [
      "grant_type", "code", "redirect_uri", "refresh_token", "client_id", "client_secret",
      "code_verifier", "device_code", "client_consumer", "client_version",
    ]);
    if (invalidParam) {
      res.status(400).json(invalidParam);
      return;
    }

    const basic = getBasicCredentials(req);
    const requestClientId: string | undefined = client_id || basic.clientId;
    const requestClientSecret: string | undefined = client_secret || basic.clientSecret;

    // Checked for every grant type, before a code is consumed or sent upstream
    const checkedResource = validateResource(resource);
    if ("error" in checkedResource) {
      res.status(400).json(checkedResource);
      return;
    }

    if (grant_type === "authorization_code") {
      if (!code) {
        res.status(400).json({
          error: "invalid_request",
          error_description: "Missing required parameter: code",
        });
        return;
      }

      // RFC 6749 §5.2: a 401 to a client that used the Authorization header names its scheme
      const refuseClient = (error_description: string) => {
        if (/^Basic\b/i.test(req.get("authorization") ?? "")) {
          res.setHeader("WWW-Authenticate", 'Basic realm="nestr-mcp"');
        }
        res.status(401).json({ error: "invalid_client", error_description });
      };

      // If client_id is a dynamically registered client, validate credentials
      const client = requestClientId?.startsWith("mcp-")
        ? await getStore().getClient(requestClientId)
        : undefined;
      if (requestClientId?.startsWith("mcp-")) {
        if (!client) {
          refuseClient("Unknown client");
          return;
        }

        // Validate client secret (constant-time comparison to prevent timing attacks)
        if (client.client_secret && !constantTimeCompare(client.client_secret, requestClientSecret || "")) {
          refuseClient("Invalid client credentials");
          return;
        }
      }

      // Every code of ours got a record in /oauth/callback, and
      // the first attempt consumes it, whatever the outcome. So a missing record
      // means a used, expired or unknown code.
      const pkceData = await getStore().consumePkceForCode(code);
      if (!pkceData) {
        console.warn(`OAuth Token: no PKCE record for the code sent by client ${client ? client.client_id : quoteForLog(requestClientId)}`);
        res.status(400).json({
          error: "invalid_grant",
          error_description: "Authorization code is invalid, expired or already used",
        });
        return;
      }

      // redirect_uri may be absent: OAuth 2.1 dropped it from the token request
      if (
        requestClientId !== pkceData.clientId ||
        (redirect_uri && redirect_uri !== pkceData.redirectUri)
      ) {
        res.status(400).json({
          error: "invalid_grant",
          error_description: "client_id or redirect_uri does not match the authorization request",
        });
        return;
      }

      if (!code_verifier) {
        res.status(400).json({
          error: "invalid_request",
          error_description: "code_verifier is required for PKCE",
        });
        return;
      }

      if (!verifyPKCE(code_verifier, pkceData.codeChallenge, pkceData.codeChallengeMethod)) {
        console.warn(`PKCE verification failed for client ${requestClientId}`);
        res.status(400).json({
          error: "invalid_grant",
          error_description: "PKCE verification failed",
        });
        return;
      }

      const matchedResource = validateResource(resource, pkceData.resource);
      if ("error" in matchedResource) {
        res.status(400).json(matchedResource);
        return;
      }

      // Build the request to Nestr's token endpoint (with our own verifier, not the client's)
      // IMPORTANT: Always use OUR callback URL and client credentials when talking to Nestr
      // The redirect_uri must match what we used during authorization
      const body: Record<string, string> = {
        grant_type,
        code: pkceData.upstreamCode,
        client_id: config.clientId!, // Always use our registered client_id
        redirect_uri: getCallbackUrl(req), // Always use our callback URL
        // Only for a code issued with a challenge: Nestr refuses it otherwise
        ...(pkceData.upstreamVerifier ? { code_verifier: pkceData.upstreamVerifier } : {}),
      };

      // Use our server's client secret to talk to Nestr
      if (config.clientSecret) {
        body.client_secret = config.clientSecret;
      }

      // Pass client_consumer to Nestr for token metadata
      if (client_consumer) {
        body.client_consumer = client_consumer;
      }
      // Pass client_version (MCP `clientInfo.version`) — slashme-online persists
      // it on the token row alongside the consumer for triage / outdated-install
      // detection. Ignored upstream until that PR lands.
      if (client_version) {
        body.client_version = client_version;
      }

      const response = await fetch(config.tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(body),
      });

      const responseData = await response.json();
      res.status(response.status).json(responseData);
      return;
    }

    if (grant_type === "refresh_token") {
      if (!refresh_token) {
        res.status(400).json({
          error: "invalid_request",
          error_description: "Missing required parameter: refresh_token",
        });
        return;
      }

      // Look the client up only to reset its sliding TTL, so a client that only
      // ever refreshes stays registered for its next /oauth/authorize. A miss is
      // not rejected: registrations that lapsed under the old 24h TTL must keep
      // refreshing, and Nestr validates the refresh token itself.
      if (requestClientId?.startsWith("mcp-")) {
        try {
          await getStore().getClient(requestClientId);
        } catch (err) {
          console.error("OAuth Token: failed to refresh client registration TTL:", err);
        }
      }

      // Build refresh request to Nestr
      const body: Record<string, string> = {
        grant_type,
        refresh_token,
        client_id: config.clientId || requestClientId || "",
      };

      if (config.clientSecret) {
        body.client_secret = config.clientSecret;
      }

      console.log(`OAuth Token: Proxying refresh_token request to Nestr`);

      const response = await fetch(config.tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(body),
      });

      const responseData = await response.json();
      res.status(response.status).json(responseData);
      return;
    }

    // Device code grant type (RFC 8628)
    if (grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
      const { device_code } = params;

      if (!device_code) {
        res.status(400).json({
          error: "invalid_request",
          error_description: "Missing required parameter: device_code",
        });
        return;
      }

      // Proxy to Nestr's token endpoint
      const body: Record<string, string> = {
        grant_type,
        device_code,
        client_id: config.clientId!,
      };

      if (config.clientSecret) {
        body.client_secret = config.clientSecret;
      }

      // Pass client_consumer to Nestr for token metadata (if provided again during polling)
      if (client_consumer) {
        body.client_consumer = client_consumer;
      }
      if (client_version) {
        body.client_version = client_version;
      }

      console.log(`OAuth Token: Polling device code at Nestr${client_consumer ? ` (consumer: ${client_consumer})` : ""}`);

      const response = await fetch(config.tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(body),
      });

      const responseData = await response.json();
      res.status(response.status).json(responseData);
      return;
    }

    res.status(400).json({
      error: "unsupported_grant_type",
      error_description: `Grant type '${grant_type}' is not supported`,
    });
  } catch (error) {
    console.error("OAuth token proxy error:", error);
    res.status(500).json({
      error: "server_error",
      error_description: error instanceof Error ? error.message : "Failed to proxy token request",
    });
  }
});

// Store transports and servers by session ID
export interface SessionData {
  transport: StreamableHTTPServerTransport;
  server: Server;
  authToken: string; // API key or OAuth token
  mcpClient?: string; // MCP client name (e.g., "claude-desktop")
  mcpClientVersion?: string; // MCP client version from clientInfo.version (e.g., "1.4.2")
  isApiKey: boolean; // Whether the auth came in via X-Nestr-API-Key
  isPublic?: boolean; // Public (unauthenticated) guest session — exposes only the help tools, never touches Nestr data
  isReadOnly?: boolean; // Read-only (authenticated) session — real bearer, but only READONLY_TOOL_NAMES are permitted
  wantsJsonOnly: boolean; // Whether the client preferred JSON over SSE at init
  hasStoredOAuthSession: boolean; // Whether the server holds a refreshable OAuth session for this token
  userId?: string; // Resolved user ID (or workspace ID for API keys)
  userName?: string; // Resolved display name
  analytics?: AnalyticsContext; // GA4 analytics context
  toolCallCount?: number; // Count of tool calls for session end tracking
  sessionStartTime?: number; // Session start time for duration tracking
  lastActivityAt: number; // Timestamp of last request (for stale-session detection)
  sseResponse?: Response; // Active SSE stream response (for liveness check)
  sseKeepaliveTimer?: NodeJS.Timeout; // Heartbeat timer for the active SSE stream
  lastPersistedAt?: number; // Last time we refreshed the Redis TTL (debounced)
  /**
   * Last time we confirmed the bearer is accepted by Nestr (any 2xx response).
   * Used by the pre-flight auth check to skip a redundant probe inside the cache window.
   */
  lastAuthVerifiedAt?: number;
  /**
   * Set when an in-flight tool call sees a 401 from Nestr. The next request
   * pre-flight reads this and returns transport-level HTTP 401 +
   * WWW-Authenticate so the MCP SDK triggers re-auth.
   */
  authInvalidated?: boolean;
  /** Most recent upstream 401 timestamp — surfaced by `nestr_diagnose`. */
  lastUpstream401At?: number;
  /** Most recent refresh attempt — surfaced by `nestr_diagnose` for Flow A. */
  lastRefreshAttempt?: { at: number; success: boolean; error?: string };
  /** Stable correlation id for the session itself (not per-request). Useful in bug reports. */
  sessionCorrelationId?: string;
}

// How long a successful upstream auth check is good for. 60s is enough to
// amortize the probe across a normal tool burst without letting a freshly
// revoked token slip past for too long.
const AUTH_VERIFY_TTL_MS = 60 * 1000;
export const sessions: Record<string, SessionData> = {};
// Public (unauthenticated) guest sessions live in their own map, fully isolated
// from authenticated `sessions`. They never carry a token, never persist to
// Redis, and never participate in coalescing/rehydration — so a guest session id
// can never be confused with (or escalate into) an authenticated one.
export const publicSessions: Record<string, SessionData> = {};
let shuttingDown = false;
let inFlightRequests = 0;

// Idle timeout for sessions WITHOUT a live SSE stream. Eviction is in-memory
// only (no transport.close(), no Redis delete) so a returning client — e.g.
// an AI assistant gapping 30+ min between tool bursts — transparently
// rehydrates from the persisted record (7-day TTL). Sessions holding a live
// SSE stream are never swept: an open stream means a connected client.
export const SSE_DEAD_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
// Debounce for touchMcpSession. We refresh the Redis TTL at most this often
// so a chatty client doesn't hammer the store.
const MCP_SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
// Keepalive ping interval for standalone SSE streams. Cloud LBs (CloudFlare,
// AWS ALB, nginx) typically idle-timeout TCP at 60s. Sending a comment line
// every 25s keeps the connection alive — the SDK doesn't ping on its own.
const SSE_KEEPALIVE_INTERVAL_MS = 25 * 1000; // 25 seconds

// Periodically evict idle sessions that hold no live SSE stream. In-memory
// eviction only — the persistent Redis record lives on until its own TTL so
// a late-returning client rehydrates transparently (same mechanism as
// deploys). This sweep is the ONLY reaper of idle sessions; nothing else may
// close or delete a session another client might still be using.
export function sweepStaleSessions(map: Record<string, SessionData>, now: number): void {
  let evicted = 0;
  for (const [sid, session] of Object.entries(map)) {
    const sseAlive = session.sseResponse && !session.sseResponse.writableEnded;
    if (sseAlive) continue;
    if (now - session.lastActivityAt <= SSE_DEAD_IDLE_TIMEOUT_MS) continue;
    if (session.sseKeepaliveTimer) {
      clearInterval(session.sseKeepaliveTimer);
      session.sseKeepaliveTimer = undefined;
    }
    delete map[sid];
    evicted++;
  }
  if (evicted > 0) {
    console.log(`[Sweep] Evicted ${evicted} idle session(s) from memory (persisted records preserved for rehydration)`);
  }
}

setInterval(() => {
  const now = Date.now();
  sweepStaleSessions(sessions, now);
  sweepStaleSessions(publicSessions, now);
}, 60000).unref();

/**
 * Refresh the Redis TTL of a persisted MCP session, debounced per-session so
 * an active client doesn't hammer the store.
 */
async function maybeTouchMcpSession(sessionId: string, session: SessionData): Promise<void> {
  const now = Date.now();
  const last = session.lastPersistedAt ?? 0;
  if (now - last < MCP_SESSION_TOUCH_INTERVAL_MS) return;
  session.lastPersistedAt = now;
  try {
    await getStore().touchMcpSession(sessionId);
  } catch (e) {
    console.error("[McpSession] touch failed:", e instanceof Error ? e.message : e);
  }
}

/**
 * Drop the in-memory + persisted session if the request's auth token differs
 * from the one the session was created with. The session's NestrClient is bound
 * to the original token at construction, so calls made under a swapped credential
 * (user re-authorized, OAuth refresh rotated the access token, switched from
 * API key to OAuth, etc.) would silently use the stale token and 401 on the
 * Nestr API. Forcing re-init makes the client present current credentials and
 * rebuild the session under them.
 *
 * Mirrors the token check rehydration already does for cross-pod requests.
 */
async function dropSessionOnTokenSwap(
  sessionId: string,
  session: SessionData,
  authToken: string | null,
): Promise<boolean> {
  if (!authToken || authToken === session.authToken) return false;
  console.log(`Token mismatch for session ${sessionId} — closing session, client must re-init`);
  try {
    await session.transport.close();
  } catch (e) {
    console.error("[Session] Failed to close session on token swap:", e instanceof Error ? e.message : e);
  }
  // transport.close() removes from sessions/store via onclose; belt-and-braces
  // in case the close handler doesn't fire (already-closed transport, etc.).
  if (session.sseKeepaliveTimer) {
    clearInterval(session.sseKeepaliveTimer);
    session.sseKeepaliveTimer = undefined;
  }
  delete sessions[sessionId];
  await getStore().removeMcpSession(sessionId).catch(() => {});
  return true;
}

/**
 * Cache resolved identities by auth token to avoid repeated /users/me calls.
 * Cursor-vscode reconnects every ~60s, and workspace API keys sent as Bearer tokens
 * would otherwise 403 on /users/me every time. This cache ensures we resolve once
 * and reuse across sessions with the same token.
 * TTL: 10 minutes — long enough to survive reconnection storms, short enough to
 * pick up token changes (e.g., after OAuth refresh).
 */
const identityCache = new Map<string, { userId: string; userName?: string; expiresAt: number }>();
const IDENTITY_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

function getCachedIdentity(token: string): { userId: string; userName?: string } | undefined {
  const entry = identityCache.get(token);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    identityCache.delete(token);
    return undefined;
  }
  return { userId: entry.userId, userName: entry.userName };
}

function cacheIdentity(token: string, userId: string, userName?: string) {
  identityCache.set(token, { userId, userName, expiresAt: Date.now() + IDENTITY_CACHE_TTL_MS });
}

/**
 * Build an in-memory MCP session: NestrClient + MCP server + transport, all
 * registered in the local sessions map. Used for both fresh sessions (init
 * request from the client) and rehydrated sessions (sessionId we no longer
 * hold in memory but exists in Redis from a previous pod).
 *
 * For rehydrated sessions, the transport is pre-marked as already initialized
 * so the SDK skips the init handshake — the client never knows the server
 * restarted.
 */
function buildMcpSession(opts: {
  authToken: string;
  isApiKey: boolean;
  /** Public (unauthenticated) guest session — only the help tools, no Nestr data access. */
  isPublic?: boolean;
  /** Read-only (authenticated) session — real bearer, but only READONLY_TOOL_NAMES are permitted. */
  isReadOnly?: boolean;
  mcpClient?: string;
  /** MCP `clientInfo.version` from the initialize handshake. Forwarded to OAuth + diagnose. */
  mcpClientVersion?: string;
  userId?: string;
  userName?: string;
  wantsJsonOnly: boolean;
  hasStoredOAuthSession: boolean;
  analyticsCtx?: AnalyticsContext;
  /** When set, skips the init handshake and registers the session immediately under this id. */
  rehydrateFor?: string;
}): SessionData {
  const sessionStartTime = Date.now();
  let sessionRef: SessionData | undefined;

  const flow: AuthFlow = opts.hasStoredOAuthSession ? "A" : opts.isApiKey ? "unknown" : "B";

  const client = new NestrClient({
    apiKey: opts.authToken,
    baseUrl: process.env.NESTR_API_BASE,
    mcpClient: opts.mcpClient,
    flow,
    // tokenProvider enables server-side token refresh for stored sessions (Flow A).
    // In the standard MCP OAuth flow there's no stored session — the client manages refresh.
    // When tokenProvider is undefined, NestrClient lets 401 propagate to the client.
    tokenProvider: opts.hasStoredOAuthSession ? async () => {
      const session = await getOAuthSession(opts.authToken);
      if (!session) {
        // Stored session expired and refresh failed — surface a typed
        // AUTH_REFRESH_FAILED so the client can branch on it. The HTTP-level
        // pre-check in the POST handler normally catches this first; this is
        // the in-flight fallback.
        const sid = sessionRef?.transport?.sessionId;
        console.log(`${cidTag()}OAuth session expired mid-session (MCP session: ${sid ?? "unknown"}). Returning AUTH_REFRESH_FAILED to client.`);
        throw new NestrApiError("OAuth session expired", 401, "/", {
          code: "AUTH_REFRESH_FAILED",
          flow: "A",
          hint: "Server-side refresh failed (session expired or server was restarted). User must reconnect Nestr to re-authenticate.",
        });
      }
      return session.accessToken;
    } : undefined,
    onUpstreamAuthFailure: () => {
      if (sessionRef) {
        sessionRef.authInvalidated = true;
        sessionRef.lastUpstream401At = Date.now();
      }
    },
    onRefreshAttempt: (result) => {
      if (sessionRef) {
        sessionRef.lastRefreshAttempt = result;
      }
    },
  });

  const server = createServer({
    client,
    isPublic: opts.isPublic,
    isReadOnly: opts.isReadOnly,
    userId: opts.userId,
    userName: opts.userName,
    onToolCall: (toolName, _args, info) => {
      try {
        if (sessionRef?.analytics) {
          if (sessionRef.toolCallCount !== undefined) {
            sessionRef.toolCallCount++;
          }
          analytics.trackToolCall(sessionRef.analytics, {
            toolName,
            workspaceId: info.workspaceId,
            success: info.success,
            errorCode: info.errorCode,
            errorMessage: info.errorMessage,
            access: info.access,
            durationMs: info.durationMs,
          });
        }
      } catch (e) { console.error("[Analytics] Tool call tracking error:", e); }
    },
    getDiagnose: () => ({
      flow: opts.hasStoredOAuthSession ? "A" : opts.isApiKey ? "unknown" : "B",
      tokenPresented: !!opts.authToken,
      tokenFingerprint: tokenFingerprint(opts.authToken),
      tokenAge: tryDecodeJwtAge(opts.authToken),
      lastUpstream401At: sessionRef?.lastUpstream401At,
      lastRefreshAttempt: sessionRef?.lastRefreshAttempt,
      sessionCorrelationId: sessionRef?.sessionCorrelationId,
      hasStoredOAuthSession: opts.hasStoredOAuthSession,
      isApiKey: opts.isApiKey,
      mcpClient: opts.mcpClient,
      mcpClientVersion: opts.mcpClientVersion,
      userId: opts.userId,
    }),
  });

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => opts.rehydrateFor ?? randomUUID(),
    enableJsonResponse: opts.wantsJsonOnly,
    onsessioninitialized: (newSessionId) => {
      // Only fires for fresh sessions — rehydrated transports skip the handshake.
      console.log(`${cidTag()}Session initialized: ${newSessionId}${opts.mcpClient ? ` (client: ${opts.mcpClient}${opts.mcpClientVersion ? ` v${opts.mcpClientVersion}` : ""})` : ""}`);
      const sessionData: SessionData = {
        transport,
        server,
        authToken: opts.authToken,
        mcpClient: opts.mcpClient,
        mcpClientVersion: opts.mcpClientVersion,
        isApiKey: opts.isApiKey,
        isPublic: opts.isPublic,
        isReadOnly: opts.isReadOnly,
        wantsJsonOnly: opts.wantsJsonOnly,
        hasStoredOAuthSession: opts.hasStoredOAuthSession,
        userId: opts.userId,
        userName: opts.userName,
        analytics: opts.analyticsCtx,
        toolCallCount: 0,
        sessionStartTime,
        lastActivityAt: Date.now(),
        lastPersistedAt: Date.now(),
        sessionCorrelationId: randomUUID(),
      };
      sessions[newSessionId] = sessionData;
      sessionRef = sessionData;

      // Persist for rehydration after restart. Public guest sessions are never
      // persisted: they hold no token, so rehydration's token cross-check could
      // never match, and there's no user state worth surviving a restart.
      // Read-only sessions ARE persisted: they carry a real bearer and should
      // rehydrate across a pod restart just like the full authenticated surface.
      if (!opts.isPublic) getStore().storeMcpSession(newSessionId, {
        authToken: opts.authToken,
        mcpClient: opts.mcpClient,
        mcpClientVersion: opts.mcpClientVersion,
        userId: opts.userId,
        userName: opts.userName,
        isApiKey: opts.isApiKey,
        isReadOnly: opts.isReadOnly,
        wantsJsonOnly: opts.wantsJsonOnly,
        hasStoredOAuthSession: opts.hasStoredOAuthSession,
        createdAt: Date.now(),
      }).catch(e => console.error("[McpSession] Failed to persist session:", e instanceof Error ? e.message : e));

      if (opts.analyticsCtx) {
        try {
          analytics.trackSessionStart(opts.analyticsCtx, {
            hasToken: true,
            authMethod: opts.isApiKey ? "api_key" : "oauth",
          });
        } catch (e) { console.error("[Analytics] Session start error:", e); }
      }
    },
  });

  transport.onclose = () => {
    const sid = transport.sessionId;
    if (sid && sessions[sid]) {
      const session = sessions[sid];
      if (session.sseKeepaliveTimer) {
        clearInterval(session.sseKeepaliveTimer);
        session.sseKeepaliveTimer = undefined;
      }
      if (session.analytics && session.sessionStartTime) {
        try {
          const duration = Math.floor((Date.now() - session.sessionStartTime) / 1000);
          analytics.trackSessionEnd(session.analytics, {
            duration,
            toolCallCount: session.toolCallCount || 0,
          });
        } catch (e) { console.error("[Analytics] Session end tracking error:", e); }
      }
      console.log(`Session closed: ${sid}`);
      delete sessions[sid];
    }
    // Drop persisted record on explicit close (DELETE /mcp). Pod-shutdown does
    // NOT call transport.close() so persisted records survive deploys.
    if (sid) {
      getStore().removeMcpSession(sid).catch(e =>
        console.error("[McpSession] Failed to remove persisted session:", e instanceof Error ? e.message : e)
      );
    }
  };

  // For rehydration we mark the transport as already initialized and register
  // the SessionData immediately. The SDK exposes no public API for this, so
  // we touch private fields — the alternative is forcing every client to
  // re-init on every deploy, which is the bug we're fixing.
  if (opts.rehydrateFor) {
    const inner = (transport as unknown as { _webStandardTransport: { _initialized: boolean; sessionId?: string } })._webStandardTransport;
    inner._initialized = true;
    inner.sessionId = opts.rehydrateFor;

    const sessionData: SessionData = {
      transport,
      server,
      authToken: opts.authToken,
      mcpClient: opts.mcpClient,
      mcpClientVersion: opts.mcpClientVersion,
      isApiKey: opts.isApiKey,
      isPublic: opts.isPublic,
      isReadOnly: opts.isReadOnly,
      wantsJsonOnly: opts.wantsJsonOnly,
      hasStoredOAuthSession: opts.hasStoredOAuthSession,
      userId: opts.userId,
      userName: opts.userName,
      analytics: opts.analyticsCtx,
      toolCallCount: 0,
      sessionStartTime,
      lastActivityAt: Date.now(),
      lastPersistedAt: Date.now(),
      sessionCorrelationId: randomUUID(),
    };
    sessions[opts.rehydrateFor] = sessionData;
    sessionRef = sessionData;
    console.log(`${cidTag()}[Rehydrate] Rebuilt session ${opts.rehydrateFor} (client: ${opts.mcpClient ?? "unknown"}${opts.mcpClientVersion ? ` v${opts.mcpClientVersion}` : ""})`);
    return sessionData;
  }

  // Fresh session: caller still needs to attach via server.connect(transport)
  // and call transport.handleRequest() to drive the init handshake.
  return {
    transport,
    server,
    authToken: opts.authToken,
    mcpClient: opts.mcpClient,
    mcpClientVersion: opts.mcpClientVersion,
    isApiKey: opts.isApiKey,
    isPublic: opts.isPublic,
    isReadOnly: opts.isReadOnly,
    wantsJsonOnly: opts.wantsJsonOnly,
    hasStoredOAuthSession: opts.hasStoredOAuthSession,
    userId: opts.userId,
    userName: opts.userName,
    analytics: opts.analyticsCtx,
    lastActivityAt: Date.now(),
  } as SessionData;
}

/**
 * Look up a sessionId in the persistent store and rebuild the in-memory
 * session if found. Cross-checks the auth token to refuse rehydration when
 * the request token doesn't match the stored one (defense in depth).
 *
 * Returns the rebuilt SessionData (already in `sessions` map) or undefined.
 */
async function rehydrateSession(sessionId: string, authToken: string): Promise<SessionData | undefined> {
  let stored;
  try {
    stored = await getStore().getMcpSession(sessionId);
  } catch (e) {
    console.error("[Rehydrate] Failed to read MCP session from store:", e instanceof Error ? e.message : e);
    return undefined;
  }
  if (!stored) return undefined;

  // Cross-check token: rotated tokens or hijacking attempts → refuse, force re-init.
  if (stored.authToken !== authToken) {
    console.warn(`[Rehydrate] Session ${sessionId} found but token mismatch — refusing rehydration`);
    return undefined;
  }

  let analyticsCtx: AnalyticsContext | undefined;
  try {
    analyticsCtx = analytics.isEnabled() ? {
      clientId: analytics.generateClientId(),
      userId: stored.userId,
      mcpClient: stored.mcpClient,
      clientVersion: stored.mcpClientVersion,
      authMethod: stored.isApiKey ? "api_key" : "oauth",
      transport: "http",
    } : undefined;
  } catch (e) { console.error("[Analytics] Context creation error:", e); }

  const session = buildMcpSession({
    authToken: stored.authToken,
    isApiKey: stored.isApiKey,
    isReadOnly: stored.isReadOnly,
    mcpClient: stored.mcpClient,
    mcpClientVersion: stored.mcpClientVersion,
    userId: stored.userId,
    userName: stored.userName,
    wantsJsonOnly: stored.wantsJsonOnly,
    hasStoredOAuthSession: stored.hasStoredOAuthSession,
    analyticsCtx,
    rehydrateFor: sessionId,
  });

  // Wire the protocol layer to the transport. server.connect() doesn't touch
  // _initialized so our hack stays valid.
  await session.server.connect(session.transport);

  // Refresh TTL: this session is being actively used.
  try {
    await getStore().touchMcpSession(sessionId);
  } catch (e) {
    console.error("[McpSession] touch on rehydrate failed:", e instanceof Error ? e.message : e);
  }

  return session;
}

/**
 * Extract authentication token from request headers
 *
 * Supports two authentication methods:
 * 1. API Key: X-Nestr-API-Key header
 * 2. OAuth Bearer Token: Authorization: Bearer <token> header
 *
 * @returns The token (API key or OAuth token) or null if not found
 */
export function getAuthToken(req: Request): string | null {
  // Check for API key header first (legacy/simple auth)
  const apiKey = req.headers["x-nestr-api-key"] as string | undefined;
  if (apiKey) {
    return apiKey;
  }

  // Check for OAuth Bearer token
  const authHeader = req.headers.authorization as string | undefined;
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7); // Remove "Bearer " prefix
  }

  return null;
}

/**
 * Build WWW-Authenticate header for 401 responses (RFC 6750 + RFC 9728).
 *
 * `resource_metadata` points the MCP client at our metadata endpoint so it can
 * discover the authorization server. `error` / `error_description` follow
 * RFC 6750 §3 so a SDK that surfaces the header can display a useful reason.
 */
function buildWwwAuthenticateHeader(
  req: Request,
  options: { error?: string; errorDescription?: string } = {},
): string {
  const baseUrl = getServerBaseUrl(req);
  const metadataUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
  const parts = [`resource_metadata="${metadataUrl}"`];
  if (options.error) {
    parts.push(`error="${options.error}"`);
  }
  if (options.errorDescription) {
    // Keep description ASCII-safe; strip quotes to avoid breaking the header.
    parts.push(`error_description="${options.errorDescription.replace(/"/g, "'")}"`);
  }
  return `Bearer ${parts.join(", ")}`;
}

function isToolCallRequest(body: unknown): boolean {
  return !!body && typeof body === "object" && (body as { method?: string }).method === "tools/call";
}

/**
 * Pre-flight upstream auth check.
 *
 * Goal: when the bearer is dead, we want to respond with HTTP 401 +
 * WWW-Authenticate (which triggers the MCP SDK's auto-refresh) instead of a
 * `tools/call` JSON-RPC result with `isError: true` (which is invisible to
 * the SDK's auth machinery — that was the original Cowork bug).
 *
 * Strategy:
 *   1. If `session.authInvalidated` is set, a previous in-flight call already
 *      saw a 401. Return HTTP 401 immediately for any method (tools/call,
 *      tools/list, ping…) so the client knows to re-auth. Clear the flag so a
 *      subsequent request (after the client refreshes) can re-verify.
 *   2. Non-tool methods (tools/list, ping, resources/*) don't talk to Nestr.
 *      Skip the upstream probe entirely — the next tools/call will catch any
 *      expired session.
 *   3. For tools/call, probe Nestr with a cheap, idempotent call:
 *        - Flow A (stored OAuth session): refresh-or-return via getOAuthSession.
 *        - Flow B (Bearer, no stored session): GET /users/me, cached 60s.
 *        - API key: GET /workspaces?limit=1, cached 60s.
 *      A 200 → cache verified-at-now (Flow B/API key). A 401 → return HTTP 401.
 *
 * Skipped for `nestr_diagnose` since that tool's whole purpose is to be
 * callable without auth.
 */
async function preflightAuthCheck(
  req: Request,
  res: Response,
  session: SessionData,
  toolName: string | undefined,
  isToolCall: boolean,
): Promise<{ blocked: true } | { blocked: false }> {
  if (toolName === "nestr_diagnose") return { blocked: false };

  const replyWith401 = (errorDescription: string) => {
    res.status(401);
    res.setHeader(
      "WWW-Authenticate",
      buildWwwAuthenticateHeader(req, { error: "invalid_token", errorDescription }),
    );
    res.json({
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message: "Authentication required. Token rejected by Nestr.",
        data: {
          flow: session.hasStoredOAuthSession ? "A" : session.isApiKey ? "unknown" : "B",
          hint:
            session.hasStoredOAuthSession
              ? "Server-side refresh failed. Reconnect Nestr to re-authenticate."
              : session.isApiKey
                ? "API key was rejected. Regenerate the workspace API key."
                : "Bearer was rejected by Nestr. Refresh via /oauth/token, or run a fresh OAuth flow if refresh also fails.",
          correlationId: session.sessionCorrelationId,
        },
      },
      id: req.body?.id ?? null,
    });
  };

  // Always-on: a previous tool call on this session saw upstream 401.
  // Whatever method is being called now, fail fast so the client re-auths.
  // This stays unconditional (cheap — just a flag check) so an in-flight 401
  // on a tool call surfaces as transport 401 on whatever the *next* request
  // happens to be, even if it's a `tools/list` or `ping`.
  if (session.authInvalidated) {
    console.log(`${cidTag()}[Preflight] session previously saw upstream 401 → returning HTTP 401`);
    session.authInvalidated = false; // one-shot: clear so a refreshed retry can re-verify
    session.lastAuthVerifiedAt = undefined;
    replyWith401("Bearer rejected by Nestr on a prior request");
    return { blocked: true };
  }

  // Non-tool calls (`tools/list`, `ping`, `resources/*`, etc.) don't talk to
  // Nestr, so they don't need an upstream auth check. Skip out before any
  // Redis read. The next `tools/call` will catch any expired session.
  if (!isToolCall) return { blocked: false };

  // Flow A: refresh-or-return without an extra Nestr round-trip.
  // getOAuthSession refreshes if the access token is near expiry; if the
  // refresh fails the session is wiped and we surface the 401.
  if (session.hasStoredOAuthSession) {
    try {
      const oauthSession = await getOAuthSession(session.authToken);
      if (!oauthSession) {
        replyWith401("Stored OAuth session has expired and could not be refreshed");
        return { blocked: true };
      }
    } catch (e) {
      console.error(`${cidTag()}[Preflight] Flow A check failed:`, e instanceof Error ? e.message : e);
      replyWith401("Stored OAuth session could not be revalidated");
      return { blocked: true };
    }
    // Flow A is satisfied without hitting Nestr; no Flow B probe needed.
    return { blocked: false };
  }

  const now = Date.now();
  if (session.lastAuthVerifiedAt && now - session.lastAuthVerifiedAt < AUTH_VERIFY_TTL_MS) {
    return { blocked: false };
  }

  // Flow B / API key: probe upstream with a cheap call.
  try {
    const probe = new NestrClient({
      apiKey: session.authToken,
      baseUrl: process.env.NESTR_API_BASE,
      flow: session.isApiKey ? "unknown" : "B",
    });
    if (session.isApiKey) {
      await probe.listWorkspaces({ limit: 1 });
    } else {
      await probe.getCurrentUser();
    }
    session.lastAuthVerifiedAt = now;
    return { blocked: false };
  } catch (e) {
    if (e instanceof NestrApiError && e.status === 401) {
      session.lastUpstream401At = now;
      replyWith401(e.message);
      return { blocked: true };
    }
    // Probe couldn't reach Nestr or hit a non-auth error. Don't fail closed —
    // a 5xx from Nestr or a network blip shouldn't take the user offline.
    console.warn(`${cidTag()}[Preflight] probe failed (non-401), allowing through:`, e instanceof Error ? e.message : e);
    return { blocked: false };
  }
}

// In-flight request tracking for /mcp so the shutdown handler can wait for
// outstanding tool calls to finish before the pod terminates.
app.use("/mcp", (_req: Request, res: Response, next: NextFunction) => {
  inFlightRequests++;
  let decremented = false;
  const decrement = () => {
    if (decremented) return;
    decremented = true;
    inFlightRequests--;
  };
  res.on("finish", decrement);
  res.on("close", decrement);
  next();
});

/**
 * MCP POST endpoint - handles JSON-RPC requests
 */
app.post("/mcp", async (req: Request, res: Response) => {
  const correlationId = randomUUID();
  await runWithContext({ correlationId }, () => handleMcpPost(req, res));
});

/**
 * Shared handler for POST /mcp and POST /mcp/readonly. `routeOpts.isReadOnly`
 * is the only behavioral difference between the two surfaces: it narrows the
 * session-less tools/list shortcut to READONLY_TOOL_NAMES and tags the built
 * session with isReadOnly so handleToolCall's gate refuses everything else.
 * Auth, session lookup, rehydration and preflight are identical either way.
 */
async function handleMcpPost(req: Request, res: Response, routeOpts: { isReadOnly?: boolean } = {}): Promise<void> {
  const isReadOnly = routeOpts.isReadOnly === true;
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  const authToken = getAuthToken(req);
  const isApiKey = !!req.headers["x-nestr-api-key"];

  // Strip sensitive headers so they don't leak into MCP SDK's extra.requestInfo
  // (which MCPCat and other middleware can capture)
  delete req.headers.authorization;
  delete req.headers["x-nestr-api-key"];
  delete req.headers.cookie;

  try {
    // Support Accept: application/json for non-streaming JSON responses.
    // The MCP SDK requires both application/json and text/event-stream in Accept,
    // but clients wanting plain JSON can send just application/json.
    // We detect this and amend the header so SDK validation passes.
    const acceptHeader = req.headers.accept || "";
    const wantsJsonOnly = acceptHeader.includes("application/json") && !acceptHeader.includes("text/event-stream");
    if (wantsJsonOnly) {
      req.headers.accept = `${acceptHeader}, text/event-stream`;
    }

    // Check for existing session, or rehydrate from persistent store if the
    // pod has restarted since this client last connected.
    if (sessionId) {
      let session: SessionData | undefined = sessions[sessionId];
      if (!session && authToken) {
        session = await rehydrateSession(sessionId, authToken) ?? undefined;
      }
      if (session) {
        // Detect credential swap (e.g., user re-OAuthed after using an API key,
        // OAuth refresh rotated the token). Drop and 404 — the client should
        // re-initialize under the new credential.
        if (await dropSessionOnTokenSwap(sessionId, session, authToken)) {
          res.status(404).json({
            jsonrpc: "2.0",
            error: {
              code: -32001,
              message: "Session credential changed; re-initialize.",
            },
            id: req.body?.id ?? null,
          });
          return;
        }

        // Route/session confinement, same shape as the token-swap check above.
        // A session created on plain /mcp (isReadOnly falsy) presented to
        // /mcp/readonly must not silently inherit the full toolset just
        // because the two routes share one session map. The reverse is
        // already safe without a check: a read-only session presented to
        // /mcp stays gated by its own isReadOnly flag inside handleToolCall.
        // Don't close the session here — it's still perfectly valid on /mcp,
        // just not on this route. Re-initialize on /mcp/readonly instead.
        if (isReadOnly && !session.isReadOnly) {
          console.log(`Session ${sessionId} was not created on /mcp/readonly — refusing, client must re-initialize`);
          res.status(404).json({
            jsonrpc: "2.0",
            error: {
              code: -32001,
              message: "Session not created on the read-only surface; re-initialize.",
            },
            id: req.body?.id ?? null,
          });
          return;
        }

        // Pre-flight upstream auth check. For Flow A this leans on the existing
        // getOAuthSession refresh-or-return logic; for Flow B (Cowork etc.) it
        // probes Nestr with /users/me on tool calls. Either way, if the bearer
        // is dead we respond with HTTP 401 + WWW-Authenticate so the MCP SDK
        // auto-refreshes — instead of wrapping the failure as a tool error the
        // client ignores.
        const toolName = isToolCallRequest(req.body)
          ? (req.body?.params as { name?: string } | undefined)?.name
          : undefined;
        const preflight = await preflightAuthCheck(
          req,
          res,
          session,
          toolName,
          isToolCallRequest(req.body),
        );
        if (preflight.blocked) return;

        session.lastActivityAt = Date.now();
        await maybeTouchMcpSession(sessionId, session);
        await session.transport.handleRequest(req, res, req.body);
        return;
      }

      // Session ID was provided but not found anywhere - return 404 per MCP spec.
      // Compliant clients will re-initialize automatically.
      console.log(`Session not found: ${sessionId} (no persisted record either)`);
      res.status(404).json({
        jsonrpc: "2.0",
        error: {
          code: -32001,
          message: "Session not found",
        },
        id: req.body?.id ?? null,
      });
      return;
    }

    // Reject new session creation during shutdown
    if (shuttingDown) {
      res.status(503).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Server is shutting down, please retry" },
        id: req.body?.id ?? null,
      });
      return;
    }

    // Allow unauthenticated tools/list for tool scanners (e.g., OpenAI app submission)
    // Tool definitions are public (published on npm/GitHub), no data is exposed.
    // On the read-only surface this shortcut always applies (not only when
    // authToken is absent), so a bearer-carrying client can fetch the filtered
    // list without first standing up a session.
    if ((isReadOnly || !authToken) && req.body?.method === "tools/list") {
      res.json({
        jsonrpc: "2.0",
        // No session, so no agent run: the agent-only email tool is never listed here.
        result: { tools: isReadOnly ? toolDefinitions.filter((t) => READONLY_TOOL_NAMES.has(t.name)) : withoutAgentEmail(toolDefinitions) },
        id: req.body?.id ?? null,
      });
      return;
    }

    // New session - requires authentication and must be initialization request
    if (!authToken) {
      res.status(401);
      res.setHeader("WWW-Authenticate", buildWwwAuthenticateHeader(req));
      res.json({
        jsonrpc: "2.0",
        error: {
          code: -32001,
          message: "Authentication required. Provide either X-Nestr-API-Key header or Authorization: Bearer <token> header.",
        },
        id: req.body?.id ?? null,
      });
      return;
    }

    // Extract MCP client info early (needed for coalescing check). The MCP
    // initialize handshake provides a structured `clientInfo: { name, version }`;
    // we capture both, surface them on the session, and forward to OAuth so the
    // upstream OAuth server can record the version on the issued token row
    // (slashme-online PR #1392).
    //
    // Some clients additionally emit a stable `software_id` extension field
    // (snake_case per the slashme `client_software_id` convention; we also
    // accept camelCase `softwareId` for forward compat). Capturing it lets the
    // runtime tagging call fire even when a client emits software_id without
    // a version.
    const mcpClientName = req.body?.params?.clientInfo?.name as string | undefined;
    const mcpClientVersion = req.body?.params?.clientInfo?.version as string | undefined;
    const mcpClientSoftwareId = (
      req.body?.params?.clientInfo?.software_id
      ?? req.body?.params?.clientInfo?.softwareId
    ) as string | undefined;

    if (!isInitializeRequest(req.body)) {
      res.status(400).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Bad Request: No valid session ID provided, and request is not an initialization request",
        },
        id: req.body?.id ?? null,
      });
      return;
    }

    // Concurrent sessions per (auth token, client name) are intentional.
    // Parallel clients routinely share one identity (agent jobs, Claude Code
    // subagents, Codex workers), so an initialize must NEVER touch another
    // connection's session — doing so caused the 2026-07-10 incident where
    // sessions were killed ~1s after creation. A fresh initialize carries no
    // Mcp-Session-Id, so it can't collide with an existing transport
    // ("Server already initialized" is impossible on this path). Stale
    // sessions are reaped non-destructively by sweepStaleSessions instead.
    if (mcpClientName) {
      console.log(`MCP client: ${mcpClientName}`);
    }

    // Tag the upstream OAuth token row with the MCP `clientInfo` we just
    // captured. The OAuth grant happened BEFORE this initialize handshake,
    // so the token was issued without `client_version` / `client_software_id`
    // even though slashme-online accepts those fields. Calling
    // /oauth/tokens/client-info here closes the loop so the API Keys UI
    // shows e.g. "Claude Code 2.1.15" right after first connect, without
    // waiting for the next refresh-token cycle.
    //
    // Skip for API keys (no OAuth row exists). Fire when EITHER version or
    // software_id is present — the slashme endpoint accepts either alone.
    // For software_id, prefer the explicit `clientInfo.software_id` extension
    // when present and fall back to `name` so existing clients (which only
    // emit name+version) continue to populate clientSoftwareId on the row.
    // Fire-and-forget — failures are logged but never block the MCP session.
    if (!isApiKey && (mcpClientVersion || mcpClientSoftwareId)) {
      const oauthBase = deriveOAuthBaseUrl(process.env.NESTR_API_BASE);
      void tagOAuthClientInfo({
        bearerToken: authToken,
        baseUrl: oauthBase,
        clientVersion: mcpClientVersion,
        clientSoftwareId: mcpClientSoftwareId || mcpClientName,
      }).then((result) => {
        if (!result.ok) {
          console.warn(
            `[ClientInfo] tag failed: status=${result.status ?? "n/a"} error=${result.error ?? "unknown"}`,
          );
        }
      });
    }

    let userId: string | undefined;
    let userName: string | undefined;

    // Check cross-session identity cache first (survives cursor-vscode reconnections)
    const cached = getCachedIdentity(authToken);
    if (cached) {
      userId = cached.userId;
      userName = cached.userName;
    } else if (isApiKey) {
      // For API keys, resolve identity by fetching the workspace name.
      // API keys can't call /users/me, so we identify by workspace instead.
      try {
        const tempClient = new NestrClient({ apiKey: authToken });
        const result = await tempClient.listWorkspaces({ limit: 1 });
        const workspaces = unwrapList(result);
        if (workspaces.length > 0) {
          const ws = workspaces[0];
          userId = ws._id;
          userName = `${ws.title} (API key)`;
          cacheIdentity(authToken, ws._id, userName);
        }
      } catch (e) {
        console.log('[Identity] API key workspace lookup failed:', e instanceof Error ? e.message : e);
      }
    } else {
      // For OAuth/Bearer tokens, check if we have a stored session (browser flow).
      try {
        const storedSession = await getStore().getSession(authToken);
        if (storedSession?.userId) {
          userId = storedSession.userId;
        }
      } catch (e) { console.error("[GA4] Analytics lookup error:", e); }

      // If no stored session, resolve eagerly. This handles both standard MCP OAuth
      // tokens and workspace API keys sent as Bearer tokens (common with cursor).
      if (!userId) {
        try {
          const tempClient = new NestrClient({ apiKey: authToken, baseUrl: process.env.NESTR_API_BASE });
          const currentUser = await tempClient.getCurrentUser();
          const user = (currentUser as any)?.data || currentUser;
          if (user?._id) {
            userId = user._id;
            userName = user.profile?.fullName || user._id;
            cacheIdentity(authToken, user._id, userName);
          }
        } catch {
          // getCurrentUser failed — likely a workspace API key sent as Bearer token.
          // Fall back to workspace name, same as the API key path.
          try {
            const tempClient = new NestrClient({ apiKey: authToken, baseUrl: process.env.NESTR_API_BASE });
            const result = await tempClient.listWorkspaces({ limit: 1 });
            const workspaces = unwrapList(result);
            if (workspaces.length > 0) {
              const ws = workspaces[0];
              userId = ws._id;
              userName = `${ws.title} (Bearer key)`;
              cacheIdentity(authToken, ws._id, userName);
            }
          } catch (wsErr) {
            console.log('[Identity] Bearer token identity resolution failed:', wsErr instanceof Error ? wsErr.message : wsErr);
          }
        }
      }
    }

    // Create analytics context for this MCP session (wrapped to never break MCP)
    let analyticsCtx: AnalyticsContext | undefined;
    try {
      analyticsCtx = analytics.isEnabled() ? {
        clientId: analytics.generateClientId(),
        userId,
        mcpClient: mcpClientName,
        clientVersion: mcpClientVersion,
        authMethod: isApiKey ? "api_key" : "oauth",
        transport: "http",
      } : undefined;
    } catch (e) { console.error("[Analytics] Context creation error:", e); }

    // Check if we have a stored session for this token (browser flow).
    // Standard MCP OAuth clients manage tokens client-side and won't have a stored session.
    const hasStoredSession = !isApiKey && !!(await getStore().getSession(authToken));

    // A read-only key gets the read-only tool surface on the ordinary /mcp
    // endpoint, so a consumer does not have to point at a second URL.
    // Skipped on /mcp/readonly, where the route already decided.
    const readOnlyBearer = !isReadOnly && await bearerIsReadOnly(
      new NestrClient({ apiKey: authToken, baseUrl: process.env.NESTR_API_BASE }),
    );

    const session = buildMcpSession({
      authToken,
      isApiKey,
      isReadOnly: isReadOnly || readOnlyBearer,
      mcpClient: mcpClientName,
      mcpClientVersion,
      userId,
      userName,
      wantsJsonOnly,
      hasStoredOAuthSession: hasStoredSession,
      analyticsCtx,
    });

    await session.server.connect(session.transport);
    await session.transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error(`${cidTag()}Error handling MCP POST request:`, error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : "Internal server error",
        },
        id: req.body?.id ?? null,
      });
    }
  }
}

// ─── PUBLIC (unauthenticated) MCP surface ──────────────────────────────────
//
// POST /mcp/public is a credential-free "guest" surface for support-only AI
// agents that have no workspace AI credit. It exposes ONLY the three help tools
// (nestr_help, nestr_diagnose, nestr_get_me) and can NEVER reach authenticated
// Nestr data:
//   - Any Authorization / X-Nestr-API-Key / Cookie header is stripped on entry
//     and ignored — there is no code path here that reads a credential.
//   - Sessions are built with isPublic:true, which (a) filters tools/list to the
//     three help tools and (b) makes handleToolCall refuse every other tool and
//     serve nestr_get_me from a fixed guest payload with no Nestr API call.
//   - The NestrClient is constructed with a sentinel token it never uses, since
//     none of the three public tools issue an authenticated request.
//   - Guest sessions live in their own `publicSessions` map, isolated from the
//     authenticated `sessions` map (no coalescing, no Redis rehydration).
const PUBLIC_SENTINEL_TOKEN = "public-guest-no-auth";

app.post("/mcp/public", async (req: Request, res: Response) => {
  const correlationId = randomUUID();
  await runWithContext({ correlationId }, () => handlePublicMcpPost(req, res));
});

async function handlePublicMcpPost(req: Request, res: Response): Promise<void> {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  // Hard requirement: never read or honour credentials on the public surface.
  // Strip them before anything else so they can't leak into the MCP SDK's
  // requestInfo / MCPCat or be picked up by any downstream code.
  delete req.headers.authorization;
  delete req.headers["x-nestr-api-key"];
  delete req.headers.cookie;

  try {
    const acceptHeader = req.headers.accept || "";
    const wantsJsonOnly = acceptHeader.includes("application/json") && !acceptHeader.includes("text/event-stream");
    if (wantsJsonOnly) {
      req.headers.accept = `${acceptHeader}, text/event-stream`;
    }

    // Existing public session — route straight through. No token checks: public
    // sessions have no credential to compare.
    if (sessionId) {
      const session = publicSessions[sessionId];
      if (session) {
        session.lastActivityAt = Date.now();
        await session.transport.handleRequest(req, res, req.body);
        return;
      }
      res.status(404).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Session not found" },
        id: req.body?.id ?? null,
      });
      return;
    }

    if (shuttingDown) {
      res.status(503).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Server is shutting down, please retry" },
        id: req.body?.id ?? null,
      });
      return;
    }

    // Unauthenticated tools/list (no session yet) — return the public tool list
    // directly, mirroring the authed surface's scanner-friendly shortcut.
    if (req.body?.method === "tools/list") {
      res.json({
        jsonrpc: "2.0",
        result: { tools: toolDefinitions.filter((t) => PUBLIC_TOOL_NAMES.has(t.name)) },
        id: req.body?.id ?? null,
      });
      return;
    }

    // New session must be an initialize request (same contract as authed /mcp).
    if (!isInitializeRequest(req.body)) {
      res.status(400).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Bad Request: No valid session ID provided, and request is not an initialization request",
        },
        id: req.body?.id ?? null,
      });
      return;
    }

    const mcpClientName = req.body?.params?.clientInfo?.name as string | undefined;
    const mcpClientVersion = req.body?.params?.clientInfo?.version as string | undefined;

    const session = buildMcpSession({
      authToken: PUBLIC_SENTINEL_TOKEN,
      isApiKey: false,
      isPublic: true,
      mcpClient: mcpClientName,
      mcpClientVersion,
      wantsJsonOnly,
      hasStoredOAuthSession: false,
    });

    // buildMcpSession's onsessioninitialized registers fresh sessions in the
    // authenticated `sessions` map. Re-home this guest session into the isolated
    // publicSessions map once its id is known, so it never lives alongside authed
    // sessions. The onclose handler also targets `sessions`, so we override it to
    // clean up publicSessions instead.
    const transport = session.transport;
    await session.server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    const sid = transport.sessionId;
    if (sid) {
      const created = sessions[sid] ?? session;
      delete sessions[sid];
      publicSessions[sid] = created;
      transport.onclose = () => {
        if (created.sseKeepaliveTimer) {
          clearInterval(created.sseKeepaliveTimer);
          created.sseKeepaliveTimer = undefined;
        }
        delete publicSessions[sid];
      };
    }
  } catch (error) {
    console.error(`${cidTag()}Error handling public MCP POST request:`, error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : "Internal server error",
        },
        id: req.body?.id ?? null,
      });
    }
  }
}

// Public SSE stream (server-initiated messages for a guest session).
app.get("/mcp/public", async (req: Request, res: Response) => {
  delete req.headers.authorization;
  delete req.headers["x-nestr-api-key"];
  delete req.headers.cookie;

  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  const session = sessionId ? publicSessions[sessionId] : undefined;
  if (!session) {
    res.status(404).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });
    return;
  }

  session.sseResponse = res;
  if (session.sseKeepaliveTimer) clearInterval(session.sseKeepaliveTimer);
  session.sseKeepaliveTimer = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(": keepalive\n\n");
    } catch (e) {
      console.error("[PublicSession] SSE keepalive write failed:", e instanceof Error ? e.message : e);
    }
  }, SSE_KEEPALIVE_INTERVAL_MS);
  session.sseKeepaliveTimer.unref?.();

  res.on("close", () => {
    if (session.sseKeepaliveTimer) {
      clearInterval(session.sseKeepaliveTimer);
      session.sseKeepaliveTimer = undefined;
    }
    if (session.sseResponse === res) session.sseResponse = undefined;
    try {
      session.transport.closeStandaloneSSEStream();
    } catch (e) {
      console.error("[PublicSession] closeStandaloneSSEStream on socket close failed:", e instanceof Error ? e.message : e);
    }
  });

  try {
    await session.transport.handleRequest(req, res);
  } catch (error) {
    console.error("Error handling public MCP GET request:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// Public session termination.
app.delete("/mcp/public", async (req: Request, res: Response) => {
  delete req.headers.authorization;
  delete req.headers["x-nestr-api-key"];
  delete req.headers.cookie;

  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  const session = sessionId ? publicSessions[sessionId] : undefined;
  if (!session) {
    res.status(404).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });
    return;
  }

  try {
    await session.transport.handleRequest(req, res);
  } catch (error) {
    console.error("Error handling public MCP DELETE request:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// ─── READ-ONLY (authenticated) MCP surface ─────────────────────────────────
//
// POST /mcp/readonly is an AUTHENTICATED surface for agents whose workspace has
// run out of AI credit. It reads real workspace data with the caller's own
// bearer, and refuses anything that could change state:
//   - tools/list advertises only READONLY_TOOL_NAMES (readOnlyHint === true).
//   - handleToolCall refuses everything else, so a hand-crafted tools/call
//     cannot reach a write path.
//   - Tools carrying no annotation are denied, not allowed.
// Unlike /mcp/public this is NOT credential-free: without the bearer there is
// nothing to read. The gate is about writes, not about identity. Sessions here
// use the same authenticated session storage and Redis rehydration as /mcp —
// there is no isolated session map, and no credential stripping before use.
// handleMcpPost/handleMcpGet/handleMcpDelete are the exact functions /mcp
// uses; the only difference is the isReadOnly flag passed on POST.
app.post("/mcp/readonly", async (req: Request, res: Response) => {
  const correlationId = randomUUID();
  await runWithContext({ correlationId }, () => handleMcpPost(req, res, { isReadOnly: true }));
});

app.get("/mcp/readonly", async (req: Request, res: Response) => {
  await handleMcpGet(req, res);
});

app.delete("/mcp/readonly", async (req: Request, res: Response) => {
  await handleMcpDelete(req, res);
});

/**
 * MCP GET endpoint - handles SSE streams for server-initiated messages.
 * Shared by /mcp and /mcp/readonly: a session already carries its isReadOnly
 * flag from creation, so the SSE stream and its teardown need no branching.
 */
async function handleMcpGet(req: Request, res: Response): Promise<void> {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  // Capture auth token before stripping headers, so we can rehydrate.
  const authToken = getAuthToken(req);
  delete req.headers.authorization;
  delete req.headers["x-nestr-api-key"];
  delete req.headers.cookie;

  if (!sessionId) {
    res.status(404).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });
    return;
  }

  let session: SessionData | undefined = sessions[sessionId];
  if (!session && authToken) {
    session = await rehydrateSession(sessionId, authToken) ?? undefined;
  }
  if (!session) {
    res.status(404).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });
    return;
  }

  // Drop the session if the auth token has changed under it — same rationale
  // as the POST handler. The client must re-init before re-opening the SSE.
  if (await dropSessionOnTokenSwap(sessionId, session, authToken)) {
    res.status(404).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session credential changed; re-initialize." },
      id: null,
    });
    return;
  }

  console.log(`SSE stream requested for session: ${sessionId}`);
  session.lastActivityAt = Date.now();

  // Track the SSE response for liveness detection (used by the stale-session sweep)
  session.sseResponse = res;

  // Heartbeat: SSE comment lines (`:keepalive`) keep the connection alive
  // through proxies/LBs that would otherwise drop idle TCP after ~60s. The
  // line is ignored by SSE parsers but produces TCP traffic. Without this,
  // a dropped SSE forces the client to reconnect (and in some clients, to
  // tear down and re-init the whole MCP session) on the next tool call.
  if (session.sseKeepaliveTimer) {
    clearInterval(session.sseKeepaliveTimer);
  }
  session.sseKeepaliveTimer = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      return;
    }
    try {
      res.write(": keepalive\n\n");
    } catch (e) {
      console.error("[Session] SSE keepalive write failed:", e instanceof Error ? e.message : e);
    }
  }, SSE_KEEPALIVE_INTERVAL_MS);
  // Don't keep the event loop alive on this timer alone (clean shutdown).
  session.sseKeepaliveTimer.unref?.();

  res.on("close", () => {
    if (session.sseKeepaliveTimer) {
      clearInterval(session.sseKeepaliveTimer);
      session.sseKeepaliveTimer = undefined;
    }
    if (session.sseResponse === res) {
      session.sseResponse = undefined;
    }
    // Tell the SDK the stream is gone. Without this, its internal
    // _streamMapping still holds the old entry and the next GET /mcp
    // for this session returns 409 "Only one SSE stream is allowed".
    // Safe to call even if the SDK already cleaned up via its own cancel path.
    try {
      session.transport.closeStandaloneSSEStream();
    } catch (e) {
      console.error("[Session] closeStandaloneSSEStream on socket close failed:", e instanceof Error ? e.message : e);
    }
  });

  try {
    await session.transport.handleRequest(req, res);
  } catch (error) {
    console.error("Error handling MCP GET request:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: "Internal server error",
        },
        id: null,
      });
    }
  }
}

app.get("/mcp", async (req: Request, res: Response) => {
  await handleMcpGet(req, res);
});

/**
 * MCP DELETE endpoint - handles session termination.
 * Shared by /mcp and /mcp/readonly, for the same reason as handleMcpGet above.
 */
async function handleMcpDelete(req: Request, res: Response): Promise<void> {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  const authToken = getAuthToken(req);
  delete req.headers.authorization;
  delete req.headers["x-nestr-api-key"];
  delete req.headers.cookie;

  if (!sessionId) {
    res.status(404).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });
    return;
  }

  let session: SessionData | undefined = sessions[sessionId];
  if (!session && authToken) {
    // Rehydrate so we can route the DELETE through the SDK and clean up Redis.
    session = await rehydrateSession(sessionId, authToken) ?? undefined;
  }
  if (!session) {
    // Even if we can't rehydrate, drop any persisted record so a stale entry
    // doesn't outlive the client's intent.
    await getStore().removeMcpSession(sessionId).catch(() => {});
    res.status(404).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });
    return;
  }

  // Refuse to terminate someone else's session: DELETE must come from the
  // same credential that owns the session. Don't drop the session here —
  // the request isn't authoritative, so just 404.
  if (authToken && authToken !== session.authToken) {
    console.log(`DELETE for session ${sessionId} rejected: token mismatch`);
    res.status(404).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });
    return;
  }

  console.log(`Session termination requested: ${sessionId}`);

  try {
    await session.transport.handleRequest(req, res);
  } catch (error) {
    console.error("Error handling MCP DELETE request:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: "Internal server error",
        },
        id: null,
      });
    }
  }
}

app.delete("/mcp", async (req: Request, res: Response) => {
  await handleMcpDelete(req, res);
});

// Return a proper JSON-RPC error for malformed request bodies instead of Express's default HTML.
app.use((err: Error & { type?: string; status?: number }, _req: Request, res: Response, next: NextFunction) => {
  if (err.type === "entity.parse.failed" && err.status === 400) {
    res.status(400).json({
      jsonrpc: "2.0",
      error: {
        code: -32700,
        message: "Parse error: request body is not valid JSON. Expected a JSON-RPC object like {\"jsonrpc\":\"2.0\",\"method\":\"initialize\",...}",
      },
      id: null,
    });
    return;
  }
  next(err);
});

// Only start the server when this module is executed directly (not imported by tests)
const isDirectRun = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isDirectRun) {
  (async () => {
    // Initialize OAuth store (Redis if REDIS_URL is set, otherwise file-based)
    await initStore();

    app.listen(PORT, () => {
      console.log(`Nestr MCP server listening on port ${PORT}`);
      console.log(`Landing page: http://localhost:${PORT}`);
      console.log(`MCP endpoint: http://localhost:${PORT}/mcp`);
      console.log(`OAuth login:  http://localhost:${PORT}/oauth/authorize`);
      console.log(`Health check: http://localhost:${PORT}/health`);

      const config = getOAuthConfig();
      if (!config.clientId) {
        console.log(`\nNote: OAuth flow disabled (NESTR_OAUTH_CLIENT_ID not set)`);
      }
    });
  })().catch((err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
  });
}

// Graceful shutdown (handles both SIGINT for local dev and SIGTERM from Kubernetes)
async function shutdown(signal: string) {
  if (shuttingDown) return; // Prevent double shutdown
  shuttingDown = true;
  console.log(`\nReceived ${signal}, draining...`);

  // Wait for in-flight /mcp requests to finish so the client doesn't see a
  // mid-tool-call abort. Capped so a stuck request can't block forever.
  const DRAIN_TIMEOUT_MS = 25000;
  const POLL_MS = 200;
  const start = Date.now();
  while (inFlightRequests > 0 && Date.now() - start < DRAIN_TIMEOUT_MS) {
    if ((Date.now() - start) % 2000 < POLL_MS) {
      console.log(`  ${inFlightRequests} request(s) in flight, waiting...`);
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
  if (inFlightRequests > 0) {
    console.warn(`Drain timeout: ${inFlightRequests} request(s) still in flight, exiting anyway`);
  }

  // IMPORTANT: do NOT call transport.close() here. That fires onclose, which
  // removes the session from Redis — and we want persisted sessions to
  // survive the deploy so clients can rehydrate against the new pod.
  // Just drop the local map; tcp connections terminate when the pod exits.
  const count = Object.keys(sessions).length;
  for (const sid of Object.keys(sessions)) {
    delete sessions[sid];
  }
  if (count > 0) {
    console.log(`Released ${count} in-memory session handle(s) (persisted records preserved for rehydration)`);
  }

  try {
    await getStore().close();
  } catch { /* ignore close errors during shutdown */ }

  console.log("Server shutdown complete");
  process.exit(0);
}

if (isDirectRun) {
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
