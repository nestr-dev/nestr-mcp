import { describe, it, expect, vi, afterEach } from "vitest";
import { handleToolCall, schemas, toolDefinitions, READONLY_TOOL_NAMES } from "../../src/tools/index.js";
import { NestrClient } from "../../src/api/client.js";
import { HELP_TOPICS } from "../../src/help/topics.js";

// Each tool calls one capacity route. Who may see or change what is decided there,
// so the routes are mocked and these tests pin what is sent and what comes back.

type Reply = { status?: number; body?: unknown };

function stubApi(...replies: Reply[]) {
  const calls: { method: string; url: URL; body?: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: { method?: string; body?: string } = {}) => {
    calls.push({
      method: init.method || "GET",
      url: new URL(url),
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    const { status = 200, body = { status: "success" } } = replies[calls.length - 1] ?? {};
    return { ok: status < 400, status, headers: new Headers(), text: async () => JSON.stringify(body), json: async () => body };
  }));
  return calls;
}

const call = async (name: string, args: Record<string, unknown>) => {
  const client = new NestrClient({ apiKey: "t", baseUrl: "https://api.test.io/api" });
  const res = await handleToolCall(client, name, args);
  return { isError: res.isError === true, ...JSON.parse((res.content[0] as { text: string }).text) };
};
const tool = (name: string) => toolDefinitions.find((t) => t.name === name)!;
const refusal = (status: number, message: string, code?: string): Reply =>
  ({ status, body: { status: "error", message, ...(code ? { code } : {}) } });

const reads = ["nestr_get_capacity", "nestr_get_my_capacity", "nestr_get_availability", "nestr_list_allocations"];
const writes = ["nestr_set_availability", "nestr_save_allocation", "nestr_remove_allocation"];

const current = {
  availability: [{ from: "2026-01-05", percentage: 80, weeklyHours: 36 }],
  timeAway: [{ from: "2026-02-02", to: "2026-02-06" }],
  fullTimeHours: 40,
};
const currentReply = { body: { status: "success", data: current } };
const path = "/api/workspaces/ws1/users/me/availability";

