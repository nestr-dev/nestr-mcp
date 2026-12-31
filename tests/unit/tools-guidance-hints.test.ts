import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleToolCall, toolDefinitions } from "../../src/tools/index.js";
import { NestrClient } from "../../src/api/client.js";

// Guidance that used to sit in a tool description, given at the moment it applies instead.
describe("guidance in the response", () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let client: NestrClient;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    client = new NestrClient({ apiKey: "test-token", baseUrl: "https://api.test.io/api" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const answer = (status: number, body: unknown) => mockFetch.mockResolvedValue({
    ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body),
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await handleToolCall(client, name, args);
    return { isError: result.isError === true, body: JSON.parse((result.content[0] as { text: string }).text) };
  };

  describe("nestr_get_daily_plan", () => {
    const plan = (extra: object) => answer(200, { status: "success", data: [{ _id: "n1", title: "Today" }], ...extra });

    it("says how many items are due and which tool has them, ahead of the items", async () => {
      plan({ dueOrOverdue: 3 });
      const { body } = await call("nestr_get_daily_plan");
      expect(body.hint).toMatch(/^3 .*due today or overdue/);
      expect(body.hint).toContain("nestr_get_due_list");
      // Nestr's own runtime never sees the server instructions, so the hint carries the rule itself.
      expect(body.hint).toMatch(/Offer .*do not add .* to Today yourself/);
      expect(Object.keys(body).indexOf("hint")).toBeLessThan(Object.keys(body).indexOf("items"));
      expect(body.items).toHaveLength(1);
    });

    it.each([[{ dueOrOverdue: 0 }], [{}]])("stays quiet when nothing is due: %j", async (extra) => {
      plan(extra);
      expect("hint" in (await call("nestr_get_daily_plan")).body).toBe(false);
    });
  });

  describe("nestr_get_label", () => {
    const args = { workspaceId: "ws1", labelId: "l1" };

    it("says people cannot see a system label, and names the two routes that work", async () => {
      answer(200, { status: "success", data: { _id: "l1", title: "Machinery", autoComplete: false } });
      const { body } = await call("nestr_get_label", args);
      expect(body.hint).toMatch(/cannot see/);
      expect(body.hint).toMatch(/picker/);
      expect(body.hint).toMatch(/exact id/);
      expect(body.hint).toContain("label:l1");
      expect(body.data.title).toBe("Machinery");
    });

    it("recognises a system label answered without an envelope", async () => {
      answer(200, { _id: "l1", title: "Machinery", autoComplete: false });
      expect((await call("nestr_get_label", args)).body.hint).toMatch(/cannot see/);
    });

    it.each([[{}], [{ autoComplete: true }]])("stays quiet for a label people can see: %j", async (extra) => {
      answer(200, { status: "success", data: { _id: "l1", title: "Review", ...extra } });
      expect("hint" in (await call("nestr_get_label", args)).body).toBe(false);
    });
  });

  describe("nestr_start_dm_thread", () => {
    it.each([400, 403, 500])("explains a refused agent-to-agent DM (status %i) as the wrong channel", async (status) => {
      answer(status, { message: "A direct message needs at least one person in it, and this one has none." });
      const { isError, body } = await call("nestr_start_dm_thread", { user: "bot2" });
      expect(isError).toBe(true);
      expect(body.hint).toMatch(/needs a person/);
      expect(body.hint).toMatch(/comment/);
      expect(body.hint).toMatch(/tension/);
      expect(body.hint).toMatch(/not a missing permission/);
      expect(body.code).toBe("VALIDATION");
      expect(body.retryable).toBe(false);
    });

    it("leaves any other failure as it was", async () => {
      answer(404, { message: "No such person to message" });
      const { body } = await call("nestr_start_dm_thread", { user: "nobody" });
      expect(body.code).toBe("NOT_FOUND");
      expect(body.hint).not.toMatch(/tension/);
    });
  });

  describe("nestr_add_workspace_user", () => {
    const invite = { workspaceId: "ws1", username: "someone@example.com" };

    it("points a domain refusal at the in-app invite", async () => {
      answer(405, { status: "error", message: "Cannot provision someone@example.com through the API. example.com is not associated with this workspace." });
      const { isError, body } = await call("nestr_add_workspace_user", { ...invite, confirm: true });
      expect(isError).toBe(true);
      expect(body.hint).toMatch(/in-app invite/i);
      expect(body.hint).toMatch(/any address/);
    });

    it("leaves any other failure as it was", async () => {
      answer(403, { message: "Not allowed" });
      const { body } = await call("nestr_add_workspace_user", { ...invite, confirm: true });
      expect(body.hint).not.toMatch(/in-app invite/i);
    });

    it.each([[{}], [{ confirm: false }]])("sends nothing until the person agreed: %j", async (extra) => {
      const { isError, body } = await call("nestr_add_workspace_user", { ...invite, ...extra });
      expect(isError).toBe(true);
      expect(body.code).toBe("VALIDATION");
      expect(body.message).toMatch(/agreed to send/);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("does not send confirm to the API", async () => {
      answer(200, { status: "success", data: { _id: "u1" } });
      expect((await call("nestr_add_workspace_user", { ...invite, confirm: true })).isError).toBe(false);
      expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ username: "someone@example.com" });
    });
  });

  describe("nestr_escalate_to_support", () => {
    it.each([[{}], [{ confirm: false }]])("brings nobody in until the person asked or said yes: %j", async (extra) => {
      const { isError, body } = await call("nestr_escalate_to_support", { threadId: "t1", reason: "stuck", ...extra });
      expect(isError).toBe(true);
      expect(body.code).toBe("VALIDATION");
      expect(body.message).toMatch(/asked for a human or said yes/);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  it.each(["nestr_add_workspace_user", "nestr_escalate_to_support"])("%s advertises confirm as required", (name) => {
    const schema = toolDefinitions.find((t) => t.name === name)!.inputSchema as {
      properties: Record<string, { const?: unknown }>; required?: string[];
    };
    expect(schema.required).toContain("confirm");
    expect(schema.properties.confirm.const).toBe(true);
  });

  describe("auth errors", () => {
    it.each([401, 403])("a %i names nestr_diagnose", async (status) => {
      answer(status, { message: "no" });
      const { body } = await call("nestr_list_inbox");
      expect(body.code).toMatch(/^AUTH_/);
      expect(body.hint).toContain("nestr_diagnose");
    });

    it("other errors do not", async () => {
      answer(404, { message: "gone" });
      expect((await call("nestr_list_inbox")).body.hint).not.toContain("nestr_diagnose");
    });
  });
});
