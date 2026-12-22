import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";
import { createMockStore } from "./helpers/mock-store.js";

// Mock the OAuth store before importing the app
const mockStore = createMockStore();
vi.mock("../src/oauth/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/oauth/store.js")>();
  return {
    ...actual,
    getStore: () => mockStore,
    initStore: vi.fn().mockResolvedValue(mockStore),
  };
});

// Mock analytics to avoid side effects
vi.mock("../src/analytics/ga4.js", () => ({}));

// Stub mcpcat to prevent it from trying to connect
vi.mock("mcpcat", () => ({
  default: { wrap: (_server: unknown) => _server },
}));

const { app, sessions, publicSessions, sweepStaleSessions, SSE_DEAD_IDLE_TIMEOUT_MS } = await import("../src/http.js");
const { READONLY_TOOL_NAMES } = await import("../src/tools/index.js");

describe("HTTP Server", () => {
  beforeEach(() => {
    // Clear sessions between tests
    for (const key of Object.keys(sessions)) {
      delete sessions[key];
    }
  });

  // ─── Health & Landing ─────────────────────────────────────────────

  describe("GET /health", () => {
    it("returns 200 with status ok", async () => {
      const res = await request(app).get("/health");
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("ok");
      expect(res.body.service).toBe("nestr-mcp");
      expect(res.body.version).toBeDefined();
    });
  });

  describe("GET /", () => {
    it("returns 200 with HTML content", async () => {
      const res = await request(app).get("/");
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toMatch(/html/);
    });
  });

  describe("inline event handlers", () => {
    // script-src-attr 'none' makes the browser ignore on*= attributes, so a
    // handler written that way does nothing. Attach it with addEventListener.
    const INLINE_HANDLER = /<[a-z][^>]*?[\s"'/]on[a-z]+\s*=[^>]*>/gi;

    it("recognizes an inline handler", () => {
      expect('<a href="#"\n onclick="go()">x</a>'.match(INLINE_HANDLER)).toHaveLength(1);
      expect("<select onChange = go()>".match(INLINE_HANDLER)).toHaveLength(1);
      expect('<a href="/on?one=1" class="on">onclick=</a>'.match(INLINE_HANDLER)).toBeNull();
    });

    it("are blocked by the CSP", async () => {
      const res = await request(app).get("/");
      expect(res.headers["content-security-policy"]).toContain("script-src-attr 'none'");
    });

    it.each([
      ["landing page", "/", "Get Your Token"],
      ["authorization failed", "/oauth/callback?error=access_denied", "Authorization Failed"],
      ["invalid callback", "/oauth/callback", "Invalid Callback"],
      ["session expired", "/oauth/callback?code=inline-handler-test&state=unknown", "Session Expired"],
      ["code already used", "/oauth/callback?code=inline-handler-test&state=unknown", "Already Used"],
    ])("are absent from the served HTML: %s", async (_name, url, marker) => {
      const res = await request(app).get(url);
      expect(res.text).toContain(marker);
      expect(res.text.match(INLINE_HANDLER) ?? []).toEqual([]);
    });
  });

  // ─── Well-Known Metadata ──────────────────────────────────────────

  describe("GET /.well-known/oauth-protected-resource", () => {
    it("returns valid RFC 9728 metadata", async () => {
      const res = await request(app).get("/.well-known/oauth-protected-resource");
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("resource");
      expect(res.body).toHaveProperty("authorization_servers");
      expect(Array.isArray(res.body.authorization_servers)).toBe(true);
      expect(res.body.bearer_methods_supported).toContain("header");
    });
  });

  describe("GET /.well-known/oauth-authorization-server", () => {
    it("returns valid RFC 8414 metadata", async () => {
      const res = await request(app).get("/.well-known/oauth-authorization-server");
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("issuer");
      expect(res.body).toHaveProperty("authorization_endpoint");
      expect(res.body).toHaveProperty("token_endpoint");
      expect(res.body).toHaveProperty("registration_endpoint");
      expect(res.body.response_types_supported).toContain("code");
      expect(res.body.grant_types_supported).toContain("authorization_code");
      expect(res.body.grant_types_supported).toContain("refresh_token");
      expect(res.body.code_challenge_methods_supported).toContain("S256");
    });

    it("advertises agent_auth registration metadata (auth.md convention)", async () => {
      const res = await request(app).get("/.well-known/oauth-authorization-server");
      expect(res.status).toBe(200);
      expect(res.body.agent_auth).toBeDefined();
      expect(res.body.agent_auth.skill).toBe("https://nestr.io/auth.md");
      expect(res.body.agent_auth.register_uri).toMatch(/\/oauth\/register$/);
      expect(res.body.agent_auth.identity_types_supported).toContain("anonymous");
      expect(res.body.agent_auth.claim_uri).toBeTruthy();
      expect(res.body.agent_auth.anonymous.credential_types_supported.length).toBeGreaterThan(0);
      expect(res.body.agent_auth.anonymous.claim_uri).toBe(res.body.agent_auth.claim_uri);
    });
  });

  // ─── Security Headers ─────────────────────────────────────────────

  describe("Security middleware", () => {
    it("includes Helmet headers", async () => {
      const res = await request(app).get("/health");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers).toHaveProperty("x-frame-options");
    });
  });

  // ─── Body Parsing Errors ──────────────────────────────────────────

  describe("POST /mcp — body parsing", () => {
    it("returns JSON-RPC parse error for malformed JSON", async () => {
      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer test-token")
        .send("{bad json");

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(-32700);
      expect(res.body.error.message).toMatch(/parse error/i);
    });

    it("returns JSON-RPC parse error for bare string body", async () => {
      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer test-token")
        .send("tools");

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(-32700);
    });
  });

  // ─── Authentication Gating ────────────────────────────────────────

  describe("POST /mcp — authentication", () => {
    it("returns 401 without auth headers", async () => {
      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .send({ jsonrpc: "2.0", method: "initialize", id: 1 });

      expect(res.status).toBe(401);
      expect(res.headers["www-authenticate"]).toMatch(/^Bearer resource_metadata="/);
      expect(res.body.error.code).toBe(-32001);
    });

    it("returns 400 for non-init request without session", async () => {
      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer test-token")
        .send({ jsonrpc: "2.0", method: "tools/list", id: 1 });

      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/not an initialization request/i);
    });

    it("returns 404 for stale session ID", async () => {
      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer test-token")
        .set("mcp-session-id", "nonexistent-session-id")
        .send({ jsonrpc: "2.0", method: "tools/list", id: 1 });

      expect(res.status).toBe(404);
      expect(res.body.error.message).toMatch(/session not found/i);
    });

    it("accepts API key via X-Nestr-API-Key header", async () => {
      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("X-Nestr-API-Key", "test-api-key")
        .send({ jsonrpc: "2.0", method: "tools/list", id: 1 });

      // Should get past auth (400 = "not init request", not 401 = "no auth")
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/not an initialization request/i);
    });
  });

  // ─── Session Lifecycle ────────────────────────────────────────────

  describe("POST /mcp — session lifecycle", () => {
    it("creates a session on valid initialize request", async () => {
      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer test-token")
        .send({
          jsonrpc: "2.0",
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test-client", version: "1.0" },
          },
          id: 1,
        });

      // The MCP SDK may return SSE or JSON depending on Accept header handling
      // A successful init should return 200
      expect(res.status).toBe(200);
      expect(res.headers["mcp-session-id"]).toBeDefined();
    });

    // Regression (2026-07-10 incident): parallel clients sharing one auth
    // token and client name (agent jobs, Claude Code subagents) must be able
    // to hold concurrent sessions. The old "session coalescing" closed the
    // previous session (and deleted its Redis record) on every re-initialize,
    // killing the sibling's session ~1s after creation: its SSE GET stream
    // 404'd in a reconnect loop and tool POSTs surfaced as "Session terminated".
    it("keeps the first session usable when a second same-identity client initializes", async () => {
      const authHeader = "Bearer reconnect-token";
      const initBody = {
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "claude-desktop", version: "1.0" },
        },
        id: 1,
      };

      const first = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", authHeader)
        .send(initBody);

      expect(first.status).toBe(200);
      const firstSid = first.headers["mcp-session-id"];
      expect(firstSid).toBeDefined();
      expect(sessions[firstSid]).toBeDefined();

      // A second client with the SAME token and client name initializes.
      const second = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", authHeader)
        .send({ ...initBody, id: 2 });

      expect(second.status).toBe(200);
      const secondSid = second.headers["mcp-session-id"];
      expect(secondSid).toBeDefined();
      expect(secondSid).not.toBe(firstSid);

      // Both sessions coexist.
      expect(sessions[firstSid]).toBeDefined();
      expect(sessions[secondSid]).toBeDefined();

      // The first session still serves requests — this is the exact call
      // that used to 404 with "Session not found".
      const followUp = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", authHeader)
        .set("mcp-session-id", firstSid)
        .send({ jsonrpc: "2.0", method: "tools/list", id: 3 });

      expect(followUp.status).toBe(200);
    });
  });

  // ─── Session Rehydration ──────────────────────────────────────────
  // Sessions are persisted to the OAuth store on init so they survive a
  // pod restart. A request with a sessionId not in the local sessions map
  // should rehydrate from the store transparently.

  describe("POST /mcp — session rehydration", () => {
    it("rehydrates a persisted session and serves the request", async () => {
      const sessionId = "rehydrate-target-session";
      const token = "rehydrate-token";

      // Simulate a session that was created by a previous pod: only the
      // persisted record exists; the in-memory map is empty.
      await mockStore.storeMcpSession(sessionId, {
        authToken: token,
        mcpClient: "claude-code",
        userId: "user-123",
        userName: "Test User",
        isApiKey: false,
        wantsJsonOnly: false,
        hasStoredOAuthSession: false,
        createdAt: Date.now(),
      });

      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", `Bearer ${token}`)
        .set("mcp-session-id", sessionId)
        .send({ jsonrpc: "2.0", method: "tools/list", id: 1 });

      // Must NOT be 404 — rehydration should make this look like a normal
      // existing-session request from the SDK's perspective.
      expect(res.status).not.toBe(404);
      // Session should now be live in memory.
      expect(sessions[sessionId]).toBeDefined();
      expect(sessions[sessionId].authToken).toBe(token);
      expect(sessions[sessionId].mcpClient).toBe("claude-code");
    });

    // Full recovery loop for the sweep in Task "tiered sweep": a session
    // evicted from memory (but preserved in the store) must serve the very
    // next request via rehydration — the client never notices the eviction.
    it("rehydrates a session that the sweep evicted", async () => {
      const token = "evict-rehydrate-token";
      const init = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", `Bearer ${token}`)
        .send({
          jsonrpc: "2.0",
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test-client", version: "1.0" },
          },
          id: 1,
        });

      expect(init.status).toBe(200);
      const sid = init.headers["mcp-session-id"];
      expect(sessions[sid]).toBeDefined();

      // Make the session eligible and run the sweep.
      sessions[sid].lastActivityAt = Date.now() - SSE_DEAD_IDLE_TIMEOUT_MS - 1_000;
      sweepStaleSessions(sessions, Date.now());
      expect(sessions[sid]).toBeUndefined();

      // The persisted record must have survived the eviction.
      expect(await mockStore.getMcpSession(sid)).toBeDefined();

      // Next request rehydrates and is served.
      const followUp = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", `Bearer ${token}`)
        .set("mcp-session-id", sid)
        .send({ jsonrpc: "2.0", method: "tools/list", id: 2 });

      expect(followUp.status).not.toBe(404);
      expect(sessions[sid]).toBeDefined();
      expect(sessions[sid].authToken).toBe(token);
      expect(sessions[sid].mcpClient).toBe("test-client");
    });

    it("refuses rehydration when the request token doesn't match the stored token", async () => {
      const sessionId = "mismatch-session";
      await mockStore.storeMcpSession(sessionId, {
        authToken: "original-token",
        mcpClient: "claude-code",
        isApiKey: false,
        wantsJsonOnly: false,
        hasStoredOAuthSession: false,
        createdAt: Date.now(),
      });

      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer different-token")
        .set("mcp-session-id", sessionId)
        .send({ jsonrpc: "2.0", method: "tools/list", id: 1 });

      expect(res.status).toBe(404);
      expect(sessions[sessionId]).toBeUndefined();
    });

    it("returns 404 when sessionId is unknown to both the local map and the store", async () => {
      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer some-token")
        .set("mcp-session-id", "totally-unknown-id")
        .send({ jsonrpc: "2.0", method: "tools/list", id: 1 });

      expect(res.status).toBe(404);
      expect(res.body.error.message).toMatch(/session not found/i);
    });
  });

  // ─── 401 Surfacing for Expired Stored Sessions ────────────────────
  // When the server holds an OAuth session for a token (browser flow) and
  // the refresh fails, we must return HTTP 401 + WWW-Authenticate so the
  // MCP client triggers its re-auth flow — not wrap the failure as a tool
  // error the client ignores.

  describe("POST /mcp — expired stored OAuth session", () => {
    it("returns 401 with WWW-Authenticate on a tool call when the stored OAuth session is gone", async () => {
      const sessionId = "expired-oauth-session";
      const token = "expired-token";

      // Persist an MCP session that flagged hasStoredOAuthSession=true.
      await mockStore.storeMcpSession(sessionId, {
        authToken: token,
        mcpClient: "claude-code",
        isApiKey: false,
        wantsJsonOnly: false,
        hasStoredOAuthSession: true,
        createdAt: Date.now(),
      });
      // Deliberately do NOT seed an OAuth session in the store — simulates
      // an expired/refresh-failed stored session.

      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", `Bearer ${token}`)
        .set("mcp-session-id", sessionId)
        .send({
          jsonrpc: "2.0",
          method: "tools/call",
          params: { name: "nestr_list_workspaces", arguments: {} },
          id: 1,
        });

      expect(res.status).toBe(401);
      expect(res.headers["www-authenticate"]).toMatch(/^Bearer resource_metadata="/);
    });

    it("does not probe the OAuth store for non-tool methods (tools/list, ping)", async () => {
      // A `tools/list` against an expired Flow A session is intentionally
      // allowed through — listing tools doesn't talk to Nestr, and the next
      // `tools/call` will catch the expiry. This avoids hitting Redis on
      // every keep-alive ping for chatty clients.
      const sessionId = "list-tolerant-session";
      const token = "list-tolerant-token";

      await mockStore.storeMcpSession(sessionId, {
        authToken: token,
        mcpClient: "claude-code",
        isApiKey: false,
        wantsJsonOnly: false,
        hasStoredOAuthSession: true,
        createdAt: Date.now(),
      });
      // Note: no OAuth session seeded — Flow A "expired" state.

      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", `Bearer ${token}`)
        .set("mcp-session-id", sessionId)
        .send({ jsonrpc: "2.0", method: "tools/list", id: 1 });

      // tools/list passes through; transport returns 200 with the tool list.
      expect(res.status).toBe(200);
      expect(res.headers["www-authenticate"]).toBeUndefined();
    });
  });

  // ─── Token Swap Detection ─────────────────────────────────────────
  // The session caches the auth token at construction time and binds its
  // NestrClient to it. If the request's token differs (user re-OAuthed,
  // OAuth refresh rotated the token, swapped from API key to OAuth, etc.)
  // calls would silently use the stale credential. The server must drop the
  // session and force the client to re-init.

  describe("token swap on existing session", () => {
    async function initSession(token: string): Promise<string> {
      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", `Bearer ${token}`)
        .send({
          jsonrpc: "2.0",
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "claude-code", version: "1.0" },
          },
          id: 1,
        });
      expect(res.status).toBe(200);
      const sid = res.headers["mcp-session-id"];
      expect(sid).toBeDefined();
      return sid;
    }

    it("POST: drops the session and returns 404 when the request token changed", async () => {
      const sid = await initSession("original-token");
      expect(sessions[sid]).toBeDefined();

      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer rotated-token")
        .set("mcp-session-id", sid)
        .send({ jsonrpc: "2.0", method: "tools/list", id: 2 });

      expect(res.status).toBe(404);
      expect(res.body.error.message).toMatch(/credential changed/i);
      expect(sessions[sid]).toBeUndefined();
      // Persisted record should also be cleaned so a rehydrate doesn't revive it.
      expect(await mockStore.getMcpSession(sid)).toBeUndefined();
    });

    it("POST: passes through when the request token matches", async () => {
      const sid = await initSession("steady-token");

      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer steady-token")
        .set("mcp-session-id", sid)
        .send({ jsonrpc: "2.0", method: "tools/list", id: 2 });

      expect(res.status).not.toBe(404);
      expect(sessions[sid]).toBeDefined();
    });

    it("DELETE: refuses when the request token doesn't match (without closing the session)", async () => {
      const sid = await initSession("owner-token");
      expect(sessions[sid]).toBeDefined();

      const res = await request(app)
        .delete("/mcp")
        .set("Authorization", "Bearer attacker-token")
        .set("mcp-session-id", sid);

      expect(res.status).toBe(404);
      // Session must remain intact — a non-owner DELETE is not authoritative.
      expect(sessions[sid]).toBeDefined();
    });
  });

  // ─── DELETE Cleanup ───────────────────────────────────────────────

  describe("DELETE /mcp", () => {
    it("removes a persisted MCP session from the store even when not in memory", async () => {
      const sessionId = "delete-me-session";
      const token = "delete-token";

      await mockStore.storeMcpSession(sessionId, {
        authToken: token,
        mcpClient: "claude-code",
        isApiKey: false,
        wantsJsonOnly: false,
        hasStoredOAuthSession: false,
        createdAt: Date.now(),
      });

      // No bearer token → can't rehydrate, but we should still drop the
      // persisted record so it doesn't outlive the client's intent.
      const res = await request(app)
        .delete("/mcp")
        .set("mcp-session-id", sessionId);

      expect(res.status).toBe(404);
      expect(await mockStore.getMcpSession(sessionId)).toBeUndefined();
    });
  });

  // ─── OAuth Client Registration ────────────────────────────────────

  describe("POST /oauth/register", () => {
    it("returns 201 with client_id for valid registration", async () => {
      const res = await request(app)
        .post("/oauth/register")
        .set("Content-Type", "application/json")
        .send({
          redirect_uris: ["http://localhost:3000/callback"],
          client_name: "Test Client",
        });

      expect(res.status).toBe(201);
      expect(res.body.client_id).toMatch(/^mcp-/);
      expect(res.body.client_secret).toBeDefined();
      expect(res.body.client_name).toBe("Test Client");
      expect(res.body.redirect_uris).toEqual(["http://localhost:3000/callback"]);
    });

    it("returns 400 when redirect_uris is missing", async () => {
      const res = await request(app)
        .post("/oauth/register")
        .set("Content-Type", "application/json")
        .send({ client_name: "Test Client" });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_client_metadata");
    });

    it("returns 400 for non-HTTPS non-localhost redirect URI", async () => {
      const res = await request(app)
        .post("/oauth/register")
        .set("Content-Type", "application/json")
        .send({
          redirect_uris: ["http://evil.com/callback"],
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_redirect_uri");
    });

    it("accepts HTTPS redirect URIs", async () => {
      const res = await request(app)
        .post("/oauth/register")
        .set("Content-Type", "application/json")
        .send({
          redirect_uris: ["https://example.com/callback"],
        });

      expect(res.status).toBe(201);
    });

    it("registers a device-only client without redirect_uris", async () => {
      const res = await request(app)
        .post("/oauth/register")
        .set("Content-Type", "application/json")
        .send({
          client_name: "Headless Agent",
          grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
          token_endpoint_auth_method: "none",
        });

      expect(res.status).toBe(201);
      expect(res.body.client_id).toMatch(/^mcp-/);
      expect(res.body.redirect_uris).toEqual([]);
      expect(res.body.grant_types).toEqual([
        "urn:ietf:params:oauth:grant-type:device_code",
        "refresh_token",
      ]);
      expect(res.body.token_endpoint_auth_method).toBe("none");
    });

    it("does not issue a client_secret when token_endpoint_auth_method is none", async () => {
      const res = await request(app)
        .post("/oauth/register")
        .set("Content-Type", "application/json")
        .send({
          redirect_uris: ["http://localhost:3000/callback"],
          token_endpoint_auth_method: "none",
        });

      expect(res.status).toBe(201);
      expect(res.body.client_secret).toBeUndefined();
    });

    it("still requires redirect_uris when grant_types include authorization_code", async () => {
      const res = await request(app)
        .post("/oauth/register")
        .set("Content-Type", "application/json")
        .send({
          client_name: "Redirect Client",
          grant_types: ["authorization_code", "refresh_token"],
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_client_metadata");
    });
  });

  // ─── OAuth Token Endpoint ─────────────────────────────────────────

  describe("POST /oauth/token", () => {
    it("returns 400 for unsupported grant_type", async () => {
      const res = await request(app)
        .post("/oauth/token")
        .set("Content-Type", "application/x-www-form-urlencoded")
        .send("grant_type=password&username=foo&password=bar");

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("unsupported_grant_type");
    });

    it("returns 400 when refresh_token is missing for refresh grant", async () => {
      const res = await request(app)
        .post("/oauth/token")
        .set("Content-Type", "application/x-www-form-urlencoded")
        .send("grant_type=refresh_token");

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_request");
      expect(res.body.error_description).toMatch(/refresh_token/);
    });

    it("returns 400 when code is missing for authorization_code grant", async () => {
      const res = await request(app)
        .post("/oauth/token")
        .set("Content-Type", "application/x-www-form-urlencoded")
        .send("grant_type=authorization_code");

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_request");
      expect(res.body.error_description).toMatch(/code/);
    });

    it("proxies refresh_token request to Nestr", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        status: 200,
        json: async () => ({
          access_token: "new-token",
          refresh_token: "new-refresh",
          token_type: "bearer",
        }),
      });
      vi.stubGlobal("fetch", mockFetch);

      const res = await request(app)
        .post("/oauth/token")
        .set("Content-Type", "application/x-www-form-urlencoded")
        .send("grant_type=refresh_token&refresh_token=old-refresh&client_id=test");

      expect(res.status).toBe(200);
      expect(res.body.access_token).toBe("new-token");

      // Verify fetch was called with the right params
      expect(mockFetch).toHaveBeenCalled();
      const [url, opts] = mockFetch.mock.calls[0];
      expect(url).toMatch(/\/oauth\/token$/);
      expect(opts.method).toBe("POST");

      vi.unstubAllGlobals();
    });

    it("still proxies a refresh for a dynamic client whose registration has lapsed", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        status: 200,
        json: async () => ({ access_token: "new-token", token_type: "bearer" }),
      });
      vi.stubGlobal("fetch", mockFetch);

      const res = await request(app)
        .post("/oauth/token")
        .set("Content-Type", "application/x-www-form-urlencoded")
        .send("grant_type=refresh_token&refresh_token=old-refresh&client_id=mcp-lapsed");

      expect(res.status).toBe(200);
      expect(res.body.access_token).toBe("new-token");
      expect(mockFetch).toHaveBeenCalled();

      vi.unstubAllGlobals();
    });

    it("looks up a dynamic client on refresh, which keeps its registration alive", async () => {
      await mockStore.registerClient({
        client_id: "mcp-refreshing",
        redirect_uris: ["https://example.com/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        registered_at: Date.now(),
      });
      const getClient = vi.spyOn(mockStore, "getClient");
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
        status: 200,
        json: async () => ({ access_token: "new-token", token_type: "bearer" }),
      }));

      const res = await request(app)
        .post("/oauth/token")
        .set("Content-Type", "application/x-www-form-urlencoded")
        .send("grant_type=refresh_token&refresh_token=old-refresh&client_id=mcp-refreshing");

      expect(res.status).toBe(200);
      expect(getClient).toHaveBeenCalledWith("mcp-refreshing");

      getClient.mockRestore();
      vi.unstubAllGlobals();
    });

    it("tells the user how to recover when /oauth/authorize gets an unknown client_id", async () => {
      const res = await request(app)
        .get("/oauth/authorize")
        .query({
          client_id: "mcp-unknown",
          redirect_uri: "https://example.com/callback",
          response_type: "code",
          state: "s",
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_client");
      expect(res.body.error_description).toMatch(/Unknown client_id: mcp-unknown/);
      expect(res.body.error_description).toMatch(/add it again/);
    });
  });

  // ─── Per-install token rows (client_instance_id) ──────────────────
  // Every MCP client reaches Nestr through this server's one upstream OAuth
  // client, so Nestr tells installs apart only by client_instance_id. Without
  // it, two installs of the same client for one user (Claude Code on two
  // machines) share a token row, and the second login signs the first out.

  describe("client_instance_id forwarding", () => {
    // Nestr's sanitiser: anything else is silently treated as "not sent".
    const NESTR_INSTANCE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

    // Straight into the store: /oauth/register allows 10 calls an hour per IP,
    // and this file already spends most of them.
    let registered = 0;
    async function register(clientName = "claude-code"): Promise<string> {
      const clientId = `mcp-instance-test-${++registered}`;
      await mockStore.registerClient({
        client_id: clientId,
        client_name: clientName,
        redirect_uris: ["http://localhost:3000/callback"],
        grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        registered_at: Date.now(),
      });
      return clientId;
    }

    async function authorize(clientId: string, extra: Record<string, string> = {}): Promise<URL> {
      const res = await request(app)
        .get("/oauth/authorize")
        .query({
          client_id: clientId,
          redirect_uri: "http://localhost:3000/callback",
          response_type: "code",
          state: `state-${clientId}`,
          code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
          code_challenge_method: "S256",
          ...extra,
        });
      expect(res.status).toBe(302);
      return new URL(res.headers.location);
    }

    function stubUpstream() {
      const mockFetch = vi.fn().mockResolvedValue({
        status: 200,
        json: async () => ({ ok: true }),
      });
      vi.stubGlobal("fetch", mockFetch);
      return mockFetch;
    }

    function sentBody(mockFetch: ReturnType<typeof vi.fn>): URLSearchParams {
      expect(mockFetch).toHaveBeenCalledTimes(1);
      return mockFetch.mock.calls[0][1].body as URLSearchParams;
    }

    afterEach(() => {
      vi.unstubAllGlobals();
      delete process.env.NESTR_OAUTH_CLIENT_ID;
    });

    it("issues registration ids that Nestr accepts as an instance id", async () => {
      const res = await request(app)
        .post("/oauth/register")
        .set("Content-Type", "application/json")
        .send({ client_name: "claude-code", redirect_uris: ["http://localhost:3000/callback"] });

      expect(res.status).toBe(201);
      expect(res.body.client_id).toMatch(NESTR_INSTANCE_ID_PATTERN);
    });

    it("sends the registration's client_id upstream as client_instance_id at authorize", async () => {
      const clientId = await register();
      const upstream = await authorize(clientId);

      expect(upstream.pathname).toBe("/dialog/oauth");
      expect(upstream.searchParams.get("client_instance_id")).toBe(clientId);
      expect(upstream.searchParams.get("client_consumer")).toBe("claude-code");
    });

    it("gives two installs of the same client different instance ids", async () => {
      const first = await authorize(await register("claude-code"));
      const second = await authorize(await register("claude-code"));

      expect(first.searchParams.get("client_consumer")).toBe(second.searchParams.get("client_consumer"));
      expect(first.searchParams.get("client_instance_id")).not.toBe(second.searchParams.get("client_instance_id"));
    });

    it("ignores a client_instance_id the caller puts on the authorize URL", async () => {
      const clientId = await register();
      const upstream = await authorize(clientId, { client_instance_id: "someone-elses-install" });

      expect(upstream.searchParams.getAll("client_instance_id")).toEqual([clientId]);
    });

    it("sends client_instance_id with a device request from a dynamic registration", async () => {
      process.env.NESTR_OAUTH_CLIENT_ID = "nestr-mcp";
      const clientId = await register();
      const mockFetch = stubUpstream();

      const res = await request(app)
        .post("/oauth/device")
        .set("Content-Type", "application/x-www-form-urlencoded")
        .send(`client_id=${clientId}`);

      expect(res.status).toBe(200);
      const body = sentBody(mockFetch);
      expect(body.get("client_id")).toBe("nestr-mcp");
      expect(body.get("client_instance_id")).toBe(clientId);
      expect(body.get("client_consumer")).toBe("claude-code");
    });

    it("sends no client_instance_id with a device request on the server's own client_id", async () => {
      process.env.NESTR_OAUTH_CLIENT_ID = "nestr-mcp";
      const mockFetch = stubUpstream();

      const res = await request(app)
        .post("/oauth/device")
        .set("Content-Type", "application/x-www-form-urlencoded")
        .send("client_id=nestr-mcp");

      expect(res.status).toBe(200);
      expect(sentBody(mockFetch).has("client_instance_id")).toBe(false);
    });

    it("leaves the refresh request as it was: Nestr keeps the row's own instance id", async () => {
      const clientId = await register();
      const mockFetch = stubUpstream();

      const res = await request(app)
        .post("/oauth/token")
        .set("Content-Type", "application/x-www-form-urlencoded")
        .send(`grant_type=refresh_token&refresh_token=legacy-refresh&client_id=${clientId}`);

      expect(res.status).toBe(200);
      const body = sentBody(mockFetch);
      expect(body.get("refresh_token")).toBe("legacy-refresh");
      expect(body.has("client_instance_id")).toBe(false);
    });
  });

  // ─── DELETE /mcp ──────────────────────────────────────────────────

  describe("DELETE /mcp", () => {
    it("returns 404 without session ID", async () => {
      const res = await request(app).delete("/mcp");
      expect(res.status).toBe(404);
      expect(res.body.error.message).toMatch(/session not found/i);
    });

    it("returns 404 for unknown session ID", async () => {
      const res = await request(app)
        .delete("/mcp")
        .set("mcp-session-id", "nonexistent");
      expect(res.status).toBe(404);
    });
  });

  // ─── Flow B (Cowork-style) auth surfacing ──────────────────────────
  // Regression: a tool call with an expired bearer must come back as a
  // transport-level HTTP 401 + WWW-Authenticate so the MCP SDK auto-refreshes.
  // Returning a 200 with `isError: true` (the original Cowork bug) leaves the
  // SDK wedged on a dead token until the user reconnects manually.

  describe("POST /mcp — Flow B auth surfacing", () => {
    async function initFlowBSession(token: string): Promise<string> {
      // Init: server probes /users/me to identify the user. Return success so
      // the session gets created. Then we'll swap in a 401 for the tool call.
      const initFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ _id: "user-1", username: "alice", profile: { fullName: "Alice" } }),
        json: async () => ({ _id: "user-1", username: "alice", profile: { fullName: "Alice" } }),
      });
      vi.stubGlobal("fetch", initFetch);

      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", `Bearer ${token}`)
        .send({
          jsonrpc: "2.0",
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "cowork-test", version: "1.0" },
          },
          id: 1,
        });

      vi.unstubAllGlobals();
      expect(res.status).toBe(200);
      const sid = res.headers["mcp-session-id"];
      expect(sid).toBeDefined();
      return sid;
    }

    /** Parse an SSE-framed response body. Returns the first JSON-RPC payload found. */
    function parseSse(body: string): unknown {
      const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
      if (!dataLine) throw new Error(`No SSE data in body: ${body.slice(0, 200)}`);
      return JSON.parse(dataLine.slice("data: ".length));
    }

    it("returns HTTP 401 + WWW-Authenticate when Nestr rejects the bearer on a tool call", async () => {
      const token = "flow-b-stale-bearer";
      const sid = await initFlowBSession(token);

      // Tool-call time: pre-flight probe to /users/me 401s.
      const tool401 = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ message: "You must be logged in to do this." }),
        json: async () => ({ message: "You must be logged in to do this." }),
      });
      vi.stubGlobal("fetch", tool401);

      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", `Bearer ${token}`)
        .set("mcp-session-id", sid)
        .send({
          jsonrpc: "2.0",
          method: "tools/call",
          params: { name: "nestr_list_workspaces", arguments: {} },
          id: 2,
        });

      // Transport-level 401, NOT 200 with isError:true. Triggers MCP SDK re-auth.
      expect(res.status).toBe(401);
      expect(res.headers["www-authenticate"]).toMatch(/^Bearer resource_metadata="/);
      expect(res.headers["www-authenticate"]).toContain('error="invalid_token"');
      // 401 path returns plain JSON (not SSE) since we short-circuit before
      // transport.handleRequest.
      expect(res.body.error.data?.flow).toBe("B");

      vi.unstubAllGlobals();
    });

    it("returns a tool result (not transport 401) when Nestr returns 403 — scope, not auth", async () => {
      const token = "flow-b-scoped-bearer";
      const sid = await initFlowBSession(token);

      // Pre-flight probe says 200 (token is valid). The actual tool then 403s.
      const fetchSeq = vi.fn()
        // pre-flight /users/me
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ _id: "user-1", username: "alice" }),
          json: async () => ({ _id: "user-1", username: "alice" }),
        })
        // tool: GET /workspaces
        .mockResolvedValueOnce({
          ok: false,
          status: 403,
          text: async () => JSON.stringify({ message: "Access denied" }),
          json: async () => ({ message: "Access denied" }),
        });
      vi.stubGlobal("fetch", fetchSeq);

      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", `Bearer ${token}`)
        .set("mcp-session-id", sid)
        .send({
          jsonrpc: "2.0",
          method: "tools/call",
          params: { name: "nestr_list_workspaces", arguments: {} },
          id: 3,
        });

      // 403 is "valid token, no permission". It must NOT trigger transport-level
      // re-auth — that would kick the user out of a perfectly good session.
      expect(res.status).toBe(200);
      expect(res.headers["www-authenticate"]).toBeUndefined();
      // SSE-framed response — extract the JSON-RPC envelope from `data: ...`.
      const envelope = parseSse(res.text) as { result?: { content?: Array<{ text?: string }> } };
      const text = envelope.result?.content?.[0]?.text || "";
      expect(text).toContain("AUTH_SCOPE_INSUFFICIENT");
      expect(text).not.toContain("AUTH_TOKEN_REJECTED_BY_NESTR");

      vi.unstubAllGlobals();
    });

    it("nestr_diagnose works without an Authorization header", async () => {
      // No Authorization header — diagnose is the escape hatch when the bearer
      // is missing or rejected. It should still return a tool result describing
      // the (lack of) auth state.
      const token = "diagnose-bearer";
      const sid = await initFlowBSession(token);

      // No fetch stubs — diagnose doesn't talk to Nestr.
      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        // Authorization header still set on the connection (the session is
        // bound to it), but diagnose itself bypasses pre-flight.
        .set("Authorization", `Bearer ${token}`)
        .set("mcp-session-id", sid)
        .send({
          jsonrpc: "2.0",
          method: "tools/call",
          params: { name: "nestr_diagnose", arguments: {} },
          id: 4,
        });

      expect(res.status).toBe(200);
      const envelope = parseSse(res.text) as { result?: { content?: Array<{ text?: string }> } };
      const text = envelope.result?.content?.[0]?.text;
      expect(text).toBeDefined();
      const parsed = JSON.parse(text!);
      expect(parsed.flow).toBe("B");
      expect(parsed.tokenPresented).toBe(true);
      expect(parsed.serverVersion).toBeTruthy();
      expect(parsed.tokenFingerprint).toMatch(/^\d+:[a-f0-9]+/);
    });
  });

  // ─── Public (unauthenticated) MCP surface ─────────────────────────
  // POST /mcp/public is a credential-free guest surface. It must expose ONLY
  // the three help tools and must never reach authenticated Nestr data, even
  // when an Authorization / X-Nestr-API-Key header is supplied.

  describe("POST /mcp/public", () => {
    beforeEach(() => {
      for (const key of Object.keys(publicSessions)) delete publicSessions[key];
    });

    /** Parse a JSON-mode MCP response (transport returns SSE-framed text even in JSON mode for tool calls). */
    function parseBody(res: { text: string; body: any }): any {
      if (res.body && Object.keys(res.body).length > 0 && res.body.jsonrpc) return res.body;
      const dataLine = res.text.split("\n").find((l) => l.startsWith("data: "));
      if (!dataLine) throw new Error(`No JSON-RPC payload in: ${res.text.slice(0, 200)}`);
      return JSON.parse(dataLine.slice("data: ".length));
    }

    async function initPublicSession(extraHeaders: Record<string, string> = {}): Promise<string> {
      const reqB = request(app)
        .post("/mcp/public")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream");
      for (const [k, v] of Object.entries(extraHeaders)) reqB.set(k, v);
      const res = await reqB.send({
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "support-agent", version: "1.0" },
        },
        id: 1,
      });
      expect(res.status).toBe(200);
      const sid = res.headers["mcp-session-id"];
      expect(sid).toBeDefined();
      return sid;
    }

    it("creates a guest session with NO credentials at all", async () => {
      const sid = await initPublicSession();
      expect(publicSessions[sid]).toBeDefined();
      expect(publicSessions[sid].isPublic).toBe(true);
      // Must never leak into the authenticated session map.
      expect(sessions[sid]).toBeUndefined();
    });

    it("tools/list (no session) returns ONLY the three public help tools", async () => {
      const res = await request(app)
        .post("/mcp/public")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .send({ jsonrpc: "2.0", method: "tools/list", id: 1 });

      expect(res.status).toBe(200);
      const names = res.body.result.tools.map((t: { name: string }) => t.name).sort();
      expect(names).toEqual(["nestr_diagnose", "nestr_get_me", "nestr_help"]);
    });

    it("tools/list within a session also returns only the three public tools", async () => {
      const sid = await initPublicSession();
      const res = await request(app)
        .post("/mcp/public")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("mcp-session-id", sid)
        .send({ jsonrpc: "2.0", method: "tools/list", id: 2 });

      expect(res.status).toBe(200);
      const payload = parseBody(res);
      const names = payload.result.tools.map((t: { name: string }) => t.name).sort();
      expect(names).toEqual(["nestr_diagnose", "nestr_get_me", "nestr_help"]);
    });

    it("nestr_get_me returns the guest payload (no Nestr API call)", async () => {
      const sid = await initPublicSession();
      // Make any outbound fetch throw — proves the guest path never hits Nestr.
      const noNet = vi.fn(async () => { throw new Error("public get_me must not call Nestr"); });
      vi.stubGlobal("fetch", noNet);

      const res = await request(app)
        .post("/mcp/public")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("mcp-session-id", sid)
        .send({ jsonrpc: "2.0", method: "tools/call", params: { name: "nestr_get_me", arguments: {} }, id: 3 });

      expect(res.status).toBe(200);
      const payload = parseBody(res);
      const text = payload.result.content[0].text;
      const parsed = JSON.parse(text);
      expect(parsed).toEqual({
        authMode: "public",
        user: null,
        mode: "guest",
        hint: "Guest mode: product help only. Add AI credit / sign in for workspace tools.",
      });
      expect(noNet).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it("refuses a workspace tool (nestr_list_workspaces) and never reaches Nestr", async () => {
      const sid = await initPublicSession();
      const noNet = vi.fn(async () => { throw new Error("public surface must not call Nestr"); });
      vi.stubGlobal("fetch", noNet);

      const res = await request(app)
        .post("/mcp/public")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("mcp-session-id", sid)
        .send({ jsonrpc: "2.0", method: "tools/call", params: { name: "nestr_list_workspaces", arguments: {} }, id: 4 });

      expect(res.status).toBe(200); // tool-level refusal, not transport error
      const payload = parseBody(res);
      expect(payload.result.isError).toBe(true);
      const parsed = JSON.parse(payload.result.content[0].text);
      expect(parsed.code).toBe("AUTH_SCOPE_INSUFFICIENT");
      expect(noNet).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it("IGNORES an Authorization header — a supplied bearer must not unlock workspace tools or reach Nestr", async () => {
      // Even with a (would-be valid) bearer, the public surface must refuse
      // workspace tools and never contact Nestr.
      const noNet = vi.fn(async () => { throw new Error("public surface must never call Nestr, even with a bearer"); });
      vi.stubGlobal("fetch", noNet);

      const sid = await initPublicSession({ Authorization: "Bearer real-looking-token" });
      // Session is still a guest session, not an authed one.
      expect(publicSessions[sid].isPublic).toBe(true);
      expect(publicSessions[sid].authToken).not.toBe("real-looking-token");

      const res = await request(app)
        .post("/mcp/public")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer real-looking-token")
        .set("X-Nestr-API-Key", "real-looking-api-key")
        .set("mcp-session-id", sid)
        .send({ jsonrpc: "2.0", method: "tools/call", params: { name: "nestr_search", arguments: { workspaceId: "w", query: "x" } }, id: 5 });

      expect(res.status).toBe(200);
      const payload = parseBody(res);
      expect(payload.result.isError).toBe(true);
      const parsed = JSON.parse(payload.result.content[0].text);
      expect(parsed.code).toBe("AUTH_SCOPE_INSUFFICIENT");
      expect(noNet).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it("does not require auth (the authed /mcp would 401 here, public does not)", async () => {
      // Sanity: the same no-auth init that 401s on /mcp succeeds on /mcp/public.
      const authed = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .send({ jsonrpc: "2.0", method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } }, id: 1 });
      expect(authed.status).toBe(401);

      const guest = await request(app)
        .post("/mcp/public")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .send({ jsonrpc: "2.0", method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } }, id: 1 });
      expect(guest.status).toBe(200);
    });
  });

  // ─── Read-only (authenticated) MCP surface ─────────────────────────
  // POST /mcp/readonly is authenticated exactly like POST /mcp — the only
  // differences are the filtered tools/list and the isReadOnly gate on
  // handleToolCall. Sessions live in the normal `sessions` map (not an
  // isolated one) and are persisted for rehydration like any authed session.

  // A read-only key must get the read-only surface on plain /mcp too, without the
  // consumer pointing at a second URL. This drives a real session so the session
  // flag is asserted, not the helper that feeds it.
  describe("POST /mcp with a read-only key", () => {
    async function initSession(token: string, tokenSelf: unknown): Promise<string> {
      // One stub for the whole init: identity probes get a user, /tokens/self gets
      // the envelope the API actually sends.
      const user = { _id: "user-1", username: "alice", profile: { fullName: "Alice" } };
      vi.stubGlobal("fetch", vi.fn().mockImplementation((url: unknown) => {
        const payload = String(url).includes("/tokens/self") ? tokenSelf : user;
        return Promise.resolve({
          ok: true,
          status: 200,
          text: async () => JSON.stringify(payload),
          json: async () => payload,
        });
      }));

      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", `Bearer ${token}`)
        .send({
          jsonrpc: "2.0",
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "readonly-key-test", version: "1.0" },
          },
          id: 1,
        });

      vi.unstubAllGlobals();
      expect(res.status).toBe(200);
      return res.headers["mcp-session-id"];
    }

    it("tags the session isReadOnly when the key says so", async () => {
      const sid = await initSession("ro-key-a", {
        status: "success",
        data: { scope: ["nest:abc", "access:read"], readOnly: true, workspaceIds: ["abc"], userIds: [] },
      });
      expect(sessions[sid].isReadOnly).toBe(true);
    });

    it("leaves an ordinary key's session writable", async () => {
      const sid = await initSession("rw-key-a", {
        status: "success",
        data: { scope: ["nest:abc"], readOnly: false, workspaceIds: ["abc"], userIds: [] },
      });
      expect(sessions[sid].isReadOnly).toBeFalsy();
    });

    it("fails open when the lookup errors, rather than stripping a working key's tools", async () => {
      const user = { _id: "user-1", username: "alice", profile: { fullName: "Alice" } };
      vi.stubGlobal("fetch", vi.fn().mockImplementation((url: unknown) => {
        if (String(url).includes("/tokens/self")) return Promise.reject(new Error("boom"));
        return Promise.resolve({
          ok: true,
          status: 200,
          text: async () => JSON.stringify(user),
          json: async () => user,
        });
      }));

      const res = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer failing-lookup-key")
        .send({
          jsonrpc: "2.0",
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } },
          id: 1,
        });
      vi.unstubAllGlobals();

      expect(res.status).toBe(200);
      expect(sessions[res.headers["mcp-session-id"]].isReadOnly).toBeFalsy();
    });
  });

  describe("POST /mcp/readonly", () => {
    /** Parse a JSON-mode MCP response (transport returns SSE-framed text even in JSON mode for tool calls). */
    function parseBody(res: { text: string; body: any }): any {
      if (res.body && Object.keys(res.body).length > 0 && res.body.jsonrpc) return res.body;
      const dataLine = res.text.split("\n").find((l) => l.startsWith("data: "));
      if (!dataLine) throw new Error(`No JSON-RPC payload in: ${res.text.slice(0, 200)}`);
      return JSON.parse(dataLine.slice("data: ".length));
    }

    async function initReadonlySession(token: string): Promise<string> {
      // Init probes /users/me to identify the caller — return success so the
      // session gets created, mirroring how /mcp Flow B sessions initialize.
      const initFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ _id: "user-1", username: "alice", profile: { fullName: "Alice" } }),
        json: async () => ({ _id: "user-1", username: "alice", profile: { fullName: "Alice" } }),
      });
      vi.stubGlobal("fetch", initFetch);

      const res = await request(app)
        .post("/mcp/readonly")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", `Bearer ${token}`)
        .send({
          jsonrpc: "2.0",
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "readonly-test", version: "1.0" },
          },
          id: 1,
        });

      vi.unstubAllGlobals();
      expect(res.status).toBe(200);
      const sid = res.headers["mcp-session-id"];
      expect(sid).toBeDefined();
      return sid;
    }

    it("401s without a bearer, same as /mcp", async () => {
      const res = await request(app)
        .post("/mcp/readonly")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .send({ jsonrpc: "2.0", method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } }, id: 1 });
      expect(res.status).toBe(401);
    });

    it("tools/list (no session) returns exactly READONLY_TOOL_NAMES, even with a bearer", async () => {
      const res = await request(app)
        .post("/mcp/readonly")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer some-bearer")
        .send({ jsonrpc: "2.0", method: "tools/list", id: 1 });

      expect(res.status).toBe(200);
      expect(res.body.result.tools.length).toBe(READONLY_TOOL_NAMES.size);
      expect(res.body.result.tools.every((t: { annotations?: { readOnlyHint?: boolean } }) => t.annotations?.readOnlyHint === true)).toBe(true);
    });

    it("a real session lives in the authenticated `sessions` map, tagged isReadOnly", async () => {
      const sid = await initReadonlySession("readonly-token-a");
      expect(sessions[sid]).toBeDefined();
      expect(sessions[sid].isReadOnly).toBe(true);
      expect(sessions[sid].isPublic).toBeFalsy();
    });

    it("tools/list within a session also returns exactly READONLY_TOOL_NAMES", async () => {
      const sid = await initReadonlySession("readonly-token-b");
      const res = await request(app)
        .post("/mcp/readonly")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer readonly-token-b")
        .set("mcp-session-id", sid)
        .send({ jsonrpc: "2.0", method: "tools/list", id: 2 });

      expect(res.status).toBe(200);
      const payload = parseBody(res);
      expect(payload.result.tools.length).toBe(READONLY_TOOL_NAMES.size);
    });

    it("refuses a write tool (nestr_update_nest) with AUTH_SCOPE_INSUFFICIENT after a valid auth check", async () => {
      const sid = await initReadonlySession("readonly-token-c");

      // A tool call always re-probes preflight (not cached from init, which
      // isn't a tools/call), so the probe fetch fires once and succeeds. The
      // gate then refuses before any second, tool-level Nestr call.
      const probeOnly = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ _id: "user-1" }),
        json: async () => ({ _id: "user-1" }),
      });
      vi.stubGlobal("fetch", probeOnly);

      const res = await request(app)
        .post("/mcp/readonly")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer readonly-token-c")
        .set("mcp-session-id", sid)
        .send({ jsonrpc: "2.0", method: "tools/call", params: { name: "nestr_update_nest", arguments: { nestId: "x" } }, id: 2 });

      expect(res.status).toBe(200); // tool-level refusal, not a transport error
      const payload = parseBody(res);
      expect(payload.result.isError).toBe(true);
      const parsed = JSON.parse(payload.result.content[0].text);
      expect(parsed.code).toBe("AUTH_SCOPE_INSUFFICIENT");
      // Only the preflight probe fired — the gate refused before any
      // tool-level (write) call reached Nestr.
      expect(probeOnly).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    });

    it("does NOT refuse a read tool at the gate (reaches the real handler instead)", async () => {
      const sid = await initReadonlySession("readonly-token-d");

      const toolFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ _id: "nest-1", title: "A nest" }),
        json: async () => ({ _id: "nest-1", title: "A nest" }),
      });
      vi.stubGlobal("fetch", toolFetch);

      const res = await request(app)
        .post("/mcp/readonly")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer readonly-token-d")
        .set("mcp-session-id", sid)
        .send({ jsonrpc: "2.0", method: "tools/call", params: { name: "nestr_get_nest", arguments: { nestId: "nest-1" } }, id: 2 });

      expect(res.status).toBe(200);
      const payload = parseBody(res);
      const text = payload.result.content[0].text;
      expect(text).not.toContain("AUTH_SCOPE_INSUFFICIENT");
      vi.unstubAllGlobals();
    });

    it("refuses a full session (initialized on plain /mcp) presented to /mcp/readonly", async () => {
      // Session created on the FULL surface, not the read-only one.
      const initFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ _id: "user-1", username: "alice" }),
        json: async () => ({ _id: "user-1", username: "alice" }),
      });
      vi.stubGlobal("fetch", initFetch);

      const initRes = await request(app)
        .post("/mcp")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer full-session-token")
        .send({
          jsonrpc: "2.0",
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "full-client", version: "1.0" } },
          id: 1,
        });
      vi.unstubAllGlobals();
      expect(initRes.status).toBe(200);
      const sid = initRes.headers["mcp-session-id"];
      expect(sessions[sid].isReadOnly).toBeFalsy();

      // Same session id, same bearer, presented to /mcp/readonly. Must be
      // refused (404, re-initialize) rather than silently served the full
      // toolset — the route, not just the credential, decides the surface.
      const res = await request(app)
        .post("/mcp/readonly")
        .set("Content-Type", "application/json")
        .set("Accept", "application/json, text/event-stream")
        .set("Authorization", "Bearer full-session-token")
        .set("mcp-session-id", sid)
        .send({ jsonrpc: "2.0", method: "tools/list", id: 2 });

      expect(res.status).toBe(404);
      expect(res.body.error.message).toMatch(/re-initialize/i);

      // The session itself is untouched — still valid on /mcp.
      expect(sessions[sid]).toBeDefined();
    });
  });

  // ─── Stale-Session Sweep ──────────────────────────────────────────
  // The sweep is the ONLY reaper of idle sessions. It must be
  // non-destructive: in-memory eviction only, never transport.close(),
  // never store.removeMcpSession() — the persisted record is what lets a
  // returning client rehydrate.

  describe("sweepStaleSessions", () => {
    it("evicts an SSE-dead session idle past the timeout, without touching the store", () => {
      const removeSpy = vi.spyOn(mockStore, "removeMcpSession");
      const timer = setInterval(() => {}, 60_000);
      const session = {
        authToken: "token-a",
        mcpClient: "client-a",
        lastActivityAt: Date.now() - SSE_DEAD_IDLE_TIMEOUT_MS - 1_000,
        sseResponse: undefined,
        sseKeepaliveTimer: timer,
        transport: { close: vi.fn() },
      } as any;
      sessions["idle-dead"] = session;

      sweepStaleSessions(sessions, Date.now());

      expect(sessions["idle-dead"]).toBeUndefined();
      expect(session.sseKeepaliveTimer).toBeUndefined(); // timer cleared
      expect(session.transport.close).not.toHaveBeenCalled(); // non-destructive
      expect(removeSpy).not.toHaveBeenCalled(); // Redis record survives
      removeSpy.mockRestore();
      clearInterval(timer); // belt-and-braces if the sweep didn't clear it
    });

    it("keeps an SSE-dead session that is within the idle timeout", () => {
      sessions["idle-recent"] = {
        authToken: "token-a",
        mcpClient: "client-a",
        lastActivityAt: Date.now() - SSE_DEAD_IDLE_TIMEOUT_MS + 60_000, // 1 min inside
        sseResponse: undefined,
      } as any;

      sweepStaleSessions(sessions, Date.now());

      expect(sessions["idle-recent"]).toBeDefined();
    });

    it("never evicts a session with a live SSE stream, regardless of idle time", () => {
      sessions["live-sse"] = {
        authToken: "token-a",
        mcpClient: "client-a",
        lastActivityAt: Date.now() - 24 * 60 * 60 * 1000, // idle a full day
        sseResponse: { writableEnded: false },
      } as any;

      sweepStaleSessions(sessions, Date.now());

      expect(sessions["live-sse"]).toBeDefined();
    });
  });
});
