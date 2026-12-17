import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleToolCall, toolDefinitions, READONLY_TOOL_NAMES } from "../../src/tools/index.js";
import { NestrClient } from "../../src/api/client.js";
import { HELP_TOPICS } from "../../src/help/topics.js";
import { SERVER_INSTRUCTIONS } from "../../src/server.js";

// The Waiting and Due lists, and scheduled changes, which is how a nest is snoozed.
function mockResponse(status: number, body: unknown) {
  return {
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const BASE = "https://api.test.io/api";
const parse = (text: string) => JSON.parse(text) as Record<string, any>;
const change = (over: Record<string, unknown> = {}) => ({
  _id: "c1", nestId: "n1", op: "addLabel", label: "now", at: "2030-01-07T00:00:00.000Z",
  status: "pending", createdAt: "2030-01-01T10:00:00.000Z", ...over,
});
const ok = (data: unknown, extra: Record<string, unknown> = {}) => ({ status: "success", ...extra, data });

describe("plan list and scheduled change tools", () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let client: NestrClient;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    client = new NestrClient({ apiKey: "test-token", baseUrl: BASE });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const out = await handleToolCall(client, name, args);
    return { out, body: parse((out.content[0] as { text: string }).text) };
  };
  const sent = (index = 0) => {
    const [url, opts] = mockFetch.mock.calls[index];
    return { url, method: opts.method, body: opts.body === undefined ? undefined : JSON.parse(opts.body) };
  };

  describe("nestr_get_waiting_list", () => {
    it("reads users/me/waiting and keeps the snoozed marker on a row", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok([
        { _id: "n1", title: "Numbers from finance", labels: ["u1:waiting"], internal: "dropped" },
        { _id: "n2", title: "Snoozed elsewhere", snoozed: { until: "2030-01-07T00:00:00.000Z", label: "now" } },
      ])));
      const { out, body } = await call("nestr_get_waiting_list");
      expect(out.isError).toBeFalsy();
      expect(sent()).toEqual({ url: `${BASE}/users/me/waiting`, method: undefined, body: undefined });
      expect(body.source).toBe("waiting");
      expect(body.items.map((item: { _id: string }) => item._id)).toEqual(["n1", "n2"]);
      expect(body.items[0].internal).toBeUndefined();
      expect(body.items[1].snoozed).toEqual({ until: "2030-01-07T00:00:00.000Z", label: "now" });
    });
  });

  describe("nestr_get_due_list", () => {
    it("reads users/me/due and keeps reason, date and label on every row, in order", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok([
        { _id: "n1", title: "Late", reason: "overdue", date: "2029-12-30T23:59:00.000Z", internal: "dropped" },
        { _id: "n2", title: "Back Monday", reason: "snoozed", date: "2030-01-07T00:00:00.000Z", label: "now" },
        { _id: "n2", title: "Back Monday", reason: "due", date: "2030-01-09T23:59:00.000Z" },
      ])));
      const { body } = await call("nestr_get_due_list");
      expect(sent().url).toBe(`${BASE}/users/me/due`);
      expect(body.count).toBe(3);
      expect(body.items.map((item: Record<string, unknown>) => [item._id, item.reason, item.date, item.label])).toEqual([
        ["n1", "overdue", "2029-12-30T23:59:00.000Z", undefined],
        ["n2", "snoozed", "2030-01-07T00:00:00.000Z", "now"],
        ["n2", "due", "2030-01-09T23:59:00.000Z", undefined],
      ]);
      expect(body.items[0].internal).toBeUndefined();
      expect(body.items[0].title).toBe("Late");
    });

    it("keeps hasTime on a snooze that ends at a chosen time, and in the snoozed marker of a row", async () => {
      const snoozed = { until: "2030-01-07T14:00:00.000Z", label: "now", hasTime: true };
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok([
        { _id: "n1", title: "At three", reason: "snoozed", date: snoozed.until, label: "now", hasTime: true, snoozed },
        { _id: "n2", title: "Back Monday", reason: "snoozed", date: "2030-01-07T00:00:00.000Z", label: "now" },
      ])));
      const { body } = await call("nestr_get_due_list");
      expect(body.items[0]).toMatchObject({ hasTime: true, snoozed });
      expect(body.items[1]).not.toHaveProperty("hasTime");
    });

    it("keeps hasTime on the pending changes of a single nest", async () => {
      const scheduledChanges = [change({ hasTime: true })];
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok({ _id: "n1", title: "At three", scheduledChanges })));
      const { out } = await call("nestr_get_nest", { nestId: "n1" });
      expect((out.content[0] as { text: string }).text).toContain('"hasTime": true');
    });

    it("answers an empty list as no items", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok([])));
      const { body } = await call("nestr_get_due_list");
      expect(body).toMatchObject({ count: 0, items: [] });
    });
  });

  describe("nestr_get_daily_plan", () => {
    it("passes dueOrOverdue through when the API sends it", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok([{ _id: "n1", title: "Today" }], { dueOrOverdue: 3 })));
      const { body } = await call("nestr_get_daily_plan");
      expect(body.dueOrOverdue).toBe(3);
      expect(body.items).toHaveLength(1);
    });

    it("leaves it out when the API does", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok([])));
      const { body } = await call("nestr_get_daily_plan");
      expect("dueOrOverdue" in body).toBe(false);
    });
  });

  describe("nestr_schedule_change", () => {
    it("posts a snooze and says when the label comes back", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(201, ok(change())));
      const { body } = await call("nestr_schedule_change", {
        nestId: "n1", op: "addLabel", label: "now", at: "2030-01-07", snooze: true,
      });
      expect(sent()).toEqual({
        url: `${BASE}/users/me/scheduled-changes`,
        method: "POST",
        body: { nestId: "n1", op: "addLabel", label: "now", at: "2030-01-07", snooze: true },
      });
      expect(body._id).toBe("c1");
      expect(body.change).toEqual(change());
      expect(body.message).toContain("comes back on 2030-01-07");
    });

    it.each([
      ["2030-01-07T15:00", "2030-01-07 at 15:00"],
      ["2030-01-07T15:00:30", "2030-01-07 at 15:00:30"],
      ["2030-01-07T15:00+02:00", "2030-01-07 at 15:00+02:00"],
      ["2030-01-07T13:00:00.000Z", "2030-01-07 at 13:00:00.000Z"],
    ])("passes the time %s through as it was given", async (at, spoken) => {
      mockFetch.mockResolvedValueOnce(mockResponse(201, ok(change({ hasTime: true }))));
      const { body } = await call("nestr_schedule_change", { nestId: "n1", op: "addLabel", label: "now", at, snooze: true });
      expect(sent().body.at).toBe(at);
      expect(body.message).toContain(`comes back on ${spoken}`);
      expect(body.change.hasTime).toBe(true);
    });

    it.each([
      "2030-01-07T15", "2030-01-07T3:00", "2030-01-07T25:00", "2030-01-07 15:00", "15:00", "this afternoon",
    ])("refuses %s on both writes before calling the API", async (at) => {
      for (const [name, args] of [
        ["nestr_schedule_change", { nestId: "n1", op: "addLabel", label: "now", at }],
        ["nestr_update_scheduled_change", { changeId: "c1", at }],
      ] as const) {
        const { out, body } = await call(name, args);
        expect(out.isError, name).toBe(true);
        expect(body.code, name).toBe("VALIDATION");
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("sends no snooze key when none was given", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(201, ok(change({ op: "removeLabel" }))));
      const { body } = await call("nestr_schedule_change", {
        nestId: "n1", op: "removeLabel", label: "waiting", at: "2030-01-07",
      });
      expect(sent().body).toEqual({ nestId: "n1", op: "removeLabel", label: "waiting", at: "2030-01-07" });
      expect(body.message).toBe("Scheduled for 2030-01-07");
    });

    it("refuses a date that is not an ISO day or date-time before calling the API", async () => {
      const { out, body } = await call("nestr_schedule_change", {
        nestId: "n1", op: "addLabel", label: "now", at: "next monday", snooze: true,
      });
      expect(out.isError).toBe(true);
      expect(body.code).toBe("VALIDATION");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("refuses snooze with removeLabel before calling the API", async () => {
      const { out, body } = await call("nestr_schedule_change", {
        nestId: "n1", op: "removeLabel", label: "now", at: "2030-01-07", snooze: true,
      });
      expect(out.isError).toBe(true);
      expect(body.code).toBe("VALIDATION");
      expect(body.message).toContain("addLabel");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("hands back the API's reason for a 400", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(400, { status: "error", message: "Label is not snoozable" }));
      const { out, body } = await call("nestr_schedule_change", {
        nestId: "n1", op: "addLabel", label: "someday", at: "2030-01-07", snooze: true,
      });
      expect(out.isError).toBe(true);
      expect(body.message).toContain("Label is not snoozable");
    });

    it("answers a workspace key's 403 as a scope error, not a crash", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(403, { status: "error", message: "Access denied" }));
      const { out, body } = await call("nestr_schedule_change", {
        nestId: "n1", op: "addLabel", label: "now", at: "2030-01-07", snooze: true,
      });
      expect(out.isError).toBe(true);
      expect(body.code).toBe("AUTH_SCOPE_INSUFFICIENT");
    });
  });

  describe("nestr_list_scheduled_changes", () => {
    it("sends only the filters that were given", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok([change()])));
      const { body } = await call("nestr_list_scheduled_changes", { nestId: "n1", status: "failed" });
      expect(sent().url).toBe(`${BASE}/users/me/scheduled-changes?nestId=n1&status=failed`);
      expect(body).toEqual({ count: 1, changes: [change()] });
    });

    it("sends no query when there are no filters", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok([])));
      await call("nestr_list_scheduled_changes");
      expect(sent().url).toBe(`${BASE}/users/me/scheduled-changes`);
    });
  });

  describe("changing a scheduled change", () => {
    it("moves one with a PATCH", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok(change({ at: "2030-01-14T00:00:00.000Z" }))));
      const { body } = await call("nestr_update_scheduled_change", { changeId: "c1", at: "2030-01-14" });
      expect(sent()).toEqual({ url: `${BASE}/users/me/scheduled-changes/c1`, method: "PATCH", body: { at: "2030-01-14" } });
      expect(body.message).toBe("Moved to 2030-01-14");
    });

    it("moves one to a time", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok(change({ hasTime: true }))));
      const { body } = await call("nestr_update_scheduled_change", { changeId: "c1", at: "2030-01-14T09:30" });
      expect(sent().body).toEqual({ at: "2030-01-14T09:30" });
      expect(body.message).toBe("Moved to 2030-01-14 at 09:30");
    });

    it("applies one and says the label is back", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok(change({ status: "applied" }))));
      const { body } = await call("nestr_apply_scheduled_change", { changeId: "c1" });
      expect(sent()).toEqual({ url: `${BASE}/users/me/scheduled-changes/c1/apply`, method: "POST", body: undefined });
      expect(body.message).toBe("Applied: 'now' is back on the nest");
    });

    it("says so when an apply ended failed, which the API answers with a 200", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok(change({ status: "failed", error: "No access to this nest" }))));
      const { out, body } = await call("nestr_apply_scheduled_change", { changeId: "c1" });
      expect(out.isError).toBeFalsy();
      expect(body.message).toBe("Not applied: the change is now failed (No access to this nest)");
      expect(body.change.status).toBe("failed");
    });

    it("cancels one with a DELETE and says the nest stays as it is", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok(change({ status: "cancelled" }))));
      const { body } = await call("nestr_cancel_scheduled_change", { changeId: "c1" });
      expect(sent()).toEqual({ url: `${BASE}/users/me/scheduled-changes/c1`, method: "DELETE", body: undefined });
      expect(body.message).toContain("stays as it is");
    });

    it.each([
      ["nestr_update_scheduled_change", { changeId: "c1", at: "2030-01-14" }],
      ["nestr_apply_scheduled_change", { changeId: "c1" }],
      ["nestr_cancel_scheduled_change", { changeId: "c1" }],
    ])("%s points at the list when the change is no longer pending", async (name, args) => {
      mockFetch.mockResolvedValueOnce(mockResponse(409, { status: "error", message: "This change is no longer pending" }));
      const { out, body } = await call(name, args);
      expect(out.isError).toBe(true);
      expect(body.status).toBe(409);
      expect(body.retryable).toBe(false);
      expect(body.message).toContain("no longer pending");
      expect(body.hint).toContain("nestr_list_scheduled_changes");
    });
  });

  describe("personal labels", () => {
    it("lists each label with its snoozable flag", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok([
        { _id: "now", title: "Now", snoozable: true, internal: "dropped" },
        { _id: "someday", title: "Someday", snoozable: false },
      ])));
      const { body } = await call("nestr_list_personal_labels");
      expect(body.data).toEqual([
        { _id: "now", title: "Now", snoozable: true },
        { _id: "someday", title: "Someday", snoozable: false },
      ]);
    });

    it("patches only what was given", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok({ _id: "someday", title: "Someday", snoozable: true })));
      const { body } = await call("nestr_update_personal_label", { labelId: "someday", snoozable: true });
      expect(sent()).toEqual({ url: `${BASE}/users/me/labels/someday`, method: "PATCH", body: { snoozable: true } });
      expect(body._id).toBe("someday");
    });

    it("refuses an update that changes nothing before calling the API", async () => {
      const { out, body } = await call("nestr_update_personal_label", { labelId: "someday" });
      expect(out.isError).toBe(true);
      expect(body.code).toBe("VALIDATION");
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("reordering the daily plan", () => {
    const item = (over: Record<string, unknown> = {}) => ({
      _id: "n1", title: "Draft the report", searchOrder: -0.001, ...over,
    });

    it("patches users/me/today/reorder with the ids in the order given", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok([
        item({ _id: "n2", title: "Second" }), item(),
      ])));
      const { out, body } = await call("nestr_reorder_daily_plan", { nestIds: ["n2", "n1"] });
      expect(out.isError).toBeFalsy();
      expect(sent()).toEqual({
        url: `${BASE}/users/me/today/reorder`, method: "PATCH", body: ["n2", "n1"],
      });
      expect(body.items.map((row: { _id: string }) => row._id)).toEqual(["n2", "n1"]);
    });

    it("accepts the ids as a JSON string, as the other list tools do", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok([item()])));
      await call("nestr_reorder_daily_plan", { nestIds: '["n2","n1"]' });
      expect(sent().body).toEqual(["n2", "n1"]);
    });

    it("refuses a position other than before/after before calling the API", async () => {
      const { out } = await call("nestr_reorder_daily_plan_item", {
        nestId: "n1", position: "top", relatedNestId: "n2",
      });
      expect(out.isError).toBe(true);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("puts the item, the position and the reference item in the path", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(200, ok(item())));
      const { out, body } = await call("nestr_reorder_daily_plan_item", {
        nestId: "n1", position: "before", relatedNestId: "n2",
      });
      expect(out.isError).toBeFalsy();
      expect(sent()).toEqual({
        url: `${BASE}/users/me/today/n1/reorder/before/n2`, method: "PATCH", body: undefined,
      });
      expect(body.nest._id).toBe("n1");
    });

    it("hands back the API's reason when the item is not on the list", async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(403, {
        status: "error", message: "Nest n9 is not on your Today list",
      }));
      const { out } = await call("nestr_reorder_daily_plan", { nestIds: ["n9"] });
      expect(out.isError).toBe(true);
      expect((out.content[0] as { text: string }).text).toContain("not on your Today list");
    });
  });

  describe("how the tools are advertised", () => {
    const tool = (name: string) => toolDefinitions.find((t) => t.name === name)!;
    const scheduled = [
      "nestr_schedule_change", "nestr_list_scheduled_changes", "nestr_update_scheduled_change",
      "nestr_apply_scheduled_change", "nestr_cancel_scheduled_change",
    ];

    it("names snoozing in every scheduled change tool, so 'snooze' finds them", () => {
      for (const name of scheduled) {
        expect(tool(name).description.toLowerCase(), name).toContain("snooze");
      }
    });

    it("tells an agent, wherever it may look, that at takes a local time without an offset", () => {
      const atOf = (name: string) => (tool(name).inputSchema.properties as Record<string, { description: string }>).at.description;
      const places = {
        schedule: atOf("nestr_schedule_change"),
        move: atOf("nestr_update_scheduled_change"),
        help: HELP_TOPICS["scheduled-changes"],
        instructions: SERVER_INSTRUCTIONS,
      };
      for (const [place, text] of Object.entries(places)) {
        expect(text, place).toContain("YYYY-MM-DDTHH:mm");
        expect(text, place).toContain("without an offset");
      }
    });

    it("offers a reorder for Today only, since Waiting and Due have no manual order", () => {
      const reorderOfAList = /reorder.*(waiting|due)|(waiting|due).*reorder/;
      // The pattern has to bite, or an empty filter below would prove nothing about it.
      expect(["nestr_reorder_waiting_list", "nestr_waiting_reorder"].filter((n) => reorderOfAList.test(n)))
        .toHaveLength(2);

      const names = toolDefinitions.map((t) => t.name);
      expect(names).toContain("nestr_reorder_daily_plan");
      expect(names).toContain("nestr_reorder_daily_plan_item");
      expect(names.filter((n) => reorderOfAList.test(n))).toEqual([]);
      expect(HELP_TOPICS["daily-plan"]).toContain("Today is the only one of the three with a manual order");
    });

    it("keeps both reorders off the read-only surface", () => {
      for (const name of ["nestr_reorder_daily_plan", "nestr_reorder_daily_plan_item"]) {
        expect(READONLY_TOOL_NAMES.has(name), name).toBe(false);
      }
    });

    it("lets the read-only surface read the lists and changes but never write one", () => {
      for (const name of ["nestr_get_waiting_list", "nestr_get_due_list", "nestr_list_scheduled_changes"]) {
        expect(READONLY_TOOL_NAMES.has(name), name).toBe(true);
      }
      for (const name of scheduled.filter((n) => n !== "nestr_list_scheduled_changes").concat("nestr_update_personal_label")) {
        expect(READONLY_TOOL_NAMES.has(name), name).toBe(false);
      }
    });

    it("documents every one of the tools in the help topics and points at them from the server instructions", () => {
      const help = `${HELP_TOPICS["daily-plan"]}\n${HELP_TOPICS["scheduled-changes"]}`;
      const documented = [
        ...scheduled, "nestr_get_waiting_list", "nestr_get_due_list", "nestr_update_personal_label",
        "nestr_reorder_daily_plan", "nestr_reorder_daily_plan_item",
      ];
      for (const name of documented) {
        expect(help, name).toContain(name);
      }
      for (const text of ["nestr_get_waiting_list", "nestr_get_due_list", "nestr_schedule_change", 'topic: "scheduled-changes"']) {
        expect(SERVER_INSTRUCTIONS, text).toContain(text);
      }
    });
  });
});
