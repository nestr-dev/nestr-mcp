import { describe, it, expect, vi } from "vitest";
import {
  compactResponse,
  enrichHints,
  stripDescriptionFields,
  completableResponse,
  unescapeRichTextFields,
  addNestUrls,
  containingTabHash,
  extractSearchDirectives,
  nextCursorOf,
  schemas,
  toolDefinitions,
  commentPlacementNote,
} from "../../src/tools/index.js";

// ─── compactResponse ────────────────────────────────────────────────

describe("compactResponse", () => {
  it("keeps the template marker and type, so a template's children are not read as live work", () => {
    const data = [
      {
        _id: "n1", title: "Kick-off", type: "template",
        template: { rootId: "t1", kind: "project", scopeId: "ws1" }, createdAt: "x",
      },
      { _id: "n2", title: "Live task", createdAt: "x" },
    ];
    const result = compactResponse(data) as any[];
    expect(result[0].type).toBe("template");
    expect(result[0].template).toEqual({ rootId: "t1", kind: "project", scopeId: "ws1" });
    expect(result[0].createdAt).toBeUndefined();
    expect("type" in result[1]).toBe(false);
    expect("template" in result[1]).toBe(false);
  });

  it("strips non-compact fields from array items", () => {
    const data = [
      { _id: "1", title: "Task", description: "desc", extraField: "gone", completed: false },
    ];
    const result = compactResponse(data) as any[];
    expect(result[0]).toHaveProperty("_id");
    expect(result[0]).toHaveProperty("title");
    expect(result[0]).toHaveProperty("description");
    expect(result[0]).toHaveProperty("completed");
    expect(result[0]).not.toHaveProperty("extraField");
  });

  it("handles wrapped response { status, data: [...] }", () => {
    const data = {
      status: "ok",
      meta: { total: 1 },
      data: [{ _id: "1", title: "Task", extraField: "gone" }],
    };
    const result = compactResponse(data) as any;
    expect(result.status).toBe("ok");
    expect(result.meta).toEqual({ total: 1 });
    expect(result.data[0]).toHaveProperty("_id");
    expect(result.data[0]).not.toHaveProperty("extraField");
  });

  it("returns non-array data as-is", () => {
    const data = { _id: "1", title: "Single item", extraField: "kept" };
    const result = compactResponse(data);
    expect(result).toEqual(data);
  });

  it("keeps the schedule, so a span does not read as a bare deadline", () => {
    const data = [{ _id: "1", title: "Span", start: "2026-10-05T00:00:00.000Z", due: "2026-10-09T23:59:00.000Z", allDay: true }];
    const result = compactResponse(data) as any[];
    expect(result[0]).toMatchObject({ start: "2026-10-05T00:00:00.000Z", allDay: true });
  });

  it("keeps relation and direction on graph links, and only there", () => {
    const data = [{ _id: "1", title: "Linked", relation: "depends_on", direction: "incoming" }];
    expect((compactResponse(data, "graph") as any[])[0]).toMatchObject({ relation: "depends_on", direction: "incoming" });
    expect((compactResponse(data) as any[])[0]).not.toHaveProperty("direction");
  });

  it("includes role fields when type is role", () => {
    const data = [
      { _id: "1", title: "Role", accountabilities: ["a"], domains: ["d"], extraField: "gone" },
    ];
    const result = compactResponse(data, "role") as any[];
    expect(result[0]).toHaveProperty("accountabilities");
    expect(result[0]).toHaveProperty("domains");
    expect(result[0]).not.toHaveProperty("extraField");
  });

  it("includes user fields when type is user", () => {
    const data = [
      { _id: "1", username: "alice", profile: { name: "Alice" }, extraField: "gone" },
    ];
    const result = compactResponse(data, "user") as any[];
    expect(result[0]).toHaveProperty("username");
    expect(result[0]).toHaveProperty("profile");
    expect(result[0]).not.toHaveProperty("extraField");
  });

  // Dropping `users` made every list response anonymous, so "which of these roles
  // are mine?" had no answer in the data and a model answered it by guessing.
  it("keeps the assignees so a caller can tell whose item it is", () => {
    const data = [
      { _id: "1", title: "Facilitator", users: ["user_a"], extraField: "gone" },
      { _id: "2", title: "Secretary", users: [], extraField: "gone" },
    ];
    const result = compactResponse(data, "role") as any[];
    expect(result[0].users).toEqual(["user_a"]);
    expect(result[1].users).toEqual([]);
    expect(result[0]).not.toHaveProperty("extraField");
  });

  it("keeps the assignees on plain nests too, not just roles", () => {
    const data = [{ _id: "1", title: "Ship it", users: ["user_b"] }];
    const result = compactResponse(data) as any[];
    expect(result[0].users).toEqual(["user_b"]);
  });
});