describe("capacity tools", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("are annotated as reads, writes and destructive writes", () => {
    reads.forEach((name) => expect(READONLY_TOOL_NAMES.has(name), name).toBe(true));
    writes.forEach((name) => expect(READONLY_TOOL_NAMES.has(name), name).toBe(false));
    const destructive = writes.filter((name) => tool(name).annotations.destructiveHint);
    expect(destructive).toEqual(["nestr_set_availability", "nestr_remove_allocation"]);
  });

  it.each(["nestr_get_capacity", "nestr_get_my_capacity", "nestr_set_availability", "nestr_save_allocation"])("%s advertises that it takes nothing else", (name) => {
    expect(tool(name).inputSchema).toHaveProperty("additionalProperties", false);
  });

  it("says what the numbers mean", () => {
    const report = tool("nestr_get_capacity").description;
    ["estimate", "not hours worked", "assumed", "the same for everyone",
      "as other work", "never zero"].forEach((word) => expect(report).toContain(word));
    expect(tool("nestr_set_availability").description).toMatch(/leave out is lost/i);
    expect(tool("nestr_set_availability").description).toContain("nestr_get_availability");
  });

  // Descriptions state facts only, so how to change availability safely is in the help.
  it("explains in the help how to change availability without losing entries", () => {
    ["read it first with `nestr_get_availability`", "the `version` you read", "read again and redo it"]
      .forEach((words) => expect(HELP_TOPICS.insights).toContain(words));
  });

  it("says how effort is added up, and that an empty one is no recent activity", () => {
    ["nestr_get_capacity", "nestr_get_my_capacity"].map((name) => tool(name).description).forEach((report) => {
      expect(report).toContain("all that someone did in a week, weekend included, divides the hours they have that week");
      expect(report).toContain("not at all after two");
      expect(report).toContain("An empty effort means no recent activity: it is not an error");
      expect(report).not.toMatch(/everyone's day/);
    });
    const { step } = tool("nestr_get_capacity").inputSchema.properties as Record<string, { description: string }>;
    expect(step.description).toContain("the days need not add up to their week");
    expect(schemas.getCapacity.shape.step.description).toBe(step.description);
    ["divides the hours they have that week", "days need not add up to their week", "had no recent activity in Nestr",
      "unrecorded: true"].forEach((words) => expect(HELP_TOPICS.insights).toContain(words));
  });

  it("explains the percentages of a kind only where one can be asked for", () => {
    const [all, mine] = ["nestr_get_capacity", "nestr_get_my_capacity"].map((name) => tool(name).description);
    expect(all).toContain("In percent, roles and circles have their share of all work, by people, their AI assistants and agents together");
    expect(all).toContain("With by, each percentage is that kind's part of the work in its own row instead");
    expect(mine).toContain("In percent, each role has its share of your own time");
    expect(mine).not.toMatch(/\bby, each|share of all work/);
  });

  it("speaks of the totals and the people of others only where there are any", () => {
    const [all, mine] = ["nestr_get_capacity", "nestr_get_my_capacity"].map((name) => tool(name).description);
    expect(all).not.toContain("people and totals you may see");
    expect(mine).not.toMatch(/same for everyone|people are listed/);
    expect(mine).toContain("as other work");
  });

  it("says who gets the warnings with hours, and that an empty version is refused", () => {
    expect(tool("nestr_list_allocations").description).toContain("only for people whose capacity you may see");
    const { version } = tool("nestr_set_availability").inputSchema.properties as Record<string, object>;
    expect(version).toHaveProperty("minLength", 1);
  });

  it.each([
    ["nestr_get_my_capacity", { by: "agent" }, "by"],
    ["nestr_set_availability", { workspaceId: "ws1", userId: "me", timeAway: [], version: "" }, "version"],
  ])("%s refuses %j before any request", async (name, args, field) => {
    const calls = stubApi();
    const res = await call(name, args);
    expect(res).toMatchObject({ isError: true, code: "VALIDATION" });
    expect(JSON.stringify(res)).toContain(field);
    expect(calls).toHaveLength(0);
  });

  it("set_availability advertises that its entries take nothing else either", () => {
    const { availability, timeAway } = tool("nestr_set_availability").inputSchema.properties as Record<string, { items: object }>;
    [availability, timeAway].forEach(({ items }) => expect(items).toHaveProperty("additionalProperties", false));
  });

  // server.ts tells clients every tool takes a workspace key unless its description says this.
  it("marks exactly the tools that refuse a workspace key", () => {
    const names = [...reads, ...writes];
    const marked = names.filter((name) => tool(name).description.includes("Auth: OAuth only"));
    expect(marked).toEqual(names.filter((name) => name !== "nestr_get_capacity"));
    expect(tool("nestr_get_capacity").description).toMatch(/workspace API key is refused unless its permission profile/);
  });

  it("says who may read availability and how a change of someone else is kept", () => {
    expect(tool("nestr_get_availability").description).toContain("workspace admins who may see that person's capacity");
    expect(tool("nestr_set_availability").description).toMatch(/version.*refused when someone else changed/);
  });

  it.each(["nestr_save_allocation", "nestr_remove_allocation"])("%s refuses an empty allocationId", async (name) => {
    const calls = stubApi();
    const result = await call(name, { nestId: "n1", allocationId: "", userId: "u1", amount: 4, unit: "hours" });
    expect(result.code).toBe("VALIDATION");
    expect(calls).toHaveLength(0);
  });

  it("get_capacity passes every filter and keeps meta", async () => {
    const reply = { status: "success", meta: { from: "2026-03-01" }, data: { rows: [] } };
    const calls = stubApi({ body: reply });
    const result = await call("nestr_get_capacity", {
      workspaceId: "ws1", from: "2026-03-01", to: "2026-03-31", groupBy: "role",
      nestId: "c1", userId: "me", unit: "hours", step: "month", limit: 500,
    });
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url.pathname).toBe("/api/workspaces/ws1/insights/capacity");
    expect(calls[0].url.search).toBe("?from=2026-03-01&to=2026-03-31&groupBy=role&nestId=c1&userId=me&unit=hours&step=month&limit=500");
    expect(result.meta).toEqual(reply.meta);
  });

  it.each([
    [{ limit: 0 }], [{ limit: 501 }], [{ limit: 1.5 }], [{ from: "March" }], [{ to: "2026-02-30" }],
    [{ groupBy: "team" }], [{ unit: "days" }], [{ step: "year" }],
  ])("get_capacity refuses %o without a call", async (args) => {
    const calls = stubApi();
    const result = await call("nestr_get_capacity", { workspaceId: "ws1", ...args });
    expect(result.code).toBe("VALIDATION");
    expect(calls).toHaveLength(0);
  });

  it("get_capacity can ask for the work of one kind, and refuses another word", async () => {
    const calls = stubApi();
    await call("nestr_get_capacity", { workspaceId: "ws1", groupBy: "circle", unit: "percent", by: "agent" });
    expect(calls[0].url.searchParams.get("by")).toBe("agent");
    expect((await call("nestr_get_capacity", { workspaceId: "ws1", by: "robot" })).isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("get_my_capacity asks for the caller, with or without a workspace", async () => {
    const calls = stubApi();
    await call("nestr_get_my_capacity", {});
    await call("nestr_get_my_capacity", { workspaceId: "ws1", from: "2026-03-01", unit: "fte" });
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET"]);
    expect(calls[0].url.pathname + calls[0].url.search).toBe("/api/users/me/capacity");
    expect(calls[1].url.search).toBe("?workspaceId=ws1&from=2026-03-01&unit=fte");
  });

  it("set_availability sends both lists without reading first", async () => {
    const calls = stubApi();
    await call("nestr_set_availability", { workspaceId: "ws1", userId: "me", availability: [], timeAway: "[]" });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("PATCH");
    expect(calls[0].url.pathname).toBe(path);
    expect(calls[0].body).toEqual({ availability: [], timeAway: [] });
  });

  it.each([
    ["availability", [{ from: "2026-04-06", percentage: 50 }], "timeAway"],
    ["timeAway", [{ from: "2026-05-04", to: "2026-05-08" }], "availability"],
  ] as const)("set_availability with only %s sends the other back as read", async (given, list, other) => {
    const calls = stubApi(currentReply);
    await call("nestr_set_availability", { workspaceId: "ws1", userId: "me", [given]: list });
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([`GET ${path}`, `PATCH ${path}`]);
    expect(calls[1].body).toEqual({ [given]: list, [other]: current[other] });
  });

  it("set_availability passes on the version it was given, else the one it read itself", async () => {
    const calls = stubApi(...[1, 2, 3, 4].map(() => ({ body: { data: { ...current, version: "now" } } })));
    await call("nestr_set_availability", { workspaceId: "ws1", userId: "me", timeAway: [], version: "seen" });
    await call("nestr_set_availability", { workspaceId: "ws1", userId: "me", timeAway: [] });
    const sent = calls.filter(({ method }) => method === "PATCH").map(({ body }) => (body as { version?: string }).version);
    expect(sent).toEqual(["seen", "now"]);
  });

  it("set_availability sends the version along with both lists, without reading", async () => {
    const calls = stubApi();
    await call("nestr_set_availability", { workspaceId: "ws1", userId: "me", availability: [], timeAway: [], version: "seen" });
    expect(calls.map(({ method }) => method)).toEqual(["PATCH"]);
    expect(calls[0].body).toEqual({ availability: [], timeAway: [], version: "seen" });
  });

  it("set_availability keeps an empty list that it was not given", async () => {
    const calls = stubApi({ body: { data: { availability: [], timeAway: [] } } });
    await call("nestr_set_availability", { workspaceId: "ws1", userId: "me", timeAway: current.timeAway });
    expect(calls[1].body).toEqual({ availability: [], timeAway: current.timeAway });
  });

  it.each([
    ["nestr_get_capacity", { workspaceId: "ws1", circleId: "c1" }, "circleId"],
    ["nestr_save_allocation", { nestId: "n1", allocationID: "a1", amount: 8 }, "allocationID"],
    ["nestr_set_availability", { workspaceId: "ws1", userId: "me", timeAway: [], versionId: "seen" }, "versionId"],
  ])("%s refuses an argument it does not know instead of leaving it out", async (name, args, unknown) => {
    const calls = stubApi();
    const result = await call(name, args);
    expect(result.code).toBe("VALIDATION");
    expect(result.message).toContain(unknown);
    expect(calls).toHaveLength(0);
  });

  it("set_availability with neither list is an input error without a request", async () => {
    const calls = stubApi();
    const result = await call("nestr_set_availability", { workspaceId: "ws1", userId: "me" });
    expect(result.code).toBe("VALIDATION");
    expect(result.message).toContain("availability");
    expect(calls).toHaveLength(0);
  });

  it("get_availability reads one person's lists", async () => {
    const calls = stubApi(currentReply);
    const result = await call("nestr_get_availability", { workspaceId: "ws1", userId: "u1" });
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`))
      .toEqual(["GET /api/workspaces/ws1/users/u1/availability"]);
    expect(result.data).toEqual(current);
  });

  it("set_availability writes nothing when it gets availability and the read has no time away", async () => {
    const calls = stubApi({ body: { status: "success", data: { availability: [] } } });
    const result = await call("nestr_set_availability", { workspaceId: "ws1", userId: "u1", availability: [] });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["the read fails", refusal(403, "You cannot see the availability of this person")],
    ["the read answers without the lists", { body: { status: "success" } }],
    ["the read answers with only the other list", { body: { status: "success", data: { timeAway: [] } } }],
  ])("set_availability writes nothing when %s", async (_why, reply) => {
    const calls = stubApi(reply);
    const result = await call("nestr_set_availability", { workspaceId: "ws1", userId: "u1", timeAway: [] });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("set_availability refuses a misspelled key in an entry", async () => {
    const calls = stubApi();
    const result = await call("nestr_set_availability", {
      workspaceId: "ws1", userId: "me", availability: [{ from: "2026-04-06", percentage: 50, weeklyhours: 30 }],
    });
    expect(result.code).toBe("VALIDATION");
    expect(calls).toHaveLength(0);
  });

  it("set_availability does not retry a 409 and keeps its words", async () => {
    const message = "Someone else is changing this too. Read it again and retry.";
    const calls = stubApi(currentReply, refusal(409, message));
    const result = await call("nestr_set_availability", { workspaceId: "ws1", userId: "me", timeAway: [] });
    expect(result.message).toBe(message);
    expect(result.retryable).toBe(false);
    expect(result.hint).toContain("Nothing was saved");
    expect(calls).toHaveLength(2);
  });

  it("list_allocations reads the work's allocations", async () => {
    const data = { allocations: [], total: 0, warnings: [], mayEdit: true };
    const calls = stubApi({ body: { status: "success", data } });
    const result = await call("nestr_list_allocations", { nestId: "n1" });
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url.pathname).toBe("/api/nests/n1/allocations");
    expect(result.data).toEqual(data);
  });

  it("save_allocation creates without an allocation id", async () => {
    const calls = stubApi();
    await call("nestr_save_allocation", {
      nestId: "n1", userId: "u1", amount: 40, unit: "hours", from: "2026-03-02", to: "2026-03-13",
    });
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url.pathname).toBe("/api/nests/n1/allocations");
    expect(calls[0].body).toEqual({ userId: "u1", amount: 40, unit: "hours", from: "2026-03-02", to: "2026-03-13" });
  });

  it("save_allocation changes only the given fields with an allocation id", async () => {
    const calls = stubApi();
    await call("nestr_save_allocation", { nestId: "n1", allocationId: "a1", amount: 50 });
    expect(calls[0].method).toBe("PATCH");
    expect(calls[0].url.pathname).toBe("/api/nests/n1/allocations/a1");
    expect(calls[0].body).toEqual({ amount: 50 });
  });

  it.each([[{ unit: "fte" }], [{ from: "03/02/2026" }]])("save_allocation refuses %o", async (args) => {
    const calls = stubApi();
    expect((await call("nestr_save_allocation", { nestId: "n1", ...args })).code).toBe("VALIDATION");
    expect(calls).toHaveLength(0);
  });

  it("remove_allocation deletes that one", async () => {
    const calls = stubApi();
    const result = await call("nestr_remove_allocation", { nestId: "n1", allocationId: "a1" });
    expect(calls[0].method).toBe("DELETE");
    expect(calls[0].url.pathname).toBe("/api/nests/n1/allocations/a1");
    expect(result.isError).toBe(false);
  });

  // The words "planning" and "profile" must not read as a plan problem.
  it.each([
    "Capacity planning is off for this workspace. A workspace admin can switch it on in the settings of the Capacity Insights app.",
    "This workspace API key cannot see this. Its permission profile has to open the capacity insight.",
  ])("keeps a 403 from reading as a missing plan: %s", async (message) => {
    stubApi(refusal(403, message));
    const result = await call("nestr_list_allocations", { nestId: "n1" });
    expect(result.message).toBe(message);
    expect(result.code).toBe("AUTH_SCOPE_INSUFFICIENT");
    expect(result.hint).toBeUndefined();
  });

  it.each([
    [402, "Capacity Insights is part of the Pro plan.", "PLAN_REQUIRED"],
    [403, "The Capacity Insights app is not enabled for this workspace.", "APP_DISABLED"],
    [404, "There is no such work", "NOT_FOUND"],
    [422, "unit has to be hours or percent.", "VALIDATION"],
  ])("passes a %i on as the server says it", async (status, message, code) => {
    stubApi(refusal(status, message));
    const result = await call("nestr_list_allocations", { nestId: "n1" });
    expect(result).toMatchObject({ isError: true, message, code });
  });

  it.each([
    ["nestr_get_capacity", { workspaceId: "ws1" }],
    ["nestr_get_my_capacity", { workspaceId: "ws1" }],
    ["nestr_get_availability", { workspaceId: "ws1", userId: "u1" }],
    ["nestr_list_allocations", { nestId: "n1" }],
    ["nestr_remove_allocation", { nestId: "n1", allocationId: "a1" }],
  ])("%s says that a workspace does not have it yet, without sending anyone to the settings or a sign-in", async (tool, args) => {
    const message = "This is not available for this workspace.";
    stubApi(refusal(403, message, "feature-off"));
    const result = await call(tool, args);
    expect(result).toMatchObject({ isError: true, message, code: "APP_DISABLED", retryable: false });
    expect(result.hint).toContain("not available for this workspace yet");
  });

  it.each([
    ["nestr_get_capacity", { workspaceId: "ws1" }],
    ["nestr_get_my_capacity", { workspaceId: "ws1" }],
    ["nestr_get_availability", { workspaceId: "ws1", userId: "u1" }],
    ["nestr_list_allocations", { nestId: "n1" }],
  ])("%s points to the other insights tools when a workspace does not have it", async (tool, args) => {
    stubApi(refusal(403, "This is not available for this workspace.", "feature-off"));
    const { hint } = await call(tool, args);
    expect(hint).toContain("other insights tools");
    expect(hint).not.toContain("Nothing was saved");
  });

  it.each([
    ["nestr_set_availability", { workspaceId: "ws1", userId: "u1", availability: [], timeAway: [], version: "v1" }],
    ["nestr_save_allocation", { nestId: "n1", userId: "u1", amount: 4, unit: "hours", from: "2027-01-04", to: "2027-01-08" }],
    ["nestr_remove_allocation", { nestId: "n1", allocationId: "a1" }],
  ])("%s says that nothing was saved when a workspace does not have it", async (tool, args) => {
    stubApi(refusal(403, "This is not available for this workspace.", "feature-off"));
    const result = await call(tool, args);
    expect(result.code).toBe("APP_DISABLED");
    expect(result.hint).toContain("Nothing was saved");
    expect(result.hint).not.toContain("other insights tools");
  });
});
