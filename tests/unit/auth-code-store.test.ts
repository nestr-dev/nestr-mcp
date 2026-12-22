import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Redis } from "ioredis";
import type { OAuthStore } from "../../src/oauth/store.js";

const dir = mkdtempSync(join(tmpdir(), "nestr-mcp-codes-"));
vi.stubEnv("OAUTH_STORAGE_DIR", dir); // read when the file store is imported
const { createFileStore } = await import("../../src/oauth/file-store.js");
const { RedisStore } = await import("../../src/oauth/redis-store.js");

/** The ioredis commands the code methods use. */
function createFakeRedis() {
  const data = new Map<string, { value: string; expiresAt: number }>();
  const live = (key: string) => {
    const entry = data.get(key);
    return entry && entry.expiresAt > Date.now() ? entry.value : null;
  };
  return {
    data,
    async set(key: string, value: string, _ex: "EX", seconds: number, nx?: "NX") {
      if (nx && live(key) !== null) return null;
      data.set(key, { value, expiresAt: Date.now() + seconds * 1000 });
      return "OK";
    },
    async getdel(key: string) {
      const value = live(key);
      data.delete(key);
      return value;
    },
  };
}

const RECORD = {
  upstreamCode: "nestr-code",
  upstreamVerifier: "our-verifier",
  clientId: "mcp-1",
  redirectUri: "http://localhost:3000/callback",
  codeChallenge: "challenge",
  codeChallengeMethod: "S256",
  resource: ["https://mcp.example.com/mcp"],
};

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const fakeRedis = createFakeRedis();
const stores: [string, () => OAuthStore][] = [
  ["file store", () => createFileStore()],
  ["Redis store", () => new RedisStore(fakeRedis as unknown as Redis)],
];

describe.each(stores)("authorization codes — %s", (_name, create) => {
  let store: OAuthStore;
  beforeEach(() => {
    vi.useFakeTimers();
    fakeRedis.data.clear();
    store = create();
  });
  afterEach(() => vi.useRealTimers());

  it("returns a record once, to one of several concurrent requests", async () => {
    await store.storePkceForCode("ours", RECORD);
    const results = await Promise.all([store.consumePkceForCode("ours"), store.consumePkceForCode("ours")]);
    expect(results.filter(Boolean)).toEqual([expect.objectContaining(RECORD)]);
    expect(await store.consumePkceForCode("ours")).toBeUndefined();
  });

  it("forgets a record after five minutes", async () => {
    await store.storePkceForCode("old", RECORD);
    vi.advanceTimersByTime(5 * 60_000 + 1000);
    expect(await store.consumePkceForCode("old")).toBeUndefined();
  });

  it("lets an upstream code be claimed once, for longer than Nestr honours it", async () => {
    const claims = await Promise.all([store.claimUpstreamCode("c1"), store.claimUpstreamCode("c1")]);
    expect(claims.sort()).toEqual([false, true]);
    vi.advanceTimersByTime(6 * 60_000);
    expect(await store.claimUpstreamCode("c1")).toBe(false);
    expect(await store.claimUpstreamCode("c2")).toBe(true);
  });
});

it("doesn't put upstream codes in Redis keys", async () => {
  fakeRedis.data.clear();
  await new RedisStore(fakeRedis as unknown as Redis).claimUpstreamCode("nestr-code");
  expect([...fakeRedis.data.entries()].flat().map((v) => JSON.stringify(v)).join()).not.toContain("nestr-code");
});