// ─── stripDescriptionFields ─────────────────────────────────────────

describe("stripDescriptionFields", () => {
  it("removes description from objects with _id", () => {
    const data = { _id: "1", title: "Task", description: "remove me" };
    const result = stripDescriptionFields(data) as any;
    expect(result._id).toBe("1");
    expect(result.title).toBe("Task");
    expect(result).not.toHaveProperty("description");
  });

  it("keeps description on objects without _id", () => {
    const data = { title: "Not a nest", description: "keep me" };
    const result = stripDescriptionFields(data) as any;
    expect(result.description).toBe("keep me");
  });

  it("strips recursively through known keys (data, items, nests)", () => {
    const data = {
      data: [
        { _id: "1", description: "remove" },
        { _id: "2", description: "also remove" },
      ],
    };
    const result = stripDescriptionFields(data) as any;
    expect(result.data[0]).not.toHaveProperty("description");
    expect(result.data[1]).not.toHaveProperty("description");
  });

  it("handles arrays at the top level", () => {
    const data = [
      { _id: "1", description: "remove" },
      { _id: "2", description: "also remove" },
    ];
    const result = stripDescriptionFields(data) as any[];
    expect(result[0]).not.toHaveProperty("description");
    expect(result[1]).not.toHaveProperty("description");
  });

  it("passes through primitives unchanged", () => {
    expect(stripDescriptionFields("hello")).toBe("hello");
    expect(stripDescriptionFields(42)).toBe(42);
    expect(stripDescriptionFields(null)).toBeNull();
  });
});

// ─── enrichHints ────────────────────────────────────────────────────

