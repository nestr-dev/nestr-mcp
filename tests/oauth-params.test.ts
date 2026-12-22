import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";
import { createMockStore } from "./helpers/mock-store.js";

const mockStore = createMockStore();
vi.mock("../src/oauth/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/oauth/store.js")>();
  return {
    ...actual,
    getStore: () => mockStore,
    initStore: vi.fn().mockResolvedValue(mockStore),
  };
});
vi.mock("../src/analytics/ga4.js", () => ({}));
vi.mock("mcpcat", () => ({
  default: { wrap: (_server: unknown) => _server },
}));

// Read on every request, so set it before the first one.
vi.stubEnv("MCP_RESOURCE_URL", "https://mcp.example.com/mcp");
vi.stubEnv("NESTR_OAUTH_CLIENT_ID", "nestr-mcp");

const { app } = await import("../src/http.js");

const RESOURCE = "https://mcp.example.com/mcp";
const FOREIGN = "https://other.example/mcp";
const CLIENT_ID = "mcp-params-test";
const REDIRECT = "http://localhost:3000/callback";
// RFC 7636 appendix B
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

function authorize(extra: Record<string, string | string[]> = {}) {
  return request(app)
    .get("/oauth/authorize")
    .query({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      response_type: "code",
      state: "client-state",
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
      ...extra,
    });
}

function form(path: string, params: [string, string][]) {
  return request(app)
    .post(path)
    .set("Content-Type", "application/x-www-form-urlencoded")
    .send(new URLSearchParams(params).toString());
}

let upstream: ReturnType<typeof vi.fn>;

function upstreamBody(): URLSearchParams {
  expect(upstream).toHaveBeenCalledTimes(1);
  return upstream.mock.calls[0][1].body as URLSearchParams;
}

function expectClientError(res: request.Response, error: string) {
  expect(res.status).toBe(302);
  const location = new URL(res.headers.location);
  expect(location.origin + location.pathname).toBe(REDIRECT);
  expect(location.searchParams.get("error")).toBe(error);
  expect(location.searchParams.get("state")).toBe("client-state");
  expect(location.searchParams.has("code")).toBe(false);
}

function expectUpstreamRedirect(res: request.Response): URL {
  expect(res.status).toBe(302);
  const location = new URL(res.headers.location);
  expect(location.pathname).toBe("/dialog/oauth");
  return location;
}

beforeEach(async () => {
  await mockStore.registerClient({
    client_id: CLIENT_ID,
    client_name: "test",
    redirect_uris: [REDIRECT],
    grant_types: ["authorization_code", "refresh_token", DEVICE_GRANT],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    registered_at: Date.now(),
  });
  upstream = vi.fn().mockResolvedValue({
    status: 200,
    json: async () => ({ access_token: "issued", token_type: "bearer" }),
  });
  vi.stubGlobal("fetch", upstream);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GET /oauth/authorize — resource", () => {
  it("returns invalid_target to the client for a foreign resource", async () => {
    expectClientError(await authorize({ resource: FOREIGN }), "invalid_target");
  });

  it("rejects when any of several resources is foreign", async () => {
    expectClientError(await authorize({ resource: [RESOURCE, FOREIGN] }), "invalid_target");
  });

  it.each([
    "not-a-url",
    "https://mcp.example.com",
    "https://mcp.example.com/mcp/other",
    "https://mcp.example.com/MCP",
    "https://mcp.example.com/mcp?x=1",
    "https://mcp.example.com/mcp#x",
    "http://mcp.example.com/mcp",
    "https://mcp.example.com:8443/mcp",
    "https://mcp.example.com@other.example/mcp",
  ])("rejects %s", async (resource) => {
    expectClientError(await authorize({ resource }), "invalid_target");
  });

  it.each([
    RESOURCE,
    "https://mcp.example.com/mcp/",
    "https://MCP.Example.com/mcp",
    "https://mcp.example.com:443/mcp",
  ])("accepts %s", async (resource) => {
    expectUpstreamRedirect(await authorize({ resource }));
  });

  it("accepts a request without a resource", async () => {
    expectUpstreamRedirect(await authorize());
  });

  it("responds 400, without redirecting, when the redirect_uri is not registered", async () => {
    const res = await authorize({ resource: FOREIGN, redirect_uri: "https://other.example/cb" });
    expect(res.status).toBe(400);
    expect(res.headers.location).toBeUndefined();
  });

  it("responds 400 invalid_target when there is no client_id", async () => {
    const res = await request(app).get("/oauth/authorize").query({ resource: FOREIGN });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_target");
  });
});

