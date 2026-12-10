import { describe, it, expect, vi, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import { createMockStore } from "../helpers/mock-store.js";

// Mock store and analytics before importing the http module
const mockStore = createMockStore();
vi.mock("../../src/oauth/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/oauth/store.js")>();
  return {
    ...actual,
    getStore: () => mockStore,
    initStore: vi.fn().mockResolvedValue(mockStore),
  };
});
vi.mock("../../src/analytics/ga4.js", () => ({}));
vi.mock("mcpcat", () => ({
  default: { wrap: (_server: unknown) => _server },
}));

const XFF = "1.1.1.1, 2.2.2.2, 3.3.3.3";

/** Import a fresh copy of the app, configured from TRUST_PROXY_HOPS = hops. */
async function loadApp(hops: string | undefined) {
  vi.resetModules();
  vi.stubEnv("TRUST_PROXY_HOPS", hops);
  return (await import("../../src/http.js")).app;
}

/** req.ip for a request carrying XFF, under the app's own trust proxy setting. */
async function reqIpUnder(app: express.Express, xff: string): Promise<string> {
  const probe = express();
  probe.set("trust proxy", app.get("trust proxy"));
  probe.get("/ip", (req, res) => {
    res.json({ ip: req.ip });
  });
  const res = await request(probe).get("/ip").set("X-Forwarded-For", xff);
  return res.body.ip;
}

/** RateLimit-Remaining from the real app's OAuth limiter. */
async function remainingFor(app: express.Express, xff: string): Promise<number> {
  const res = await request(app).get("/oauth/authorize").set("X-Forwarded-For", xff);
  const header = res.headers["ratelimit-remaining"] ?? /remaining=(\d+)/.exec(res.headers["ratelimit"] ?? "")?.[1];
  expect(header, "rate limiter should report remaining requests").toBeDefined();
  return Number(header);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("TRUST_PROXY_HOPS", () => {
  describe("unset (default 1)", () => {
    it("configures one hop", async () => {
      const app = await loadApp(undefined);
      expect(app.get("trust proxy")).toBe(1);
    });

    it("takes req.ip from the last X-Forwarded-For hop", async () => {
      const app = await loadApp(undefined);
      expect(await reqIpUnder(app, XFF)).toBe("3.3.3.3");
    });

    it("keys the rate limiter on the last hop", async () => {
      const app = await loadApp(undefined);
      const first = await remainingFor(app, XFF);
      // Same last hop, different everything else: same bucket.
      expect(await remainingFor(app, "9.9.9.9, 8.8.8.8, 3.3.3.3")).toBe(first - 1);
      // Same second-to-last hop, different last hop: a new bucket.
      expect(await remainingFor(app, "1.1.1.1, 2.2.2.2, 4.4.4.4")).toBe(first);
    });
  });

  describe("= 2", () => {
    it("configures two hops", async () => {
      const app = await loadApp("2");
      expect(app.get("trust proxy")).toBe(2);
    });

    it("takes req.ip from the second-to-last X-Forwarded-For hop", async () => {
      const app = await loadApp("2");
      expect(await reqIpUnder(app, XFF)).toBe("2.2.2.2");
    });

    it("keys the rate limiter on the second-to-last hop", async () => {
      const app = await loadApp("2");
      const first = await remainingFor(app, XFF);
      // Same second-to-last hop, different last and leftmost hops: same bucket.
      expect(await remainingFor(app, "9.9.9.9, 2.2.2.2, 4.4.4.4")).toBe(first - 1);
      // Different second-to-last hop: a new bucket.
      expect(await remainingFor(app, "1.1.1.1, 5.5.5.5, 3.3.3.3")).toBe(first);
    });

    it("uses the leftmost address when X-Forwarded-For has fewer hops", async () => {
      const app = await loadApp("2");
      expect(await reqIpUnder(app, "7.7.7.7")).toBe("7.7.7.7");
    });
  });

  it("falls back to 1 for an invalid value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = await loadApp("true");
    expect(app.get("trust proxy")).toBe(1);
    expect(await reqIpUnder(app, XFF)).toBe("3.3.3.3");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("TRUST_PROXY_HOPS"));
  });
});

describe("parseTrustProxyHops", () => {
  async function parse() {
    vi.resetModules();
    return (await import("../../src/http.js")).parseTrustProxyHops;
  }

  it.each([
    [undefined, 1],
    ["", 1],
    ["  ", 1],
    ["0", 0],
    ["1", 1],
    ["2", 2],
    [" 3 ", 3],
  ])("accepts %j as %i without a warning", async (raw, expected) => {
    const parseTrustProxyHops = await parse();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(parseTrustProxyHops(raw)).toBe(expected);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["true", "false", "-1", "1.5", "1e3", "0x2", "2abc", "loopback", "10.0.0.0/8", "99999999999999999999"])(
    "rejects %j, warns and falls back to 1",
    async (raw) => {
      const parseTrustProxyHops = await parse();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(parseTrustProxyHops(raw)).toBe(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("TRUST_PROXY_HOPS"));
    },
  );
});