describe("enrichHints", () => {
  it("adds toolCall to hints with /nests/{id} URL", () => {
    const data = {
      _id: "nest1",
      hints: [{ type: "related", label: "See", severity: "info", url: "/nests/abc123" }],
    };
    const result = enrichHints(data) as any;
    expect(result.hints[0].toolCall).toEqual({
      tool: "nestr_get_nest",
      params: { nestId: "abc123" },
    });
  });

  it("adds toolCall to /nests/{id}/posts URL", () => {
    const data = {
      _id: "nest1",
      hints: [{ type: "comments", label: "Comments", severity: "info", url: "/nests/abc123/posts" }],
    };
    const result = enrichHints(data) as any;
    expect(result.hints[0].toolCall).toEqual({
      tool: "nestr_get_comments",
      params: { nestId: "abc123" },
    });
  });

  it("adds toolCall to /nests/{id}/files URL", () => {
    const data = {
      _id: "nest1",
      hints: [{ type: "files", label: "Files", severity: "info", url: "/nests/abc123/files" }],
    };
    const result = enrichHints(data) as any;
    expect(result.hints[0].toolCall).toEqual({
      tool: "nestr_get_nest_files",
      params: { nestId: "abc123" },
    });
  });

  // An inline image is reachable by id, but the id lives in one reference inside
  // the nest's text, so the hint carries no url to pre-map. It must survive the
  // pass untouched rather than picking up a call that cannot be made.
  it("leaves an inline_images hint alone: no url means no toolCall", () => {
    const data = {
      _id: "nest1",
      hints: [{
        type: "inline_images",
        label: "2 images pasted into the text of this nest.",
        severity: "info",
        count: 2,
      }],
    };
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args); });
    const result = enrichHints(data) as any;
    spy.mockRestore();
    expect(result.hints[0].toolCall).toBeUndefined();
    expect(result.hints[0].count).toBe(2);
    expect(errors, "no unrecognized-url warning for a hint that has no url").toHaveLength(0);
  });

  it("adds toolCall to /nests/{id}/tensions URL", () => {
    const data = {
      _id: "nest1",
      hints: [{ type: "tensions", label: "Tensions", severity: "info", url: "/nests/abc123/tensions" }],
    };
    const result = enrichHints(data) as any;
    expect(result.hints[0].toolCall).toEqual({
      tool: "nestr_list_tensions",
      params: { nestId: "abc123" },
    });
  });

  it("maps no_strategy on a sub-circle to nestr_update_nest with circle.strategy example", () => {
    // The API emits no_strategy with url /nests/{id} (would resolve to
    // nestr_get_nest), but the actionable follow-up is setting the strategy
    // field. The type-based override wins over the URL match.
    const data = {
      _id: "circle1",
      labels: ["circleplus-circle"],
      hints: [{
        type: "no_strategy",
        label: "This circle has no strategy defined.",
        severity: "suggestion",
        url: "/nests/circle1",
      }],
    };
    const result = enrichHints(data) as any;
    expect(result.hints[0].toolCall).toEqual({
      tool: "nestr_update_nest",
      params: {
        nestId: "circle1",
        fields: { "circle.strategy": "<strategy statement — what this circle prioritises now vs. defers>" },
      },
    });
  });

  it("maps no_strategy on an anchor-circle to nestr_update_nest with anchor-circle.strategy example", () => {
    const data = {
      _id: "ws1",
      labels: ["circleplus-anchor-circle"],
      hints: [{
        type: "no_strategy",
        label: "This workspace has no strategy defined.",
        severity: "suggestion",
        url: "/nests/ws1",
      }],
    };
    const result = enrichHints(data) as any;
    expect(result.hints[0].toolCall).toEqual({
      tool: "nestr_update_nest",
      params: {
        nestId: "ws1",
        fields: { "anchor-circle.strategy": "<strategy statement — what this circle prioritises now vs. defers>" },
      },
    });
  });

  it("maps no_purpose on a role to nestr_update_nest with a role purpose example", () => {
    // Same shape as no_strategy: the API emits no_purpose with url /nests/{id},
    // which would resolve to nestr_get_nest, a no-op for a caller holding the nest.
    const data = {
      _id: "role1",
      labels: ["circleplus-role"],
      hints: [{
        type: "no_purpose",
        label: "This role has no purpose statement.",
        severity: "warning",
        url: "/nests/role1",
      }],
    };
    const result = enrichHints(data) as any;
    expect(result.hints[0].toolCall).toEqual({
      tool: "nestr_update_nest",
      params: {
        nestId: "role1",
        purpose: "<purpose statement: why this role exists and the future state it works towards>",
      },
    });
  });

  it("maps no_purpose on a circle to nestr_update_nest with a circle purpose example", () => {
    const data = {
      _id: "circle1",
      labels: ["circleplus-circle"],
      hints: [{
        type: "no_purpose",
        label: "This circle has no purpose statement.",
        severity: "warning",
        url: "/nests/circle1",
      }],
    };
    const result = enrichHints(data) as any;
    expect(result.hints[0].toolCall).toEqual({
      tool: "nestr_update_nest",
      params: {
        nestId: "circle1",
        purpose: "<purpose statement: the north star every role and project here traces back to>",
      },
    });
  });

  it("maps no_purpose on an anchor-circle the same way as a circle", () => {
    const data = {
      _id: "ws1",
      labels: ["circleplus-anchor-circle"],
      hints: [{
        type: "no_purpose",
        label: "This workspace has no purpose statement.",
        severity: "warning",
        url: "/nests/ws1",
      }],
    };
    const result = enrichHints(data) as any;
    expect(result.hints[0].toolCall.params.purpose)
      .toBe("<purpose statement: the north star every role and project here traces back to>");
  });

  it("falls back to the URL match when a no_purpose hint carries no nest id", () => {
    // The override returns null without an _id, so enrichHints must not swallow
    // the hint: it drops through to HINT_URL_PATTERNS.
    const data = {
      hints: [{
        type: "no_purpose",
        label: "This role has no purpose statement.",
        severity: "warning",
        url: "/nests/role9",
      }],
    };
    const result = enrichHints(data) as any;
    expect(result.hints[0].toolCall).toEqual({
      tool: "nestr_get_nest",
      params: { nestId: "role9" },
    });
  });

  it("maps /nests/{id}/children?search=... to nestr_search", () => {
    const data = {
      _id: "nest1",
      ancestors: ["workspace1"],
      hints: [{ type: "children", label: "Children", severity: "info", url: "/nests/parent1/children?search=todo" }],
    };
    const result = enrichHints(data) as any;
    expect(result.hints[0].toolCall).toEqual({
      tool: "nestr_search",
      params: { query: "in:parent1 todo", workspaceId: "workspace1" },
    });
  });

  it("leaves hints without URL unchanged", () => {
    const data = {
      _id: "nest1",
      hints: [{ type: "info", label: "No URL", severity: "info" }],
    };
    const result = enrichHints(data) as any;
    expect(result.hints[0]).not.toHaveProperty("toolCall");
  });

  it("processes arrays of items", () => {
    const data = [
      { _id: "1", hints: [{ type: "t", label: "l", severity: "i", url: "/nests/a" }] },
      { _id: "2", hints: [{ type: "t", label: "l", severity: "i", url: "/nests/b" }] },
    ];
    const result = enrichHints(data) as any[];
    expect(result[0].hints[0].toolCall.params.nestId).toBe("a");
    expect(result[1].hints[0].toolCall.params.nestId).toBe("b");
  });

  it("returns primitives unchanged", () => {
    expect(enrichHints(null)).toBeNull();
    expect(enrichHints("string")).toBe("string");
  });
});

