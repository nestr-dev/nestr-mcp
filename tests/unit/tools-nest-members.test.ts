import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleToolCall, toolDefinitions, READONLY_TOOL_NAMES } from "../../src/tools/index.js";
import { NestrClient } from "../../src/api/client.js";

// "How many people are in this circle?" had no tool. The answer was pieced
// together from the circle's roles, which counts a person once per role and
// misses the lead and rep links of its sub-circles. The API now answers it by
// the nest's own label, and this tool is the way to ask.

describe("nestr_get_nest_members", () => {
  let lastUrl: string;
  let client: NestrClient;
  let nextLink: string | undefined;

  beforeEach(() => {
    lastUrl = "";
    nextLink = undefined;
    const body = {
      status: "success",
      meta: { source: "circle", total: 2, limit: 200, count: 2, has_more: false, includeSubCircles: false },
      data: [
        { _id: "u1", username: "a@example.test", profile: { fullName: "First Member" } },
        { _id: "u2", username: "b@example.test", profile: { fullName: "Second Member" } },
      ],
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      lastUrl = url;
      return { ok: true, status: 200, text: async () => JSON.stringify(nextLink ? { ...body, links: { next: nextLink } } : body) };
    }));
    client = new NestrClient({ apiKey: "t", baseUrl: "https://api.test.io/api" });
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  const call = async (args: Record<string, unknown>) => {
    const res = await handleToolCall(client, "nestr_get_nest_members", args);
    return JSON.parse((res.content[0] as { text: string }).text);
  };

  it("asks the generic members route, with nothing added by default", async () => {
    await call({ nestId: "circle-1" });
    expect(lastUrl).toBe("https://api.test.io/api/nests/circle-1/members");
  });

  it("passes the sub-circle switch, the suspended switch and the cursor through", async () => {
    await call({ nestId: "circle-1", includeSubCircles: true, includeSuspended: true, limit: 50, after: "u1" });
    const url = new URL(lastUrl);
    expect(url.pathname).toBe("/api/nests/circle-1/members");
    expect(url.searchParams.get("includeSubCircles")).toBe("true");
    expect(url.searchParams.get("includeSuspended")).toBe("true");
    expect(url.searchParams.get("limit")).toBe("50");
    expect(url.searchParams.get("after")).toBe("u1");
  });

  it("returns the head count and which answer it is, with names", async () => {
    const result = await call({ nestId: "circle-1" });
    expect(result.meta.total).toBe(2);
    expect(result.meta.source).toBe("circle");
    expect(result.data.map((user: { profile: { fullName: string } }) => user.profile.fullName))
      .toEqual(["First Member", "Second Member"]);
  });

  // The route pages with `after`. The tool hands the value back ready to use,
  // as the activity tool does for `before`, so nobody has to take a URL apart.
  it("hands back the cursor for the next page, and null on the last one", async () => {
    expect((await call({ nestId: "circle-1" })).next_cursor).toBeNull();
    nextLink = "https://api.test.io/api/nests/circle-1/members?limit=2&after=u2";
    const page = await call({ nestId: "circle-1", limit: 2 });
    expect(page.next_cursor).toBe("u2");
    expect(page.meta.total).toBe(2);
    expect(page.data).toHaveLength(2);
  });

  it("refuses a call without a nest", async () => {
    const result = await call({});
    expect(result.error).toBe(true);
    expect(lastUrl).toBe("");
  });

  it("is advertised, and as read-only", () => {
    expect(toolDefinitions.some((tool) => tool.name === "nestr_get_nest_members")).toBe(true);
    expect(READONLY_TOOL_NAMES.has("nestr_get_nest_members")).toBe(true);
  });
});