describe("POST /oauth/token — resource", () => {
  const grants: [string, [string, string][]][] = [
    ["authorization_code", [["grant_type", "authorization_code"], ["code", "c"], ["client_id", CLIENT_ID]]],
    ["refresh_token", [["grant_type", "refresh_token"], ["refresh_token", "r"], ["client_id", CLIENT_ID]]],
    ["device_code", [["grant_type", DEVICE_GRANT], ["device_code", "d"], ["client_id", CLIENT_ID]]],
  ];

  it.each(grants)("%s: rejects a foreign resource before calling upstream", async (_name, params) => {
    const res = await form("/oauth/token", [...params, ["resource", FOREIGN]]);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_target");
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(grants)("%s: rejects when any of several resources is foreign", async (_name, params) => {
    const res = await form("/oauth/token", [...params, ["resource", RESOURCE], ["resource", FOREIGN]]);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_target");
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(grants)("%s: accepts our resource, and no resource", async (_name, params) => {
    expect((await form("/oauth/token", [...params, ["resource", RESOURCE]])).status).toBe(200);
    expect((await form("/oauth/token", params)).status).toBe(200);
  });

  // Runs the whole flow: authorize, upstream callback, then the exchange.
  async function codeFor(code: string, resource?: string) {
    const location = expectUpstreamRedirect(await authorize(resource ? { resource } : {}));
    const callback = await request(app)
      .get("/oauth/callback")
      .query({ code, state: location.searchParams.get("state")! });
    expect(callback.status).toBe(302);
  }

  function exchange(code: string, resource?: string) {
    return form("/oauth/token", [
      ["grant_type", "authorization_code"],
      ["code", code],
      ["client_id", CLIENT_ID],
      ["code_verifier", VERIFIER],
      ...(resource ? [["resource", resource] as [string, string]] : []),
    ]);
  }

  it("exchanges a code when both requests name our resource", async () => {
    await codeFor("code-both", RESOURCE);
    expect((await exchange("code-both", `${RESOURCE}/`)).status).toBe(200);
  });

  it("exchanges a code when only one of the requests names a resource", async () => {
    await codeFor("code-authorize-only", RESOURCE);
    expect((await exchange("code-authorize-only")).status).toBe(200);
    await codeFor("code-token-only");
    expect((await exchange("code-token-only", RESOURCE)).status).toBe(200);
  });

  it("rejects a token request whose resource differs from the authorized one", async () => {
    await codeFor("code-moved", RESOURCE);
    vi.stubEnv("MCP_RESOURCE_URL", "https://new.example.com/mcp");
    try {
      const res = await exchange("code-moved", "https://new.example.com/mcp");
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_target");
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      vi.stubEnv("MCP_RESOURCE_URL", RESOURCE);
    }
  });
});

describe("POST /oauth/device — resource", () => {
  it("rejects a foreign resource before calling upstream", async () => {
    const res = await form("/oauth/device", [["client_id", CLIENT_ID], ["resource", FOREIGN]]);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_target");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("accepts our resource", async () => {
    const res = await form("/oauth/device", [["client_id", CLIENT_ID], ["resource", RESOURCE]]);
    expect(res.status).toBe(200);
  });
});

describe("scope", () => {
  it("authorize: drops unknown scopes and keeps the known ones", async () => {
    const location = expectUpstreamRedirect(await authorize({ scope: "user offline_access admin" }));
    expect(location.searchParams.get("scope")).toBe("user");
  });

  it("authorize: asks for the default scopes when none are requested", async () => {
    const location = expectUpstreamRedirect(await authorize());
    expect(location.searchParams.get("scope")).toBe("user nest");
  });

  it("authorize: returns invalid_scope when no requested scope is known", async () => {
    expectClientError(await authorize({ scope: "admin" }), "invalid_scope");
  });

  it("authorize: returns invalid_scope for a repeated scope parameter", async () => {
    expectClientError(await authorize({ scope: ["user", "admin"] }), "invalid_scope");
  });

  it("device: drops unknown scopes and keeps the known ones", async () => {
    const res = await form("/oauth/device", [["client_id", CLIENT_ID], ["scope", "nest admin"]]);
    expect(res.status).toBe(200);
    expect(upstreamBody().get("scope")).toBe("nest");
  });

  it("device: returns invalid_scope when no requested scope is known", async () => {
    const res = await form("/oauth/device", [["client_id", CLIENT_ID], ["scope", "admin"]]);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_scope");
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    ["user offline_access", "user"],
    ["openid", "user nest"],
    [undefined, "user nest"],
  ])("register: %s is registered as %s", async (scope, registered) => {
    const res = await request(app)
      .post("/oauth/register")
      .send({ redirect_uris: [REDIRECT], scope });
    expect(res.status).toBe(201);
    expect(res.body.scope).toBe(registered);
  });
});