// ─── addNestUrls ────────────────────────────────────────────────────

describe("addNestUrls", () => {
  it("uses parentId as the URL context when present", () => {
    const data = { _id: "task1", title: "Task", parentId: "project1" };
    const result = addNestUrls(data) as any;
    expect(result.url).toBe("https://app.nestr.io/n/project1/task1");
  });

  it("falls back to /n/{id} when parentId is 'inbox' (case-insensitive)", () => {
    expect((addNestUrls({ _id: "i1", title: "Item", parentId: "inbox" }) as any).url)
      .toBe("https://app.nestr.io/n/i1");
    expect((addNestUrls({ _id: "i2", title: "Item", parentId: "Inbox" }) as any).url)
      .toBe("https://app.nestr.io/n/i2");
    expect((addNestUrls({ _id: "i3", title: "Item", parentId: "INBOX" }) as any).url)
      .toBe("https://app.nestr.io/n/i3");
  });

  it("falls back to /n/{id} when parentId is missing (workspace via labels)", () => {
    const data = { _id: "ws1", title: "Workspace", labels: ["anchor-circle"] };
    const result = addNestUrls(data) as any;
    expect(result.url).toBe("https://app.nestr.io/n/ws1");
  });

  it("walks arrays of nests", () => {
    const data = [
      { _id: "n1", title: "A", parentId: "p1" },
      { _id: "n2", title: "B", parentId: "p1" },
    ];
    const result = addNestUrls(data) as any[];
    expect(result[0].url).toBe("https://app.nestr.io/n/p1/n1");
    expect(result[1].url).toBe("https://app.nestr.io/n/p1/n2");
  });

  it("walks wrapped responses { data: [...] }", () => {
    const data = {
      status: "ok",
      data: [{ _id: "n1", title: "A", parentId: "p1" }],
    };
    const result = addNestUrls(data) as any;
    expect(result.data[0].url).toBe("https://app.nestr.io/n/p1/n1");
  });

  it("walks completable list response shape { title, source, items }", () => {
    const data = {
      title: "Inbox",
      source: "inbox" as const,
      items: [{ _id: "n1", title: "Item", parentId: "inbox" }],
    };
    const result = addNestUrls(data) as any;
    expect(result.items[0].url).toBe("https://app.nestr.io/n/n1");
  });

  it("adds URL to nest nested inside a wrapper { message, nest }", () => {
    const data = {
      message: "Nest created successfully",
      nest: { _id: "n1", title: "T", parentId: "p1" },
    };
    const result = addNestUrls(data) as any;
    expect(result.nest.url).toBe("https://app.nestr.io/n/p1/n1");
    expect(result.message).toBe("Nest created successfully");
  });

  it("does NOT add URL to users (have username)", () => {
    const data = { _id: "u1", username: "alice", profile: { fullName: "Alice" } };
    const result = addNestUrls(data) as any;
    expect(result).not.toHaveProperty("url");
  });

  it("does NOT add URL to labels (have _id + title but no parentId/ancestors/labels[])", () => {
    const data = { _id: "lbl1", title: "Project", workspaceId: "ws1" };
    const result = addNestUrls(data) as any;
    expect(result).not.toHaveProperty("url");
  });

  it("does NOT add URL to error envelopes", () => {
    const data = { error: true, code: "VALIDATION", message: "bad input", retryable: false };
    const result = addNestUrls(data) as any;
    expect(result).not.toHaveProperty("url");
  });

  it("does NOT overwrite an existing url field", () => {
    const data = { _id: "n1", title: "T", parentId: "p1", url: "https://custom.example/n/n1" };
    const result = addNestUrls(data) as any;
    expect(result.url).toBe("https://custom.example/n/n1");
  });

  it("returns primitives unchanged", () => {
    expect(addNestUrls(null)).toBeNull();
    expect(addNestUrls("hello")).toBe("hello");
    expect(addNestUrls(42)).toBe(42);
  });

  it("carries the containing tab hash so the link opens the same tab for everyone", () => {
    const data = { _id: "proj1", title: "API auth", parentId: "circle1", labels: ["project"] };
    const result = addNestUrls(data) as any;
    expect(result.url).toBe("https://app.nestr.io/n/circle1/proj1#projects");
  });

  it("resolves a scrum story through its first mapped label", () => {
    const data = { _id: "s1", title: "Story", parentId: "circle1", labels: ["project", "userstory"] };
    expect((addNestUrls(data) as any).url).toBe("https://app.nestr.io/n/circle1/s1#projects");
  });

  it("maps the other containers a person gets sent to", () => {
    const cases: [string, string][] = [
      ["role", "roles"],
      ["circle", "roles"],
      ["task", "tasks"],
      ["meeting", "meetings"],
      ["tension", "meetings"],
      ["metric", "metrics"],
      ["checklist", "checklists"],
      ["goal", "goals"],
      ["policy", "policies"],
      ["skill", "skills"],
      ["note", "notes"],
    ];
    for (const [label, tab] of cases) {
      const url = (addNestUrls({ _id: "n1", parentId: "p1", labels: [label] }) as any).url;
      expect(url).toBe(`https://app.nestr.io/n/p1/n1#${tab}`);
    }
  });

  it("omits the hash for an unmapped label rather than guessing", () => {
    const data = { _id: "n1", title: "T", parentId: "p1", labels: ["contact"] };
    expect((addNestUrls(data) as any).url).toBe("https://app.nestr.io/n/p1/n1");
  });

  it("never puts a hash on the bare /n/{id} form — that hash would select a tab on the nest itself", () => {
    // Inbox item: parent is dropped, so there is no left pane to select a tab on.
    const inboxItem = { _id: "i1", title: "Item", parentId: "inbox", labels: ["task"] };
    expect((addNestUrls(inboxItem) as any).url).toBe("https://app.nestr.io/n/i1");
    // Workspace root: no parent at all.
    const ws = { _id: "ws1", title: "Workspace", labels: ["anchor-circle"] };
    expect((addNestUrls(ws) as any).url).toBe("https://app.nestr.io/n/ws1");
  });

  it("containingTabHash tolerates missing, empty and non-array labels", () => {
    expect(containingTabHash(undefined)).toBeUndefined();
    expect(containingTabHash([])).toBeUndefined();
    expect(containingTabHash("project")).toBeUndefined();
    expect(containingTabHash([null, 42, "project"])).toBe("projects");
  });

  it("composes with compactResponse — URL survives after compaction-then-url ordering", () => {
    const compacted = compactResponse([
      { _id: "n1", title: "A", parentId: "p1", extraField: "gone" },
    ]) as any[];
    const result = addNestUrls(compacted) as any[];
    expect(result[0]).not.toHaveProperty("extraField");
    expect(result[0].url).toBe("https://app.nestr.io/n/p1/n1");
  });
});

