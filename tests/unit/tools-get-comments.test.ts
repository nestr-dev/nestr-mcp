import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleToolCall, schemas, toolDefinitions } from "../../src/tools/index.js";
import { NestrClient } from "../../src/api/client.js";

const PER_PAGE = 3;

function rows(count: number) {
  return Array.from({ length: count }, (_, i) => ({ _id: `c${i + 1}`, body: "a comment", replies: [] }));
}

describe("nestr_get_comments paging", () => {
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

  async function getComments(
    args: Record<string, unknown>,
    meta: Record<string, unknown> | undefined,
    rowCount: number,
  ): Promise<Record<string, unknown>> {
    const body = { status: "success", ...(meta ? { meta } : {}), data: rows(rowCount) };
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    });
    const result = await handleToolCall(client, "nestr_get_comments", { nestId: "nest1", ...args });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text as string);
    // The rows are always passed on untouched, whatever the paging signal says.
    expect(parsed.data).toHaveLength(rowCount);
    return parsed;
  }

  const meta = (page: number, extra: Record<string, unknown> = {}) => ({
    per_page: PER_PAGE, total: 8, page, total_pages: 3, ...extra,
  });
  const filtered = (page: number) => meta(page, { unreadFiltered: true });

  describe("without unread", () => {
    it("says hasMore and nextPage on the first page of more", async () => {
      const out = await getComments({}, meta(1), PER_PAGE);
      expect(out.hasMore).toBe(true);
      expect(out.nextPage).toBe(2);
    });

    it("says hasMore false on the last page, and offers no next page", async () => {
      const out = await getComments({ page: 3 }, meta(3), 2);
      expect(out.hasMore).toBe(false);
      expect(out).not.toHaveProperty("nextPage");
    });

    it("goes by the page count, not by the row count, when nothing was filtered", async () => {
      const out = await getComments({}, meta(1), 1);
      expect(out.hasMore).toBe(true);
      expect(out.nextPage).toBe(2);
    });

    it("claims nothing about paging when the response carried no meta", async () => {
      const out = await getComments({}, undefined, 0);
      expect(out).not.toHaveProperty("hasMore");
      expect(out).not.toHaveProperty("nextPage");
    });
  });

  // The route pages first and filters after, so page and total_pages count the
  // unfiltered thread. It orders each half toward its own end when the caller states no
  // order: newest first for unread, oldest first for read. In that order every match
  // comes before the first non-match, so a page the filter cut short is the last one
  // with anything on it.
  describe.each([
    { unread: true, sort: undefined },
    { unread: true, sort: "-createdAt" },
    { unread: false, sort: undefined },
    { unread: false, sort: "createdAt" },
  ])("unread: $unread, sort: $sort, matches first", ({ unread, sort }) => {
    it.each([0, 1, PER_PAGE - 1])(`stops at a short page (%i of ${PER_PAGE} rows)`, async (count) => {
      const out = await getComments({ unread, sort }, filtered(1), count);
      expect(out.hasMore).toBe(false);
      expect(out).not.toHaveProperty("nextPage");
    });

    it("goes on after a full page", async () => {
      const out = await getComments({ unread, sort, page: 2 }, filtered(2), PER_PAGE);
      expect(out.hasMore).toBe(true);
      expect(out.nextPage).toBe(3);
    });

    it("stops on the last page, full or not", async () => {
      const out = await getComments({ unread, sort, page: 3 }, filtered(3), PER_PAGE);
      expect(out.hasMore).toBe(false);
      expect(out).not.toHaveProperty("nextPage");
    });

    it("measures a page against the size the server used, not the limit asked for", async () => {
      const out = await getComments({ unread, sort, limit: 500 }, filtered(1), PER_PAGE);
      expect(out.hasMore).toBe(true);
      expect(out.nextPage).toBe(2);
    });

    it("never claims the end when the server did not say how big a page is", async () => {
      const unsized = { total: 8, page: 1, total_pages: 3, unreadFiltered: true };
      const out = await getComments({ unread, sort }, unsized, 0);
      expect(out.hasMore).not.toBe(false);
    });

    it("goes by the page count when the server did not filter", async () => {
      // A key that acts for nobody in particular has nothing to be unread: the route
      // answers the whole page, without the flag.
      const out = await getComments({ unread, sort }, meta(1), 1);
      expect(out.hasMore).toBe(true);
      expect(out.nextPage).toBe(2);
    });
  });

  // The other way around, the matches are on the later pages: a short or empty page says
  // nothing about what follows, and stopping there would hide all of them. An order by
  // anything else scatters them.
  describe.each([
    { unread: true, sort: "createdAt" },
    { unread: true, sort: "title" },
    { unread: false, sort: "-createdAt" },
    { unread: false, sort: "title" },
  ])("unread: $unread, sort: $sort, matches not first", ({ unread, sort }) => {
    it.each([0, 1])(`goes on after a short page (%i of ${PER_PAGE} rows)`, async (count) => {
      const out = await getComments({ unread, sort }, filtered(1), count);
      expect(out.hasMore).toBe(true);
      expect(out.nextPage).toBe(2);
    });

    it("stops on the last page", async () => {
      const out = await getComments({ unread, sort, page: 3 }, filtered(3), 1);
      expect(out.hasMore).toBe(false);
      expect(out).not.toHaveProperty("nextPage");
    });
  });

  describe("what the tool tells the model", () => {
    const tool = toolDefinitions.find((t) => t.name === "nestr_get_comments")!;
    const props = tool.inputSchema.properties as Record<string, { description: string }>;

    it("describes a page as top-level comments with their replies, and points at hasMore and nextPage", () => {
      const limitZod = schemas.getComments.shape.limit.description!;
      for (const text of [tool.description, props.limit.description, limitZod]) {
        expect(text).toMatch(/top-level comments/i);
        expect(text).toMatch(/replies/);
        expect(text).toContain("hasMore");
        expect(text).toContain("nextPage");
        expect(text).not.toContain("meta.total_pages");
      }
    });

    it("says unread looks at top-level comments, so a new reply under a read one is not in it", () => {
      for (const text of [tool.description, props.unread.description, schemas.getComments.shape.unread.description!]) {
        expect(text).toMatch(/new reply under (a comment|one) you have( already)? read/);
      }
    });

    it("says the order is not fixed without sort, and that createdAt runs oldest to newest", () => {
      expect(tool.description).toMatch(/without sort or unread the order is not fixed/i);
      for (const text of [tool.description, props.sort.description, schemas.getComments.shape.sort.description!]) {
        expect(text).toMatch(/createdAt/);
        expect(text).toMatch(/oldest/);
      }
    });
  });
});
