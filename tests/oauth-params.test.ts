import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash, createHmac } from "node:crypto";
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

// The OAuth rate limits are per address, and this file makes more calls than they allow.
let calls = 0;
const nextAddress = () => `10.0.${(++calls >> 8) & 255}.${calls & 255}`;

function authorize(extra: Record<string, string | string[] | undefined> = {}) {
  return request(app)
    .get("/oauth/authorize")
    .set("X-Forwarded-For", nextAddress())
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
    .set("X-Forwarded-For", nextAddress())
    .set("Content-Type", "application/x-www-form-urlencoded")
    .send(new URLSearchParams(params).toString());
}

// Stands in for Nestr: it redeems only codes it issued, once, and only with the
// verifier for the challenge on the authorization URL. As in Nestr, the method
// defaults to plain, and a verifier for a code without a challenge is refused.
let upstream: ReturnType<typeof vi.fn>;
let issuedCodes: Map<string, string | undefined>;
let codeCount = 0;

/** Approve an authorization at Nestr: a code for the challenge in its URL. */
function issueUpstreamCode(authorizeUrl?: URL): string {
  const code = `upstream-${++codeCount}`;
  const challenge = authorizeUrl?.searchParams.get("code_challenge") ?? undefined;
  const method = authorizeUrl?.searchParams.get("code_challenge_method") ?? "plain";
  issuedCodes.set(code, challenge && `${method}:${challenge}`);
  return code;
}

async function nestr(url: string | URL, init?: { body?: unknown }): Promise<Response> {
  if (!String(url).endsWith("/oauth/token")) return Response.json({});
  const body = init!.body as URLSearchParams;
  const code = body.get("code")!;
  if (body.get("grant_type") === "authorization_code") {
    const verifier = body.get("code_verifier");
    const presented = verifier ? `S256:${createHash("sha256").update(verifier).digest("base64url")}` : undefined;
    const valid = issuedCodes.has(code) && issuedCodes.get(code) === presented;
    issuedCodes.delete(code);
    if (!valid) return Response.json({ error: "invalid_grant" }, { status: 400 });
  }
  return Response.json({ access_token: `token-for-${code}`, token_type: "bearer", expires_in: 60 });
}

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
  issuedCodes = new Map();
  upstream = vi.fn(nestr);
  vi.stubGlobal("fetch", upstream);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function callback(code: string, state: string) {
  return request(app).get("/oauth/callback").set("X-Forwarded-For", nextAddress()).query({ code, state });
}

const stateOf = (authorizeUrl: URL) => authorizeUrl.searchParams.get("state")!;

/** Start an authorization and return the URL at Nestr that the user is sent to. */
async function start(extra: Record<string, string | string[] | undefined> = {}): Promise<URL> {
  return expectUpstreamRedirect(await authorize(extra));
}

/** The same for the landing page, which has no client_id. */
async function startBrowserFlow(): Promise<URL> {
  return expectUpstreamRedirect(
    await request(app).get("/oauth/authorize").set("X-Forwarded-For", nextAddress())
  );
}

/** Sign in through Nestr. Returns Nestr's code and the one the client receives. */
async function signIn(resource?: string) {
  const authorizeUrl = await start(resource ? { resource } : {});
  const upstreamCode = issueUpstreamCode(authorizeUrl);
  const res = await callback(upstreamCode, stateOf(authorizeUrl));
  expect(res.status).toBe(302);
  const location = new URL(res.headers.location);
  expect(location.origin + location.pathname).toBe(REDIRECT);
  return { upstreamCode, location, code: location.searchParams.get("code")! };
}

const codeFor = async (resource?: string) => (await signIn(resource)).code;