// ─── completableResponse ────────────────────────────────────────────

describe("completableResponse", () => {
  it("wraps array data with source and title", () => {
    const items = [{ _id: "1" }, { _id: "2" }];
    const result = completableResponse(items, "inbox", "My Inbox");
    expect(result.title).toBe("My Inbox");
    expect(result.source).toBe("inbox");
    expect(result.items).toEqual(items);
  });

  it("extracts items from wrapped response", () => {
    const data = { status: "ok", data: [{ _id: "1" }] };
    const result = completableResponse(data, "children", "Children");
    expect(result.items).toEqual([{ _id: "1" }]);
  });

  it("returns empty items for non-array/non-wrapped data", () => {
    const result = completableResponse("not-an-array", "search", "Search");
    expect(result.items).toEqual([]);
  });

  // A 50-row page that reads as the complete answer is the worst failure this
  // helper can produce, because nothing about it looks wrong. The API already
  // sends the real match count; reducing its envelope to title/source/items is
  // what lost it.
  it("keeps meta, so a caller can tell a page from the whole answer", () => {
    const data = {
      status: "success",
      meta: { per_page: 50, total: 137, page: 1, total_pages: 3 },
      data: [{ _id: "1" }],
    };
    const result = completableResponse(data, "search", "Search") as Record<string, unknown>;
    expect(result.meta).toEqual({ per_page: 50, total: 137, page: 1, total_pages: 3 });
  });

  // The API reports a filter it could not apply instead of silently widening the
  // result. Dropping that here turns a mistyped filter into a larger, confident
  // answer with nothing to say the filter never ran.
  it("keeps searchWarnings, so a dropped filter is never silent", () => {
    const data = {
      status: "success",
      meta: { per_page: 50, total: 1, page: 1, total_pages: 1 },
      searchWarnings: [{ code: "unknown_operator", message: "Unknown search operator 'project.status:'. This term was ignored." }],
      data: [{ _id: "1" }],
    };
    const result = completableResponse(data, "search", "Search") as Record<string, unknown>;
    expect(result.searchWarnings).toEqual([
      { code: "unknown_operator", message: "Unknown search operator 'project.status:'. This term was ignored." },
    ]);
  });

  it("keeps links and linked", () => {
    const data = {
      status: "success",
      links: { next: "https://example.test/x?page=2" },
      linked: { users: [{ _id: "u1" }] },
      data: [{ _id: "1" }],
    };
    const result = completableResponse(data, "search", "Search") as Record<string, unknown>;
    expect(result.links).toEqual({ next: "https://example.test/x?page=2" });
    expect(result.linked).toEqual({ users: [{ _id: "u1" }] });
  });

  // An explicit boolean rather than arithmetic over per_page and total. The
  // reported failure was a reader not noticing partiality, not a reader unable
  // to divide.
  it("says hasMore and which page is next when pages remain", () => {
    const data = {
      meta: { per_page: 50, total: 137, page: 2, total_pages: 3 },
      data: [{ _id: "1" }],
    };
    const result = completableResponse(data, "search", "Search") as Record<string, unknown>;
    expect(result.hasMore).toBe(true);
    expect(result.nextPage).toBe(3);
  });

  it("says hasMore false on the last page, and offers no next page", () => {
    const data = {
      meta: { per_page: 50, total: 137, page: 3, total_pages: 3 },
      data: [{ _id: "1" }],
    };
    const result = completableResponse(data, "search", "Search") as Record<string, unknown>;
    expect(result.hasMore).toBe(false);
    expect(result).not.toHaveProperty("nextPage");
  });

  it("claims nothing about paging when the response carried no meta", () => {
    const result = completableResponse([{ _id: "1" }], "search", "Search") as Record<string, unknown>;
    expect(result).not.toHaveProperty("hasMore");
    expect(result).not.toHaveProperty("nextPage");
  });

  // Key order is the contract, for the reason the API's own buildListEnvelope
  // states: `items` is by far the largest part, and an agent runtime that keeps
  // only the head of a long response must not lose the part saying it is partial.
  it("puts items last so a capped reader keeps meta and the warnings", () => {
    const data = {
      status: "success",
      meta: { per_page: 50, total: 137, page: 1, total_pages: 3 },
      searchWarnings: [{ code: "unknown_operator", message: "dropped" }],
      data: [{ _id: "1" }],
    };
    const keys = Object.keys(completableResponse(data, "search", "Search"));
    expect(keys[keys.length - 1]).toBe("items");
    expect(keys.indexOf("meta")).toBeLessThan(keys.indexOf("items"));
    expect(keys.indexOf("searchWarnings")).toBeLessThan(keys.indexOf("items"));
  });

  // `title` and `source` are this helper's contract with the list UI: the header
  // it shows and the reorder endpoint it routes to. An envelope key of the same
  // name must not quietly take them over, which is a silent wrong behaviour
  // rather than a visible failure.
  it("keeps its own title and source when the envelope carries those keys", () => {
    const data = {
      status: "success",
      title: "from the server",
      source: "something-else",
      meta: { per_page: 50, total: 2, page: 1, total_pages: 1 },
      data: [{ _id: "1" }],
    };
    const result = completableResponse(data, "inbox", "My Inbox");
    expect(result.title).toBe("My Inbox");
    expect(result.source).toBe("inbox");
    expect(result.meta).toEqual({ per_page: 50, total: 2, page: 1, total_pages: 1 });
  });

  // The completable list UI reads `title`, `source` and `items` by name and
  // ignores anything else, so the extra keys above must not displace them.
  it("still carries the shape the completable list app reads", () => {
    const data = { status: "success", meta: { page: 1, total_pages: 2 }, data: [{ _id: "1" }] };
    const result = completableResponse(data, "inbox", "My Inbox");
    expect(result.title).toBe("My Inbox");
    expect(result.source).toBe("inbox");
    expect(result.items).toEqual([{ _id: "1" }]);
  });
});

