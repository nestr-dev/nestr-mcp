/**
 * OAuthStore Interface
 *
 * Abstraction layer for OAuth state storage. Two implementations:
 * - FileStore (default): JSON files on disk, for local dev and stdio mode
 * - RedisStore: Redis-backed, for multi-pod production deployment (REDIS_URL)
 */

// ============ Types ============

/**
 * Registered OAuth Client (RFC 7591)
 */
export interface RegisteredClient {
  client_id: string;
  client_secret?: string;
  client_name?: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  scope?: string;
  registered_at: number;
}

/**
 * Pending OAuth authorization with PKCE
 */
export interface PendingAuthWithPKCE {
  /** Our own random state, the one Nestr sends back. Never a client's value. */
  state: string;
  /**
   * The client's `state`, returned to it with the code; null when it sent none.
   * Undefined on a record from v0.2.18 or older, where `state` is the client's own.
   */
  clientState?: string | null;
  /**
   * Our PKCE verifier towards Nestr. Never leaves this server except to Nestr's
   * token endpoint. Undefined on a record from v0.2.18 or older.
   */
  upstreamVerifier?: string;
  redirectUri: string;
  clientId: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  createdAt: number;
  scope?: string;
  /** Validated `resource` values (RFC 8707), when the client sent any */
  resource?: string[];
  /** Identifier for the MCP client (e.g., "claude-code", "cursor") for token metadata */
  clientConsumer?: string;
  /** MCP `clientInfo.version` from the initialize handshake (e.g., "1.4.2"). */
  clientVersion?: string;
  /** GA4 client_id for cross-domain analytics tracking */
  gaClientId?: string;
}

/**
 * Stored OAuth session after successful authentication
 */
export interface StoredOAuthSession {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope?: string;
  /** Nestr user ID for analytics (GA4 user_id) */
  userId?: string;
  /**
   * Most recent refresh attempt — for `nestr_diagnose`. We persist this so the
   * answer survives pod restarts and is consistent across the pool. Cleared
   * (or replaced) whenever a new refresh runs.
   */
  lastRefreshAttempt?: { at: number; success: boolean; error?: string };
}

/**
 * What an authorization code of ours stands for, indexed by that code: Nestr's
 * code, the PKCE challenge, and the request that the token request has to match.
 */
export interface PkceForCodeData {
  /** Nestr's code. Only ever sent to Nestr. */
  upstreamCode: string;
  /** Our PKCE verifier for `upstreamCode`, when it was issued for a challenge */
  upstreamVerifier?: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  createdAt: number;
  /** `resource` values of the authorization request, when the client sent any */
  resource?: string[];
}

/**
 * Persisted MCP session metadata.
 *
 * Lets a session survive a pod restart: when a request arrives with a sessionId
 * we no longer hold in memory, we look it up here and rebuild the in-memory
 * transport + server so the client never sees a "session terminated" error.
 *
 * The transport itself is in-memory only — what we persist is the bag of facts
 * needed to recreate it (auth, identity, negotiated protocol).
 */
export interface StoredMcpSession {
  authToken: string;
  mcpClient?: string;
  /** MCP `clientInfo.version` from the initialize handshake (e.g., "1.4.2"). */
  mcpClientVersion?: string;
  userId?: string;
  userName?: string;
  isApiKey: boolean;
  /** Read-only (authenticated) session — real bearer, but only READONLY_TOOL_NAMES are permitted. */
  isReadOnly?: boolean;
  wantsJsonOnly: boolean;
  hasStoredOAuthSession: boolean;
  createdAt: number;
}

// ============ Store Interface ============

export interface OAuthStore {
  // Client Registration
  registerClient(client: RegisteredClient): Promise<void>;
  getClient(clientId: string): Promise<RegisteredClient | undefined>;
  getClientCount(): Promise<number>;
  clientExists(clientId: string): Promise<boolean>;

  // Pending Auth (consume-once, 5-min TTL)
  storePendingAuth(pending: PendingAuthWithPKCE): Promise<void>;
  consumePendingAuth(state: string): Promise<PendingAuthWithPKCE | undefined>;

  // PKCE Codes (consume-once, 5-min TTL)
  storePkceForCode(code: string, data: Omit<PkceForCodeData, "createdAt">): Promise<void>;
  consumePkceForCode(code: string): Promise<PkceForCodeData | undefined>;

  /**
   * Mark a code from Nestr as received. True only for the first caller, for
   * longer than Nestr honours the code (5 minutes).
   */
  claimUpstreamCode(code: string): Promise<boolean>;

  // OAuth Sessions
  storeSession(sessionId: string, session: StoredOAuthSession): Promise<void>;
  getSession(sessionId: string): Promise<StoredOAuthSession | undefined>;
  updateSession(sessionId: string, session: StoredOAuthSession): Promise<void>;
  removeSession(sessionId: string): Promise<void>;

  // MCP Sessions (persisted so sessions survive pod restarts / can be rehydrated)
  storeMcpSession(sessionId: string, session: StoredMcpSession): Promise<void>;
  getMcpSession(sessionId: string): Promise<StoredMcpSession | undefined>;
  touchMcpSession(sessionId: string): Promise<void>;
  removeMcpSession(sessionId: string): Promise<void>;

  // Lifecycle
  close(): Promise<void>;
}

// ============ Store Singleton ============

let _store: OAuthStore | null = null;

/**
 * Initialize the global store. Must be called once at startup (before handling requests).
 */
export async function initStore(): Promise<OAuthStore> {
  if (_store) return _store;

  if (process.env.REDIS_URL) {
    const { createRedisStore } = await import("./redis-store.js");
    _store = await createRedisStore(process.env.REDIS_URL);
    console.log("OAuth store: Redis");
  } else {
    const { createFileStore } = await import("./file-store.js");
    _store = createFileStore();
    console.log("OAuth store: file-based");
  }

  return _store;
}

/**
 * Get the initialized store. Throws if initStore() hasn't been called.
 */
export function getStore(): OAuthStore {
  if (!_store) {
    throw new Error("OAuth store not initialized. Call initStore() during startup.");
  }
  return _store;
}