/** Redeem a code; an override of undefined leaves that parameter out. */
function exchange(code: string, overrides: Record<string, string | undefined> = {}) {
  const params = {
    grant_type: "authorization_code",
    code,
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    code_verifier: VERIFIER,
    ...overrides,
  };
  return form(
    "/oauth/token",
    Object.entries(params).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
}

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
    "https://mcp.example.com/mcp/readonly/other",
    "https://other.example/mcp/readonly",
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
    "https://mcp.example.com/mcp/readonly",
    "https://mcp.example.com/mcp/readonly/",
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

  // Codes need an authorize request first: covered by the full-flow tests below
  it.each(grants.slice(1))("%s: accepts our resource, and no resource", async (_name, params) => {
    expect((await form("/oauth/token", [...params, ["resource", RESOURCE]])).status).toBe(200);
    expect((await form("/oauth/token", params)).status).toBe(200);
  });

  it("exchanges a code when both requests name our resource", async () => {
    const code = await codeFor(RESOURCE);
    expect((await exchange(code, { resource: `${RESOURCE}/` })).status).toBe(200);
  });

  it("exchanges a code when only one of the requests names a resource", async () => {
    expect((await exchange(await codeFor(RESOURCE))).status).toBe(200);
    expect((await exchange(await codeFor(), { resource: RESOURCE })).status).toBe(200);
  });

  it("rejects a token request whose resource differs from the authorized one", async () => {
    const code = await codeFor(RESOURCE);
    vi.stubEnv("MCP_RESOURCE_URL", "https://new.example.com/mcp");
    try {
      const res = await exchange(code, { resource: "https://new.example.com/mcp" });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_target");
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      vi.stubEnv("MCP_RESOURCE_URL", RESOURCE);
    }
  });
});