// ─── unescapeRichTextFields ─────────────────────────────────────────

describe("unescapeRichTextFields", () => {
  it("unescapes \\\\n to real newlines in description", () => {
    const args = { description: "line1\\nline2\\nline3" };
    const result = unescapeRichTextFields(args);
    expect(result.description).toBe("line1\nline2\nline3");
  });

  it("unescapes \\\\t to real tabs in description", () => {
    const args = { description: "col1\\tcol2" };
    const result = unescapeRichTextFields(args);
    expect(result.description).toBe("col1\tcol2");
  });

  it("unescapes purpose and body fields", () => {
    const args = { purpose: "a\\nb", body: "c\\nd" };
    const result = unescapeRichTextFields(args);
    expect(result.purpose).toBe("a\nb");
    expect(result.body).toBe("c\nd");
  });

  it("does not modify non-rich-text fields", () => {
    const args = { nestId: "abc\\n123", title: "hello\\nworld", description: "a\\nb" };
    const result = unescapeRichTextFields(args);
    expect(result.nestId).toBe("abc\\n123");
    expect(result.title).toBe("hello\\nworld");
    expect(result.description).toBe("a\nb");
  });

  it("returns the same object when no changes needed", () => {
    const args = { description: "no escapes here", nestId: "123" };
    const result = unescapeRichTextFields(args);
    expect(result).toBe(args);
  });

  it("leaves strings without backslashes untouched", () => {
    const args = { description: "plain text" };
    const result = unescapeRichTextFields(args);
    expect(result).toBe(args);
  });

  it("handles markdown code blocks correctly", () => {
    const args = { description: "```js\\nconsole.log('hello');\\n```" };
    const result = unescapeRichTextFields(args);
    expect(result.description).toBe("```js\nconsole.log('hello');\n```");
  });

  it("unescapes Windows-style \\\\r\\\\n line endings", () => {
    const args = { description: "line1\\r\\nline2\\r\\nline3" };
    const result = unescapeRichTextFields(args);
    expect(result.description).toBe("line1\r\nline2\r\nline3");
  });

  it("unescapes standalone \\\\r", () => {
    const args = { description: "col1\\rcol2" };
    const result = unescapeRichTextFields(args);
    expect(result.description).toBe("col1\rcol2");
  });
});

