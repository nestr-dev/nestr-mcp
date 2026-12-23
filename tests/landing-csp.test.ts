import { createHash } from "node:crypto";
import vm from "node:vm";
import { describe, it, expect, vi } from "vitest";
import request from "supertest";
import { createMockStore } from "./helpers/mock-store.js";

// http.ts reads GTM_ID when it is imported
vi.hoisted(() => {
  process.env.GTM_ID = "GTM-TEST123";
});

const mockStore = createMockStore();
vi.mock("../src/oauth/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/oauth/store.js")>();
  return { ...actual, getStore: () => mockStore, initStore: vi.fn().mockResolvedValue(mockStore) };
});
vi.mock("../src/analytics/ga4.js", () => ({}));
vi.mock("mcpcat", () => ({ default: { wrap: (server: unknown) => server } }));

const { app, COOKIE_CONSENT_SCRIPT } = await import("../src/http.js");

async function cspDirectives(): Promise<Record<string, string[]>> {
  const res = await request(app).get("/");
  return Object.fromEntries(
    res.headers["content-security-policy"].split(";").map((directive: string) => {
      const [name, ...sources] = directive.trim().split(/\s+/);
      return [name, sources];
    }),
  );
}

describe("landing page CSP", () => {
  // Exact lists: a new host here is a decision, not a side effect. Ad and pixel
  // hosts and public CDNs (unpkg.com) must stay out.
  it("allows scripts only from this server and Tag Manager", async () => {
    const csp = await cspDirectives();
    expect(csp["script-src"]).toEqual(["'self'", "'unsafe-inline'", "https://www.googletagmanager.com"]);
    expect(csp["script-src-elem"]).toBeUndefined();
  });

  it("allows requests only to this server and Google Analytics", async () => {
    const csp = await cspDirectives();
    expect(csp["connect-src"]).toEqual([
      "'self'",
      "https://www.google-analytics.com",
      "https://region1.google-analytics.com",
    ]);
    expect(csp["img-src"]).toEqual(["'self'", "https://www.googletagmanager.com", "data:"]);
    expect(csp["frame-src"]).toEqual(["https://www.googletagmanager.com"]);
  });
});

describe("logo for MCP clients", () => {
  it("can be shown on other sites, unlike the other files", async () => {
    const logo = await request(app).get("/logo.png");
    expect(logo.status).toBe(200);
    expect(logo.headers["content-type"]).toBe("image/png");
    expect(logo.headers["cross-origin-resource-policy"]).toBe("cross-origin");

    const other = await request(app).get("/favicon.png");
    expect(other.headers["cross-origin-resource-policy"]).toBe("same-origin");
  });
});

describe("cookie banner script", () => {
  it("is served by this server and matches its integrity hash", async () => {
    const res = await request(app).get(COOKIE_CONSENT_SCRIPT.src).buffer(true).parse((r, done) => {
      const chunks: Buffer[] = [];
      r.on("data", (chunk: Buffer) => chunks.push(chunk));
      r.on("end", () => done(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(`sha384-${createHash("sha384").update(res.body).digest("base64")}`).toBe(COOKIE_CONSENT_SCRIPT.integrity);
  });

  it("finds its texts next to it", async () => {
    const res = await request(app).get(COOKIE_CONSENT_SCRIPT.src.replace(/[^/]+$/, "translations/en.json"));
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("consent_modal_title");
  });
});

describe("consent before Tag Manager loads", () => {
  /** Runs the served Tag Manager snippet against a minimal page. */
  async function runSnippet(cookie: string) {
    const { text } = await request(app).get("/");
    const code = /<script>(\(function\(w,d,s,l,i,k\)[\s\S]*?)<\/script>/.exec(text)?.[1];
    expect(code).toBeDefined();
    const inserted: { src?: string; integrity?: string }[] = [];
    const add = (el: { src?: string }) => void inserted.push(el);
    const window: Record<string, unknown> = {};
    const document = {
      cookie,
      createElement: () => ({}),
      getElementsByTagName: () => [{ parentNode: { insertBefore: add } }],
      getElementById: () => null,
      head: { appendChild: add },
    };
    vm.runInNewContext(code!, { window, document });
    const calls = (window.dataLayer as ArrayLike<unknown>[]).map((entry) =>
      "length" in entry ? Array.from(entry) : entry,
    );
    return { window, inserted, calls };
  }

  const denied = {
    ad_storage: "denied",
    ad_user_data: "denied",
    ad_personalization: "denied",
    analytics_storage: "denied",
    personalization_storage: "denied",
  };

  it("denies everything when the visitor made no choice yet", async () => {
    const { calls } = await runSnippet("other=1");
    expect(calls).toEqual([
      ["consent", "default", denied],
      // The container's own default replaces ours; only an update outranks it
      ["consent", "update", denied],
      expect.objectContaining({ event: "gtm.js" }),
    ]);
  });

  it("leaves a saved choice to the consent tag", async () => {
    const { calls } = await runSnippet("other=1; cc-settings=%7B%7D");
    expect(calls).toEqual([["consent", "default", denied], expect.objectContaining({ event: "gtm.js" })]);
  });

  it("loads the banner once the consent tag has set its config", async () => {
    const { window, inserted } = await runSnippet("");
    expect(inserted.map((el) => el.src)).toEqual(["https://www.googletagmanager.com/gtm.js?id=GTM-TEST123"]);
    const config = { plugin_options: {} };
    window.cc_wrapper_config = config;
    expect(window.cc_wrapper_config).toBe(config);
    expect(inserted).toHaveLength(2);
    expect(inserted[1]).toMatchObject(COOKIE_CONSENT_SCRIPT);
  });

  it("offers a way to change the choice", async () => {
    const { text } = await request(app).get("/");
    expect(text).toContain('data-cc="c-settings"');
  });
});