describe("POST /oauth/token — resource, read-only URL", () => {
  const READONLY = `${RESOURCE}/readonly`;

  it("exchanges a code when both requests name the read-only URL", async () => {
    const code = await codeFor(READONLY);
    expect((await exchange(code, { resource: READONLY })).status).toBe(200);
  });

  it("rejects a token request that switches between our two URLs", async () => {
    const code = await codeFor(READONLY);
    const res = await exchange(code, { resource: RESOURCE });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_target");
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("POST /oauth/token — redeeming a code", () => {
  async function expectRefused(res: request.Response) {
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_grant");
    expect(upstream).not.toHaveBeenCalled();
  }

  it("redeems a code for the client that requested it", async () => {
    const { code, upstreamCode } = await signIn();
    const res = await exchange(code);
    expect(res.status).toBe(200);
    expect(res.body.access_token).toBe(`token-for-${upstreamCode}`);
    expect(upstreamBody().get("code")).toBe(upstreamCode);
  });

  it("refuses a wrong verifier, and every retry after it", async () => {
    const code = await codeFor();
    await expectRefused(await exchange(code, { code_verifier: "wrong" }));
    await expectRefused(await exchange(code, { code_verifier: "wrong" }));
    await expectRefused(await exchange(code));
  });

  it("refuses a retry after a missing verifier", async () => {
    const code = await codeFor();
    expect((await exchange(code, { code_verifier: undefined })).status).toBe(400);
    await expectRefused(await exchange(code, { code_verifier: undefined }));
  });

  it("refuses to redeem a code twice", async () => {
    const code = await codeFor();
    expect((await exchange(code)).status).toBe(200);
    upstream.mockClear();
    await expectRefused(await exchange(code));
  });

  it.each([
    ["a dynamic client", CLIENT_ID],
    ["the server's own client_id", "nestr-mcp"],
    ["no client_id", undefined],
  ])("refuses a code without a PKCE record: %s", async (_name, client_id) => {
    await expectRefused(await exchange("code-unknown", { client_id }));
  });

  it("refuses another client_id", async () => {
    await mockStore.registerClient({
      client_id: "mcp-another",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      registered_at: Date.now(),
    });
    const code = await codeFor();
    await expectRefused(await exchange(code, { client_id: "mcp-another" }));
  });

  it("refuses a missing client_id", async () => {
    const code = await codeFor();
    await expectRefused(await exchange(code, { client_id: undefined }));
  });

  it("refuses another redirect_uri", async () => {
    const code = await codeFor();
    await expectRefused(await exchange(code, { redirect_uri: "http://localhost:3001/callback" }));
  });

  // OAuth 2.1 dropped redirect_uri from the token request
  it("accepts a request without redirect_uri", async () => {
    const code = await codeFor();
    expect((await exchange(code, { redirect_uri: undefined })).status).toBe(200);
  });

  describe("client credentials in the Authorization header", () => {
    beforeEach(async () => {
      const client = await mockStore.getClient(CLIENT_ID);
      await mockStore.registerClient({
        ...client!,
        client_secret: "s3cret",
        token_endpoint_auth_method: "client_secret_basic",
      });
    });

    it("redeems a code with the right secret", async () => {
      const code = await codeFor();
      const res = await exchange(code, { client_id: undefined }).auth(CLIENT_ID, "s3cret");
      expect(res.status).toBe(200);
    });

    it("refuses a wrong secret", async () => {
      const code = await codeFor();
      const res = await exchange(code, { client_id: undefined }).auth(CLIENT_ID, "nope");
      expect(res.status).toBe(401);
      expect(res.body.error).toBe("invalid_client");
      expect(res.headers["www-authenticate"]).toMatch(/^Basic /);
      expect(upstream).not.toHaveBeenCalled();
    });

    it("sends no Basic challenge when the client didn't use the header", async () => {
      const res = await exchange(await codeFor());
      expect(res.status).toBe(401);
      expect(res.headers["www-authenticate"]).toBeUndefined();
    });

    it("keeps the registration alive on refresh", async () => {
      const getClient = vi.spyOn(mockStore, "getClient");
      const res = await form("/oauth/token", [["grant_type", "refresh_token"], ["refresh_token", "r"]])
        .auth(CLIENT_ID, "s3cret");
      expect(res.status).toBe(200);
      expect(getClient).toHaveBeenCalledWith(CLIENT_ID);
      getClient.mockRestore();
    });
  });
});

describe("a code taken from someone else's sign-in", () => {
  const OTHER_CLIENT = "mcp-other-client";
  const OTHER_REDIRECT = "https://other.example/cb";
  const OTHER_VERIFIER = "x".repeat(64);
  const OTHER_CHALLENGE = createHash("sha256").update(OTHER_VERIFIER).digest("base64url");

  beforeEach(async () => {
    await mockStore.registerClient({
      client_id: OTHER_CLIENT,
      redirect_uris: [OTHER_REDIRECT],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      registered_at: Date.now(),
    });
  });

  const otherRequest = { client_id: OTHER_CLIENT, redirect_uri: OTHER_REDIRECT, code_challenge: OTHER_CHALLENGE };
  const otherExchange = (code: string) =>
    exchange(code, { client_id: OTHER_CLIENT, redirect_uri: OTHER_REDIRECT, code_verifier: OTHER_VERIFIER });

  /** Bring `stolen` to the callback under another client's request, and redeem what comes out. */
  async function replayAsOtherClient(stolen: string): Promise<string> {
    const res = await callback(stolen, stateOf(await start(otherRequest)));
    const code = res.status === 302 ? new URL(res.headers.location).searchParams.get("code")! : stolen;
    const redeemed = await otherExchange(code);
    expect(redeemed.status).toBe(400);
    expect((await otherExchange(stolen)).status).toBe(400);
    return JSON.stringify([res.headers.location, res.text, redeemed.body]);
  }

  // Which code leaked: the one the client got, or Nestr's own from the callback URL
  describe.each(["code", "upstreamCode"] as const)("%s", (which) => {
    it("can't be replayed through the callback for another client", async () => {
      const stolen = (await signIn())[which];
      expect(await replayAsOtherClient(stolen)).not.toContain("token-for-");
    });

    it("can't be replayed through the callback of the browser flow", async () => {
      const stolen = (await signIn())[which];
      const res = await callback(stolen, stateOf(await startBrowserFlow()));
      expect(res.headers.location ?? "").not.toContain("token");
      expect(res.text).not.toContain("token-for-");
    });

    it("can't be replayed after a failed attempt used up the record", async () => {
      const taken = await signIn();
      expect((await exchange(taken.code, { code_verifier: "wrong" })).status).toBe(400);
      expect(await replayAsOtherClient(taken[which])).not.toContain("token-for-");
    });
  });

  // Intercepted before it reached our callback, so nothing here has seen it yet
  describe("intercepted on its way to the callback", () => {
    it("gives another client no token", async () => {
      expect(await replayAsOtherClient(issueUpstreamCode(await start()))).not.toContain("token-for-");
    });

    it("gives the browser flow no token", async () => {
      const res = await callback(issueUpstreamCode(await start()), stateOf(await startBrowserFlow()));
      expect(res.headers.location ?? "").not.toContain("token");
      expect(res.text).not.toContain("token-for-");
    });

    it("gives another client no token when it was meant for the browser flow", async () => {
      expect(await replayAsOtherClient(issueUpstreamCode(await startBrowserFlow()))).not.toContain("token-for-");
    });
  });

  it("isn't delivered to another client that reuses the same state", async () => {
    const victim = await start({ state: "same-state" });
    await start({ ...otherRequest, state: "same-state" });
    const res = await callback(issueUpstreamCode(victim), stateOf(victim));
    const location = new URL(res.headers.location);
    expect(location.origin + location.pathname).toBe(REDIRECT);
    expect(location.searchParams.get("state")).toBe("same-state");
  });

  it("can't be replayed when its own sign-in had expired", async () => {
    const code = issueUpstreamCode();
    expect((await callback(code, "expired-state")).status).toBe(400);
    const res = await callback(code, stateOf(await startBrowserFlow()));
    expect(res.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("isn't accepted with a state chosen by a client", async () => {
    await start({ state: "client-state" });
    expect((await callback(issueUpstreamCode(), "client-state")).status).toBe(400);
  });
});

describe("GET /oauth/callback", () => {
  it("gives the client a code of ours, its own state, and never Nestr's code", async () => {
    const log = vi.spyOn(console, "log");
    const warn = vi.spyOn(console, "warn");
    const { code, upstreamCode, location } = await signIn();
    await exchange(code, { code_verifier: "wrong" });
    expect(code).toMatch(/^[A-Za-z0-9_-]{22,}$/);
    expect(location.href).not.toContain(upstreamCode);
    expect(location.searchParams.get("state")).toBe("client-state");
    expect(JSON.stringify([log.mock.calls, warn.mock.calls])).not.toContain(upstreamCode);
    log.mockRestore();
    warn.mockRestore();
  });

  it("sends no state to a client that sent none", async () => {
    const res = await callback(issueUpstreamCode(), stateOf(await start({ state: undefined })));
    expect(new URL(res.headers.location).searchParams.has("state")).toBe(false);
  });

  it("completes the browser flow with its own code", async () => {
    const authorizeUrl = await startBrowserFlow();
    const code = issueUpstreamCode(authorizeUrl);
    const res = await callback(code, stateOf(authorizeUrl));
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/#token=token-for-${code}`);
  });

  it.each([
    ["a client", () => start()],
    ["the browser flow", startBrowserFlow],
  ])("sends Nestr a fresh S256 challenge for %s, and never the client's", async (_name, begin) => {
    const [first, second] = [await begin(), await begin()].map((url) => url.searchParams);
    expect(first.get("code_challenge_method")).toBe("S256");
    expect(first.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.get("code_challenge")).not.toBe(CHALLENGE);
    expect(first.get("code_challenge")).not.toBe(second.get("code_challenge"));
  });

  // A record written by the previous version: no verifier of ours, and the
  // client's own state as its key.
  it("completes a client sign-in that started before the deploy", async () => {
    await mockStore.storePendingAuth({
      state: "client-state",
      redirectUri: REDIRECT,
      clientId: CLIENT_ID,
      codeChallenge: CHALLENGE,
      codeChallengeMethod: "S256",
      createdAt: Date.now(),
    });
    const res = await callback(issueUpstreamCode(), "client-state");
    const location = new URL(res.headers.location);
    expect(location.searchParams.get("state")).toBe("client-state");
    expect((await exchange(location.searchParams.get("code")!)).status).toBe(200);
    expect(upstreamBody().has("code_verifier")).toBe(false);
  });

  it("completes a browser sign-in that started before the deploy", async () => {
    await mockStore.storePendingAuth({
      state: "old-browser-state",
      redirectUri: "http://127.0.0.1/oauth/callback",
      clientId: "nestr-mcp",
      createdAt: Date.now(),
    });
    const res = await callback(issueUpstreamCode(), "old-browser-state");
    expect(res.headers.location).toMatch(/^\/#token=token-for-/);
  });

  it.each(["error[toString]=x", "error=e&error_description[toString]=x", "error=a&error=b"])(
    "answers 400 to %s",
    async (query) => {
      const res = await request(app).get(`/oauth/callback?${query}`).set("X-Forwarded-For", nextAddress());
      expect(res.status).toBe(400);
    }
  );

  it("answers 400 to a repeated code or state", async () => {
    expect((await request(app).get("/oauth/callback?code=a&code=b&state=s")).status).toBe(400);
    expect((await request(app).get("/oauth/callback?code=a&state=s&state=t")).status).toBe(400);
  });
});

describe("malformed parameters", () => {
  it.each(["client_id", "redirect_uri", "state", "code_challenge", "scope", "client_consumer"])(
    "authorize: answers 400 invalid_request to a repeated %s",
    async (name) => {
      const res = await authorize({ [name]: ["a", "b"] });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_request");
    }
  );

  it.each(["grant_type", "code", "client_id", "client_secret", "code_verifier", "redirect_uri"])(
    "token: answers 400 invalid_request to %s[]",
    async (name) => {
      const params: [string, string][] = [["grant_type", "authorization_code"], ["code", "c"], ["client_id", CLIENT_ID]];
      const res = await form("/oauth/token", [...params.filter(([key]) => key !== name), [`${name}[]`, "x"]]);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_request");
      expect(upstream).not.toHaveBeenCalled();
    }
  );

  it("token: answers 400 invalid_request to refresh_token[] and device_code[]", async () => {
    for (const [grant, name] of [["refresh_token", "refresh_token"], [DEVICE_GRANT, "device_code"]]) {
      const res = await form("/oauth/token", [["grant_type", grant], [`${name}[]`, "x"]]);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_request");
    }
  });

  it.each(["/oauth/token", "/oauth/device"])("%s: answers 400 to a request without a body", async (path) => {
    const res = await request(app).post(path).set("X-Forwarded-For", nextAddress());
    expect(res.status).toBe(400);
  });

  it("device: answers 400 invalid_request to client_id[]", async () => {
    const res = await form("/oauth/device", [["client_id[]", CLIENT_ID]]);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_request");
  });

  it.each(["resource[]", "resource[0]", "resource[a]", "resource[][x]"])(
    "a foreign %s is refused at authorize and token alike",
    async (name) => {
      expectClientError(await authorize({ [name]: FOREIGN }), "invalid_target");
      const res = await form("/oauth/token", [["grant_type", "refresh_token"], ["refresh_token", "r"], [name, FOREIGN]]);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_target");
    }
  );

  it("writes an unknown client_id to the log as one short line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await exchange("code-unknown", { client_id: `x\nFORGED${"y".repeat(5000)}` });
    const lines = warn.mock.calls.map((call) => call.join(" "));
    warn.mockRestore();
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain("\n");
      expect(line.length).toBeLessThan(300);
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

  it("authorize: uses the registered scope when no requested scope is known", async () => {
    const client = await mockStore.getClient(CLIENT_ID);
    await mockStore.registerClient({ ...client!, scope: "user" });
    const location = expectUpstreamRedirect(await authorize({ scope: "openid" }));
    expect(location.searchParams.get("scope")).toBe("user");
  });

  it("authorize: uses the default when neither the requested nor the registered scope is known", async () => {
    const client = await mockStore.getClient(CLIENT_ID);
    await mockStore.registerClient({ ...client!, scope: "claudeai" });
    const location = expectUpstreamRedirect(await authorize({ scope: "claudeai" }));
    expect(location.searchParams.get("scope")).toBe("user nest");
  });

  it("device: drops unknown scopes and keeps the known ones", async () => {
    const res = await form("/oauth/device", [["client_id", CLIENT_ID], ["scope", "nest admin"]]);
    expect(res.status).toBe(200);
    expect(upstreamBody().get("scope")).toBe("nest");
  });

  it("device: uses the registered scope when no requested scope is known", async () => {
    const client = await mockStore.getClient(CLIENT_ID);
    await mockStore.registerClient({ ...client!, scope: "nest" });
    const res = await form("/oauth/device", [["client_id", CLIENT_ID], ["scope", "openid"]]);
    expect(res.status).toBe(200);
    expect(upstreamBody().get("scope")).toBe("nest");
  });

  it("device: uses the default for the server's own client_id", async () => {
    const res = await form("/oauth/device", [["client_id", "nestr-mcp"], ["scope", "openid"]]);
    expect(res.status).toBe(200);
    expect(upstreamBody().get("scope")).toBe("user nest");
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

describe("GET /oauth/authorize — signed details for Nestr's consent page", () => {
  const SECRET = "nestr-client-secret";

  beforeEach(() => void vi.stubEnv("NESTR_OAUTH_CLIENT_SECRET", SECRET));
  afterEach(() => void vi.stubEnv("NESTR_OAUTH_CLIENT_SECRET", undefined));

  const consentOf = (url: URL) =>
    Object.fromEntries([...url.searchParams].filter(([name]) => name.startsWith("consent_")));

  /** What Nestr computes from the URL it receives. */
  function expectedSignature({ searchParams: p }: URL): string {
    const key = createHmac("sha256", SECRET).update("nestr-consent-v1").digest();
    const names = ["client_id", "state", "consent_client_name", "consent_redirect_host"];
    return createHmac("sha256", key)
      .update(`v1\n${names.map((name) => p.get(name)).join("\n")}`)
      .digest("base64url");
  }

  it("sends the registered name and the host the client returns to", async () => {
    const url = await start();
    expect(consentOf(url)).toEqual({
      consent_v: "1",
      consent_client_name: "test",
      consent_redirect_host: "localhost:3000",
      consent_sig: expectedSignature(url),
    });
    expect(url.searchParams.get("client_id")).toBe("nestr-mcp");
    expect(url.searchParams.get("state")).not.toBe("client-state");
  });

  it("ignores details the caller puts on the request", async () => {
    const url = await start({
      client_consumer: "claude",
      consent_client_name: "Claude",
      consent_redirect_host: "claude.ai",
      consent_sig: "forged",
    });
    expect(consentOf(url)).toEqual({
      consent_v: "1",
      consent_client_name: "test",
      consent_redirect_host: "localhost:3000",
      consent_sig: expectedSignature(url),
    });
  });

  it("names this server for the landing page, which has no MCP client", async () => {
    const url = await startBrowserFlow();
    expect(consentOf(url)).toEqual({
      consent_v: "1",
      consent_client_name: "Nestr MCP",
      consent_redirect_host: new URL(url.searchParams.get("redirect_uri")!).host,
      consent_sig: expectedSignature(url),
    });
  });

  it("never puts the client secret in the URL", async () => {
    expect((await start()).href).not.toContain(SECRET);
    expect((await startBrowserFlow()).href).not.toContain(SECRET);
  });

  it("sends nothing without a client secret", async () => {
    vi.stubEnv("NESTR_OAUTH_CLIENT_SECRET", undefined);
    expect(consentOf(await start())).toEqual({});
    expect(consentOf(await startBrowserFlow())).toEqual({});
  });
});