// ─── extractSearchDirectives ────────────────────────────────────────

describe("extractSearchDirectives", () => {
  it("returns no directives for a plain query", () => {
    expect(extractSearchDirectives("label:project completed:false")).toEqual({
      sort: undefined,
      limit: undefined,
    });
  });

  it("extracts sort: field", () => {
    expect(extractSearchDirectives("label:project sort:createdAt").sort).toBe("createdAt");
  });

  it("combines sort: with sort-order:desc into a '-' prefix", () => {
    expect(extractSearchDirectives("sort:updatedAt sort-order:desc").sort).toBe("-updatedAt");
  });

  it("treats sort-order:asc as ascending (no prefix)", () => {
    expect(extractSearchDirectives("sort:title sort-order:asc").sort).toBe("title");
  });

  it("handles sort-order: appearing before sort:", () => {
    expect(extractSearchDirectives("sort-order:desc sort:due").sort).toBe("-due");
  });

  it("does not double-prefix an already-descending field", () => {
    expect(extractSearchDirectives("sort:-due sort-order:desc").sort).toBe("-due");
  });

  it("preserves field-name case and dotted paths", () => {
    expect(
      extractSearchDirectives("label:sprint sort:fieldValues.sprint_term.to sort-order:desc").sort
    ).toBe("-fieldValues.sprint_term.to");
  });

  it("extracts limit:", () => {
    expect(extractSearchDirectives("label:todo limit:10").limit).toBe(10);
  });

  it("ignores invalid or non-positive limit values", () => {
    expect(extractSearchDirectives("limit:abc").limit).toBeUndefined();
    expect(extractSearchDirectives("limit:0").limit).toBeUndefined();
    expect(extractSearchDirectives("limit:-5").limit).toBeUndefined();
  });

  it("first occurrence wins for repeated directives", () => {
    const result = extractSearchDirectives("sort:createdAt sort:title limit:5 limit:50");
    expect(result.sort).toBe("createdAt");
    expect(result.limit).toBe(5);
  });

  it("ignores sort-order: without a sort: field", () => {
    expect(extractSearchDirectives("label:project sort-order:desc").sort).toBeUndefined();
  });

  it("matches directives case-insensitively", () => {
    expect(extractSearchDirectives("Sort:due Sort-Order:DESC").sort).toBe("-due");
  });
});

