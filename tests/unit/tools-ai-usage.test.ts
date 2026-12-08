import { describe, it, expect, vi, afterEach } from "vitest";
import { handleToolCall, toolDefinitions, READONLY_TOOL_NAMES } from "../../src/tools/index.js";
import { NestrClient } from "../../src/api/client.js";

// An agent asks how much its role used this month. The route is mocked: who may
// read what is decided there, this tool only asks and passes the answer on.

const usage = { status: "success", data: { month: "2026-03", roles: [{ roleId: "r1", aiTokens: 12 }] } };

function stubApi(workspaces: string[], refusal?: { code: string; message: string }, refusalStatus = 403) {
  const urls: URL[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    urls.push(new URL(url));
    const isUsage = url.includes("/ai-usage");
    const status = isUsage && refusal ? refusalStatus : 200;
    let body: unknown = { status: "success", data: workspaces.map((_id) => ({ _id })) };
    if (isUsage) body = refusal ? { status: "error", ...refusal } : usage;
    return { ok: status === 200, status, headers: new Headers(), text: async () => JSON.stringify(body), json: async () => body };
  }));
  return urls;
}

const client = () => new NestrClient({ apiKey: "t", baseUrl: "https://api.test.io/api" });

const call = async (args: Record<string, unknown>) => {
  const res = await handleToolCall(client(), "nestr_get_ai_usage", args);
  return JSON.parse((res.content[0] as { text: string }).text);
};

describe("nestr_get_ai_usage", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("with no argument asks for the caller's own roles in its one workspace, this month", async () => {
    const urls = stubApi(["ws1"]);
    const result = await call({});
    const asked = urls[urls.length - 1];
    expect(asked.pathname).toBe("/api/workspaces/ws1/ai-usage");
    expect(asked.search).toBe("?mine=true");
    expect(result.data.roles[0].aiTokens).toBe(12);
  });

  it("passes month and roleId through, without the own-roles filter", async () => {
    const urls = stubApi([]);
    await call({ workspaceId: "ws2", month: "2026-02", roleId: "r9" });
    expect(urls).toHaveLength(1);
    expect(urls[0].pathname).toBe("/api/workspaces/ws2/ai-usage");
    expect(urls[0].search).toBe("?month=2026-02&roleId=r9");
  });

  it("passes circleId through, without the own-roles filter", async () => {
    const urls = stubApi([]);
    await call({ workspaceId: "ws2", circleId: "c1" });
    expect(urls[0].search).toBe("?circleId=c1");
  });

  it("asks which workspace when the caller has several", async () => {
    stubApi(["ws1", "ws2"]);
    const result = await call({});
    expect(result.code).toBe("VALIDATION");
    expect(result.message).toContain("workspaceId");
  });

  it.each([
    ["no_role", "You fill no role in this workspace."],
    // A role title must not turn a refusal into a plan or app error.
    ["forbidden", "You may only read AI usage for your role \"Product\"."],
  ])("keeps the %s refusal and its words", async (code, message) => {
    stubApi(["ws1"], { code, message });
    const result = await call({});
    expect(result.code).toBe("AUTH_SCOPE_INSUFFICIENT");
    expect(result.message).toBe(`${code}: ${message}`);
  });

  it("does not report a bad month as a rights problem", async () => {
    stubApi(["ws1"], { code: "invalid_month", message: "month must look like 2026-01" }, 422);
    const result = await call({ month: "March" });
    expect(result.code).toBe("VALIDATION");
  });

  it("is listed as read-only and says numbers can lag", () => {
    const tool = toolDefinitions.find((t) => t.name === "nestr_get_ai_usage")!;
    expect(READONLY_TOOL_NAMES.has("nestr_get_ai_usage")).toBe(true);
    expect(tool.description).toMatch(/read-only/i);
    expect(tool.description).toMatch(/lag/i);
    expect(tool.description).toContain("share is always aiTokens divided by workspaceTotal.aiTokens");
  });
});