// ─── list_tensions takes sort and nothing else ──────────────────────
// `order` predates `sort` and was kept parseable as a back-compat alias while being
// hidden from clients. It is gone now: it was unadvertised, so no client could send it,
// and the API side has since confirmed `order` was declared on thirteen routes and read
// by none of them. An unreachable alias for a name that never worked is not backward
// compatibility.

describe("nestr_list_tensions sorting", () => {
  it("has no order field left to parse", () => {
    const parsed = schemas.listTensions.parse({ nestId: "n1", sort: "-createdAt" });
    expect(parsed.sort).toBe("-createdAt");
    expect("order" in parsed).toBe(false);
  });

  it("advertises sort and not order", () => {
    const tool = toolDefinitions.find((t) => t.name === "nestr_list_tensions")!;
    const properties = (tool.inputSchema as { properties: Record<string, unknown> }).properties;
    expect(properties.sort).toBeDefined();
    expect(properties.order).toBeUndefined();
  });
});

// ─── comment placement ──────────────────────────────────────────────
// Nestr re-points a comment aimed at a message inside a DM onto the
// conversation, because DM threads are flat. The 200 body carries the
// corrected parentId, so the agent is told where its comment actually landed.

describe("commentPlacementNote", () => {
  it("reports the move when the server placed the comment elsewhere", () => {
    const note = commentPlacementNote("msg1", { _id: "c1", body: "hi", parentId: "conv1" });
    expect(note).toContain("conv1");
    expect(note).toContain("msg1");
  });

  it("is silent when the comment landed where it was aimed", () => {
    expect(commentPlacementNote("nest1", { _id: "c1", body: "hi", parentId: "nest1" })).toBeNull();
  });

  it("is silent when the response carries no parentId", () => {
    expect(commentPlacementNote("nest1", { _id: "c1", body: "hi" } as never)).toBeNull();
  });
});

describe("nextCursorOf", () => {
  it("reads the `after` cursor when asked, and not the other direction's", () => {
    const link = "https://app.nestr.io/api/nests/n1/members?limit=2&after=u2";
    expect(nextCursorOf(link, "after")).toBe("u2");
    expect(nextCursorOf(link)).toBeNull();
  });

  it("reads the before cursor out of a paging link", () => {
    expect(nextCursorOf("https://app.nestr.io/api/nests/n1/activity?limit=2&before=eyJkIjoiMjAyNiJ9")).toBe("eyJkIjoiMjAyNiJ9");
  });

  it("reads it out of a relative link as well", () => {
    expect(nextCursorOf("/api/nests/n1/activity?limit=2&before=abc")).toBe("abc");
  });

  it("is null without a next link, and for a link that carries no cursor", () => {
    expect(nextCursorOf(undefined)).toBeNull();
    expect(nextCursorOf("not a url")).toBeNull();
    expect(nextCursorOf("https://app.nestr.io/api/nests/n1/activity?limit=2")).toBeNull();
  });
});
