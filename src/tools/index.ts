/**
 * MCP Tools for Nestr
 * Defines all available tools and their handlers
 */

import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { NestrApiError, storageLabel, tokenFingerprint, unwrapList, type NestrClient, type Nest, type ScheduledChange, type ToolError, type ErrorCode, type ListEnvelope, type MaybeListEnvelope, type PostsEnvelope, type ConnectionListing, type PendingInstructionApproval, type SharedReach } from "../api/client.js";
import { appResources } from "../apps/index.js";
import { getCorrelationId } from "../util/request-context.js";
import { MODEL_IMAGE_MIME_TYPES, isImageMimeType, modelImageMimeType, normalizeMimeType } from "../util/image-types.js";
import { VERSION } from "../version.js";
import type { DiagnoseSnapshot } from "../util/diagnose.js";
import { PRIME_LABELS, PrimeLabelConflictError, validatePrimeLabels, ensureMeetingModifier } from "./validation.js";

// Tools exposed on the PUBLIC (unauthenticated) MCP surface. These three make
// zero authenticated Nestr API calls: nestr_help and nestr_diagnose never touch
// the API, and nestr_get_me is short-circuited to a guest payload in public mode
// (see _handleToolCall). Everything else stays behind auth on POST /mcp.
export const PUBLIC_TOOL_NAMES: ReadonlySet<string> = new Set([
  "nestr_help",
  "nestr_diagnose",
  "nestr_get_me",
]);

// Guest identity returned by nestr_get_me on the public surface. No Nestr API
// call is made — this is a fixed payload telling the agent it has product-help
// access only and how to unlock workspace tools.
export const PUBLIC_GUEST_ME = {
  authMode: "public",
  user: null,
  mode: "guest",
  hint: "Guest mode: product help only. Add AI credit / sign in for workspace tools.",
} as const;

// MCP Apps UI metadata for tools that can render in the completable list app.
// IMPORTANT: Only use for completable items (tasks, projects, todos, inbox items).
// Do NOT use for structural nests like roles, circles, metrics, policies, etc.
const completableListUi = { ui: { resourceUri: appResources.completableList.uri } };

// Sources for the completable list app - tells the UI which reorder API to use
type CompletableSource = "inbox" | "daily-plan" | "waiting" | "children" | "projects" | "search";

// Derive an unmissable paging signal from the envelope's own meta, so a reader
// does not have to divide total by per_page to notice the answer is partial.
// Absent entirely when meta says nothing about paging: a guess here would be
// worse than the silence it replaces.
function pageSignal(meta: unknown): { hasMore?: boolean; nextPage?: number } {
  if (!meta || typeof meta !== "object") return {};
  const { page, total_pages: totalPages } = meta as { page?: unknown; total_pages?: unknown };
  if (typeof page !== "number" || typeof totalPages !== "number") return {};
  return page < totalPages ? { hasMore: true, nextPage: page + 1 } : { hasMore: false };
}

// The posts route filters on read state after it pages, so page and total_pages count the
// unfiltered thread (it flags that with meta.unreadFiltered). Left alone, a walk over the
// unread comments goes on through pages that filter down to nothing.
// One read marker per nest splits the list by date, and the route orders newest first for
// unread and oldest first for read when no sort is given. In that order the matches all
// come first, so a page shorter than per_page is the last one holding any. In any other
// order the matches are on later pages or scattered, and only the page count can say stop.
function commentsPageSignal(
  comments: PostsEnvelope,
  asked: { unread?: boolean; sort?: string },
): { hasMore?: boolean; nextPage?: number } {
  const signal = pageSignal(comments.meta);
  if (!signal.hasMore || comments.meta?.unreadFiltered !== true) return signal;
  const matchesFirstSort = asked.unread ? "-createdAt" : "createdAt";
  if (asked.sort && asked.sort !== matchesFirstSort) return signal;
  const perPage = comments.meta.per_page;
  if (typeof perPage !== "number" || !Array.isArray(comments.data)) return signal;
  return comments.data.length < perPage ? { hasMore: false } : signal;
}

// Wrap a compacted response with title and source for the completable list app,
// keeping everything the API sent beside the rows.
//
// This used to return title/source/items and nothing else, which threw away
// `meta` (the real match count), `searchWarnings` (which filter the server could
// not apply), `links` and `linked`. A 50-row first page then read as the complete
// answer, and a mistyped filter came back as a larger, confident result with
// nothing to say the filter never ran. `status` is the only key dropped: it is
// always "success" here, since an error never reaches this helper. `title` and
// `source` are dropped for a different reason: they are this helper's contract
// with the list UI, naming the header it shows and the reorder endpoint it routes
// to, so an envelope key of the same name must not quietly take them over.
export function completableResponse(
  data: unknown,
  source: CompletableSource,
  title: string,
): { title: string; source: CompletableSource; items: unknown[] } & Record<string, unknown> {
  // Extract items array from different response shapes
  let items: unknown[];
  let head: Record<string, unknown> = {};
  if (Array.isArray(data)) {
    items = data;
  } else if (data && typeof data === "object" && "data" in data && Array.isArray((data as { data: unknown[] }).data)) {
    const {
      data: rows, status: _status, title: _title, source: _source, ...rest
    } = data as Record<string, unknown>;
    items = rows as unknown[];
    head = rest;
  } else {
    items = [];
  }
  // `items` last, for the reason the API's own buildListEnvelope gives for
  // putting `data` last: it is by far the largest part, and an agent runtime
  // that keeps only the head of a long response must not lose the part that
  // says the response is partial.
  return { title, source, ...head, ...pageSignal(head.meta), items };
}

// Fields to keep for compact list responses (reduces token usage)
const COMPACT_FIELDS = {
  // Common fields for all nests (includes fields needed by the completable list app).
  // `users` (the assignees) is not optional trim: without it every list response is
  // silently anonymous, so "which of these roles are mine?" or "who owns this project?"
  // has no answer in the data and a model fills the gap by guessing. It costs a short
  // id array per item and it is the difference between an answer and a fabrication.
  // `start`/`allDay` with `due` are the schedule: without them a span reads as a bare deadline.
  // `deleted`/`deletedAt` exist only on a deleted nest, so they cost nothing on a live
  // row. Without them a deleted:<range> search answered "which were deleted" but not
  // "when", and a row could not even say it was deleted: an agent asked how many went
  // in a period could filter by date and still not show a single date.
  // `type` and `template` exist only on a template node (the API marks every node
  // read through a template root with `template: { rootId, kind, scopeId }`), so they
  // cost nothing on a live row. Without them a template's children read as live work.
  base: [
    "_id", "title", "purpose", "completed", "labels", "path", "parentId", "ancestors", "description",
    "due", "start", "allDay", "users", "hints", "deleted", "deletedAt", "type", "template",
  ],
  // Nest rows only (nest, role, graph). `fields` is where a status, a channel id or
  // any custom value lives. The server sends it on list rows; dropping it here made
  // every row read as "no value", so a filter on a search row starved with no error.
  // Kept as sent, only when present, minus text tab bodies (see withoutTextTabs). A
  // label's `fields` is its schema, so those rows leave it out. A user row's `fields`
  // are its user-label values (`<labelId>.<code>`), which stay.
  // `snoozed` ({ until, label, hasTime? }) exists only on a nest the caller snoozed: without it a row
  // that left the daily plan or the Waiting list cannot say when it comes back.
  nest: ["fields", "snoozed"],
  // Additional fields for roles
  role: ["accountabilities", "domains", "connectors"],
  // Additional fields for users. `bot` and `assistant` are not optional trim:
  // stripping them makes an agent indistinguishable from a person in a list, and
  // "which of these can act on my own credentials for me" then has no answer in
  // the data at all. Two booleans per row.
  user: ["_id", "username", "profile", "bot", "assistant"],
  // Additional fields for labels
  label: ["_id", "title", "snoozable"],
  // Graph links: without these, a listing of both directions is rows that look identical.
  graph: ["relation", "direction"],
};

// Strip verbose fields from API responses for list operations
export function compactResponse<T>(
  // ListEnvelope rather than an inline `{ status: string; ... }`: the inline one
  // required `status`, which no caller here can promise, since this takes a body
  // the API sent. Nothing below reads `status` — the wrapped branch turns on
  // `data` being an array — so requiring it only refused bodies it handles fine.
  data: MaybeListEnvelope<T> | T,
  type: "nest" | "role" | "user" | "label" | "graph" = "nest"
): Partial<T>[] | ListEnvelope<Partial<T>> | T {
  // Handle wrapped response: { status, meta, data: [...] }
  if (data && typeof data === "object" && "data" in data && Array.isArray((data as { data: unknown }).data)) {
    const wrapped = data as ListEnvelope<T>;
    return {
      ...wrapped,
      data: compactResponse(wrapped.data, type) as Partial<T>[],
    };
  }

  // Guard: if not an array, return as-is
  if (!Array.isArray(data)) {
    return data;
  }

  const allowedFields = new Set([
    ...COMPACT_FIELDS.base,
    ...(type === "label" ? [] : COMPACT_FIELDS.nest),
    ...(type === "role" ? COMPACT_FIELDS.role : []),
    ...(type === "user" ? COMPACT_FIELDS.user : []),
    ...(type === "label" ? COMPACT_FIELDS.label : []),
    ...(type === "graph" ? COMPACT_FIELDS.graph : []),
  ]);

  return data.map((item) => {
    const compact: Partial<T> = {};
    for (const key of Object.keys(item as object)) {
      if (!allowedFields.has(key)) continue;
      const value = (item as Record<string, unknown>)[key];
      if (key === "fields") {
        const fields = withoutTextTabs(value);
        if (fields) (compact as Record<string, unknown>).fields = fields;
      } else {
        (compact as Record<string, unknown>)[key] = value;
      }
    }
    return compact;
  });
}

// The server copies each text tab's body into `fields` as `<tabId>_texttab`: meeting
// notes or a spec, as long as it was written. Fine on one nest, a document per row on
// a list. Undefined when nothing else is left.
function withoutTextTabs(fields: unknown): unknown {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return fields;
  const kept = Object.fromEntries(
    Object.entries(fields).filter(([key]) => { return !key.endsWith("_texttab"); }),
  );
  return Object.keys(kept).length > 0 ? kept : undefined;
}

// URL-to-tool mapping for hint enrichment.
// The Nestr API returns hints with relative URLs (e.g., "/nests/abc123/children?search=...").
// This maps those URL patterns to MCP tool calls so models can act on hints directly.
// Note: patterns are tried in order — more specific patterns must come before catch-alls.
const HINT_URL_PATTERNS: Array<{
  pattern: RegExp;
  tool: string;
  // Values are not all strings: a tool that declares z.boolean() rejects "true".
  params: (match: RegExpMatchArray, searchParams: URLSearchParams, workspaceId?: string) => Record<string, unknown>;
}> = [
  // /nests/{id}/children?search=... → nestr_search with in:{id} scoped query
  {
    pattern: /^\/nests\/([^/]+)\/children$/,
    tool: "nestr_search",
    params: (m, sp, workspaceId) => {
      const search = sp.get("search") || "";
      const result: Record<string, string> = { query: `in:${m[1]} ${search}`.trim() };
      if (workspaceId) result.workspaceId = workspaceId;
      return result;
    },
  },
  // /nests/{id}/search?search=... → nestr_search scoped to that nest with in:{id}
  {
    pattern: /^\/nests\/([^/]+)\/search$/,
    tool: "nestr_search",
    params: (m, sp, workspaceId) => {
      const search = sp.get("search") || "";
      const result: Record<string, string> = { query: `in:${m[1]} ${search}`.trim() };
      if (workspaceId) result.workspaceId = workspaceId;
      return result;
    },
  },
  // /workspaces/{id}/search?search=... → nestr_search at workspace scope
  {
    pattern: /^\/workspaces\/([^/]+)\/search$/,
    tool: "nestr_search",
    params: (m, sp) => ({ workspaceId: m[1], query: sp.get("search") || "" }),
  },
  // Direct-message hints. The unread hint on a thread carries the endpoint that answers
  // it, so these turn "3 posts you have not read" into the one call that lists them
  // rather than a URL the model has to hand-assemble.
  // /users/me/dm/{t}/posts → nestr_get_dm_posts (before the thread pattern)
  {
    pattern: /^\/users\/me\/dm\/([^/]+)\/posts$/,
    tool: "nestr_get_dm_posts",
    params: (m, sp) => {
      const result: Record<string, unknown> = { threadId: m[1] };
      const unread = sp.get("unread");
      if (unread) result.unread = unread === "true";
      return result;
    },
  },
  // /users/me/dm/{t} → nestr_get_dm_thread (after the deeper pattern above)
  {
    pattern: /^\/users\/me\/dm\/([^/]+)$/,
    tool: "nestr_get_dm_thread",
    params: (m, sp) => {
      const result: Record<string, unknown> = { threadId: m[1] };
      const unread = sp.get("unread");
      if (unread) result.unread = unread === "true";
      return result;
    },
  },
  // /posts/{id}/read → nestr_mark_post_read. Carried by the unread_posts hint that
  // nests/{id}/posts returns, so acknowledging what you just read is one call.
  {
    pattern: /^\/posts\/([^/]+)\/read$/,
    tool: "nestr_mark_post_read",
    params: (m) => ({ postId: m[1] }),
  },
  // /nests/{id}/posts → nestr_get_comments
  { pattern: /^\/nests\/([^/]+)\/posts$/, tool: "nestr_get_comments", params: (m) => ({ nestId: m[1] }) },
  // /nests/{id}/files → nestr_get_nest_files
  { pattern: /^\/nests\/([^/]+)\/files$/, tool: "nestr_get_nest_files", params: (m) => ({ nestId: m[1] }) },
  // /nests/{id}/tensions → nestr_list_tensions
  { pattern: /^\/nests\/([^/]+)\/tensions$/, tool: "nestr_list_tensions", params: (m) => ({ nestId: m[1] }) },
  // /nests/{id} → nestr_get_nest (must be last — catches all /nests/{id} patterns)
  { pattern: /^\/nests\/([^/]+)$/, tool: "nestr_get_nest", params: (m) => ({ nestId: m[1] }) },
];

// Type-based overrides for hints where the URL alone doesn't lead to an
// actionable follow-up. Consulted BEFORE HINT_URL_PATTERNS in enrichHints —
// when a type is registered here, this mapping wins.
//
// Example: `no_strategy` on a circle has url `/nests/{id}`, which would
// otherwise resolve to `nestr_get_nest` — a no-op for the caller who already
// has the nest. The actionable follow-up is setting the strategy field via
// `nestr_update_nest`, which we surface here with a fields example so admins
// can act on the hint in one call.
type HintTypeToolCall = {
  tool: string;
  params: Record<string, unknown>;
};
const HINT_TYPE_TOOL_CALLS: Record<
  string,
  (nest: Record<string, unknown>) => HintTypeToolCall | null
> = {
  // Raised by POST /connectors when a hand-written url points at a vendor the
  // deployment ships a template for. The follow-up is to look at the template,
  // not to re-register blindly: the connector just created may be exactly what
  // the caller wanted, and only they can say. The hint carries its own ids, so
  // this works on a catalog entry rather than needing nest ancestors.
  connector_template_available(record) {
    const hints = (record.hints as Array<Record<string, unknown>> | undefined) || [];
    const hint = hints.find((h) => { return h.type === "connector_template_available"; });
    const workspaceId = (hint && hint.workspaceId) || record.workspaceId;
    if (!workspaceId) return null;
    return {
      tool: "nestr_list_connector_templates",
      params: { workspaceId },
    };
  },
  // Raised by GET /connector-templates on the response that LISTS them, because
  // listing turned out not to be enough. A caller that could see the Xero
  // template still hand-built a connector from what the template told it, and a
  // hand-built copy carries no settingsKey, no OAuth client and whatever
  // endpoint the model believed, so it authorises and then fails at first use.
  // The follow-up here is the register call itself, pre-filled with the template
  // id, so using the template is one call rather than a thing to remember.
  connector_template_create(record) {
    const hints = (record.hints as Array<Record<string, unknown>> | undefined) || [];
    const hint = hints.find((h) => { return h.type === "connector_template_create"; });
    if (!hint) return null;
    const workspaceId = hint.workspaceId || record.workspaceId;
    if (!workspaceId) return null;
    const ids = (hint.templateIds as string[] | undefined) || [];
    return {
      tool: "nestr_register_connector",
      params: {
        workspaceId,
        templateId: ids.length === 1 ? ids[0] : "<id of the template you want, from this list>",
      },
    };
  },
  no_strategy(nest) {
    const nestId = nest._id as string | undefined;
    if (!nestId) return null;
    const labels = (nest.labels as string[] | undefined) || [];
    const isAnchorCircle = labels.includes("circleplus-anchor-circle")
      || labels.includes("anchor-circle");
    const fieldKey = isAnchorCircle ? "anchor-circle.strategy" : "circle.strategy";
    return {
      tool: "nestr_update_nest",
      params: {
        nestId,
        fields: { [fieldKey]: "<strategy statement — what this circle prioritises now vs. defers>" },
      },
    };
  },
  // `purpose` is a first-class nest field, so there is no per-label field key to pick;
  // only the example text differs between a role and a circle.
  no_purpose(nest) {
    const nestId = nest._id as string | undefined;
    if (!nestId) return null;
    const labels = (nest.labels as string[] | undefined) || [];
    const isRole = labels.includes("circleplus-role") || labels.includes("role");
    return {
      tool: "nestr_update_nest",
      params: {
        nestId,
        purpose: isRole
          ? "<purpose statement: why this role exists and the future state it works towards>"
          : "<purpose statement: the north star every role and project here traces back to>",
      },
    };
  },
};

// Guidance for hints where the label says WHAT happened but a model reliably gets the
// follow-up wrong. Added to the hint as `guidance` by enrichHints.
//
// The instruction-approval pair is the case that earned this. A role connector held back
// on scheduled runs looks, from the outside, like a broken connection, and the obvious
// moves are all wrong: reconnecting as the wrong person, changing the connector's or the
// tool's own settings, or the agent trying to approve for someone. What releases it is a
// person in the connector's audience approving, and saying that once here is cheaper than
// every caller rediscovering it. Kept short: a listing carries one copy per nest.
export const HINT_TYPE_GUIDANCE: Record<string, string> = {
  connector_awaiting_instruction_approval:
    "The credential is fine and changing the connector's or the tool's own settings will not help: "
    + "Nestr withholds it on scheduled runs (runs nobody started) because this role's instructions were "
    + "edited by someone outside the connector's audience, or by an author Nestr cannot name. Manual runs "
    + "still get it. Only a PERSON releases it: someone the connector is shared with, or a workspace admin, "
    + "presses Approve on the request comment (`url`, or `connectors[].commentUrl`) or on the role page; a "
    + "reconnect by someone it is shared with also counts as approving (a reconnect by anyone else does "
    + "not). Approving re-runs the paused run. You cannot approve on anyone's behalf: tell the person you "
    + "are helping, name `connectors[].approvers` as who can, and give them the link.",
  connector_paused_by_instruction_edit:
    "Your edit was saved. Tell the person you are helping, once, in this reply: the connectors named here "
    + "will now be withheld on scheduled runs of these roles until someone they are shared with, or a "
    + "workspace admin, approves the new instructions. Manual runs still work. The next scheduled run posts "
    + "an Approve request on the item; approving there or on the role page, or a reconnect by someone it is "
    + "shared with, releases it. You cannot approve it yourself, and changing the connector's settings does "
    + "not help.",
};

/**
 * Single endpoint object the API returns inside hint.endpoints.
 * `body_example` is intentionally snake_case — it's a passthrough from the API.
 */
export interface ApiHintEndpoint {
  purpose: string;
  method: string;
  path: string;
  body_example?: Record<string, unknown>;
}

/**
 * Per-endpoint MCP-tool guidance produced by translateEndpoint.
 * Field names follow this codebase's camelCase convention (e.g. `toolCall`).
 */
export interface EnrichedToolCall {
  tool: string;
  purpose: string;
  parametersExample: Record<string, unknown>;
  notes?: string;
}

interface Hint {
  type: string;
  label: string;
  severity: string;
  count?: number;
  url?: string;
  detail?: string;
  helpTopic?: string;
  // Carried by the instruction-approval hints: which role connectors are held back, where
  // each was asked about, and (on the read-side hint) who can approve it. Passed through.
  connectors?: Array<Record<string, unknown>>;
  // Added here, not by Nestr: what the model should do with a hint whose label alone
  // does not say it. Survives `hints: 'summary'`, which drops `detail`.
  guidance?: string;
  endpoints?: ApiHintEndpoint[];
  lastPost?: string;
  readAt?: string;
  // The `tabs`, `settings` and `insights` hints carry where a PERSON can be sent in the web app —
  // which tabs this viewer can open on this nest, and the URL for each. There is no tool
  // call to translate them into and there should not be: the answer is a link to hand
  // over, not an API call to make. Nestr sends these absolute, host and all, so nothing
  // here rewrites them; the field is declared so a reader can see the passthrough is
  // deliberate rather than an oversight.
  tabs?: { id: string; title: string; url: string }[];
  toolCall?: { tool: string; params: Record<string, unknown> };
  toolCalls?: EnrichedToolCall[];
}

/**
 * Mapping table for hint.endpoints → MCP tool calls.
 *
 * Each entry pairs an API route (method + path regex) with the MCP tool that
 * wraps it, plus the names for the path-capture groups and the set of body
 * fields that map 1:1 to tool parameters. `extraParams` injects fixed values
 * (e.g. removeNest:true) when the route's tool needs them to disambiguate
 * multiple operations behind one tool name.
 *
 * Add new mappings here as the API surfaces additional hint endpoints.
 */
interface EndpointToolMapping {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  pattern: RegExp;
  tool: string;
  /** Names assigned to capture groups, in order (e.g. ['nestId', 'tensionId']). */
  pathParamNames: readonly string[];
  /** Body fields recognized by the tool — anything else falls into `notes`. */
  bodyParams: ReadonlySet<string>;
  /** Fixed args added to parametersExample (e.g. { removeNest: true }). */
  extraParams?: Record<string, unknown>;
  /**
   * Query-string params the tool accepts, as `queryKey -> toolParamName`. A hint endpoint
   * may carry a query (the unread hints do: `.../threads?unread=true`), and without this
   * the value would be dropped and the suggested call would fetch everything instead of
   * the thing the hint pointed at.
   *
   * The rename matters: the route spells it `?user=`, the tool calls it `withUser`, and
   * emitting the URL's spelling would produce a call the tool's schema rejects.
   */
  queryParams?: Readonly<Record<string, string>>;
  /** Tool params (from path or query) that the tool takes as numbers when the URL value is all digits. */
  numericParams?: ReadonlySet<string>;
}

const HINT_ENDPOINT_TOOL_MAPPINGS: readonly EndpointToolMapping[] = [
  // Direct messages. The unread hints on a container and a thread each carry the endpoint
  // that answers them, so these turn "3 threads you have not read" into the one call that
  // lists them. Deeper routes first: the patterns are tried in order.
  // Support queues. Sibling of the DM routes, so these sit alongside them.
  {
    method: "GET",
    pattern: /^\/users\/me\/queues\/([^/]+)\/threads\/?$/,
    tool: "nestr_list_queue_threads",
    pathParamNames: ["key"],
    bodyParams: new Set([]),
    queryParams: { unread: "unread" },
  },
  {
    method: "GET",
    pattern: /^\/users\/me\/queues\/?$/,
    tool: "nestr_list_queues",
    pathParamNames: [],
    bodyParams: new Set([]),
  },
  {
    method: "GET",
    pattern: /^\/users\/me\/dm\/([^/]+)\/posts\/?$/,
    tool: "nestr_get_dm_posts",
    pathParamNames: ["threadId"],
    bodyParams: new Set([]),
    queryParams: { unread: "unread", depth: "depth" },
  },
  {
    method: "POST",
    pattern: /^\/users\/me\/dm\/([^/]+)\/posts\/?$/,
    tool: "nestr_post_dm_message",
    pathParamNames: ["threadId"],
    bodyParams: new Set(["body"]),
  },
  {
    method: "POST",
    pattern: /^\/users\/me\/dm\/([^/]+)\/escalate\/?$/,
    tool: "nestr_escalate_to_support",
    pathParamNames: ["threadId"],
    bodyParams: new Set(["reason"]),
  },
  {
    method: "GET",
    pattern: /^\/users\/me\/dm\/([^/]+)\/?$/,
    tool: "nestr_get_dm_thread",
    pathParamNames: ["threadId"],
    bodyParams: new Set([]),
    queryParams: { unread: "unread" },
  },
  {
    method: "PATCH",
    pattern: /^\/users\/me\/dm\/([^/]+)\/?$/,
    tool: "nestr_update_dm_thread",
    pathParamNames: ["threadId"],
    bodyParams: new Set(["title", "completed", "users"]),
  },
  {
    method: "POST",
    pattern: /^\/users\/me\/dm\/?$/,
    tool: "nestr_start_dm_thread",
    pathParamNames: [],
    bodyParams: new Set(["user", "title"]),
  },
  {
    method: "GET",
    pattern: /^\/users\/me\/dm\/?$/,
    tool: "nestr_list_dms",
    pathParamNames: [],
    bodyParams: new Set([]),
    // The route spells the filter ?user=, the tool calls it withUser. unread now belongs
    // here too: the listing is the threads themselves, so "what have I not read" is
    // answered by this call rather than by a container's own threads route.
    queryParams: { user: "withUser", unread: "unread" },
  },
  // Carried by the unread_posts hint on nests/{id}/posts, so acknowledging what you just
  // read is one call. Works for any post, not only a DM.
  {
    method: "POST",
    pattern: /^\/posts\/([^/]+)\/read\/?$/,
    tool: "nestr_mark_post_read",
    pathParamNames: ["postId"],
    bodyParams: new Set([]),
  },
  {
    method: "POST",
    pattern: /^\/nests\/?$/,
    tool: "nestr_create_nest",
    pathParamNames: [],
    bodyParams: new Set([
      "parentId", "title", "description", "purpose", "labels",
      "fields", "users", "accountabilities", "domains", "workspaceId",
      // Templates: apply, author, capture, copy.
      "template", "type", "source", "dryRun", "followTemplate",
      "governanceOnly", "includeUsers", "includeComments",
    ]),
  },
  {
    method: "GET",
    pattern: /^\/nests\/([^/]+)\/templates\/?$/,
    tool: "nestr_list_templates",
    pathParamNames: ["nestId"],
    bodyParams: new Set([]),
    queryParams: { label: "label" },
  },
  {
    method: "POST",
    pattern: /^\/nests\/([^/]+)\/tensions\/?$/,
    tool: "nestr_create_tension",
    pathParamNames: ["nestId"],
    bodyParams: new Set(["title", "description", "feeling", "needs"]),
  },
  {
    method: "POST",
    pattern: /^\/nests\/([^/]+)\/tensions\/([^/]+)\/parts\/?$/,
    tool: "nestr_add_tension_part",
    pathParamNames: ["nestId", "tensionId"],
    bodyParams: new Set([
      "_id", "title", "labels", "description", "purpose",
      "parentId", "users", "due", "accountabilities", "domains", "connectors",
      "role", // operational output: the role the work is asked of
      "roleId", // election mode
      "template", // propose from a template
    ]),
  },
  // PATCH /parts (body has _id) — propose a change to an existing item.
  // Same tool as POST /parts (which proposes a new item); the _id discriminates.
  {
    method: "PATCH",
    pattern: /^\/nests\/([^/]+)\/tensions\/([^/]+)\/parts\/?$/,
    tool: "nestr_add_tension_part",
    pathParamNames: ["nestId", "tensionId"],
    bodyParams: new Set([
      "_id", "title", "labels", "description", "purpose",
      "parentId", "users", "due", "accountabilities", "domains", "connectors",
      "role",
    ]),
  },
  // DELETE /parts (body has _id) — propose deletion of an existing item.
  // Same tool, with removeNest:true to disambiguate from a change proposal.
  {
    method: "DELETE",
    pattern: /^\/nests\/([^/]+)\/tensions\/([^/]+)\/parts\/?$/,
    tool: "nestr_add_tension_part",
    pathParamNames: ["nestId", "tensionId"],
    bodyParams: new Set(["_id"]),
    extraParams: { removeNest: true },
  },
  {
    method: "DELETE",
    pattern: /^\/nests\/([^/]+)\/tensions\/([^/]+)\/?$/,
    tool: "nestr_delete_tension",
    pathParamNames: ["nestId", "tensionId"],
    bodyParams: new Set([]),
  },
  // Recurrence. One occurrence (`/recurrence/:instant`) before the series routes.
  {
    method: "DELETE",
    pattern: /^\/nests\/([^/]+)\/recurrence\/([^/]+)\/?$/,
    tool: "nestr_skip_occurrence",
    pathParamNames: ["nestId", "instant"],
    bodyParams: new Set([]),
    queryParams: { scope: "scope" },
    numericParams: new Set(["instant"]),
  },
  {
    method: "PATCH",
    pattern: /^\/nests\/([^/]+)\/recurrence\/([^/]+)\/?$/,
    tool: "nestr_update_occurrence",
    pathParamNames: ["nestId", "instant"],
    bodyParams: new Set([
      "title", "description", "purpose", "parentId", "labels",
      "fields", "users", "data", "due", "completed",
    ]),
    numericParams: new Set(["instant"]),
  },
  {
    method: "GET",
    pattern: /^\/nests\/([^/]+)\/recurrence\/?$/,
    tool: "nestr_list_occurrences",
    pathParamNames: ["nestId"],
    bodyParams: new Set([]),
    queryParams: { direction: "direction", cursor: "cursor", limit: "limit" },
    numericParams: new Set(["cursor", "limit"]),
  },
  {
    method: "DELETE",
    pattern: /^\/nests\/([^/]+)\/recurrence\/?$/,
    tool: "nestr_delete_series",
    pathParamNames: ["nestId"],
    bodyParams: new Set([]),
  },
];

/**
 * Strip optional host + /api prefix so we match against canonical routes, and split the
 * query off: the patterns describe paths, so a trailing `?unread=true` would stop every
 * one of them matching.
 */
function normalizeEndpointPath(path: string): { path: string; search: URLSearchParams } {
  const hostStripped = path.replace(/^https?:\/\/[^/]+/, "");
  const [rawPath, queryString] = hostStripped.split("?");
  return {
    path: rawPath.replace(/^\/api(?=\/)/, ""),
    search: new URLSearchParams(queryString || ""),
  };
}

/**
 * Translate one API hint endpoint into an MCP tool-call suggestion.
 * Returns null for routes we don't have a mapping for — never guesses a tool.
 */
export function translateEndpoint(endpoint: ApiHintEndpoint): EnrichedToolCall | null {
  if (!endpoint || typeof endpoint !== "object") return null;
  const method = (endpoint.method || "").toUpperCase();
  if (!method) return null;
  const { path, search } = normalizeEndpointPath(endpoint.path || "");

  for (const mapping of HINT_ENDPOINT_TOOL_MAPPINGS) {
    if (mapping.method !== method) continue;
    const match = path.match(mapping.pattern);
    if (!match) continue;

    const parametersExample: Record<string, unknown> = {};
    mapping.pathParamNames.forEach((name, i) => {
      parametersExample[name] = match[i + 1];
    });
    // "true"/"false" become booleans: every tool that takes one of these declares it as a
    // boolean, and a string would fail schema validation on the suggested call.
    if (mapping.queryParams) {
      for (const [key, value] of search.entries()) {
        const paramName = mapping.queryParams[key];
        if (!paramName) continue;
        parametersExample[paramName] =
          value === "true" || value === "false" ? value === "true" : value;
      }
    }
    // An instant or a limit arrives as URL text; only an all-digit value is a number
    // (a cursor may also be an ISO date, which stays a string).
    mapping.numericParams?.forEach((name) => {
      const value = parametersExample[name];
      if (typeof value === "string" && /^-?\d+$/.test(value)) parametersExample[name] = Number(value);
    });
    if (mapping.extraParams) Object.assign(parametersExample, mapping.extraParams);

    const droppedFields: string[] = [];
    const body = endpoint.body_example;
    if (body && typeof body === "object" && !Array.isArray(body)) {
      for (const [key, value] of Object.entries(body)) {
        if (mapping.bodyParams.has(key)) {
          parametersExample[key] = value;
        } else {
          droppedFields.push(key);
        }
      }
    }

    const toolCall: EnrichedToolCall = {
      tool: mapping.tool,
      purpose: endpoint.purpose,
      parametersExample,
    };
    if (droppedFields.length > 0) {
      toolCall.notes =
        `Body fields not exposed by ${mapping.tool} (set these manually if needed): ` +
        droppedFields.join(", ");
    }
    return toolCall;
  }

  return null;
}

// Hints a write route put on its response ENVELOPE ({ status, data, hints }), lifted out and
// enriched so a model sees them beside the write's message rather than buried in `nest`.
// PUT/PATCH nests/:id answers this way when an edit to instructions (title, description,
// purpose) changes what a role's agents may use; that is advice about the write the model
// has to pass on now, not something to find later. `rest` is the response without them.
export function writeEnvelopeHints(result: unknown): { hints?: Hint[]; rest: unknown; tellThePerson?: string } {
  if (!result || typeof result !== "object" || Array.isArray(result)) return { rest: result };
  const envelope = result as Record<string, unknown>;
  // Only an envelope: a bare nest's own `hints` are about the nest, and stay on it.
  if (!("data" in envelope) || !Array.isArray(envelope.hints) || envelope.hints.length === 0) {
    return { rest: result };
  }
  const { hints: raw, ...rest } = envelope;
  const hints = (enrichHints({ hints: raw }) as { hints: Hint[] }).hints;
  const paused = hints.filter((hint) => { return hint.type === "connector_paused_by_instruction_edit"; });
  return {
    hints,
    rest,
    ...(paused.length
      ? { tellThePerson: paused.map((hint) => { return hint.label; }).join(" ") }
      : {}),
  };
}

// The result of an update, with any write-time hints lifted to the top (see above).
function updatedNestResult(nest: unknown): Record<string, unknown> {
  const { hints, rest, tellThePerson } = writeEnvelopeHints(nest);
  return {
    message: tellThePerson
      ? "Nest updated successfully. Before anything else, tell the person you are helping what this edit paused (see tellThePerson)."
      : "Nest updated successfully",
    _id: writtenId(nest),
    ...(tellThePerson ? { tellThePerson } : {}),
    ...(hints ? { hints } : {}),
    nest: rest,
  };
}

// What a connection row with pendingInstructionApprovals means, said once per row that has
// them. The row's `health` still reads as working, because manual runs do work, so without
// this the one thing wrong with the connector is an array a model has to interpret.
export const INSTRUCTION_APPROVAL_NOTE =
  "Held back on scheduled runs until someone this connector is shared with, or a workspace admin, "
  + "approves the role's latest instructions (they were edited by someone outside its audience, or by an "
  + "author Nestr cannot name). The credential is fine, manual runs still work, and changing the "
  + "connector's settings will not release it. To release it, a person opens commentUrl and presses "
  + "Approve (or uses Approve on the role page), or someone it is shared with reconnects it. Approving "
  + "re-runs the paused run. canApprove says whether you, the caller, are in its audience; an agent "
  + "cannot approve on a person's behalf, so tell the person you are helping and give them the link.";

// A page path made a link a person can click; anything already absolute is left as it is.
function absoluteWebUrl(path: string | null | undefined): string | null {
  if (!path) return null;
  return path.startsWith("/") ? `${NESTR_WEB_BASE}${path}` : path;
}

// The instruction-approval hints tell the model to hand over these links, so they must be clickable
// whether the API sent them absolute or as app paths.
const INSTRUCTION_APPROVAL_HINT_TYPES = new Set([
  "connector_awaiting_instruction_approval",
  "connector_paused_by_instruction_edit",
]);

// Each pending approval's ask-comment path made absolute, so it is a link to hand over, and
// the note above added to every row that has any. Rows without are returned untouched.
export function withInstructionApprovalNotes<T>(connections: T): T {
  if (!Array.isArray(connections)) return connections;
  return connections.map((row) => {
    const pending = row && (row as ConnectionListing).pendingInstructionApprovals;
    if (!Array.isArray(pending) || pending.length === 0) return row;
    return {
      ...row,
      instructionApprovalNote: INSTRUCTION_APPROVAL_NOTE,
      pendingInstructionApprovals: pending.map((entry: PendingInstructionApproval) => {
        return { ...entry, commentUrl: absoluteWebUrl(entry.commentUrl || entry.commentPath) };
      }),
    };
  }) as T;
}

// The id of the object a write tool just created or updated. REST writes answer
// { status, data: <object> }, a few client methods unwrap that, and the
// self-organization routes can answer with a list, so look in each place, and only
// there: one envelope level down and no further. A nest's own `data` store and its
// `fields` hold objects too, and a peel that kept descending would land in one of them.
export function writtenId(result: unknown): string | undefined {
  const own = idOf(result);
  if (own !== undefined) return own;
  const top = Array.isArray(result) ? result[0] : result;
  return top && typeof top === "object" ? idOf((top as { data?: unknown }).data) : undefined;
}

function idOf(value: unknown): string | undefined {
  const obj = Array.isArray(value) ? value[0] : value;
  if (!obj || typeof obj !== "object") return undefined;
  const id = (obj as { _id?: unknown })._id;
  return typeof id === "string" ? id : undefined;
}

// Nestr re-points a comment aimed at a message inside a DM onto the conversation, since
// DM threads are flat. The created post carries the parent it actually landed on, so say
// so when it differs from the id the caller passed.
export function commentPlacementNote(
  requestedNestId: string,
  post: { parentId?: string; data?: { parentId?: string } } | null | undefined
): string | null {
  // POST /nests/:id/posts answers { status, data: <post> }; a bare post is accepted too.
  const landedOn = post?.data?.parentId ?? post?.parentId;
  if (!landedOn || landedOn === requestedNestId) return null;
  return (
    `Placed on ${landedOn}, not the ${requestedNestId} you passed. ` +
    `Nestr moves a comment aimed at a message inside a direct message onto the ` +
    `conversation, because DM threads are flat. Use ${landedOn} for further replies here.`
  );
}

// Enrich hints with tool call parameters so models can act on hints directly.
// Extracts workspaceId from nest ancestors (last element) for search-based hints.
// Canonical web URL for a nest in the Nestr app.
// Pattern: /n/{parentId}/{id} when a parent context is known, /n/{id} otherwise.
// Parent 'inbox' is treated as no parent — inbox is not a navigable container.
//
// The host comes from the API base this server was pointed at, because these URLs are
// handed to a person and have to open on the Nestr they are using. Hardcoding the
// production host meant a self-hosted or local deployment answered with app.nestr.io
// links for nests that only exist on their own server — a wrong link, confidently given,
// which is the failure this whole area keeps producing. Hint URLs do not need this:
// Nestr sends those absolute already. This is for the URLs this server mints itself.
export function nestrWebBase(apiBase?: string): string {
  const base = apiBase || "https://app.nestr.io/api";
  return base.replace(/\/api\/?$/, "").replace(/\/+$/, "") || "https://app.nestr.io";
}

const NESTR_WEB_BASE = nestrWebBase(process.env.NESTR_API_BASE);

/**
 * Turn the tool-level `hints` argument into what the API should be sent.
 *
 * `false` means none. A level passes through. `undefined` and `true` both take the
 * caller-appropriate default, which differs by call shape on purpose: a single read
 * wants the teaching prose, a listing wants it once from nestr_help rather than once
 * per row.
 */
export function resolveHintLevel(
  value: boolean | "full" | "summary" | undefined,
  fallback: "full" | "summary",
): "full" | "summary" | false {
  if (value === false) return false;
  if (value === "full" || value === "summary") return value;
  return fallback;
}

/**
 * Append `strict:true` unless the caller already asked for it.
 *
 * Without it an unrecognised operator, label or field filter is silently dropped and the
 * search returns a broader result that looks like a real answer. That is fine for
 * browsing and wrong for counting, so the tool exposes it as a flag rather than making
 * every caller remember the operator.
 */
export function withStrict(query: string, strict?: boolean): string {
  if (!strict) return query;
  if (/(^|\s)strict:true(\s|$)/i.test(query)) return query;
  return `${query} strict:true`;
}

interface ApiSpecFilter {
  search?: string;
  path?: string;
}

/**
 * Reduce an OpenAPI document to something a model can read.
 *
 * The whole document is far too large to return, and returning nothing useful is how a
 * caller ends up guessing whether an endpoint exists. So: an operation index by default,
 * one operation in full when asked for by path, and a keyword filter in between. The
 * counts matter as much as the rows — "0 of 94 operations match 'duration'" is the
 * answer to "does the API store meeting duration", and it is a real negative rather than
 * a failed search.
 */
export function summariseApiSpec(spec: Record<string, unknown>, filter: ApiSpecFilter = {}): unknown {
  const paths = (spec?.paths || {}) as Record<string, Record<string, { summary?: string; description?: string }>>;
  const allPaths = Object.keys(paths);

  if (filter.path) {
    const match = allPaths.find((p) => { return p === filter.path; })
      || allPaths.find((p) => { return p.toLowerCase() === filter.path!.toLowerCase(); });
    if (!match) {
      return {
        found: false,
        requested: filter.path,
        totalPaths: allPaths.length,
        note: "No such path in this deployment's spec. This is a definitive negative, not a failed lookup.",
        // Intentionally broad rather than precise: the first path segment, so
        // `/nests/{id}/nonsense` suggests everything under `/nests/`. A caller who got the
        // path wrong usually has the resource right, and a wide list they can scan beats a
        // narrow one that misses the route they meant. Capped so it stays readable.
        didYouMean: allPaths.filter((p) => { return p.includes(filter.path!.split("/")[1] || ""); }).slice(0, 10),
      };
    }
    return { found: true, path: match, operations: paths[match] };
  }

  const rows: { method: string; path: string; summary: string }[] = [];
  for (const p of allPaths) {
    for (const [method, op] of Object.entries(paths[p] || {})) {
      if (typeof op !== "object" || op === null) continue;
      const summary = (op.summary || op.description || "").split("\n")[0].slice(0, 160);
      rows.push({ method: method.toUpperCase(), path: p, summary });
    }
  }

  const needle = filter.search?.toLowerCase();
  const matched = needle
    ? rows.filter((r) => {
      return r.path.toLowerCase().includes(needle) || r.summary.toLowerCase().includes(needle);
    })
    : rows;

  return {
    totalOperations: rows.length,
    matchedOperations: matched.length,
    ...(needle ? { query: filter.search } : {}),
    ...(needle && matched.length === 0
      ? { note: `No operation mentions "${filter.search}". This deployment does not serve one, which is a definitive answer rather than a failed search.` }
      : {}),
    operations: matched.slice(0, 200),
    ...(matched.length > 200 ? { truncated: true } : {}),
  };
}

export function enrichHints<T>(data: T): T {
  if (!data || typeof data !== "object") return data;

  // Handle arrays (e.g., from getNestChildren)
  if (Array.isArray(data)) {
    return data.map((item) => enrichHints(item)) as T;
  }

  // Handle wrapped responses { data: [...] }. Enrich the payload, then fall through so
  // the envelope's OWN hints are enriched too: a posts response carries unread_posts
  // beside its data, and returning here left that hint as a bare URL.
  let subject = data as Record<string, unknown>;
  if ("data" in subject && Array.isArray(subject.data)) {
    subject = { ...subject, data: enrichHints(subject.data) };
    if (!Array.isArray(subject.hints)) return subject as T;
  }

  // Enrich hints on this nest
  const record = subject;
  if (Array.isArray(record.hints)) {
    // Extract workspaceId from ancestors (last element is always the workspace)
    const ancestors = record.ancestors as string[] | undefined;
    const workspaceId = ancestors?.length ? ancestors[ancestors.length - 1] : undefined;

    record.hints = (record.hints as Hint[]).map((hint) => {
      const enriched: Hint = { ...hint };

      // Type-based overrides win over URL matching for hints whose URL is
      // just the nest itself (`/nests/{id}` → nestr_get_nest) and doesn't
      // point at the actionable follow-up. Registered in HINT_TYPE_TOOL_CALLS.
      const typeOverride = HINT_TYPE_TOOL_CALLS[hint.type];
      const overrideCall = typeOverride ? typeOverride(record) : null;
      if (overrideCall) {
        enriched.toolCall = overrideCall;
      } else if (hint.url) {
        // Legacy: single URL → toolCall. Kept for backwards compatibility with
        // hints that pre-date the endpoints[] payload.
        // Strip an optional host, then an optional /api prefix. Previously only the
        // host-qualified form was handled, so a bare "/api/..." hint matched no pattern
        // and was reported as unrecognized. normalizeEndpointPath does both for the
        // endpoints[] payload; this is the same rule for the legacy url field.
        let rawUrl = hint.url.replace(/^https?:\/\/[^/]+/, "");
        rawUrl = rawUrl.replace(/^\/api(?=\/)/, "");
        const [path, queryString] = rawUrl.split("?");
        const searchParams = new URLSearchParams(queryString || "");
        // `/n/...` is a page a PERSON opens (the instruction-approval hint points at its
        // ask comment this way), not a route: there is no call to map it to, and logging
        // it as unrecognised would make a deliberate link look like a gap.
        let matched = /^\/n\//.test(path);
        for (const { pattern, tool, params } of matched ? [] : HINT_URL_PATTERNS) {
          const match = path.match(pattern);
          if (match) {
            enriched.toolCall = { tool, params: params(match, searchParams, workspaceId) };
            matched = true;
            break;
          }
        }
        if (!matched) {
          console.error(`[nestr-mcp] Unrecognized hint URL pattern: "${hint.url}" (hint type: ${hint.type})`);
        }
      }

      const guidance = HINT_TYPE_GUIDANCE[hint.type];
      if (guidance) enriched.guidance = guidance;

      if (INSTRUCTION_APPROVAL_HINT_TYPES.has(hint.type)) {
        if (typeof enriched.url === "string") enriched.url = absoluteWebUrl(enriched.url) || enriched.url;
        const connectors = (enriched as { connectors?: unknown }).connectors;
        if (Array.isArray(connectors)) {
          (enriched as { connectors?: unknown }).connectors = connectors.map((entry) => {
            if (!entry || typeof entry !== "object" || !("commentUrl" in entry)) return entry;
            const link = (entry as { commentUrl?: string | null }).commentUrl;
            return { ...entry, commentUrl: absoluteWebUrl(link) };
          });
        }
      }

      // New: endpoints[] → toolCalls[]. Each endpoint becomes one tool-call
      // suggestion; unmapped routes are dropped silently (no invented tools).
      if (Array.isArray(hint.endpoints) && hint.endpoints.length > 0) {
        const toolCalls = hint.endpoints
          .map((endpoint) => translateEndpoint(endpoint))
          .filter((tc): tc is EnrichedToolCall => tc !== null);
        if (toolCalls.length > 0) {
          enriched.toolCalls = toolCalls;
        }
      }

      return enriched;
    });
  }

  // subject, not data: the wrapped-response branch above works on a copy, so returning
  // `data` would discard both the enriched payload and the enriched envelope hints.
  return subject as T;
}

// Which of the PARENT's tabs holds a child carrying this label, keyed by the
// API-facing label name (the API strips `circleplus-` and renames
// prepared-tension to tension, so these are the names that actually arrive).
//
// This is the reverse of the `labels: [...]` declarations the tab definitions
// already carry in slashme-online `packages/nestr_circleplus/lib/tabs.js`: the
// Projects tab declares it holds project / individual-action / sprint / epic,
// the Roles tab declares role / circle, and so on. A few tabs (Goals, Todos,
// Metrics on a circle) express the same containment as a `searchTerm` rather
// than a labels array, so those entries are read off the search and written
// here by hand.
//
// Why a static map rather than asking the server which tab contains this nest:
// the precise answer needs the PARENT's resolved tab set, and getTabs() on the
// server evaluates the circleplus tab callback (a walk through getWorkspace,
// getData and TAPi18n). translateNest runs per row on every search and children
// response, so that is a per-row cost on the hot path for a link most rows never
// need. A wrong guess costs nothing: listview_lists falls back to the nest's
// default tab when the hash names no available tab, which is exactly the
// hashless behaviour we have today.
const LABEL_CONTAINING_TAB: Readonly<Record<string, string>> = {
  project: "projects",
  "individual-action": "projects",
  sprint: "projects",
  epic: "projects",
  task: "tasks",
  role: "roles",
  circle: "roles",
  "anchor-circle": "roles",
  domain: "policies",
  policy: "policies",
  meeting: "meetings",
  governance: "meetings",
  tactical: "meetings",
  tension: "meetings",
  metric: "metrics",
  checklist: "checklists",
  goal: "goals",
  result: "goals",
  skill: "skills",
  feedback: "feedback",
  note: "notes",
};

// The tab on the parent that a person opens to SEE this nest in its list.
// First label wins, so a scrum story labelled ["project", "userstory"] resolves
// through `project` and lands on Projects.
export function containingTabHash(labels: unknown): string | undefined {
  if (!Array.isArray(labels)) return undefined;
  for (const label of labels) {
    if (typeof label !== "string") continue;
    const tab = LABEL_CONTAINING_TAB[label];
    if (tab) return tab;
  }
  return undefined;
}

// A nest URL without a `#` is NOT a stable link. listview_lists reads the tab
// from localStorage `<nestId>_preferred_header`, so the same link opens whichever
// tab that particular person last used on that particular nest, and a first-time
// visitor gets the container's first tab — which for a circle is Structure >
// About, not the work they were sent to look at. Carrying the hash is what makes
// the link mean the same thing to everyone.
//
// The hash belongs to the LEFT pane, which in the two-id form is the parent, so
// it is only appended there. On the bare `/n/{id}` form the hash would select a
// tab on the nest ITSELF, and `#projects` on a project means nothing.
function buildNestUrl(id: string, parentId: string | undefined, labels?: unknown): string {
  if (parentId && parentId.toLowerCase() !== "inbox") {
    const tab = containingTabHash(labels);
    return `${NESTR_WEB_BASE}/n/${parentId}/${id}${tab ? `#${tab}` : ""}`;
  }
  return `${NESTR_WEB_BASE}/n/${id}`;
}

// Heuristic: does this object look like a nest (vs. a user, label, error, etc.)?
// Nests have _id plus at least one of parentId, ancestors, or a labels[] array.
// Workspaces qualify via labels[]; circles/roles/projects/tasks/comments via parentId.
function looksLikeNest(obj: Record<string, unknown>): boolean {
  if (typeof obj._id !== "string") return false;
  if ("username" in obj) return false; // users
  if (typeof obj.parentId === "string") return true;
  if (Array.isArray(obj.ancestors)) return true;
  if (Array.isArray(obj.labels)) return true;
  return false;
}

// Recursively add a `url` field to every nest-shaped object in the response.
// Walks arrays, wrapped { data: [...] } responses, and any nested object/array
// values. Skips non-nest shapes (users, labels, errors, tension parts).
export function addNestUrls<T>(data: T): T {
  if (!data || typeof data !== "object") return data;

  if (Array.isArray(data)) {
    return data.map((item) => addNestUrls(item)) as T;
  }

  const record = data as Record<string, unknown>;
  const out: Record<string, unknown> = { ...record };

  if (looksLikeNest(record) && typeof out.url !== "string") {
    out.url = buildNestUrl(
      record._id as string,
      record.parentId as string | undefined,
      record.labels,
    );
  }

  for (const [key, value] of Object.entries(out)) {
    if (value && typeof value === "object") {
      out[key] = addNestUrls(value);
    }
  }

  return out as T;
}

// When a scheduled change applies: a calendar day, or a date-time. Only the shape is checked here: the API knows the
// user's time zone, so it reads a time without an offset and decides whether the moment lies far enough ahead.
const changeMoment = z.string().regex(
  /^\d{4}-\d{2}-\d{2}(T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/,
  "Use an ISO day (YYYY-MM-DD) or a date-time (YYYY-MM-DDTHH:mm, the user's local time)",
);
const CHANGE_MOMENT_HELP = "A day (YYYY-MM-DD, after today in the user's time zone) applies at the start of that day. "
  + "For a time of day send YYYY-MM-DDTHH:mm in the user's own local time, without an offset: Nestr reads it in their "
  + "time zone, so do not convert it to UTC. Later today is fine, the past is not. Add Z or an offset only for an exact "
  + "moment that was given with one";
// "2026-12-16T15:00" as a person reads it.
const spokenMoment = (at: string) => at.replace("T", " at ");

// Coerce JSON-stringified arrays/objects before Zod validation.
// Some MCP clients send array/object params as JSON strings (e.g., "[\"project\"]" instead of ["project"]).
const coerceFromJson = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((val) => {
    if (typeof val === 'string') {
      try { return JSON.parse(val); } catch { return val; }
    }
    return val;
  }, schema);

// The instant an occurrence keys on, as integer epoch milliseconds. An ISO-8601 date
// is accepted only with an explicit Z or offset: without one this host's timezone
// would silently decide the instant.
const occurrenceInstant = z.union([z.number(), z.string()]).transform((val, ctx) => {
  const refuse = (message: string) => {
    ctx.addIssue({ code: "custom", message });
    return z.NEVER;
  };
  const useListing = "Use the `instant` value from nestr_list_occurrences (integer epoch milliseconds)";
  if (typeof val === "number") {
    return Number.isInteger(val) ? val : refuse(`not an instant: ${val}. ${useListing}.`);
  }
  const text = val.trim();
  if (/^-?\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  if (!Number.isFinite(at)) {
    return refuse(`not an instant: "${val}". ${useListing}, or an ISO-8601 date with a Z or an offset.`);
  }
  if (!/T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    return refuse(`"${val}" has no timezone, so which instant it means depends on where this server runs. ${useListing}, or give the date with a Z or an offset.`);
  }
  return at;
});

// Coerce an integer-array param to number[] even when a client serialises it as
// a string — e.g. a stale/cached tool schema that doesn't know the array type
// sends "[4,5,6]", "4,5,6", or a bare 4. Non-numeric tokens are dropped and the
// wrapped schema validates the rest. Prevents "Expected array, received string".
const coerceIntArray = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((val) => {
    const toNums = (arr: unknown[]) => arr.map(Number).filter(Number.isFinite);
    if (typeof val === 'number') return [val];
    if (Array.isArray(val)) return toNums(val);
    if (typeof val === 'string') {
      const s = val.trim();
      if (!s) return undefined;
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed)) return toNums(parsed);
        if (typeof parsed === 'number') return [parsed];
      } catch { /* not JSON — fall through to delimiter split */ }
      return toNums(s.replace(/[[\]]/g, '').split(/[\s,]+/).filter(Boolean));
    }
    return val;
  }, schema);

// Shared description for the sort parameter on list/fetch tools. All of these
// endpoints honor a `sort` query param server-side (field name, '-' prefix for
// descending) — the same fields the search `sort:` operator uses.
const MENTION_DESC =
  "Supports HTML and @mentions. Mentions MUST use literal curly braces: `@{userId:roleId}`, NOT `@userId`. Without braces nothing is linked and nobody is notified. Forms: `@{userId:roleId}` (preferred, names the role), `@{userId}`, `@{email}`, `@{circle}` (all fillers in the nearest ancestor circle). The second id MUST be a ROLE or CIRCLE nest, never the project, task or tension you are commenting on: the mention renders that nest's title where the role name belongs, so a project id produces 'Henk as Write a weekly blog post', which reads as though the project were his role. When you do not know which role the person is acting in, use `@{userId}` rather than substituting the nest you happen to be working on.";

const PRIME_LABEL_RULE =
  "At most ONE prime label per nest (project, tension, role, circle, anchor-circle, meeting, metric, goal, result, checklist, feedback, userstory, sprint, epic, milestone): they are the nest's identity and cannot coexist. Only exception: userstory may pair with project.";

const PURPOSE_DESC =
  "Only for workspaces, circles and roles: a short aspirational statement. Details belong in description, not here. Supports HTML.";

const CONTENT_DESC =
  "The primary content field: details, context, acceptance criteria. Structured data goes in fields, progress in comments. Supports Markdown and HTML.";

const START_DESC =
  "When the item begins: an ISO 8601 date-time, or a yyyy-mm-dd date for a whole day. "
  + "Set it with due to make a span, which is what the Timeline draws. For whole days send allDay: true "
  + "with yyyy-mm-dd dates, e.g. start \"2026-10-05\", due \"2026-10-09\"; they read as the same dates in "
  + "every timezone. A due before the start is refused.";
const ALL_DAY_DESC =
  "true when start/due are whole calendar days, false when they are instants. Send it with start/due; "
  + "yyyy-mm-dd dates imply true.";
const DUE_DESC =
  "Due date (ISO 8601, or yyyy-mm-dd). With a start it is the END of the item (a meeting's finish, the last "
  + "day of a span); without one it is the deadline. For roles: re-election date. null clears it; "
  + "omitting it leaves it unchanged.";

// A bare code is refused, and a field key cannot be guessed from a title, so the
// key rule has to be stated where the key is written.
const FIELD_KEYS_DESC =
  "Keys are <labelId>.<fieldCode>, e.g. 'project.status'; the server adds the workspace prefix. A bare "
  + "code ('status') is refused with a 422 whose detail.validKeys lists the keys this nest accepts. Codes "
  + "can contain hyphens; read them from fieldsMetaData rather than deriving them from a title. See "
  + "nestr_help('nest-model') for how keys read back.";

// Links the server writes as a by-product of another write; the API refuses them on the graph routes.
const SERVER_OWNED_LINKS_DESC =
  "Links the server writes itself are refused with 422, and the message names what to set instead: a link field "
  + "on nestId, such as a tension's meeting or a story's sprint, epic or milestone (set fields: { 'tension.meeting': "
  + "<meetingId> } or { 'userstory.sprint': <sprintId> } with nestr_update_nest, null to clear), 'proxyAssign' "
  + "(set proxyAssign with nestr_update_nest), 'recurrence' (nestr_set_recurrence) and 'templateCopy' "
  + "(data.copiedFrom). Reading those links with nestr_get_graph_links still works.";

const PROXY_ASSIGN_DESC =
  "Proxy-assign the nest to a role or circle, as the assign dialog in Nestr does: pass the role's or circle's id. "
  + "The nest keeps its parent and appears under the role as a mirror. Its current owner (the first of its users) "
  + "stays when they fill that role; otherwise the role's first filler takes their place (nobody, for a circle). "
  + "To choose which filler owns it, send that person as `users` in the same call: users sent with it always win. "
  + "null, or the id of the role or circle the nest already sits in, clears it. Only a nest inside a role or "
  + "circle can be proxy-assigned: one directly under a role or circle is moved instead, and the response warns. "
  + "Moving a nest under the role it is proxy-assigned to clears the proxy, since the role then holds it directly. "
  + "Read it back as `proxyAssign` on the nest. Never write a 'proxyAssign' graph link: nestr_add_graph_link "
  + "refuses it.";

// The editable fields of PATCH /nests/:id, shared by nestr_update_nest and
// nestr_update_occurrence so the two cannot drift apart.
const nestUpdateFieldSchemas = {
  title: z.string().optional().describe("New title (plain text, HTML stripped)"),
  description: z.string().optional().describe("The primary content field — use for project details, task context, acceptance criteria, and any detailed information. Supports Markdown and HTML."),
  purpose: z.string().optional().describe(PURPOSE_DESC),
  parentId: z.string().optional().describe("New parent ID (move nest to different location, e.g., move inbox item to a role or project)"),
  labels: coerceFromJson(z.array(z.string())).optional().describe("Label IDs to set (e.g., ['project'] to convert an item into a project)"),
  fields: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe(`Field updates (e.g., { 'project.status': 'Current' }). ${FIELD_KEYS_DESC}`),
  users: coerceFromJson(z.array(z.string())).optional().describe("User IDs to assign"),
  data: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe("Key-value data store shared with Nestr internals — never overwrite existing keys. Namespace your own data under 'mcp.' (e.g., { 'mcp.lastSync': '...' }). For AI knowledge persistence, use skills instead."),
  due: z.string().nullable().optional().describe(DUE_DESC),
  start: z.string().nullable().optional().describe(START_DESC),
  allDay: z.boolean().nullable().optional().describe(ALL_DAY_DESC),
  completed: z.boolean().optional().describe("Mark task as completed (root-level field, not in fields). Note: Projects use fields['project.status'] = 'Done' instead."),
  proxyAssign: z.string().nullable().optional().describe(PROXY_ASSIGN_DESC),
};

const NEST_UPDATE_FIELD_PROPERTIES = {
  title: { type: "string", description: "New title (plain text, HTML tags stripped)" },
  description: { type: "string", description: CONTENT_DESC },
  purpose: { type: "string", description: PURPOSE_DESC },
  parentId: { type: "string", description: "New parent ID (move nest to different location)" },
  labels: {
    type: "array",
    items: { type: "string" },
    description: "Label IDs to set (e.g., ['project'] to convert an item into a project)",
  },
  fields: {
    type: "object",
    description: `Field updates (e.g., { 'project.status': 'Current' }). ${FIELD_KEYS_DESC}`,
  },
  users: {
    type: "array",
    items: { type: "string" },
    description: "User IDs to assign",
  },
  data: {
    type: "object",
    description: "Key-value data store shared with Nestr internals — never overwrite existing keys. Namespace your own data under 'mcp.' (e.g., { 'mcp.lastSync': '...' }). For AI knowledge persistence, use skills instead.",
  },
  due: {
    type: ["string", "null"],
    description: DUE_DESC,
  },
  start: {
    type: ["string", "null"],
    description: START_DESC,
  },
  allDay: {
    type: ["boolean", "null"],
    description: ALL_DAY_DESC,
  },
  completed: {
    type: "boolean",
    description: "Mark task as completed (root-level field, not in fields). Note: Projects use fields['project.status'] = 'Done' instead.",
  },
  proxyAssign: {
    type: ["string", "null"],
    description: PROXY_ASSIGN_DESC,
  },
};

const HINTS_DESC =
  "Contextual hints. 'summary' keeps the per-nest signal (type, severity, count, url, and the "
  + "`query` that finds every other nest with the same problem) and drops the fixed teaching prose "
  + "and endpoint list. 'full' is the whole payload. false for none.";

// A label id becomes a path segment of /workspaces/{id}/labels/{labelId}, so one that
// could leave that route (a slash, a dot segment, a query, an encoded character) is
// refused before a request is built. Label ids are word characters, hyphens and colons.
const labelIdSchema = z.string()
  .min(1)
  .regex(/^[^/?#%\s]+$/, "A label id cannot contain '/', '?', '#', '%' or whitespace")
  .refine((id) => id !== "." && id !== "..", "A label id cannot be '.' or '..'");

const LABEL_ID_CREATE_DESC =
  "Optional id for the new label, e.g. 'review'. Defaults to one derived from the title. An id a system label already holds is refused with a free alternative.";
const LABEL_GROUP_DESC = "Label group, used to group labels in pickers and in labeled-select fields.";
const LABEL_FIELDS_DESC =
  "Field definitions for the label: [{ id, code, title, type, ... }]. Items carrying the label can then hold values under `<labelId>.<code>`. Read an existing label's shape with nestr_get_label.";
const LABEL_FIELDS_UPDATE_DESC =
  LABEL_FIELDS_DESC + " REPLACES the whole field list, so read the label first and send every field to keep.";
const LABEL_APPLICABLE_TO_DESC =
  "Who the label can be put on: an array of 'nests' and/or 'users'. Omit for nests only. Add 'users' to make it a people label (not allowed on tag-along labels). On update, null resets to nests only.";
const LABEL_USER_FIELDS_DESC =
  "Field definitions used when the label is on a user: [{ id, code, title, type, required?, options? }]. Types: text, textarea, url, number, select, multiselect, date, checkbox. Values are keyed `<labelId>.<code>`.";
const LABEL_USER_FIELDS_UPDATE_DESC =
  LABEL_USER_FIELDS_DESC + " REPLACES the whole list, so read the label first and send every field to keep. null clears it.";
const USER_LABEL_RIGHTS_NOTE =
  " By default only workspace admins (or a workspace API key) may change user labels, so a person typically cannot edit their own admin-managed field; a 403 not-authorized means the caller lacks the right. Label ids accept the short id or `<workspaceId>:<id>`.";
const USER_LABEL_FIELDS_DESC =
  "Field values keyed by code, id or `<labelId>.<code>`, e.g. { \"url\": \"https://example.com\" }. Types: text, textarea, url, number, select, multiselect, date, checkbox.";
const LABEL_PROPERTIES_DESC =
  "Display properties to set, merged key by key (e.g. { completable: false, groupByLabel: true }); a null value clears a key. color and icon have their own arguments.";
const LABEL_DELETE_CONFIRM_DESC =
  "Must be true. Deleting removes the label from every item carrying it and drops its field values there, and cannot be undone. Confirm with the person first.";
const LABEL_ADMIN_NOTE =
  " Requires workspace admin rights (a workspace admin or owner, or a workspace API key); anyone else gets a 403.";
const LABEL_WRITE_SCOPE_NOTE =
  " Only the workspace's own labels: system labels (project, role, ...) and tag-along customisations of them are refused with a 422, and another workspace's label is not found.";

// The response shape of a write tool, stated in its description. The REST response
// stays under its per-tool key, unchanged, so a client that peels by key keeps
// working; `_id` is the one key every write result shares.
const writeReturns = (key: string, what: string, extra = "") =>
  ` Returns { message, _id, ${extra}${key} }: _id is the ${what}'s id, and ${key} is the API `
  + `response, { status, data: <the ${what}> }.`;

const STRIP_DESCRIPTION =
  "Strip description fields to shrink the response. Use for bulk or index reads.";

// Descriptions are stored as HTML. Plain text is the cheaper default, but it flattens
// paragraphs and line breaks and drops markup, so a code block or anything else whose
// layout carries meaning needs the stored form.
const CLEAN_TEXT_DESC =
  "true (default): descriptions come back as plain text, which flattens paragraphs and line "
  + "breaks and drops markup. false: descriptions come back as the stored HTML, so line breaks, "
  + "lists and code blocks survive. Use false when the layout of a description matters.";

// A text tab's body sits in `fields` under `<tabId>_texttab`: a page of notes per row.
const LIST_TEXT_TAB_NOTE =
  " Rows leave out text tab bodies (`fields` keys ending in `_texttab`); read those with nestr_get_nest.";

const SORT_DESCRIPTION =
  "Sort field: title, createdAt, updatedAt, due, activityAt, order. Prefix '-' to reverse. For 'recently active' use '-activityAt' (includes children), not '-updatedAt' (own edits only).";

// Tool input schemas using Zod
/**
 * `hints` is a level, not a flag. `summary` keeps what varies per nest and drops the
 * teaching prose and endpoint list, which are identical for every nest of a type; `full`
 * is the whole payload. Booleans still work: the API reads a bare `true` on a listing as
 * `summary`, which is the difference between one paragraph and fifty copies of it.
 */
const hintLevelSchema = z.union([z.boolean(), z.enum(["full", "summary"])]).optional();

const hintFilterSchemas = {
  hintTypes: coerceFromJson(z.array(z.string())).optional()
    .describe("Keep only these hint types, e.g. ['project_waiting_no_reason','unassigned_role']."),
  minSeverity: z.enum(["info", "suggestion", "warning", "alert"]).optional()
    .describe("Drop hints below this severity. 'warning' is the useful floor when sweeping."),
};

const linkedUsersSchema = z.boolean().optional()
  .describe("Resolve every user id in the results to a full user, returned once in linked.users.");

const INLINE_UPLOAD_DESC = "true to upload an image (PNG, JPEG, GIF or WebP) as part of the nest's text instead of as an attachment: it stays off the attachment list, as an image pasted in Nestr does, and the response carries `markdown`, the reference to put in the description, e.g. ![shot.png](/file/download?id=FILE_ID&name=shot.png). The same image in HTML is <img src=\"/file/download?id=FILE_ID&name=shot.png\" alt=\"shot.png\">.";

const capacityDay = z.iso.date("Use a date as YYYY-MM-DD");
const capacityUnit = z.enum(["percent", "hours", "fte"]);
const CAPACITY_FROM_DESC = "First day, YYYY-MM-DD. Default: 30 days up to and including `to`.";
const CAPACITY_TO_DESC = "Last day, YYYY-MM-DD, included. Default: today (UTC). A later day shows allocations ahead.";
const CAPACITY_STEP_DESC = "What one point of the series covers. Default: a day, or a week for a period of over 93 days, which is never per day. A day divides by what was done that day alone, so the days need not add up to their week.";
const CAPACITY_BY_DESC =
  "Whose work the percentages are of: person (people themselves), assistant (AI assistants on their behalf) or agent. Every percentage is then that kind's part of the work in its own row. Without by it is the row's share of all work. Only with unit percent and without userId.";
const CAPACITY_UNIT_DESC = "Default: the person's own choice, else that of the workspace.";
const OWN_WORKSPACE_DESC = "Workspace ID. Can be left out when the token is limited to one workspace.";
const CAPACITY_STATE_DESC = "room (has room), right (about right) or stretched. null clears it.";
const AVAILABILITY_USER_DESC = "User ID, or 'me' for the person you act for";
const AVAILABILITY_DESC =
  "The whole list. Each entry applies from its day until the next one. percentage is 0 to 100, of weeklyHours or else a full-time week.";
const AVAILABILITY_VERSION_DESC = "The version from nestr_get_availability. Send it when you built the lists from what you read there.";
const TIME_AWAY_DESC = "The whole list of periods without any availability, last day included.";
const ALLOCATION_ID_DESC = "Change this allocation (from nestr_list_allocations). Leave out to add one.";
const ALLOCATION_AMOUNT_DESC = "Hours for the whole period, or a percentage of the available hours.";
const ALLOCATION_UNIT_DESC = "What amount is in";
const CAPACITY_DATE_SCHEMA = { type: "string", format: "date" };

// What a percentage is, for each of the two report tools.
const CAPACITY_PERCENT_NOTE =
  " In percent, roles and circles have their share of all work, by people, their AI assistants and agents together. With by, each percentage is that kind's part of the work in its own row instead. These shares are of what was done: a project that is only open is not in them.";
const MY_CAPACITY_PERCENT_NOTE = " In percent, each role has its share of your own time.";
// What only the report about more people says.
const CAPACITY_TOTALS_NOTE = " Totals of roles and circles are the same for everyone; people are listed only when you may see their capacity.";
// What the report fields mean, shared by the two.
const CAPACITY_REPORT_NOTE =
  " Effort is an estimate from activity, not hours worked. Hours and FTE, and the rows of people, are people's time: all that someone did in a week, weekend included, divides the hours they have that week, so it never says who does too much. A month is the sum of its weeks, and a period of one day shows that day alone. In that time an open project counts a little, less after a week in which nothing happened in it, and not at all after two. An empty effort means no recent activity: it is not an error, and no proof that someone did nothing. "
  + "over comes only from allocations. overRole: more is allocated on work in a role than the time the person gives that role. An allocation of kind role is what is left of that time beside the work. availability.assumed: nothing was filled in, so a full-time week is assumed. "
  + "Work you cannot see counts in a person's allocated, as other work. unrecorded: nothing was recorded then. null or missing means not shown to you, not recorded or not planned, never zero.";

export const schemas = {
  listWorkspaces: z.object({
    search: z.string().optional().describe("Search query to filter workspaces"),
    sort: z.string().optional().describe(SORT_DESCRIPTION),
    limit: z.number().optional().describe("Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page."),
    page: z.number().optional().describe("Page number (1-indexed) for pagination"),
  }),

  listDMs: z.object({
    withUser: z.string().optional().describe("Only threads with this person: their user id, username or email. Use 'nestr_support' for your Nestradamus conversation. Errors if you cannot message them."),
    unread: z.boolean().optional().describe("true returns only threads with messages you have not read"),
    includeCompleted: z.boolean().optional().describe("true also returns closed conversations. They are left out by default."),
    limit: z.number().optional().describe("Threads per page (default 50, max 200)"),
    page: z.number().optional().describe("Page number, 1-based"),
  }),

  startDMThread: z.object({
    user: z.string().describe("Who to message: their user id, username or email. Must be someone you share a workspace with, or already have a conversation with."),
    title: z.string().optional().describe("Optional thread title. Defaults to a dated one, as the app uses."),
  }),

  listQueues: z.object({}),

  listQueueThreads: z.object({
    key: z.string().describe("Queue key, e.g. 'support'. From nestr_list_queues."),
    unread: z.boolean().optional().describe("true returns only threads you have not read"),
  }),

  getDMThread: z.object({
    threadId: z.string().describe("Thread id"),
    unread: z.boolean().optional().describe("true embeds the posts you have not read, false the ones you have. Omit for the thread alone."),
  }),

  updateDMThread: z.object({
    threadId: z.string().describe("Thread id"),
    title: z.string().optional().describe("New thread title"),
    completed: z.boolean().nullable().optional().describe("true closes the conversation, null reopens it. A closed one drops out of nestr_list_dms unless includeCompleted is set, and stays readable and postable by id. Repeating a state changes nothing."),
    users: z.array(z.string()).optional().describe("The participant list you want, replacing the current one — read it from nestr_get_dm_thread first. Anyone you add sees the whole thread and must be someone you share a workspace with; the bot and the person who raised the thread cannot be removed. Leave a conversation by sending the list without yourself."),
  }),

  getDMPosts: z.object({
    threadId: z.string().describe("Thread id"),
    unread: z.boolean().optional().describe("true for posts you have not read, false for the ones you have. Omit for all."),
    depth: z.union([z.number(), z.literal("all")]).optional().describe("Include posts on descendant nests"),
  }),

  createDMPost: z.object({
    threadId: z.string().describe("Thread id"),
    body: z.string().describe("Message text. Supports HTML and Markdown."),
  }),

  markPostRead: z.object({
    postId: z.string().describe("Post to mark read up to. Everything up to and including it becomes read."),
  }),

  sendEmail: z.object({
    to: z.array(z.string()).min(1).max(20).describe("Nestr user ids and/or role ids. A role id reaches whoever fills the role now. Never an email address."),
    subject: z.string().min(1).max(200).describe("Subject line"),
    body: z.string().max(20000).optional().describe("Plain text. Paragraphs and links are kept; markup is shown as text."),
    forward: z.object({
      connectionId: z.string().optional().describe("The mailbox connection the message is in. Leave it out when this run reads one mailbox; Nestr then uses that one, and if you read several it answers with the list to choose from."),
      messageId: z.string().describe("The provider's message id (Gmail or Outlook)"),
    }).optional().describe("Attach an existing email from a connected mailbox, fetched by Nestr, so you never handle its contents or attachments"),
  }).refine((v) => !!(v.body && v.body.trim()) || !!v.forward, {
    message: "Give a body, or forward an email (or both).",
  }),

  escalateToSupport: z.object({
    threadId: z.string().describe("Thread id to escalate. It must be a conversation Nestradamus is in."),
    reason: z.string().describe("One or two sentences for whoever picks this up: what is needed and what has been tried."),
  }),

  getWorkspace: z.object({
    workspaceId: z.string().describe("Workspace ID"),
  }),

  createWorkspace: z.object({
    title: z.string().describe("Workspace name"),
    purpose: z.string().optional().describe("Workspace purpose — the aspirational future state of the organization. Defines the north star that all circles and roles serve."),
    type: z.enum(['personal', 'collaborative']).optional().describe("'personal' for individual use (free forever), 'collaborative' for team use (free trial, then paid). Defaults to 'collaborative'."),
    governance: z.enum(['holacracy', 'sociocracy', 'roles_circles']).optional().describe("Self-organization model. Defaults to 'roles_circles' (generic role-based)."),
    plan: z.enum(['starter', 'pro']).optional().describe("Subscription plan for collaborative workspaces. Defaults to 'pro' (17-day trial)."),
    apps: coerceFromJson(z.array(z.enum(['okr', 'feedback', 'insights']))).optional().describe("Apps to enable (e.g., ['okr', 'feedback']). 'insights' requires pro plan."),
    layout: z.enum(['board', 'list']).optional().describe("Layout style for personal workspaces. 'board' creates kanban columns (Todo, Doing, Done)."),


  }),

  search: z.object({
    workspaceId: z.string().describe("Workspace ID to search in"),
    query: z.string().describe("Search query"),
    strict: z.boolean().optional().describe("Reject the search if any operator, label or field filter in it was not recognised, instead of silently returning a broader result. Use it whenever you are counting rather than browsing: without it a typo'd filter reads as a real, larger answer."),
    linkedUsers: linkedUsersSchema,
    sort: z.string().optional().describe(`${SORT_DESCRIPTION} Takes precedence over sort:/sort-order: operators in the query.`),
    limit: z.number().optional().describe("Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page."),
    page: z.number().optional().describe("Page number (1-indexed) for pagination"),
    cleanText: z.boolean().optional().describe(CLEAN_TEXT_DESC),
    _listTitle: z.string().optional().describe("Short descriptive title for the list UI (e.g., \"Marketing projects\", \"Overdue tasks\"). Omit for default."),
  }),

  getNest: z.object({
    nestId: z.string().describe("Nest ID. Supports comma-separated IDs to fetch multiple nests in one call (e.g., 'id1,id2,id3') — returns an array instead of a single object. Keep total URL under 2000 chars to avoid HTTP limits."),
    fieldsMetaData: z.boolean().optional().describe("Set to true to include the declared field schema of every label on the nest (type, title, code, options, conditions), including fields that hold no value on this nest. nestr_get_label reads the same declarations off the label itself. Entries carrying proxySource name another nest the field lives on: writes go there and are authorised there."),
    hints: hintLevelSchema.describe("Contextual hints: 'full' (default on a single read), 'summary', or false. 'summary' keeps type, severity, count, url and the sibling query, and drops the teaching prose and endpoints. Hints surface signals like unassigned roles, stale projects or unread comments."),
    ...hintFilterSchemas,
    provenance: z.boolean().optional().describe("Single-nest only. Include field/property provenance: which label (and circle context) defines each field and property."),
    rights: z.boolean().optional().describe("Single-nest only. Include the caller's composed rights on the nest plus a deny trace naming the profiles that block each op."),
    forUser: z.string().optional().describe("Single nest, with rights=true. Rights for this user id instead of the caller. Caller must be a nest admin."),
    whoCan: z.string().optional().describe("Single-nest only. Comma-separated ops (read,update,delete,create) to list who can perform each on this nest."),
    cleanText: z.boolean().optional().describe(CLEAN_TEXT_DESC),
  }),
  explainNest: z.object({
    nestId: z.string().describe("The nest to diagnose (a single id)."),
    forUser: z.string().optional().describe("Diagnose rights for this user id instead of the caller. Requires the caller to be an admin of the nest."),
    whoCan: z.string().optional().describe("Comma-separated ops (read,update,delete,create) to also list who can perform each on this nest."),
  }),

  getNestChildren: z.object({
    nestId: z.string().describe("Parent nest ID"),
    search: z.string().optional().describe("Search scoped to this nest, full operator syntax. Ask for the subset you want rather than fetching every child and filtering: 'label:role' for a circle's roles, 'label:project fields.project.status:Waiting' for its waiting projects. depth:1 is applied when you set no depth, and the response says so in appliedDefaults."),
    sort: z.string().optional().describe(SORT_DESCRIPTION),
    limit: z.number().optional().describe("Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page."),
    page: z.number().optional().describe("Page number for pagination"),
    hints: hintLevelSchema.describe("Contextual hints: 'summary' (default on a listing), 'full', or false. A listing at 'full' repeats the same teaching prose once per row."),
    ...hintFilterSchemas,
    linkedUsers: linkedUsersSchema,
    cleanText: z.boolean().optional().describe(CLEAN_TEXT_DESC),
    _listTitle: z.string().optional().describe("Short descriptive title for the list UI (e.g., \"Tasks for Website Redesign\"). Omit for default."),
  }),

  hintsRollup: z.object({
    nestId: z.string().describe("Nest to roll up. A circle or workspace root is the useful scope."),
    hintTypes: coerceFromJson(z.array(z.string())).optional().describe("Count only these hint types."),
    minSeverity: z.enum(["info", "suggestion", "warning", "alert"]).optional().describe("Drop rules below this severity."),
    sampleSize: z.number().optional().describe("Example nests per type. Default 10, max 100, 0 for counts only."),
  }),

  apiSpec: z.object({
    search: z.string().optional().describe("Filter operations by keyword against path and summary, e.g. 'meeting' or 'tension'."),
    path: z.string().optional().describe("Return the full schema for one path, e.g. '/nests/{id}/children'."),
  }),

  createNest: z.object({
    parentId: z.string().describe("Parent nest ID (workspace, circle, or project)"),
    title: z.string().optional().describe("Title of the new nest (plain text, HTML stripped). Required unless you pass template or source."),
    template: z.string().optional().describe("Create from a template: a template id (or core role key) from nestr_list_templates, which you call first. The template's labels and title are used unless you send your own, so title is optional. The same rights apply as in the app: if you may not create this directly, the 403 says to propose it in a governance tension instead (nestr_add_tension_part with template). The result carries templateReport (created, skipped, connectors: a connector's tool is kept, or cleared when its catalog entry was disabled). Over 300 items it answers at once and finishes in the background: read the created nest with nestr_get_nest until data.templateRun.status is done. With type 'template' it copies the template as a new template."),
    type: z.enum(["template"]).optional().describe("Only 'template' can be set: it makes a template (admins only), or, under a template, adds to one. Template content is never live work. With source it captures an existing item as a template."),
    source: z.string().optional().describe("With type 'template': make a template from this existing item (a deep copy of what you may read; credentials are never copied). Admins only. Cannot be combined with template."),
    dryRun: z.boolean().optional().describe("With template or source: return the templateReport of what would be created and write nothing."),
    followTemplate: z.boolean().optional().describe("With a core or registered role template: keep the role following its template."),
    governanceOnly: z.boolean().optional().describe("With source: capture only the governance structure (roles, circles, accountabilities, domains, policies)."),
    includeUsers: z.boolean().optional().describe("With source: keep who fills roles and is assigned."),
    includeComments: z.boolean().optional().describe("With source: keep comments."),
    description: z.string().optional().describe("The primary content field — use for project details, task context, acceptance criteria, Definition of Done, and any detailed information. Supports Markdown and HTML."),
    purpose: z.string().optional().describe(PURPOSE_DESC),
    labels: coerceFromJson(z.array(z.string())).optional().describe("Label IDs to apply"),
    fields: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe(`Structured field values to set on creation (e.g., { 'project.status': 'Current' }, { 'skill.type': 'process' }). Same shape as nestr_update_nest fields — saves a follow-up update call. ${FIELD_KEYS_DESC}`),
    users: coerceFromJson(z.array(z.string())).optional().describe("User IDs to assign (required for tasks/projects to associate with a person)"),
    start: z.string().optional().describe(START_DESC),
    allDay: z.boolean().optional().describe(ALL_DAY_DESC),
    due: z.string().optional().describe("Due date (ISO 8601). SET THIS whenever the item is meant to happen at a time. It is a field, not a title: the sweep that fires dated work reads `due` and nothing else, so a task called \"Daily digest, 28 Aug\" with no due is invisible to it and simply never runs, with nothing anywhere saying so. For projects/tasks: the deadline, or the end when a start is set."),
    completed: z.boolean().optional().describe("Mark the nest completed on creation. Same field as nestr_update_nest, and subject to the same rule: the nest must be completable (a task, a prepared tension, a meeting), and projects use fields['project.status'] = 'Done' instead."),
    accountabilities: coerceFromJson(z.array(z.string())).optional().describe("Accountability titles for roles/circles. Only used when labels include 'role' or 'circle'. Each string becomes an accountability child nest."),
    domains: coerceFromJson(z.array(z.string())).optional().describe("Domain titles for roles/circles. Only used when labels include 'role' or 'circle'. Each string becomes a domain child nest."),
    workspaceId: z.string().optional().describe("Workspace ID. Required when creating roles/circles with accountabilities or domains (used to route to the self-organization API)."),
    proxyAssign: z.string().optional().describe(`${PROXY_ASSIGN_DESC} Not applied when creating a role or circle with accountabilities or domains.`),
  }).refine(
    (data) => !!data.title || !!data.template || !!data.source,
    { message: "title is required unless you create from a template (template) or capture one (type 'template' with source)." }
  ).refine(
    (data) => !(data.template && data.source),
    { message: "Send either template (to make something from a template) or source (to make a template from an item), not both." }
  ).refine(
    (data) => !data.source || data.type === "template",
    { message: "source makes a template, so it needs type: 'template' as well." }
  ),

  listTemplates: z.object({
    nestId: z.string().describe("Where you are creating: the circle, role or other nest the new item goes under"),
    label: z.union([z.string(), z.array(z.string())]).optional().describe("Label ids to narrow by, e.g. 'circleplus-role', or several (a list, or comma-separated)"),
  }),

  updateNest: z.object({
    nestId: z.string().describe("Nest ID to update"),
    ...nestUpdateFieldSchemas,
    accountabilities: coerceFromJson(z.array(z.string())).optional().describe("Accountability titles for roles/circles (replaces existing). Only used when updating a role or circle. Requires workspaceId."),
    domains: coerceFromJson(z.array(z.string())).optional().describe("Domain titles for roles/circles (replaces existing). Only used when updating a role or circle. Requires workspaceId."),
    workspaceId: z.string().optional().describe("Workspace ID. Required when updating accountabilities or domains on roles/circles."),
  }),

  deleteNest: z.object({
    nestId: z.string().describe("Nest ID to delete"),
  }),

  addComment: z.object({
    nestId: z.string().describe("Nest ID to comment on"),
    body: z.string().describe(`Comment text. ${MENTION_DESC}`),
    labels: z.array(z.string()).optional().describe("Optional label IDs to attach at creation (e.g. 'decision', 'question', or a custom ID). Personal labels are auto-scoped to the caller. Discover IDs via nestr_list_labels / nestr_list_personal_labels."),
  }),

  updateComment: z.object({
    commentId: z.string().describe("Comment ID to update"),
    body: z.string().describe(`Updated comment text. ${MENTION_DESC}`),
    labels: z.array(z.string()).optional().describe("Optional full set of label IDs for the comment. When provided, this REPLACES the comment's existing labels. To incrementally add or remove a single label without replacing the rest, use nestr_add_label / nestr_remove_label with the commentId as the nestId."),
  }),

  deleteComment: z.object({
    commentId: z.string().describe("Comment ID to delete"),
  }),

  listCircles: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    sort: z.string().optional().describe(SORT_DESCRIPTION),
    limit: z.number().optional().describe("Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page."),
    page: z.number().optional().describe("Page number for pagination"),
  }),

  getCircleRoles: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    circleId: z.string().describe("Circle ID"),
    sort: z.string().optional().describe(SORT_DESCRIPTION),
    limit: z.number().optional().describe("Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page."),
    page: z.number().optional().describe("Page number for pagination"),
  }),

  getAiUsage: z.object({
    workspaceId: z.string().optional().describe("Workspace ID. Only needed when you can reach more than one workspace."),
    month: z.string().optional().describe("Calendar month as YYYY-MM (UTC). Default: the current month."),
    roleId: z.string().optional().describe("Another role to read, if you may. Default: the role(s) you fill."),
    circleId: z.string().optional().describe("Roles of this circle and its sub-circles, with the circle total and its share of the workspace, if you may. Not together with roleId."),
  }),

  getCapacity: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    from: capacityDay.optional().describe(CAPACITY_FROM_DESC),
    to: capacityDay.optional().describe(CAPACITY_TO_DESC),
    groupBy: z.enum(["person", "role", "circle"]).optional().describe("What a row is. Default: person."),
    nestId: z.string().optional().describe("Only this circle and the circles in it"),
    userId: z.string().optional().describe("Only this person, or 'me'"),
    unit: capacityUnit.optional().describe(CAPACITY_UNIT_DESC),
    by: z.enum(["person", "assistant", "agent"]).optional().describe(CAPACITY_BY_DESC),
    step: z.enum(["day", "week", "month"]).optional().describe(CAPACITY_STEP_DESC),
    limit: z.number().int().min(1).max(500).optional().describe("Rows, 1 to 500. Default: 50."),
  }),

  // Strict, because a dropped `by` would give the time of all kinds as that of one.
  getMyCapacity: z.strictObject({
    workspaceId: z.string().optional().describe(OWN_WORKSPACE_DESC),
    from: capacityDay.optional().describe(CAPACITY_FROM_DESC),
    to: capacityDay.optional().describe(CAPACITY_TO_DESC),
    unit: capacityUnit.optional().describe(CAPACITY_UNIT_DESC),
  }),

  // Strict, because a dropped userId would set the state of the wrong person.
  setCapacityState: z.strictObject({
    workspaceId: z.string().optional().describe(OWN_WORKSPACE_DESC),
    value: z.enum(["room", "right", "stretched"]).nullable().describe(CAPACITY_STATE_DESC),
  }),

  getAvailability: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    userId: z.string().describe(AVAILABILITY_USER_DESC),
  }),

  // Strict, because a misspelled version would be dropped and a change by someone else overwritten.
  setAvailability: z.strictObject({
    workspaceId: z.string().describe("Workspace ID"),
    userId: z.string().describe(AVAILABILITY_USER_DESC),
    availability: coerceFromJson(z.array(z.strictObject({
      from: capacityDay,
      percentage: z.number(),
      weeklyHours: z.number().optional(),
    }))).optional().describe(AVAILABILITY_DESC),
    timeAway: coerceFromJson(z.array(z.strictObject({ from: capacityDay, to: capacityDay })))
      .optional().describe(TIME_AWAY_DESC),
    version: z.string().min(1).optional().describe(AVAILABILITY_VERSION_DESC),
  }),

  listAllocations: z.object({
    nestId: z.string().describe("Project or to-do ID"),
  }),

  // Strict, because a misspelled allocationId would add a second allocation.
  saveAllocation: z.strictObject({
    nestId: z.string().describe("Project or to-do ID"),
    allocationId: z.string().min(1).optional().describe(ALLOCATION_ID_DESC),
    userId: z.string().optional().describe("Who is allocated"),
    amount: z.number().optional().describe(ALLOCATION_AMOUNT_DESC),
    unit: z.enum(["hours", "percent"]).optional().describe(ALLOCATION_UNIT_DESC),
    from: capacityDay.optional().describe("First day, YYYY-MM-DD. Default when creating: the start of the work."),
    to: capacityDay.optional().describe("Last day, YYYY-MM-DD, included. Default when creating: the due date of the work."),
  }),

  removeAllocation: z.object({
    nestId: z.string().describe("Project or to-do ID"),
    allocationId: z.string().min(1).describe("Allocation id from nestr_list_allocations"),
  }),

  getNestMembers: z.object({
    nestId: z.string().describe("Nest ID: a circle, a role, or any other nest"),
    includeSubCircles: z.boolean().optional().describe("For a circle: also count everyone filling a role anywhere beneath it, sub-circles included."),
    includeSuspended: z.boolean().optional().describe("Include members suspended in the workspace. Default false."),
    limit: z.number().optional().describe("Page size, default 200, maximum 500. meta.total is always the full count, whatever you pass."),
    after: z.string().optional().describe("Cursor: `next_cursor` from the previous page. It is null on the last page."),
  }),

  listRoles: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    sort: z.string().optional().describe(SORT_DESCRIPTION),
    limit: z.number().optional().describe("Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page."),
    page: z.number().optional().describe("Page number for pagination"),
    linkedUsers: linkedUsersSchema,
  }),

  listUserRoles: z.object({
    userId: z.string().optional().describe("User ID to look up. Omit for yourself. Requires workspaceId when set."),
    workspaceId: z.string().optional().describe("Workspace ID. Required when userId is set; omit to answer across every workspace you belong to."),
  }),

  getInsights: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    includeSubCircles: z.boolean().optional().describe("Include metrics from sub-circles (default: true). Cannot be false when userId is provided."),
    userId: z.string().optional().describe("Filter metrics for one user (Pro plan only). Pass 'me' for the person you act for. When provided, includes user-specific metrics like feedback_given/received."),
    nestId: z.string().optional().describe("Filter metrics for a specific circle/nest (Pro plan only). Cannot be combined with userId."),
    from: z.string().optional().describe("Start of the analysed period (ISO 8601). Defaults to one month before `to`. The comparison period has the same length and ends at `from`."),
    to: z.string().optional().describe("End of the analysed period (ISO 8601). Defaults to now."),
    endDate: z.string().optional().describe("Deprecated alias of `to`."),
  }),

  getInsight: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    metricId: z.string().describe("Metric ID/type from getInsights (e.g., 'role_count', 'tactical_completed')"),
    from: z.string().optional().describe("Start of the analysed period (ISO 8601). Defaults to one month before `to`. The comparison period has the same length and ends at `from`."),
    to: z.string().optional().describe("End of the analysed period (ISO 8601). Defaults to now."),
  }),

  compareInsightCircles: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    metricId: z.string().describe("Metric ID from nestr_get_insights, e.g. 'tactical_completed'"),
    parentNestId: z.string().optional().describe("The circle whose direct child circles to compare. Defaults to the workspace."),
    from: z.string().optional().describe("Start of the analysed period (ISO 8601). Defaults to one month before `to`. The comparison period has the same length and ends at `from`."),
    to: z.string().optional().describe("End of the analysed period (ISO 8601). Defaults to now."),
    includeSubCircles: z.boolean().optional().describe("Whether each circle's value includes its sub-circles (default: true)."),
  }),

  listUsers: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    search: z.string().optional().describe("Search by name or email"),
    agents: z.enum(["only", "exclude"]).optional().describe("'only' for this workspace's agents, 'exclude' for its people. Omit for both."),
    limit: z.number().optional().describe("Max results per page. Omit to see full count in meta.total."),
    page: z.number().optional().describe("Page number for pagination"),
    label: labelIdSchema.optional().describe("Only members carrying this user label (short id or `<workspaceId>:<id>`)"),
  }),

  listLabels: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    search: z.string().optional().describe("Search query"),
    limit: z.number().optional().describe("Max results per page. Omit to see full count in meta.total."),
    page: z.number().optional().describe("Page number for pagination"),
  }),

  getProjects: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    sort: z.string().optional().describe(SORT_DESCRIPTION),
    limit: z.number().optional().describe("Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page."),
    page: z.number().optional().describe("Page number for pagination"),
    linkedUsers: linkedUsersSchema,
    cleanText: z.boolean().optional().describe(CLEAN_TEXT_DESC),
    _listTitle: z.string().optional().describe("Short descriptive title for the list UI (e.g., \"Engineering projects\"). Omit for default."),
  }),

  getComments: z.object({
    nestId: z.string().describe("Nest ID to get comments from. Pass a workspace ID to gather communication across the whole workspace (combine with depth='all')."),
    depth: z.union([z.number(), z.literal("all")]).optional().describe("How deep below the context nest to look for comments. 0 (default) returns only comments directly on this nest; N includes comments on descendants up to N levels deep; 'all' includes comments on this nest and every descendant. Use 'all' on a workspace or circle nest to analyse large sets of communication in one call."),
    unread: z.boolean().optional().describe("true for comments you have not read, false for the ones you have. Omit for all. Looks at top-level comments: a new reply under one you have already read is not returned with true."),
    limit: z.number().optional().describe("Top-level comments per page, each with its replies nested inside. Default and maximum 50. hasMore and nextPage in the response say whether there is more."),
    page: z.number().optional().describe("Page number (1-indexed) for pagination"),
    sort: z.string().optional().describe("Field to order by, - prefix for descending. createdAt runs from oldest to newest, -createdAt returns the newest comments first."),
  }),

  getCircle: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    circleId: z.string().describe("Circle ID"),
  }),

  getUser: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    userId: z.string().describe("User ID"),
  }),

  addWorkspaceUser: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    username: z.string().describe("Email address of the user to add"),
    fullName: z.string().optional().describe("Full name of the user (used when creating a new account)"),
    language: z.string().optional().describe("Language preference (e.g., 'en', 'nl', 'de')"),
  }),

  getLabel: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    labelId: z.string().describe("Label ID"),
  }),

  getInsightHistory: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    metricId: z.string().describe("Metric ID from getInsights"),
    from: z.string().optional().describe("Start date (ISO format)"),
    to: z.string().optional().describe("End date (ISO format)"),
    limit: z.number().optional().describe("Maximum data points"),
    nestId: z.string().optional().describe("The circle whose series to return (Pro plan when not the workspace). Defaults to the workspace."),
    userId: z.string().optional().describe("One person's series instead of the shared one (Pro plan). Pass 'me' for the person you act for."),
  }),

  getWorkspaceApps: z.object({
    workspaceId: z.string().describe("Workspace ID"),
  }),

  listSeries: z.object({
    nestId: z.string().describe("Nest ID (a metric, goal, sprint or any nest with a dataseries field)"),
  }),

  getSeriesPoints: z.object({
    nestId: z.string().describe("Nest ID"),
    series: z.string().describe("The series `key` from nestr_list_series"),
    seriesId: z.string().optional().describe("Series id, on a multi-series field"),
    from: z.union([z.string(), z.number()]).optional().describe("Earliest date, inclusive (ISO date or epoch milliseconds)"),
    to: z.union([z.string(), z.number()]).optional().describe("Latest date, inclusive (ISO date or epoch milliseconds)"),
    limit: z.number().optional().describe("At most this many points (default 500, max 5000)"),
    order: z.enum(["asc", "desc"]).optional().describe("Date order, asc by default"),
  }),

  addSeriesPoints: z.object({
    nestId: z.string().describe("Nest ID"),
    series: z.string().describe("The series `key` from nestr_list_series"),
    seriesId: z.string().optional().describe("Series id, on a multi-series field"),
    points: coerceFromJson(z.array(z.object({
      date: z.union([z.string(), z.number()]).describe("ISO date or epoch milliseconds, kept exactly"),
      value: z.number().describe("Any finite number"),
    })).min(1).max(500)).describe("Up to 500 points"),
  }),

  updateSeriesPoint: z.object({
    nestId: z.string().describe("Nest ID"),
    series: z.string().describe("The series `key` from nestr_list_series"),
    seriesId: z.string().optional().describe("Series id, on a multi-series field"),
    pointId: z.string().describe("Point id from nestr_get_series_points"),
    date: z.union([z.string(), z.number()]).optional().describe("New date (ISO or epoch milliseconds)"),
    value: z.number().optional().describe("New value"),
  }),

  deleteSeriesPoint: z.object({
    nestId: z.string().describe("Nest ID"),
    series: z.string().describe("The series `key` from nestr_list_series"),
    seriesId: z.string().optional().describe("Series id, on a multi-series field"),
    pointId: z.string().describe("Point id from nestr_get_series_points"),
  }),

  workspaceDocs: z.object({
    workspaceId: z.string().optional(),
    search: z.string().optional(),
    fileId: z.string().optional(),
    offset: z.number().optional(),
  }),

  // Inbox tools (require OAuth token)
  listInbox: z.object({
    completedAfter: z.string().optional().describe("Include completed items from this date (ISO format). If omitted, only non-completed items are returned. For reordering, this default is usually sufficient — nestr_reorder_inbox only requires the IDs of items you want to reposition."),
  }),

  createInboxItem: z.object({
    title: z.string().describe("Title of the inbox item (plain text, HTML stripped)"),
    description: z.string().optional().describe("Additional details or context (supports Markdown and HTML)"),
  }),

  getInboxItem: z.object({
    nestId: z.string().describe("Inbox item ID"),
  }),

  updateInboxItem: z.object({
    nestId: z.string().describe("Inbox item ID"),
    title: z.string().optional().describe("Updated title (plain text, HTML stripped)"),
    description: z.string().optional().describe("Updated description (supports Markdown and HTML)"),
    completed: z.boolean().optional().describe("Mark as completed (processed)"),
    data: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe("Custom data storage"),
  }),

  reorderInbox: z.object({
    nestIds: coerceFromJson(z.array(z.string())).describe("Array of inbox item IDs in the desired order"),
  }),

  reorderInboxItem: z.object({
    nestId: z.string().describe("ID of the inbox item to reorder"),
    position: z.enum(["before", "after"]).describe("Position relative to the reference item"),
    relatedNestId: z.string().describe("ID of the reference inbox item to position relative to"),
  }),

  reorderDailyPlan: z.object({
    nestIds: coerceFromJson(z.array(z.string())).describe("Array of daily plan item IDs in the desired order"),
  }),

  reorderDailyPlanItem: z.object({
    nestId: z.string().describe("ID of the daily plan item to reorder"),
    position: z.enum(["before", "after"]).describe("Position relative to the reference item"),
    relatedNestId: z.string().describe("ID of the reference daily plan item to position relative to"),
  }),

  // Label management
  addLabel: z.object({
    nestId: z.string().describe("Nest ID"),
    labelId: z.string().describe("Label ID to add"),
  }),

  removeLabel: z.object({
    nestId: z.string().describe("Nest ID"),
    labelId: z.string().describe("Label ID to remove"),
  }),

  addToDailyPlan: z.object({
    nestIds: coerceFromJson(z.array(z.string())).describe("Array of nest IDs to add to the daily plan"),
  }),

  removeFromDailyPlan: z.object({
    nestIds: coerceFromJson(z.array(z.string())).describe("Array of nest IDs to remove from the daily plan"),
  }),

  // Personal labels (require OAuth token)
  listPersonalLabels: z.object({}),

  createPersonalLabel: z.object({
    title: z.string().describe("Label title"),
    description: z.string().optional().describe("Label description"),
    color: z.string().optional().describe("Label color (hex code, e.g., '#FF5733')"),
    icon: z.string().optional().describe("Label icon identifier"),
  }),

  updatePersonalLabel: z.object({
    labelId: z.string().describe("Personal label ID as the caller names it, e.g. 'someday'"),
    title: z.string().min(1).optional().describe("New title"),
    color: z.string().optional().describe("New color (hex code, e.g., '#FF5733')"),
    snoozable: z.boolean().optional().describe("Whether nests with this label can be snoozed"),
  }),

  // Workspace labels (workspace admin only on the API side)
  createLabel: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    title: z.string().min(1).describe("Label title"),
    labelId: labelIdSchema.optional().describe(LABEL_ID_CREATE_DESC),
    color: z.string().optional().describe("Label color (hex code, e.g., '#FF5733')"),
    icon: z.string().optional().describe("Label icon identifier"),
    group: z.string().optional().describe(LABEL_GROUP_DESC),
    fields: coerceFromJson(z.array(z.record(z.string(), z.unknown()))).optional().describe(LABEL_FIELDS_DESC),
    applicableTo: coerceFromJson(z.array(z.enum(["nests", "users"]))).optional().describe(LABEL_APPLICABLE_TO_DESC),
    userFields: coerceFromJson(z.array(z.record(z.string(), z.unknown()))).optional().describe(LABEL_USER_FIELDS_DESC),
  }),

  updateLabel: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    labelId: labelIdSchema.describe("Label ID, as nestr_list_labels returns it"),
    title: z.string().min(1).optional().describe("New label title"),
    color: z.string().nullable().optional().describe("Label color (hex code, e.g., '#FF5733'). null clears it."),
    icon: z.string().nullable().optional().describe("Label icon identifier. null clears it."),
    group: z.string().nullable().optional().describe(LABEL_GROUP_DESC + " null clears it."),
    properties: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe(LABEL_PROPERTIES_DESC),
    fields: coerceFromJson(z.array(z.record(z.string(), z.unknown()))).optional().describe(LABEL_FIELDS_UPDATE_DESC),
    applicableTo: coerceFromJson(z.array(z.enum(["nests", "users"])).nullable()).optional().describe(LABEL_APPLICABLE_TO_DESC),
    userFields: coerceFromJson(z.array(z.record(z.string(), z.unknown())).nullable()).optional().describe(LABEL_USER_FIELDS_UPDATE_DESC),
    // Strict, like nestr_update_agent: a key this tool does not list is refused and
    // named, not stripped, so a success never hides a change that was not sent.
  }).strict(),

  addUserLabel: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    userId: z.string().describe("User ID of the workspace member"),
    labelId: labelIdSchema.describe("User label ID (a label whose applicableTo includes 'users')"),
    fields: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe(USER_LABEL_FIELDS_DESC),
  }),

  removeUserLabel: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    userId: z.string().describe("User ID of the workspace member"),
    labelId: labelIdSchema.describe("User label ID"),
  }),

  updateUserLabelFields: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    userId: z.string().describe("User ID of the workspace member"),
    labelId: labelIdSchema.describe("User label ID the member holds"),
    fields: coerceFromJson(z.record(z.string(), z.unknown())).describe(USER_LABEL_FIELDS_DESC),
  }),

  getLabelActivity: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    labelId: labelIdSchema.describe("User label ID, as nestr_list_labels returns it"),
    userId: z.string().optional().describe("Only the entries about this member"),
    limit: z.number().int().min(1).max(100).optional().describe("Max entries (default 50, max 100)"),
  }),

  deleteLabel: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    labelId: labelIdSchema.describe("Label ID, as nestr_list_labels returns it"),
    confirm: z.literal(true).describe(LABEL_DELETE_CONFIRM_DESC),
  }),

  // Reorder tools
  reorderNest: z.object({
    nestId: z.string().describe("ID of the nest to reorder"),
    position: z.enum(["before", "after"]).describe("Position relative to the reference nest"),
    relatedNestId: z.string().describe("ID of the reference nest to position relative to"),
  }),

  bulkReorder: z.object({
    workspaceId: z.string().describe("Workspace ID"),
    nestIds: coerceFromJson(z.array(z.string())).describe("Array of nest IDs in the desired order"),
  }),

  // Schedule / recurrence
  setRecurrence: z.object({
    nestId: z.string().describe("Nest ID to set or remove recurrence on"),
    rrule: z.string().nullable().describe("RFC-5545 RRULE string (e.g. 'FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=10') to set recurrence, or null to remove it. Required: pass null explicitly to remove rather than omitting the field."),
  }),

  listOccurrences: z.object({
    nestId: z.string().describe("The series, or any occurrence of it. Both resolve to the same series."),
    direction: z.enum(["future", "past"]).optional().describe("'future' (default) lists upcoming occurrences, soonest first. 'past' lists history, most recent first."),
    cursor: z.union([z.number(), z.string()]).optional().describe("Walk outward from this instant, exclusive. Pass back the nextCursor from the previous page. Defaults to now."),
    limit: z.number().optional().describe("Occurrences per page. Default 10, capped at 50."),
  }),

  skipOccurrence: z.object({
    nestId: z.string().describe("The series, or any occurrence of it."),
    instant: occurrenceInstant.describe("Which occurrence. Use the `instant` value from nestr_list_occurrences verbatim."),
    scope: z.enum(["occurrence", "following"]).optional().describe("'occurrence' (default) skips this one and never ends the series. 'following' deletes this one and every later one."),
  }),

  updateOccurrence: z.object({
    nestId: z.string().describe("The series, or any occurrence of it."),
    instant: occurrenceInstant.describe("Which occurrence. Use the `instant` value from nestr_list_occurrences verbatim."),
    ...nestUpdateFieldSchemas,
  }),

  deleteSeries: z.object({
    nestId: z.string().describe("The series, or any occurrence of it."),
  }),

  // Daily plan (requires OAuth token)
  getDailyPlan: z.object({}),

  // Waiting and Due lists (require OAuth token)
  getWaitingList: z.object({}),
  getDueList: z.object({}),

  // Scheduled changes, which is also how a nest is snoozed (require OAuth token)
  listScheduledChanges: z.object({
    nestId: z.string().optional().describe("Only changes on this nest"),
    label: z.string().optional().describe("Only changes for this label, e.g. 'now' or 'waiting'"),
    status: z.enum(["pending", "applied", "cancelled", "failed"]).optional().describe("Defaults to pending"),
    before: z.string().optional().describe("Only changes before this ISO day (YYYY-MM-DD) or date-time, which is the user's local time without an offset"),
  }),
  scheduleChange: z.object({
    nestId: z.string().describe("The nest to change"),
    op: z.enum(["addLabel", "removeLabel"]).describe("What happens then: the label goes on, or comes off"),
    label: z.string().describe("The label as the caller names it, e.g. 'now' or 'waiting'"),
    at: changeMoment.describe(`When it applies. ${CHANGE_MOMENT_HELP}`),
    snooze: z.boolean().optional().describe("With addLabel only: also take the label off now, so the nest leaves its list until then"),
  }),
  updateScheduledChange: z.object({
    changeId: z.string().describe("Scheduled change ID"),
    at: changeMoment.describe(`The new moment. ${CHANGE_MOMENT_HELP}`),
  }),
  cancelScheduledChange: z.object({
    changeId: z.string().describe("Scheduled change ID"),
  }),
  applyScheduledChange: z.object({
    changeId: z.string().describe("Scheduled change ID"),
  }),

  // Current user identity (requires OAuth token)
  getMe: z.object({
    fullWorkspaces: z.boolean().optional().describe("Set true to include full workspace details (purpose, labels, governance type, user access roles). Recommended on first call to establish workspace context."),
  }),

  // Current user's cross-workspace activity (requires OAuth token)
  myActivity: z.object({
    limit: z.number().optional().describe("Max activity items to return (default 50, max 200)."),
    withUser: z.string().optional().describe("Scope DM considerations to the conversation with this user id. Agent internal considerations from direct-message runs are redacted to an anonymous marker unless you name that conversation's counterpart here."),
  }),

  // Another user's cross-workspace activity (requires OAuth token)
  userActivity: z.object({
    userId: z.string().describe("The user whose activity to fetch."),
    limit: z.number().optional().describe("Max activity items to return (default 50, max 200)."),
  }),

  // A nest's activity, with its subtree by default
  nestActivity: z.object({
    nestId: z.string().describe("The nest whose activity to fetch. Pass a circle or workspace ID to read everything that happened beneath it."),
    depth: z.union([z.number(), z.literal("all")]).optional().describe("How far below the nest to look. Omit or 'all' for the nest and everything beneath it (what the Activity tab shows); 0 for the nest itself only; N for N levels down, measured from this nest."),
    userId: z.string().optional().describe("Only what this user did here, including what an assistant did on their behalf."),
    limit: z.number().optional().describe("Entries per page, newest first (default 50, max 200)."),
    before: z.string().optional().describe("The next_cursor from the previous page. Omit for the newest entries."),
    linkedUsers: z.boolean().optional().describe("Set true to get a linked.users list resolving every userId and agentUserId on the page. Use it whenever the result goes in front of a person."),
  }),

  // User tension tools (requires OAuth token)
  listMyTensions: z.object({
    context: z.string().optional().describe("Optional context filter (e.g., workspace ID or circle ID)"),
  }),

  listTensionsAwaitingConsent: z.object({
    context: z.string().optional().describe("Optional context filter (e.g., workspace ID or circle ID)"),
  }),

  // Notification tools (requires OAuth token)
  listNotifications: z.object({
    type: z.enum(["all", "me", "relevant"]).optional().describe("Filter by type: 'all' (default), 'me' (direct — mentions, replies, reactions, DMs), 'relevant' (delayed — updates, governance)"),
    limit: z.number().optional().describe("Max results to return (default 50, max 200)"),
    skip: z.number().optional().describe("Number of results to skip (default 0)"),
    showRead: z.boolean().optional().describe("Include already-read notifications (default false)"),
    group: z.string().optional().describe("Filter by notification group (mentions, replies, direct_message, reactions, updates, governance)"),
  }),

  markNotificationsRead: z.object({}),

  // Tension tools
  createTension: z.object({
    nestId: z.string().describe("ID of the role or circle to create the tension on. Use a role ID when that role is sensing the tension. Use a circle ID for cross-role, governance, or personally sensed tensions."),
    title: z.string().describe("The gap you're sensing — what is the difference between current reality and desired state (plain text)"),
    description: z.string().optional().describe("The observable facts — what you see/hear/experience that creates this tension (supports Markdown and HTML)"),
    feeling: z.string().optional().describe("The feeling this tension evokes in you — separated from the facts to keep the organizational response clean (plain text)"),
    needs: z.string().optional().describe("The personal or organizational need that is alive — what need is not being met (plain text)"),
  }),

  getTension: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
  }),

  listTensions: z.object({
    nestId: z.string().describe("ID of the circle or role to list tensions for"),
    search: z.string().optional().describe("Search query to filter tensions"),
    sort: z.string().optional().describe(SORT_DESCRIPTION),
    limit: z.number().optional().describe("Max results to return"),
    page: z.number().optional().describe("Page number for pagination"),
  }),

  updateTension: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
    title: z.string().optional().describe("Updated title — the gap being sensed (plain text)"),
    description: z.string().optional().describe("Updated description — the observable facts (supports Markdown and HTML)"),
    feeling: z.string().optional().describe("Updated feeling this tension evokes (plain text)"),
    needs: z.string().optional().describe("Updated need that is alive (plain text)"),
  }),

  deleteTension: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID to delete"),
  }),

  getTensionParts: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
  }),

  addTensionPart: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
    template: z.string().optional().describe("Propose a new item from a template (an id from nestr_list_templates). Its labels and title are used unless you send your own; its accountabilities and domains land on the proposal, and the rest of the template is added when the proposal is enacted."),
    _id: z.string().optional().describe("ID of an existing governance item to change or remove. Omit to propose a new item."),
    title: z.string().optional().describe("Title for the governance item"),
    labels: coerceFromJson(z.array(z.string())).optional().describe("Item type, e.g. ['role'], ['circle'], ['policy'], ['accountability'], ['domain']"),
    description: z.string().optional().describe("The primary content field — detailed information about the item. Supports Markdown and HTML."),
    purpose: z.string().optional().describe(PURPOSE_DESC),
    parentId: z.string().optional().describe("Parent ID — use to move/restructure items (e.g., move role to different circle)"),
    users: coerceFromJson(z.array(z.string())).optional().describe("User IDs to assign. For an election (with roleId), the one user being elected."),
    due: z.string().optional().describe("Due or re-election date, ISO. For an election, the term end; omit for no term."),
    accountabilities: coerceFromJson(z.array(z.string())).optional().describe("Accountability titles on a role. Sending this list replaces the accountabilities; leave it out to keep them as they are, or send [] to remove them all. Use the children tools for individual edits."),
    domains: coerceFromJson(z.array(z.string())).optional().describe("Domain titles on a role. Sending this list replaces the domains; leave it out to keep them as they are, or send [] to remove them all. Use the children tools for individual edits. Domains are exclusive control; the tools a role may use go in connectors."),
    connectors: coerceFromJson(z.array(z.object({
      _id: z.string().optional(),
      title: z.string().optional(),
      connector: z.string().optional(),
    }))).optional().describe("Connectors on a role (agents app): the tools it may use, each { _id?, title, connector } where connector is the catalog id from nestr_list_connectors. A connector is its own governance list, never a domain. Same semantics as accountabilities: on a change, connectors left out are proposed for removal; leave the field out to keep them untouched."),
    role: z.string().optional().describe("The role this output belongs to, for an operational output (pathway 3/4). Pair with users: users is WHO does it, role is the role it is asked of, and the work request names both (\"Ada as Systems: ...\"). A role id, not a title. Distinct from roleId, which is election mode."),
    roleId: z.string().optional().describe("Hold an ELECTION: the electable role to fill (Facilitator/Secretary/Rep Link or any electable role). Assigns or reconfirms the role's filler for a term WITHOUT changing its accountabilities/domains — provide users:[userId] (one person) and optional due (term). Do not combine with _id."),
    removeNest: z.boolean().optional().describe("Set true with _id to propose deletion of the referenced governance item (when the proposal is accepted, the item is removed). Distinct from nestr_remove_tension_part, which undoes a proposal part you already added. Requires _id; other body fields are ignored."),
  }).refine(
    (data) => !data.removeNest || !!data._id,
    { message: "removeNest:true requires _id to identify which item to propose for deletion" }
  ).refine(
    (data) => !data.roleId || (Array.isArray(data.users) && data.users.length === 1),
    { message: "An election (roleId) requires exactly one user to elect — users: [userId]." }
  ).refine(
    (data) => !(data.roleId && data._id),
    { message: "Provide either roleId (to hold an election) or _id (to change/delete an existing item), not both." }
  ),

  modifyTensionPart: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
    partId: z.string().describe("Part ID to modify"),
    title: z.string().optional().describe("Updated title"),
    description: z.string().optional().describe("Updated description — the primary content field. Supports Markdown and HTML."),
    purpose: z.string().optional().describe(PURPOSE_DESC),
    labels: coerceFromJson(z.array(z.string())).optional().describe("Updated labels"),
    parentId: z.string().optional().describe("Updated parent ID"),
    users: coerceFromJson(z.array(z.string())).optional().describe("Updated user assignments"),
    due: z.string().optional().describe("Updated due date (ISO format)"),
    accountabilities: coerceFromJson(z.array(z.string())).optional().describe("Updated accountabilities. Sending this list replaces the part's accountabilities; leave it out to keep them, or send [] to remove them all. Use the children tools for individual edits."),
    domains: coerceFromJson(z.array(z.string())).optional().describe("Updated domains. Sending this list replaces the part's domains; leave it out to keep them, or send [] to remove them all. Use the children tools for individual edits."),
    connectors: coerceFromJson(z.array(z.object({
      _id: z.string().optional(),
      title: z.string().optional(),
      connector: z.string().optional(),
    }))).optional().describe("Updated connectors, each { _id?, title, connector }. Replaces the connectors only; accountabilities and domains are left alone unless sent too."),
    role: z.string().optional().describe("Updated role for an operational output. A role id; pass an empty string to clear it."),
  }),

  removeTensionPart: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
    partId: z.string().describe("Part ID to remove from the proposal"),
  }),

  getTensionPartChildren: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
    partId: z.string().describe("Part ID"),
  }),

  createTensionPartChild: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
    partId: z.string().describe("Part ID"),
    title: z.string().describe("Title for the new accountability or domain"),
    labels: coerceFromJson(z.array(z.string())).describe("Labels defining the type: ['accountability'] or ['domain']"),
  }),

  updateTensionPartChild: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
    partId: z.string().describe("Part ID"),
    childId: z.string().describe("Child ID to update"),
    title: z.string().describe("Updated title"),
  }),

  deleteTensionPartChild: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
    partId: z.string().describe("Part ID"),
    childId: z.string().describe("ID of the child to take off the part (an existing accountability, domain or connector is removed when the proposal is enacted)"),
  }),

  getTensionChanges: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
    partId: z.string().describe("Part ID to get changes for"),
  }),

  getTensionStatus: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
  }),

  updateTensionStatus: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
    status: z.enum(["proposed", "draft"]).describe("'proposed' to submit for voting, 'draft' to retract back to draft"),
  }),

  // No user parameter, deliberately: the server derives the consenter from the
  // bearer token, so this can only answer as the caller.
  voteOnTension: z.object({
    nestId: z.string().describe("ID of the circle or role the tension belongs to"),
    tensionId: z.string().describe("Tension ID"),
    decision: z.enum(["accept", "escalate"]).describe("'accept' if nothing in the proposal stops your role doing its work, 'escalate' to object because something in it does"),
  }),

  // Graph link tools
  getGraphLinks: z.object({
    nestId: z.string().describe("Nest ID to get graph links for"),
    relation: z.string().describe("Relation name (e.g., 'meeting' for meeting agenda items)"),
    direction: z.enum(["outgoing", "incoming"]).optional().describe("Link direction: 'outgoing' (default) = links FROM this nest, 'incoming' = links TO this nest"),
    limit: z.number().optional().describe("Max results per page (default 50)"),
    page: z.number().optional().describe("Page number for pagination"),
  }),

  addGraphLink: z.object({
    nestId: z.string().describe("Source nest ID"),
    relation: z.string().describe("Relation name (e.g., 'meeting' to link a tension to a meeting as an agenda item)"),
    targetId: z.string().describe("Target nest ID to link to"),
  }),

  removeGraphLink: z.object({
    nestId: z.string().describe("Source nest ID"),
    relation: z.string().describe("Relation name (e.g., 'meeting')"),
    targetId: z.string().describe("Target nest ID to unlink"),
  }),

  help: z.object({
    topic: z.string().optional().describe("Topic key (e.g., 'search', 'labels', 'tensions'). Use 'topics' for the full list. If the key isn't a known internal topic, it's tried as a help-article slug from nestr.io/help/articles/<slug>; the response's 'Resolved as:' line says which matched."),
    search: z.string().optional().describe("Free-text query against the public help-article index (nestr.io/help/articles/*). Tolerates typos and common synonyms. Returns ranked matches, each with a title and one-line summary; fetch one with `topic: <slug>`."),
    includeImages: z.boolean().optional().describe("Help-article mode only. Default false: a fetch returns markdown + a numbered image-URL list, with NO image blocks. Set true to also attach the first maxImages content screenshots as inline image content (base64, downscaled to bound token cost), in document order. Decorative images (uncaptioned, or the header/thumbnail before the first content heading) are never auto-attached — request them by index via imageIndexes. Use when the user wants to *see* how something looks. Ignored for internal topics and search."),
    imageIndexes: coerceIntArray(z.array(z.number().int().nonnegative()).optional()).describe("Help-article mode only. Attach specific screenshots by their [index] from the numbered 'Images in this article' list shown in the response footer of a prior fetch. Pass an array of integers, e.g. [4,5,6]. Overrides the default selection AND the maxImages cap — exactly these indexes attach, in order (a [decorative] image attaches only when explicitly listed here). Ignored for internal topics and search."),
    maxImages: coerceFromJson(z.number().int().positive().optional()).describe("Help-article mode only. Cap on how many screenshots the default selection attaches (the first N content images in document order). Default 3, max 6. Ignored when imageIndexes is provided."),
  }).refine(
    (v) => Boolean(v.topic) || Boolean(v.search),
    { message: "Provide either `topic` or `search`." },
  ),

  diagnose: z.object({}).describe("No arguments — diagnose reads session state from the server."),

  // Connector tools (registration is workspace-admin only)
  listConnectors: z.object({
    workspaceId: z.string().describe("Workspace ID whose connector catalog to list"),
  }),

  listConnectorTemplates: z.object({
    workspaceId: z.string().describe("Workspace ID whose available connector templates to list"),
  }),

  registerConnector: z.object({
    templateId: z.string().optional().describe("Id of a template from nestr_list_connector_templates. Given this, everything else is filled in from the template and you should omit type/config/capabilities/exposure/authStrategy. ALWAYS prefer this over hand-registering a vendor the deployment already knows."),
    workspaceId: z.string().describe("Workspace ID to register the connector in"),
    type: z.enum(["mcp", "cli", "api"]).optional().describe("Transport: 'mcp' (MCP server over a url), 'api' (REST endpoint over a url), or 'cli' (a command). Required unless templateId is given."),
    name: z.string().optional().describe("Unique connector name within the workspace catalog. Required unless templateId is given, where it defaults to the template's own name."),
    config: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe("Per-type transport config, no secret. mcp/api need a url (e.g., { url: 'https://...' }); cli needs a command (e.g., { command: 'some-cli' }). Optional non-secret headers go under headers."),
    capabilities: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe("Capability descriptor: { discover: boolean, tools: [{ name, description, inputSchema }] }. discover:true lets the connector self-describe its tools at runtime."),
    exposure: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe("Exposure policy deciding which owners may bind: { userAgent: boolean, domainGated: boolean, allowShared: boolean }. Set domainGated:true to allow binding to a role, as one of its connectors (the name is historical; it no longer involves domains). allowShared is off by default and cannot be set to true here: a workspace admin turns it on in the app, under workspace settings > Integrations."),
    authStrategy: z.enum(["secret", "oauth2"]).optional().describe("How a principal connects: 'secret' (a one-time secret captured via the Connect button) or 'oauth2'. The agent never sees the secret."),
  }),

  createAgent: z.object({
    workspaceId: z.string().describe("Workspace ID to create the agent in"),
    name: z.string().describe("The AGENT's own name, as its identity calls it (e.g. 'Collab'). Not the name of the work: that belongs to the role this agent will fill."),
    description: z.string().optional().describe("What the agent is LIKE: its character and what it is careful about. Not its instructions, which belong in a skill on the role."),
    roleAssignable: z.boolean().optional().describe("Defaults to true. Pass false to create an ASSISTANT: an agent that can never be assigned to a role, so it can never stop being able to act with the authority of the person it helps."),
    agentConfig: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe("Runtime wiring, not persona: { runtimeCallbackUrl (https, or http to a *.svc.cluster.local service), tokenTtlSeconds (30-1800) }. Omit for an agent that runs on Nestr's own runtime."),
  }),

  updateAgent: z.object({
    workspaceId: z.string().describe("Workspace ID the agent belongs to"),
    userId: z.string().describe("The agent's user id, from nestr_list_users with agents:'only' or nestr_get_user"),
    name: z.string().optional().describe("The AGENT's own name, as its identity calls it. Cannot be blank."),
    description: z.string().optional().describe("What the agent is LIKE: its character and what it is careful about. Shown as its purpose wherever it is listed. Not its instructions, which belong in a skill on the role."),
    webSearch: z.boolean().optional().describe("Whether the agent may search the web."),
    status: z.enum(["active", "disabled"]).optional().describe("active or disabled. disabled stops the agent from starting any run, while it keeps its roles, projects, tasks and schedules; active switches it back on."),
    roleAssignable: z.boolean().optional().describe("false makes it an ASSISTANT that can never be assigned to a role. Refused while it still fills one; the error names the roles, so unassign it there first. true makes an assistant assignable again."),
    agentConfig: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe("Runtime wiring, not persona: { runtimeCallbackUrl (https, or http to a *.svc.cluster.local service), tokenTtlSeconds (30-1800) }. Replaces the stored wiring as a whole."),
    // Strict, as the description promises: a key this tool does not list is
    // refused and named, not stripped. Stripped, it would PATCH the known keys
    // and answer "every field you sent has landed" for one that never left.
  }).strict(),

  bindConnector: z.object({
    workspaceId: z.string().describe("Workspace ID the connector and owner belong to"),
    connectorId: z.string().describe("ID of an enabled connector from nestr_list_connectors"),
    ownerType: z.enum(["role", "role-connector", "workspace", "user", "agent"]).describe("Who gets access. 'role' is usually what you want: pass a role nest ID and the role's connector for it is found or created. 'role-connector' targets an existing connector nest directly. 'workspace' gives everyone. 'user' is one person's own account and 'agent' is one bot's own: both are personal, both need a workspace admin, and both are the wrong answer unless the thing really does belong to that one principal. See the tool description."),
    ownerId: z.string().describe("Owner ID. role: the role nest ID. role-connector: the connector nest ID. workspace: the workspace ID. user: the person's user ID. agent: the bot's user ID."),
  }),

  updateConnector: z.object({
    workspaceId: z.string().describe("Workspace ID the connector belongs to"),
    connectorId: z.string().describe("ID of the connector to update"),
    type: z.enum(["mcp", "cli", "api"]).optional().describe("Transport"),
    name: z.string().optional().describe("Unique connector name within the workspace catalog"),
    config: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe("Per-type transport config, no secret"),
    capabilities: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe("Capability descriptor"),
    exposure: coerceFromJson(z.record(z.string(), z.unknown())).optional().describe("Exposure policy: { userAgent, domainGated }"),
    authStrategy: z.enum(["secret", "oauth2"]).optional().describe("How a principal connects"),
    enabled: z.boolean().optional().describe("Switch the connector on or off in this workspace"),
  }),

  removeConnector: z.object({
    workspaceId: z.string().describe("Workspace ID the connector belongs to"),
    connectorId: z.string().describe("ID of the connector to remove from the catalog"),
  }),

  listConnections: z.object({
    workspaceId: z.string().describe("Workspace ID whose bindings to list"),
    includeDisabled: z.boolean().optional().describe("Include removed (disabled) bindings. Default false."),
  }),

  removeConnection: z.object({
    workspaceId: z.string().describe("Workspace ID the binding belongs to"),
    connectionId: z.string().describe("ID of the binding to remove, from nestr_list_connections"),
  }),

  getConnectLink: z.object({
    workspaceId: z.string().describe("Workspace ID the binding belongs to"),
    connectionId: z.string().describe("ID of the binding to connect, from nestr_list_connections"),
  }),

  revokeConnectionCredential: z.object({
    workspaceId: z.string().describe("Workspace ID the binding belongs to"),
    connectionId: z.string().describe("ID of the binding whose credential to revoke"),
  }),

  getAgentConnectorReach: z.object({
    workspaceId: z.string().describe("Workspace ID the agent belongs to"),
    agentUserId: z.string().describe("The agent's bot user ID"),
  }),

  runAgent: z.object({
    workspaceId: z.string().describe("Workspace ID the agent belongs to"),
    agentUserId: z.string().describe("The agent's bot user ID"),
    nestId: z.string().describe("The nest the run is pinned to: a role, a project, a task"),
    message: z.string().optional().describe("What this run is for. Omit for a plain 'advance this item' run."),
  }),

  getAgentMode: z.object({
    nestId: z.string().describe("The role, project or task"),
    agentUserId: z.string().describe("The agent's bot user ID"),
  }),

  setAgentMode: z.object({
    nestId: z.string().describe("The role, project or task this setting is for"),
    agentUserId: z.string().describe("The agent's bot user ID"),
    mode: z.enum(["reactive", "autonomous"]).nullable().optional()
      .describe("reactive (acts when triggered) or autonomous (works on a cadence). null clears this nest's own setting so it inherits again. Omit it to change only complexity."),
    recheck: z.string().min(1).optional()
      .describe("Required when mode is autonomous. An RRULE such as FREQ=DAILY or FREQ=WEEKLY;BYDAY=MO,WE,FR; hourly, daily and weekly are accepted as shorthand. Nothing more often than every 15 minutes: FREQ=MINUTELY;INTERVAL=15 is the fastest, a rule in minutes takes no BY parts, and there is no continuous cadence."),
    start: z.string().optional()
      .describe("ISO date-time the schedule starts at. It also sets the time of day the schedule runs at. A value with no offset is read as local time in tzid. Defaults to now."),
    tzid: z.string().optional()
      .describe("IANA time zone the schedule keeps its local time in, such as Europe/Amsterdam. Defaults to UTC."),
    complexity: z.enum(["auto", "easy", "medium", "hard"]).optional()
      .describe("Ceiling on how capable a model the agent's runs on this nest may use. easy: always the cheapest model. medium: the cheapest or the mid model, chosen per run. hard: any model, chosen per run. auto: chosen per run with no ceiling, except that scheduled runs stop at medium. Omit to leave it as it is. Pass it alone, with no mode, to change only the ceiling."),
  }).refine((v) => v.mode !== "autonomous" || !!v.recheck, {
    message: "recheck is required when mode is autonomous",
    path: ["recheck"],
  }).refine((v) => v.mode !== undefined || !!v.complexity, {
    message: "Pass mode, complexity, or both. There is nothing to set without one of them.",
    path: ["mode"],
  }).refine((v) => v.mode !== undefined || (!v.recheck && !v.start && !v.tzid), {
    message: "recheck, start and tzid change the schedule and need mode autonomous. Pass complexity alone to change only the ceiling.",
    path: ["mode"],
  }).refine((v) => v.mode !== null || !v.complexity, {
    message: "mode null clears this nest's own setting, ceiling included. Leave complexity out, or pass it alone to set only the ceiling.",
    path: ["complexity"],
  }),

  // File attachments (a comment id works as the nestId — files are keyed by nestId)
  getNestFiles: z.object({
    nestId: z.string().describe("Nest or comment ID whose file attachments to list"),
  }),

  readFile: z.object({
    nestId: z.string().describe("Nest or comment ID the file is attached to"),
    fileId: z.string().describe("File ID from nestr_get_nest_files"),
  }),

  uploadFile: z.object({
    nestId: z.string().describe("Nest or comment ID to attach the file to"),
    name: z.string().describe('File name including extension (e.g. "notes.md", "data.csv")'),
    contentType: z.string().describe('MIME type of the file (e.g. "text/markdown", "text/csv", "image/png")'),
    content: z.string().optional().describe("File content as UTF-8 text. Use for text-native files you author directly (.md, .txt, .csv, .json, .html, .svg, code). Stored verbatim. Provide this OR dataBase64, not both."),
    dataBase64: z.string().optional().describe("File bytes, base64-encoded. Use for binary content you already hold as base64. Provide this OR content, not both."),
    filePath: z.string().optional().describe("Path to a file on this machine. Only when the server runs locally (npx @nestr/mcp)."),
    inline: z.boolean().optional().describe(INLINE_UPLOAD_DESC),
  }).refine((v) => [v.content, v.dataBase64, v.filePath].filter((x) => x !== undefined).length === 1, {
    message: "Provide exactly one of content (UTF-8 text), dataBase64 (base64 bytes) or filePath (a local file).",
  }),

  getUploadUrl: z.object({
    nestId: z.string().describe("Nest or comment ID to attach the file to"),
    name: z.string().describe('File name including extension (e.g. "screenshot.png")'),
    contentType: z.string().describe('MIME type of the file (e.g. "image/png", "application/pdf")'),
    inline: z.boolean().optional().describe(INLINE_UPLOAD_DESC),
  }),

  deleteFile: z.object({
    nestId: z.string().describe("Nest or comment ID the file is attached to"),
    fileId: z.string().describe("File ID from nestr_get_nest_files"),
  }),
};

// Tool annotations for MCP: a display title plus hints for clients on tool
// behavior. The Claude and ChatGPT directories require a title on every tool.
// openWorldHint is true only when a call can reach beyond the Nestr workspace.
type Hints = { openWorld?: boolean };
const annotate = (readOnlyHint: boolean, destructiveHint: boolean) =>
  (title: string, { openWorld = false }: Hints = {}) => ({
    title,
    annotations: { title, readOnlyHint, destructiveHint, openWorldHint: openWorld },
  });
const readOnly = annotate(true, false);
const mutating = annotate(false, false);
const destructive = annotate(false, true);

// Tool definitions for MCP
export const toolDefinitions = [
  {
    name: "nestr_help",
    description: "Nestr documentation, three modes. (1) Internal topic: `topic` with a curated key (search, labels, nest-model, inbox, daily-plan, notifications, insights, tension-processing, skills, mcp-apps, authentication, scrum, okr, ...); 'topics' lists them all, and a plain word for a capability resolves to the topic that covers it, e.g. 'snooze' to scheduled-changes. (2) Help article: `topic` with a slug from nestr.io/help/articles/<slug>; returns markdown plus a numbered list of its images. Images are never attached by default: includeImages:true takes the first maxImages screenshots, imageIndexes:[..] takes chosen ones. Attach when the user wants to see how something looks. (3) Search: `search` with free text, **in English whatever language the conversation is in** — the corpus is English and the index scores slugs and keywords, so a query in another language usually returns nothing; returns ranked matches, each a title and one-line summary, tolerant of typos and synonyms (kanban/sprint to scrum). A topic is tried internally first, then as an article. Every response opens with 'Resolved as:' naming the mode, and topics and articles cross-link. Call before unfamiliar operations. No auth.",
    inputSchema: {
      type: "object" as const,
      properties: {
        topic: { type: "string", description: "Internal topic key or help-article slug. Use 'topics' for the full list of internal topics." },
        search: { type: "string", description: "Free-text query against the public help articles. Returns slugs to fetch via `topic`." },
        includeImages: { type: "boolean", description: "Article mode. Default false (markdown plus a numbered image-URL list). True attaches the first maxImages content screenshots inline, downscaled. Header, thumbnail and uncaptioned images are never auto-attached; reach those with imageIndexes." },
        imageIndexes: { type: "array", items: { type: "integer", minimum: 0 }, description: "Article mode. Attach screenshots by [index] from the numbered list in a prior response, e.g. [4,5,6]. Overrides the default selection and the maxImages cap, attaching exactly these in order." },
        maxImages: { type: "integer", minimum: 1, description: "Article mode. Caps the default selection (first N content images). Default 3, max 6. Ignored when imageIndexes is set." },
      },
    },
    ...readOnly("Search Nestr help"),
  },
  {
    name: "nestr_diagnose",
    description:
      "Server-side auth and session diagnostics. Call this FIRST when any other tool returns an auth error (AUTH_TOKEN_REJECTED_BY_NESTR / AUTH_REFRESH_FAILED / AUTH_SCOPE_INSUFFICIENT / AUTH_PROXY_HEADER_DROPPED). Returns: flow (A=server-managed refresh, B=client-managed refresh, unknown=API key), tokenPresented, tokenFingerprint, lastUpstream401At, lastRefreshAttempt, sessionCorrelationId, serverVersion, mcpClient, mcpClientVersion. Auth: none required — works whether or not the bearer is valid.",
    inputSchema: {
      type: "object" as const,
      properties: {},
    },
    ...readOnly("Diagnose connection"),
  },
  {
    name: "nestr_list_workspaces",
    description: "List workspaces. Prefer nestr_get_me with fullWorkspaces:true at session start. Paginated with meta.total.",
    inputSchema: {
      type: "object" as const,
      properties: {
        search: { type: "string", description: "Search query to filter workspaces" },
        sort: { type: "string", description: SORT_DESCRIPTION },
        limit: { type: "number", description: "Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page." },
        page: { type: "number", description: "Page number (1-indexed) for pagination" },
        stripDescription: { type: "boolean", description: STRIP_DESCRIPTION },
      },
    },
    ...readOnly("List workspaces"),
  },
  {
    name: "nestr_get_workspace",
    description: "Get details of a specific workspace including its purpose and member count",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        stripDescription: { type: "boolean", description: STRIP_DESCRIPTION },
      },
      required: ["workspaceId"],
    },
    ...readOnly("Get workspace"),
  },
  {
    name: "nestr_create_workspace",
    description: "Create a new workspace. Auth: OAuth only (user-scoped — workspace API keys cannot create new workspaces). On auth failure call nestr_diagnose. See nestr_help('workspace-setup') for guided setup.",
    inputSchema: {
      type: "object" as const,
      properties: {
        title: { type: "string", description: "Workspace name" },
        purpose: { type: "string", description: "Aspirational future state of the organization — a short north-star statement, not project details" },
        type: {
          type: "string",
          enum: ["personal", "collaborative"],
          description: "'personal' for individual use (free forever), 'collaborative' for team use (free trial). Defaults to 'collaborative'."
        },
        governance: {
          type: "string",
          enum: ["holacracy", "sociocracy", "roles_circles"],
          description: "Self-organization model. Defaults to 'roles_circles' (generic role-based)."
        },
        plan: {
          type: "string",
          enum: ["starter", "pro"],
          description: "Subscription plan for collaborative workspaces. Defaults to 'pro' (17-day trial)."
        },
        apps: {
          type: "array",
          items: { type: "string", enum: ["okr", "feedback", "insights"] },
          description: "Apps to enable (e.g., ['okr', 'feedback']). 'insights' requires pro plan."
        },
        layout: {
          type: "string",
          enum: ["board", "list"],
          description: "Layout style for personal workspaces. 'board' creates kanban columns (Todo, Doing, Done)."
        },


      },
      required: ["title"],
    },
    ...mutating("Create workspace"),
  },
  {
    name: "nestr_search",
    description: "Search nests in a workspace. Supports operators like label:, assignee:, createdby:, completed:, in:, sort:. `in:nestId` scopes to one subtree and `in:id1,id2` to any of several; a value that is not a nest id is refused rather than answered with an empty list. createdby: accepts me, an email address, or a user id. Always use completed:false for active work. See nestr_help('search') for full syntax. Results carry user ids; when presenting to a person, show names and/or emails. Pass `linkedUsers: true` to get them all resolved in the same request rather than calling nestr_get_user per id. Read the response before you count from it: `meta.total` is the full match count while `items` is one page of at most 50, `hasMore` and `nextPage` say whether rows were left behind, and `searchWarnings` names any filter the server could not apply, so a dropped filter never passes as a wider answer." + LIST_TEXT_TAB_NOTE,
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID to search in" },
        query: { type: "string", description: "Search query with optional operators (e.g., 'label:role', 'assignee:me completed:false')" },
        strict: { type: "boolean", description: "Reject the search outright when any operator, label or field filter in it was not recognised, instead of returning the broader result. Without it the dropped filter is still reported in `searchWarnings` and the broader result comes back, so you can tell the two apart either way. Pass strict when you would rather have no answer than a wider one." },
        linkedUsers: { type: "boolean", description: "Resolve every user id in the results to a full user, returned once in `linked.users`. Prefer this over calling nestr_get_user per id." },
        sort: { type: "string", description: `${SORT_DESCRIPTION} Takes precedence over sort:/sort-order: operators in the query.` },
        limit: { type: "number", description: "Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page." },
        page: { type: "number", description: "Page number (1-indexed) for fetching additional pages" },
        stripDescription: { type: "boolean", description: STRIP_DESCRIPTION },
        cleanText: { type: "boolean", description: CLEAN_TEXT_DESC },
        _listTitle: { type: "string", description: "Short title for the list UI header, 2-4 words, e.g. Marketing projects. Say what is shown, not the query." },
      },
      required: ["workspaceId", "query"],
    },
    // No _meta: completableListUi — search returns all types of nests (roles, circles, etc.).
    // The completable list app should only be used when results are confirmed to be completable items.
    ...readOnly("Search workspace"),
  },
  {
    name: "nestr_get_nest",
    description: "Get nest details. Supports comma-separated IDs for batch fetch. Add hints=true for contextual signals, fieldsMetaData=true for the declared field schema of every label on the nest, including fields with no value. For a single nest you can also diagnose it: provenance, rights, and whoCan (see explain_nest for a one-shot diagnosis). The users array holds user ids; when presenting to a person, resolve them to names and/or emails via nestr_get_user or nestr_list_users.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID, or comma-separated IDs for a batch (e.g. 'id1,id2'). Keep the URL under 2000 chars." },
        fieldsMetaData: { type: "boolean", description: "Set to true to include the declared field schema of every label on the nest (type, title, code, options, conditions), including fields that hold no value on this nest. nestr_get_label reads the same declarations off the label itself. Entries carrying proxySource name another nest the field lives on: writes go there and are authorised there." },
        hints: { type: ["string", "boolean"], enum: ["summary", "full", true, false], description: `${HINTS_DESC} Defaults to 'full' on a single read, which is what you want when you asked about one nest.` },
        hintTypes: { type: "array", items: { type: "string" }, description: "Keep only these hint types." },
        minSeverity: { type: "string", enum: ["info", "suggestion", "warning", "alert"], description: "Drop hints below this severity." },
        stripDescription: { type: "boolean", description: STRIP_DESCRIPTION },
        cleanText: { type: "boolean", description: CLEAN_TEXT_DESC },
        provenance: { type: "boolean", description: "Single nest. Which label and circle context defines each field and property, e.g. why a role has a given icon." },
        rights: { type: "boolean", description: "Single nest. The caller's composed rights (self read/update/delete) plus a deny trace naming what blocks each op, and why." },
        forUser: { type: "string", description: "Single nest, with rights=true. Rights for this user id instead of the caller. Caller must be a nest admin." },
        whoCan: { type: "string", description: "Single nest. Comma-separated ops (read,update,delete,create): who can perform each (admins + role-holders), with contact for admin callers." },
      },
      required: ["nestId"],
    },
    ...readOnly("Get item"),
  },
  {
    name: "nestr_explain_nest",
    description: "Diagnose a single nest: WHY it looks and behaves as it does. Returns field/property provenance (which label and circle defines each field, value, and property such as the icon), the caller's composed rights with a deny trace (why a field is read-only, why you cannot edit), and — when whoCan is given — who can perform an op and who to contact. Use this when a user asks 'why can't I ...', 'why is this read-only', 'where does this field come from', 'why does this role have a different icon', or 'who can change this'. When a role connector is held back on scheduled runs pending approval of the role's instructions, it says so in a connector_awaiting_instruction_approval hint with who can approve and where. For connection/auth errors use nestr_diagnose instead.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "The nest to diagnose (a single id)." },
        forUser: { type: "string", description: "Diagnose rights for this user id instead of the caller. Requires the caller to be an admin of the nest." },
        whoCan: { type: "string", description: "Comma-separated ops (read,update,delete,create) to also list who can perform each on this nest." },
      },
      required: ["nestId"],
    },
    ...readOnly("Explain item"),
  },
  {
    name: "nestr_get_nest_children",
    description: "Get children of a nest, or just the ones you want. Pass `search` with the full operator syntax to ask for a subset rather than fetching everything and filtering: `search: 'label:role'` returns a circle's roles in one call. Paginated at 50 per page; read meta.total for the match count." + LIST_TEXT_TAB_NOTE,
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Parent nest ID" },
        search: { type: "string", description: "Search scoped to this nest, full operator syntax. Ask for the subset you want instead of fetching every child and filtering: `label:role` for a circle's roles, `label:project fields.project.status:Waiting` for its waiting projects. `depth:1` is applied when you set no depth and the response says so in `appliedDefaults`; pass `depth:2` or higher to reach further down." },
        sort: { type: "string", description: SORT_DESCRIPTION },
        limit: { type: "number", description: "Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page." },
        page: { type: "number", description: "Page number (1-indexed)" },
        hints: { type: ["string", "boolean"], enum: ["summary", "full", true, false], description: `${HINTS_DESC} Defaults to 'summary' here: a listing at 'full' repeats the same paragraph once per row.` },
        hintTypes: { type: "array", items: { type: "string" }, description: "Keep only these hint types." },
        minSeverity: { type: "string", enum: ["info", "suggestion", "warning", "alert"], description: "Drop hints below this severity." },
        linkedUsers: { type: "boolean", description: "Resolve every user id in the results to a full user, returned once in `linked.users`. One request instead of one per id." },
        stripDescription: { type: "boolean", description: STRIP_DESCRIPTION },
        cleanText: { type: "boolean", description: CLEAN_TEXT_DESC },
        _listTitle: { type: "string", description: "Short descriptive title for the list UI header (e.g., \"Tasks for Website Redesign\", \"API project sub-tasks\"). Include the parent name for context." },
      },
      required: ["nestId"],
    },
    // No _meta: completableListUi — children can be any type (roles, accountabilities, etc.).
    // The completable list app should only be used when results are confirmed to be completable items.
    ...readOnly("Get child items"),
  },
  {
    name: "nestr_hints_rollup",
    description: "Count hints across a whole circle or workspace in one call. A hint on a single nest says \"this one has this problem\"; this says how many have it, which is the question you actually ask of a circle. Answers \"how healthy is this circle\", \"how many projects are waiting with no reason\", \"how many roles have nobody in them\" without reading every nest. Each result carries type, severity, count and a small sample to open. Read `notComputed`: it names every hint type this cannot count in one query, so a type listed there is unknown rather than zero. Do not sum counts across types, one nest can carry several; ask for a single hintTypes when you want a number that adds up.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest to roll up. A circle or the workspace root is the useful scope." },
        hintTypes: { type: "array", items: { type: "string" }, description: "Count only these hint types. Omit for every type this can compute." },
        minSeverity: { type: "string", enum: ["info", "suggestion", "warning", "alert"], description: "Drop rules below this severity. 'warning' is the useful floor for \"what needs attention\"." },
        sampleSize: { type: "number", description: "Example nests per type. Default 10, max 100, 0 for counts only." },
      },
      required: ["nestId"],
    },
    ...readOnly("Summarize circle health hints"),
  },
  {
    name: "nestr_api_spec",
    description: "The deployment's own OpenAPI document, so you can check whether the API has something rather than concluding \"I did not find it\" and guessing. Call with no arguments for the operation index (method, path, one-line summary). `search` filters by keyword against path and summary. `path` returns the full schema for one operation, including its parameters. Use this to answer \"is there an endpoint for X\" with certainty, and note that a negative here is a real negative: if it is not in the spec, this deployment does not serve it. For the search query language rather than the HTTP surface, use nestr_help('search'); for a filter you are unsure of, `strict: true` on nestr_search tells you whether it applied.",
    inputSchema: {
      type: "object" as const,
      properties: {
        search: { type: "string", description: "Filter operations by keyword against path and summary, e.g. 'meeting', 'tension', 'duration'." },
        path: { type: "string", description: "Return the full schema for one path, e.g. '/nests/{id}/children'." },
      },
    },
    ...readOnly("Look up Nestr API spec"),
  },
  {
    name: "nestr_create_nest",
    description: `Create a nest under a parent. Labels define the type, e.g. ['project'], ['role']. ${PRIME_LABEL_RULE} Sprint/epic/milestone never pair; stories link to those via graph relations. In established workspaces prefer the tension flow for governance. Meetings attach to a circle that ALREADY exists — the workspace anchor circle counts, and is the right parent when no sub-circle fits. Never create a circle to hold a meeting. Use \`['meeting','circle-meeting']\` for a tactical meeting, \`['meeting','governance']\` for a governance meeting, and set \`due\` to the start time. The server adds a \`task\` label to every nest that can be completed, alongside the labels you pass, unless one of them replaces task (declares \`inverseToggleLabel: "task"\`, as \`project\` does) or declares \`autoTaskLabel: false\`: expect \`task\` in the labels you read back, and do not write it back as if you had chosen it. See nestr_help('labels') and nestr_help('meetings').${writeReturns("nest", "nest")}`,
    inputSchema: {
      type: "object" as const,
      properties: {
        parentId: { type: "string", description: "Parent nest ID (workspace, circle, or project)" },
        title: { type: "string", description: "Title of the new nest (plain text, HTML tags stripped). Required unless you pass template or source." },
        template: { type: "string", description: "Create from a template: a template id (or core role key) from nestr_list_templates, which you call first. The template's labels and title are used unless you send your own, so title is optional. The same rights apply as in the app: if you may not create this directly, the 403 says to propose it in a governance tension instead (nestr_add_tension_part with template). The result carries templateReport (created, skipped, connectors: a connector's tool is kept, or cleared when its catalog entry was disabled). Over 300 items it answers at once and finishes in the background: read the created nest with nestr_get_nest until data.templateRun.status is done. With type 'template' it copies the template as a new template." },
        type: { type: "string", enum: ["template"], description: "Only 'template' can be set: it makes a template (admins only), or, under a template, adds to one. Template content is never live work. With source it captures an existing item as a template." },
        source: { type: "string", description: "With type 'template': make a template from this existing item (a deep copy of what you may read; credentials are never copied). Admins only. Cannot be combined with template." },
        dryRun: { type: "boolean", description: "With template or source: return the templateReport of what would be created and write nothing." },
        followTemplate: { type: "boolean", description: "With a core or registered role template: keep the role following its template." },
        governanceOnly: { type: "boolean", description: "With source: capture only the governance structure." },
        includeUsers: { type: "boolean", description: "With source: keep who fills roles and is assigned." },
        includeComments: { type: "boolean", description: "With source: keep comments." },
        description: { type: "string", description: CONTENT_DESC },
        purpose: { type: "string", description: PURPOSE_DESC },
        labels: {
          type: "array",
          items: { type: "string" },
          description: "Label IDs to apply (e.g., 'project', 'role', 'circle')",
        },
        fields: {
          type: "object",
          description: `Structured field values to set on creation (e.g., { 'project.status': 'Current' }, { 'skill.type': 'process' }). Same shape as nestr_update_nest fields — saves a follow-up update call. ${FIELD_KEYS_DESC}`,
        },
        users: {
          type: "array",
          items: { type: "string" },
          description: "User IDs to assign. ALWAYS set this for projects and tasks — use the role filler's user ID. Placing a nest under a role does NOT auto-assign it.",
        },
        start: {
          type: "string",
          description: START_DESC,
        },
        allDay: {
          type: "boolean",
          description: ALL_DAY_DESC,
        },
        due: {
          type: "string",
          description: "Due date (ISO 8601). SET THIS whenever the item is meant to happen at a time. It is a field, not a title: the sweep that fires dated work reads `due` and nothing else, so a task called \"Daily digest, 28 Aug\" with no due is invisible to it and simply never runs, with nothing anywhere saying so. For projects/tasks: the deadline, or the end when a start is set.",
        },
        completed: {
          type: "boolean",
          description: "Mark the nest completed on creation. Same field as nestr_update_nest, and subject to the same rule: the nest must be completable (a task, a prepared tension, a meeting), and projects use fields['project.status'] = 'Done' instead.",
        },
        accountabilities: {
          type: "array",
          items: { type: "string" },
          description: "Accountability titles for roles/circles. Each becomes an accountability child nest. Only used when labels include 'role' or 'circle'. Requires workspaceId.",
        },
        domains: {
          type: "array",
          items: { type: "string" },
          description: "Domain titles for roles/circles. Each becomes a domain child nest. Only used when labels include 'role' or 'circle'. Requires workspaceId.",
        },
        workspaceId: {
          type: "string",
          description: "Workspace ID. Required when creating roles/circles with accountabilities or domains.",
        },
        proxyAssign: { type: "string", description: `${PROXY_ASSIGN_DESC} Not applied when creating a role or circle with accountabilities or domains.` },
      },
      required: ["parentId"],
    },
    ...mutating("Create item"),
  },
  {
    name: "nestr_list_templates",
    description: "The templates you can use when creating something at a nest: exactly what the app offers under 'Apply template' there. Captured templates stored at that nest or above it, and for roles the core and registered roles. Each entry has _id, title, kind, labels, source ('template' or 'core'), scopeId, scopeTitle, nodeCount. Use an _id as template on nestr_create_nest (or nestr_add_tension_part to propose it). Read a template's contents with nestr_get_nest_children on its _id: template content is marked with template: { rootId, kind, scopeId } and is never live work.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Where you are creating: the circle, role or other nest the new item goes under" },
        label: {
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "Label ids to narrow by, e.g. 'circleplus-role', or several",
        },
      },
      required: ["nestId"],
    },
    ...readOnly("List templates"),
  },
  {
    name: "nestr_update_nest",
    description: `Update nest properties. Set parentId to move. Send only what changes. When replacing labels: ${PRIME_LABEL_RULE} Prefer tensions for governance. See nestr_help('nest-model') for fields and data namespacing.${writeReturns("nest", "nest")}`,
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID to update" },
        ...NEST_UPDATE_FIELD_PROPERTIES,
        accountabilities: {
          type: "array",
          items: { type: "string" },
          description: "Accountability titles for roles/circles (replaces existing). Requires workspaceId.",
        },
        domains: {
          type: "array",
          items: { type: "string" },
          description: "Domain titles for roles/circles (replaces existing). Requires workspaceId.",
        },
        workspaceId: {
          type: "string",
          description: "Workspace ID. Required when updating accountabilities or domains.",
        },
      },
      required: ["nestId"],
    },
    ...mutating("Update item"),
  },
  {
    name: "nestr_delete_nest",
    description: "Delete a nest. For governance items in established workspaces, use tensions instead. On a recurring item this deletes only that one nest and never ends the series: deleting an occurrence skips it, and deleting the series nest hands the series to its next occurrence, which carries on as the series. To skip an occurrence use nestr_skip_occurrence, to delete it and every later one use nestr_skip_occurrence with scope 'following', and to delete the whole series use nestr_delete_series. The delete is checked against the rights of the person behind the token, including a workspace-bound OAuth or agent token, so a caller who could not delete the nest themselves is refused with 403.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID to delete" },
      },
      required: ["nestId"],
    },
    ...destructive("Delete item"),
  },
  {
    name: "nestr_add_comment",
    description: "Add a comment to a nest, for progress updates and discussion. A comment is not a request for work: a mention notifies the person and gives them nothing to accept or track. To ask a role or a person for work, add an output to a tension with nestr_add_tension_part. Mentions need literal curly braces, see `body`. Optionally attach labels at creation." + writeReturns("post", "comment", "placement?, "),
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest or conversation the comment belongs to. A comment ID instead replies inside that thread. Direct-message conversations are flat, so a message ID there lands on the conversation and the response says where." },
        body: { type: "string", description: `Comment text. ${MENTION_DESC}` },
        labels: {
          type: "array",
          items: { type: "string" },
          description: "Optional label IDs to attach at creation (e.g. 'decision', 'question', or a custom ID). Personal labels are auto-scoped to the caller. Discover IDs via nestr_list_labels / nestr_list_personal_labels.",
        },
      },
      required: ["nestId", "body"],
    },
    ...mutating("Add comment"),
  },
  {
    name: "nestr_update_comment",
    description: "Update an existing comment's body and/or labels. Supports HTML and @mentions — **mentions MUST be wrapped in literal curly braces** (e.g. `@{aBcD1234eFgH5678i:roleNestId}`, NOT `@aBcD1234eFgH5678i`); without the braces the user is not notified. When `labels` is provided it REPLACES the existing label set — use nestr_add_label / nestr_remove_label for incremental changes." + writeReturns("comment", "comment"),
    inputSchema: {
      type: "object" as const,
      properties: {
        commentId: { type: "string", description: "Comment ID to update" },
        body: { type: "string", description: `Updated comment text. ${MENTION_DESC}` },
        labels: {
          type: "array",
          items: { type: "string" },
          description: "Optional full set of label IDs for the comment. When provided, this REPLACES the comment's existing labels. To incrementally add or remove a single label without replacing the rest, use nestr_add_label / nestr_remove_label with the commentId as the nestId.",
        },
      },
      required: ["commentId", "body"],
    },
    ...mutating("Update comment"),
  },
  {
    name: "nestr_delete_comment",
    description: "Delete a comment (soft delete).",
    inputSchema: {
      type: "object" as const,
      properties: {
        commentId: { type: "string", description: "Comment ID to delete" },
      },
      required: ["commentId"],
    },
    ...destructive("Delete comment"),
  },
  {
    name: "nestr_list_circles",
    description: "List all circles (teams/departments) in a workspace. Response includes meta.total showing total matching count.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        sort: { type: "string", description: SORT_DESCRIPTION },
        limit: { type: "number", description: "Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page." },
        page: { type: "number", description: "Page number (1-indexed)" },
        stripDescription: { type: "boolean", description: STRIP_DESCRIPTION },
      },
      required: ["workspaceId"],
    },
    ...readOnly("List circles"),
  },
  {
    name: "nestr_get_circle_roles",
    description: "Get all roles within a specific circle, including accountabilities. Response includes meta.total showing total matching count.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        circleId: { type: "string", description: "Circle ID" },
        sort: { type: "string", description: SORT_DESCRIPTION },
        limit: { type: "number", description: "Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page." },
        page: { type: "number", description: "Page number (1-indexed)" },
        stripDescription: { type: "boolean", description: STRIP_DESCRIPTION },
      },
      required: ["workspaceId", "circleId"],
    },
    ...readOnly("Get circle roles"),
  },
  {
    name: "nestr_get_ai_usage",
    description: "How much AI budget has my role used this month, and how fast? Read-only. With no argument: the role(s) you fill, this month. Amounts are AI tokens, the credit unit (1000 per US dollar); inputLlmTokens and outputLlmTokens are model token counts, a different thing. Each role has a per-day series; compare it with daysElapsed and daysInMonth to judge pace. Numbers can lag: a run counts only when it finishes. roles + otherRoles + noRole + beforeTracking = workspaceTotal, and runs from before perRoleCompleteFrom are not split by role. perDay is the workspace total per day. Circle admins may pass the roleId of a role in their circle, or the circleId of the circle to read all its roles: circle then holds the total, shareOfWorkspace (0 to 1) and a per-day series. A share is always aiTokens divided by workspaceTotal.aiTokens (which includes noRole and beforeTracking), for a role as for a circle; report no other kind of share.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID. Only needed when you can reach more than one workspace." },
        month: { type: "string", description: "Calendar month as YYYY-MM (UTC). Default: the current month." },
        roleId: { type: "string", description: "Another role to read, if you may. Default: the role(s) you fill." },
        circleId: { type: "string", description: "Roles of this circle and its sub-circles, with the circle total and its share of the workspace, if you may. Not together with roleId." },
      },
    },
    ...readOnly("Get AI usage"),
  },
  {
    name: "nestr_get_capacity",
    description: "Where effort went and who is allocated how much, by person, role or circle. Read-only. Needs the Capacity Insights app (Pro). The period is in meta. A workspace API key is refused unless its permission profile opens the capacity insight." + CAPACITY_PERCENT_NOTE + CAPACITY_TOTALS_NOTE + CAPACITY_REPORT_NOTE,
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        from: { ...CAPACITY_DATE_SCHEMA, description: CAPACITY_FROM_DESC },
        to: { ...CAPACITY_DATE_SCHEMA, description: CAPACITY_TO_DESC },
        groupBy: { type: "string", enum: ["person", "role", "circle"], description: "What a row is. Default: person." },
        nestId: { type: "string", description: "Only this circle and the circles in it" },
        userId: { type: "string", description: "Only this person, or 'me'" },
        unit: { type: "string", enum: ["percent", "hours", "fte"], description: CAPACITY_UNIT_DESC },
        by: { type: "string", enum: ["person", "assistant", "agent"], description: CAPACITY_BY_DESC },
        step: { type: "string", enum: ["day", "week", "month"], description: CAPACITY_STEP_DESC },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Rows, 1 to 500. Default: 50." },
      },
      required: ["workspaceId"],
    },
    ...readOnly("Get capacity"),
  },
  {
    name: "nestr_get_my_capacity",
    description: "Your own effort by role next to your availability, state and allocations. Read-only. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose." + MY_CAPACITY_PERCENT_NOTE + CAPACITY_REPORT_NOTE,
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: OWN_WORKSPACE_DESC },
        from: { ...CAPACITY_DATE_SCHEMA, description: CAPACITY_FROM_DESC },
        to: { ...CAPACITY_DATE_SCHEMA, description: CAPACITY_TO_DESC },
        unit: { type: "string", enum: ["percent", "hours", "fte"], description: CAPACITY_UNIT_DESC },
      },
      additionalProperties: false,
    },
    ...readOnly("Get my capacity"),
  },
  {
    name: "nestr_set_capacity_state",
    description: "Set or clear the capacity state of the person you act for. It shows on their avatar to people who may see their capacity. Use it only when the person asks for it. Never infer a state from workload, effort, allocations or a conversation. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: OWN_WORKSPACE_DESC },
        value: { type: ["string", "null"], enum: ["room", "right", "stretched", null], description: CAPACITY_STATE_DESC },
      },
      required: ["value"],
      additionalProperties: false,
    },
    ...mutating("Set capacity state"),
  },
  {
    name: "nestr_get_availability",
    description: "A member's availability and time away, plus fullTimeHours of the workspace. Read-only. For the person, and for workspace admins who may see that person's capacity. Empty lists mean a full-time week is assumed. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        userId: { type: "string", description: AVAILABILITY_USER_DESC },
      },
      required: ["workspaceId", "userId"],
    },
    ...readOnly("Get availability"),
  },
  {
    name: "nestr_set_availability",
    description: "Change a member's availability and time away, for the person and workspace admins. Read the current values first with nestr_get_availability: each list you send replaces the whole list, and every entry you leave out is lost. Send at least one of the two; the other is read and sent back as it is. With the version you read, the change is refused when someone else changed them since: read again and redo it. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        userId: { type: "string", description: AVAILABILITY_USER_DESC },
        availability: {
          type: "array",
          description: AVAILABILITY_DESC,
          items: {
            type: "object",
            properties: { from: CAPACITY_DATE_SCHEMA, percentage: { type: "number" }, weeklyHours: { type: "number" } },
            required: ["from", "percentage"],
            additionalProperties: false,
          },
        },
        timeAway: {
          type: "array",
          description: TIME_AWAY_DESC,
          items: {
            type: "object",
            properties: { from: CAPACITY_DATE_SCHEMA, to: CAPACITY_DATE_SCHEMA },
            required: ["from", "to"],
            additionalProperties: false,
          },
        },
        version: { type: "string", minLength: 1, description: AVAILABILITY_VERSION_DESC },
      },
      required: ["workspaceId", "userId"],
      additionalProperties: false,
    },
    ...destructive("Set availability"),
  },
  {
    name: "nestr_list_allocations",
    description: "Who is allocated how much on a project or to-do: allocations, total, warnings and mayEdit. Read-only. Warnings that give someone's hours are there only for people whose capacity you may see. null or missing means not shown to you or not planned, never zero. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Project or to-do ID" },
      },
      required: ["nestId"],
    },
    ...readOnly("List allocations"),
  },
  {
    name: "nestr_save_allocation",
    description: "Add an allocation on a project or to-do, or change one when you pass allocationId. Adding needs userId, amount and unit. Changing updates only what you send. For whoever may change the assignees. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Project or to-do ID" },
        allocationId: { type: "string", minLength: 1, description: ALLOCATION_ID_DESC },
        userId: { type: "string", description: "Who is allocated" },
        amount: { type: "number", description: ALLOCATION_AMOUNT_DESC },
        unit: { type: "string", enum: ["hours", "percent"], description: ALLOCATION_UNIT_DESC },
        from: { ...CAPACITY_DATE_SCHEMA, description: "First day, YYYY-MM-DD. Default when creating: the start of the work." },
        to: { ...CAPACITY_DATE_SCHEMA, description: "Last day, YYYY-MM-DD, included. Default when creating: the due date of the work." },
      },
      required: ["nestId"],
      additionalProperties: false,
    },
    ...mutating("Save allocation"),
  },
  {
    name: "nestr_remove_allocation",
    description: "Remove an allocation from a project or to-do. For whoever may change the assignees. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Project or to-do ID" },
        allocationId: { type: "string", minLength: 1, description: "Allocation id from nestr_list_allocations" },
      },
      required: ["nestId", "allocationId"],
    },
    ...destructive("Remove allocation"),
  },
  {
    name: "nestr_get_nest_members",
    description: "Who are the members of a circle, and how many are there? Pass the circle's id: the answer is everyone filling a role in the circle plus the lead and rep links of its direct sub-circles, as user objects with names, and meta.total is the head count. This is the tool for \"who is in this circle\" and \"how many people are in this team\": do not derive it from nestr_get_circle_roles, which misses the sub-circle links and counts a person once per role. Set includeSubCircles for everyone working anywhere beneath the circle. For any other nest the members are the people it is assigned to (for a role, its fillers); meta.source says which answer you got, 'circle' or 'users'.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID: a circle, a role, or any other nest" },
        includeSubCircles: { type: "boolean", description: "For a circle: also count everyone filling a role anywhere beneath it, sub-circles included." },
        includeSuspended: { type: "boolean", description: "Include members suspended in the workspace. Default false." },
        limit: { type: "number", description: "Page size, default 200, maximum 500. meta.total is always the full count, whatever you pass." },
        after: { type: "string", description: "Cursor: `next_cursor` from the previous page. It is null on the last page." },
      },
      required: ["nestId"],
    },
    ...readOnly("Get circle or role members"),
  },
  {
    name: "nestr_list_user_roles",
    description: "Which roles does a person actually FILL? Omit userId for yourself. This is the only correct way to answer \"what are my roles?\" — nestr_list_roles returns every role in the workspace, most of which are somebody else's. An empty result means they fill no roles yet, which is normal for a new member: report that plainly and never substitute the workspace's role list.",
    inputSchema: {
      type: "object" as const,
      properties: {
        userId: { type: "string", description: "User ID to look up. Omit for yourself. Requires workspaceId when set." },
        workspaceId: { type: "string", description: "Workspace ID. Required when userId is set; omit to answer across every workspace you belong to." },
      },
    },
    ...readOnly("List roles a person fills"),
  },
  {
    name: "nestr_list_roles",
    description: "List ALL roles that exist in a workspace, whoever fills them. Not the caller's roles: check each role's `users` array for who fills it, or use nestr_list_user_roles to ask who fills what. Response includes meta.total showing total matching count.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        sort: { type: "string", description: SORT_DESCRIPTION },
        limit: { type: "number", description: "Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page." },
        page: { type: "number", description: "Page number (1-indexed)" },
        stripDescription: { type: "boolean", description: STRIP_DESCRIPTION },
        linkedUsers: { type: "boolean", description: "Resolve every user id in the results to a full user, returned once in `linked.users`. One request instead of one per id." },
      },
      required: ["workspaceId"],
    },
    ...readOnly("List all roles"),
  },
  // ---- Direct messages ----
  // A thread is the unit and its id is the whole address. There is no container to fetch
  // first: start from nestr_list_dms, optionally narrowed to one person with withUser.
  {
    name: "nestr_list_dms",
    description: "List your open direct-message threads, most recently posted first. Closed ones are left out unless includeCompleted is set. Pass withUser to see only the ones with a particular person; withUser:'nestr_support' is your Nestradamus conversation. Each thread carries participants, so a flat list still tells you who you are talking to.",
    inputSchema: {
      type: "object" as const,
      properties: {
        withUser: { type: "string", description: "Only threads with this person: user id, username or email" },
        unread: { type: "boolean", description: "Only threads with messages you have not read" },
        includeCompleted: { type: "boolean", description: "Also return closed conversations (left out by default)" },
        limit: { type: "number", description: "Threads per page (default 50, max 200)" },
        page: { type: "number", description: "Page number, 1-based" },
      },
    },
    ...readOnly("List direct messages"),
  },
  {
    name: "nestr_start_dm_thread",
    description: "Start a new direct-message thread with someone. Use it for a new subject rather than reopening an old thread. You must share a workspace with them, or already have a conversation with them. A DM needs at least one PERSON in it: agents cannot hold a private conversation with each other, and the server refuses one. That is the wrong channel rather than a missing permission, so do not ask anyone to widen anything. To reach another agent, comment on the work itself and mention them there, or raise a tension to the role that owns it, which keeps the exchange where the people accountable for the work can read it.",
    inputSchema: {
      type: "object" as const,
      properties: {
        user: { type: "string", description: "Who to message: user id, username or email" },
        title: { type: "string", description: "Optional title. Defaults to a dated one, as the app uses." },
      },
      required: ["user"],
    },
    ...mutating("Start direct message thread"),
  },
  // ---- Support queues ----
  // A queue is a label on threads across many DM spaces, not a space itself. It hands
  // back thread ids, and a thread id is the whole address: nestr_get_dm_thread /
  // nestr_get_dm_posts take it directly.
  {
    name: "nestr_list_queues",
    description: "List the support queues you can see: the ones you monitor, plus any you have raised a thread in. Each carries `subscribed`, which decides what nestr_list_queue_threads returns for you.",
    inputSchema: { type: "object" as const, properties: {} },
    ...readOnly("List queues"),
  },
  {
    name: "nestr_list_queue_threads",
    description: "List threads in a support queue, most recently posted first. If you subscribe to the queue you get every thread in it; otherwise you get only the ones you raised, which is how you find your own open support tickets. Pass unread:true for just what has moved. Read one with nestr_get_dm_thread using the id you get back.",
    inputSchema: {
      type: "object" as const,
      properties: {
        key: { type: "string", description: "Queue key, e.g. 'support'" },
        unread: { type: "boolean", description: "Only threads you have not read" },
      },
      required: ["key"],
    },
    ...readOnly("List queue threads"),
  },
  {
    name: "nestr_get_dm_thread",
    description: "Get a direct-message thread as a nest, with hints. Pass unread:true to embed the posts you have not read in the same call, which is usually what you want when picking a thread back up.",
    inputSchema: {
      type: "object" as const,
      properties: {
        threadId: { type: "string", description: "Thread id" },
        unread: { type: "boolean", description: "true embeds unread posts, false embeds read ones" },
      },
      required: ["threadId"],
    },
    ...readOnly("Get direct message thread"),
  },
  {
    name: "nestr_update_dm_thread",
    description: "Update a direct-message thread: rename it, close or reopen it, or change who is in it. Send only the keys you want changed, as with nestr_update_nest. completed:true closes a conversation once it is dealt with, which takes it out of nestr_list_dms without losing it; completed:null reopens. `users` is the participant list you want, so read the thread first and send the list with someone added or removed; the bot and the person who raised the thread cannot be removed. Answers with the updated thread.",
    inputSchema: {
      type: "object" as const,
      properties: {
        threadId: { type: "string", description: "Thread id" },
        title: { type: "string", description: "New thread title" },
        completed: { type: ["boolean", "null"], description: "true closes the conversation, null reopens it" },
        users: { type: "array", items: { type: "string" }, description: "The participant list you want, replacing the current one" },
      },
      required: ["threadId"],
    },
    ...mutating("Update direct message thread"),
  },
  {
    name: "nestr_get_dm_posts",
    description: "Read the posts in a direct-message thread, oldest first, each with its nested replies. Pass unread:true for just what is new, false for the rest.",
    inputSchema: {
      type: "object" as const,
      properties: {
        threadId: { type: "string", description: "Thread id" },
        unread: { type: "boolean", description: "true for unread posts, false for read ones. Omit for all." },
        depth: { type: ["number", "string"], description: "Include posts on descendant nests, or 'all'" },
      },
      required: ["threadId"],
    },
    ...readOnly("Read direct messages"),
  },
  {
    name: "nestr_post_dm_message",
    description: "Post a message into a direct-message thread.",
    inputSchema: {
      type: "object" as const,
      properties: {
        threadId: { type: "string", description: "Thread id" },
        body: { type: "string", description: "Message text. Supports HTML and Markdown." },
      },
      required: ["threadId", "body"],
    },
    ...mutating("Send direct message"),
  },
  {
    name: "nestr_mark_post_read",
    description: "Mark a conversation read up to and including this post. Works for any post, not only direct messages. The marker never moves backwards, so calling it on an older post is harmless.",
    inputSchema: {
      type: "object" as const,
      properties: {
        postId: { type: "string", description: "Post to mark read up to" },
      },
      required: ["postId"],
    },
    ...mutating("Mark posts as read"),
  },
  {
    name: "nestr_send_email",
    description: "Agent runs only: email members of your workspace, from Nestr's own mail. Address people by Nestr user id, or a role by its id to reach whoever fills it now; there is no way to type an email address, and people outside the workspace cannot be reached. To hand on an email from a mailbox you read (Gmail or Outlook), pass `forward` with the message id (and the connection only if you read more than one mailbox; Nestr tells you which ones there are): Nestr fetches the original and attaches it whole, with its attachments, so never download, decode or re-encode a message yourself, and replies go to its sender. Your `body` is the cover note. The workspace admin has to have switched agent email on, members who turned these emails off are skipped, and there are daily limits; the result lists who was sent to and who was skipped and why. A message is forwarded to the same person only once, and the same email goes to a person once per run: if you call again, for example after a timeout, the result lists them under alreadySent, which means they DID get it, so do not send it again.",
    inputSchema: {
      type: "object" as const,
      properties: {
        to: {
          type: "array",
          items: { type: "string" },
          description: "Nestr user ids and/or role ids (at most 20). A role id reaches whoever fills the role now. Never an email address.",
        },
        subject: { type: "string", description: "Subject line (at most 200 characters)" },
        body: { type: "string", description: "Plain text. Paragraphs and links are kept; markup is shown as text. Required unless you forward." },
        forward: {
          type: "object",
          description: "Attach an existing email from a connected mailbox. Nestr fetches it; you only name it.",
          properties: {
            connectionId: { type: "string", description: "The mailbox connection the message is in. Optional when this run reads one mailbox." },
            messageId: { type: "string", description: "The provider's message id, as the mailbox tools returned it" },
          },
          required: ["messageId"],
        },
      },
      required: ["to", "subject"],
    },
    ...destructive("Send email to members"),
  },
  {
    name: "nestr_escalate_to_support",
    description: "Bring a human from Nestr support into a Nestradamus conversation. Call it straight away only when the person explicitly asks for a human. Otherwise, when you do not know, have answered the wrong question more than once, or something needs Nestr staff to look at their account, OFFER to bring someone in and call this only after they say yes. Never escalate on a hunch that they are struggling. Find the thread with nestr_list_dms({withUser:'nestr_support'}). Safe to call twice; a thread already waiting stays as it is. Only works on a conversation Nestradamus is in.",
    inputSchema: {
      type: "object" as const,
      properties: {
        threadId: { type: "string", description: "Thread id to escalate" },
        reason: { type: "string", description: "One or two sentences for whoever picks this up: what is needed and what has been tried. They can read the thread, so do not summarise it." },
      },
      required: ["threadId", "reason"],
    },
    ...mutating("Ask Nestr support for a person", { openWorld: true }),
  },
  {
    name: "nestr_get_insights",
    description: "Get organizational health metrics and trends. Each metric has currentValue (in meta.period) and compareValue (in meta.comparePeriod). The response's meta.period and meta.comparePeriod name the exact dates analysed and compared against: quote both whenever you report a value or a change. meta.valueSemantics says how each dataType reads. Pro plan: one circle (nestId), personal (userId: 'me'); below Pro these return a 402 whose message says what Pro adds. Requires Insights app. See nestr_help('insights').",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        includeSubCircles: { type: "boolean", description: "Include metrics from sub-circles (default: true). Cannot be false when userId is provided." },
        userId: { type: "string", description: "Filter metrics for one user (Pro plan only). Pass 'me' for the person you act for. Cannot be combined with nestId." },
        nestId: { type: "string", description: "Filter metrics for a specific circle/nest (Pro plan only). Cannot be combined with userId." },
        from: { type: "string", description: "Start of the analysed period (ISO 8601). Defaults to one month before `to`. The comparison period has the same length and ends at `from`." },
        to: { type: "string", description: "End of the analysed period (ISO 8601). Defaults to now." },
        endDate: { type: "string", description: "Deprecated alias of `to`." },
      },
      required: ["workspaceId"],
    },
    ...readOnly("Get workspace insights"),
  },
  {
    name: "nestr_get_insight",
    description: "Get a single workspace metric with its current and compare values. Use after nestr_get_insights to drill into a specific metric. The response's meta.period and meta.comparePeriod name the exact dates analysed and compared against: quote both whenever you report a value or a change. Requires the Insights app to be enabled.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        metricId: { type: "string", description: "Metric ID/type from getInsights (e.g., 'role_count', 'tactical_completed')" },
        from: { type: "string", description: "Start of the analysed period (ISO 8601). Defaults to one month before `to`. The comparison period has the same length and ends at `from`." },
        to: { type: "string", description: "End of the analysed period (ISO 8601). Defaults to now." },
      },
      required: ["workspaceId", "metricId"],
    },
    ...readOnly("Get one insight"),
  },
  {
    name: "nestr_compare_insight_circles",
    description: "Compare one Nestr usage metric across the direct child circles of a circle (Pro plan; below Pro a 402 says what Pro adds). Each row has the circle's value, compareValue, delta and direction. A row with excludeFromComparison:true is the parent, whose value includes its children, so do not rank it against them. The response's meta.period and meta.comparePeriod name the exact dates analysed and compared against: quote both whenever you report a value or a change. Requires Insights app.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        metricId: { type: "string", description: "Metric ID from nestr_get_insights, e.g. 'tactical_completed'" },
        parentNestId: { type: "string", description: "The circle whose direct child circles to compare. Defaults to the workspace." },
        from: { type: "string", description: "Start of the analysed period (ISO 8601). Defaults to one month before `to`. The comparison period has the same length and ends at `from`." },
        to: { type: "string", description: "End of the analysed period (ISO 8601). Defaults to now." },
        includeSubCircles: { type: "boolean", description: "Whether each circle's value includes its sub-circles (default: true)." },
      },
      required: ["workspaceId", "metricId"],
    },
    ...readOnly("Compare insight across circles"),
  },
  {
    name: "nestr_list_users",
    description: "List members of a workspace: its people, its agents, or both. Response includes meta.total showing total matching count. Also the tool to resolve user ids in bulk: when presenting users to a person, show names and/or emails, never bare ids. With agents:'only' this is how you find out which other agents exist and what each is for: an agent carries bot:true, its purpose in profile.agentDescription, and assistant:true when it may never fill a role. An assistant is the one to hand work to that needs a person's OWN credentials, which a role-filling agent cannot reach. Each member carries `labels` and `fields` (`<labelId>.<code>` values) as far as the caller may read them; `label` filters to members holding one user label.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        search: { type: "string", description: "Search by name or email" },
        agents: {
          type: "string",
          enum: ["only", "exclude"],
          description: "'only' for this workspace's agents, 'exclude' for its people. Omit for both.",
        },
        limit: { type: "number", description: "Omit on first call to see meta.total count" },
        page: { type: "number", description: "Page number (1-indexed)" },
        label: { type: "string", description: "Only members carrying this user label (short id or `<workspaceId>:<id>`)" },
      },
      required: ["workspaceId"],
    },
    ...readOnly("List users"),
  },
  {
    name: "nestr_list_labels",
    description: "List available labels in a workspace. Each row carries only `_id` and `title`: for a label's fields, its `display` settings and autoComplete call nestr_get_label. Response includes meta.total showing total matching count. The list does not carry autoComplete, so it mixes labels a person can pick with internal machinery they cannot. Call nestr_get_label before offering a label as a choice to somebody.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        search: { type: "string", description: "Search query" },
        limit: { type: "number", description: "Omit on first call to see meta.total count" },
        page: { type: "number", description: "Page number (1-indexed)" },
      },
      required: ["workspaceId"],
    },
    ...readOnly("List labels"),
  },
  {
    name: "nestr_get_projects",
    description: "List all projects in a workspace. Check fields['project.status'] for status (Future/Current/Waiting/Done). Paginated." + LIST_TEXT_TAB_NOTE,
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        sort: { type: "string", description: SORT_DESCRIPTION },
        limit: { type: "number", description: "Page size, default and maximum 50. meta.total is always the full match count, whatever you pass; fetch the rest with page." },
        page: { type: "number", description: "Page number (1-indexed)" },
        stripDescription: { type: "boolean", description: STRIP_DESCRIPTION },
        cleanText: { type: "boolean", description: CLEAN_TEXT_DESC },
        _listTitle: { type: "string", description: "Short descriptive title for the list UI header (e.g., \"Engineering projects\", \"All projects\"). Omit for default." },
        linkedUsers: { type: "boolean", description: "Resolve every user id in the results to a full user, returned once in `linked.users`. One request instead of one per id." },
      },
      required: ["workspaceId"],
    },
    _meta: completableListUi,
    ...readOnly("List projects"),
  },
  {
    name: "nestr_get_comments",
    description: "Get comments and discussion history on a nest, including full nested reply threads. By default returns only comments posted directly on the given nest. Widen with depth to also include comments on descendant nests, or pass a workspace/circle nest ID with depth='all' to gather large sets of communication for analysis. Carries an unread_posts hint when you have not read everything; nestr_mark_post_read acknowledges up to a given post, on any nest, not just direct messages. Returns one page of at most 50 top-level comments, each with its replies nested inside, so a single call may not be the whole thread: hasMore and nextPage in the response say whether there is more, so pass nextPage as page until hasMore is false. Without sort or unread the order is not fixed; sort: createdAt runs from oldest to newest. unread looks at top-level comments, so a new reply under a comment you have already read is not returned with unread: true. To find comments by label or date across a circle, search with type:comment is usually shorter.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID to get comments from. Pass a workspace ID to gather communication across the whole workspace (combine with depth='all')." },
        depth: {
          oneOf: [{ type: "number" }, { type: "string", enum: ["all"] }],
          description: "How deep below the context nest to look for comments. 0 (default) returns only comments directly on this nest; N includes comments on descendants up to N levels deep; 'all' includes comments on this nest and every descendant.",
        },
        unread: { type: "boolean", description: "true for comments you have not read, false for the ones you have. Omit for all. Looks at top-level comments: a new reply under one you have already read is not returned with true. Combine with depth to sweep a circle for what you have missed." },
        limit: { type: "number", description: "Top-level comments per page, each with its replies nested inside. Default and maximum 50. hasMore and nextPage in the response say whether there is more." },
        page: { type: "number", description: "Page number (1-indexed). Pass nextPage from the previous response. With unread set, meta counts all comments before that filter, so go by hasMore rather than meta.total_pages." },
        sort: { type: "string", description: "Field to order by, - prefix for descending. createdAt runs from oldest to newest, -createdAt returns the newest comments first." },
      },
      required: ["nestId"],
    },
    ...readOnly("Get comments"),
  },
  {
    name: "nestr_get_circle",
    description: "Get details of a specific circle including purpose, domains, and accountabilities.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        circleId: { type: "string", description: "Circle ID" },
        stripDescription: { type: "boolean", description: STRIP_DESCRIPTION },
      },
      required: ["workspaceId", "circleId"],
    },
    ...readOnly("Get circle"),
  },
  {
    name: "nestr_get_user",
    description: "Get details of a specific user including profile, roles, and contact info. Use it to resolve a user id to a name and email; when presenting users to a person, show names and/or emails, never bare ids. Also returns the member's user labels (`labels`) and their field values (`fields`, keyed `<labelId>.<code>`), as far as the caller may read them.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        userId: { type: "string", description: "User ID" },
      },
      required: ["workspaceId", "userId"],
    },
    ...readOnly("Get user"),
  },
  {
    name: "nestr_add_workspace_user",
    description:
      "Adds a user to a workspace by email, creating the account if needed. It SENDS A REAL INVITE "
      + "EMAIL, so confirm with the requester first. Covers seats, membership, plan headcount, adding "
      + "a colleague. It provisions only domains the workspace added and Nestr verified: personal "
      + "providers (gmail.com) are always refused, and an added domain stays refused until verified. "
      + "That limits this tool, not the workspace. The in-app invite (Workspace settings, Users, "
      + "\"Invite users\") accepts any address with no domain check, so offer it first on a refusal. "
      + "NEVER suggest clearing the workspace domain list: it keeps the requirement, kills the only "
      + "way to meet it, and breaks auto-join. Suggest adding a domain only when they control that "
      + "company domain. Nestr review "
      + "takes up to 24 hours.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        username: { type: "string", description: "Email address of the user to add" },
        fullName: { type: "string", description: "Full name (for new accounts)" },
        language: { type: "string", description: "Language preference (e.g., 'en', 'nl')" },
      },
      required: ["workspaceId", "username"],
    },
    ...mutating("Add workspace member", { openWorld: true }),
  },
  {
    name: "nestr_get_label",
    description: "Get details of a specific label, including fields, properties, group and autoComplete. `autoComplete: false` marks a system label: it is withheld from the label picker, and an already-applied one is hidden from the label tags on the nest too, so the person cannot see it in either place. Do not suggest such a label to a user, apply it as if they had chosen it, or tell them to click it on an item, because there is nothing there to click. It is not unreachable though: typing the id verbatim in the add/remove label modal still matches it, and a `label:` search on the id still finds the items carrying it, so offer those two routes rather than saying it cannot be done. Every check tests for an explicit false, so a label that omits the property is shown normally: treat missing as visible, not as unknown. Only this single-label read returns autoComplete; nestr_list_labels does not.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        labelId: { type: "string", description: "Label ID" },
      },
      required: ["workspaceId", "labelId"],
    },
    ...readOnly("Get label"),
  },
  {
    name: "nestr_get_insight_history",
    description: "Get historical data points for a Nestr usage metric (a metricId from nestr_get_insights) over time. Use from/to for date range. The series is the workspace's own unless you pass nestId (a circle, Pro) or userId ('me', Pro). Requires Insights app. The history of a metric nest, goal, sprint or other dataseries field is not here: use nestr_list_series and nestr_get_series_points.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        metricId: { type: "string", description: "Metric ID from getInsights" },
        from: { type: "string", description: "Start date (ISO format)" },
        to: { type: "string", description: "End date (ISO format)" },
        limit: { type: "number", description: "Maximum data points" },
        nestId: { type: "string", description: "The circle whose series to return (Pro plan when not the workspace). Defaults to the workspace." },
        userId: { type: "string", description: "One person's series instead of the shared one (Pro plan). Pass 'me' for the person you act for." },
      },
      required: ["workspaceId", "metricId"],
    },
    ...readOnly("Get insight history"),
  },
  {
    name: "nestr_list_series",
    description: "List the dataseries on a nest: a metric's history, a goal's progress, a burndown. Each has the `key` to pass as `series` to the other series tools, its dataType (point_in_time or cumulative), `hidden` (not in use on this nest: readable, writes refused), `trackedField` (the nestr_update_nest field key whose value follows the newest point at or before now) and `current` (that point). Setting a tracked value with nestr_update_nest records only one point, now; to load past values or correct history, use nestr_add_series_points.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID (a metric, goal, sprint or any nest with a dataseries field)" },
      },
      required: ["nestId"],
    },
    ...readOnly("List data series"),
  },
  {
    name: "nestr_get_series_points",
    description: "Read the dated points of one dataseries, oldest first. Narrow with from/to (inclusive), cap with limit (default 500, max 5000), order=desc for newest first. When meta.has_more is true, narrow the range to read the rest.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID" },
        series: { type: "string", description: "The series `key` from nestr_list_series (a field code, or a field id when a code is shared)" },
        seriesId: { type: "string", description: "Series id, only on a multi-series field" },
        from: { type: ["string", "number"], description: "Earliest date, inclusive (ISO date or epoch milliseconds)" },
        to: { type: ["string", "number"], description: "Latest date, inclusive (ISO date or epoch milliseconds)" },
        limit: { type: "number", description: "At most this many points (default 500, max 5000)" },
        order: { type: "string", enum: ["asc", "desc"], description: "Date order, asc by default" },
      },
      required: ["nestId", "series"],
    },
    ...readOnly("Get data series points"),
  },
  {
    name: "nestr_add_series_points",
    description: "Add up to 500 dated points to a dataseries, e.g. to backfill weekly values. Each point is { date, value }: date is kept exactly (several points may share a day), value is any finite number with no range check. Returns one result per point, `created` or `error`, so one bad point does not stop the rest. Afterwards the tracked value field follows the newest point at or before now; a future-dated point does not become the current value. A hidden series cannot be written. Auth: update rights on the nest; refused for a read-only key.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID" },
        series: { type: "string", description: "The series `key` from nestr_list_series (a field code, or a field id when a code is shared)" },
        seriesId: { type: "string", description: "Series id, only on a multi-series field" },
        points: {
          type: "array",
          description: "Up to 500 points",
          items: {
            type: "object",
            properties: {
              date: { type: ["string", "number"], description: "ISO date or epoch milliseconds" },
              value: { type: "number", description: "Any finite number" },
            },
            required: ["date", "value"],
          },
        },
      },
      required: ["nestId", "series", "points"],
    },
    ...mutating("Add series points"),
  },
  {
    name: "nestr_update_series_point",
    description: "Change a dataseries point's date, value, or both. The tracked value field re-syncs afterwards. Auth: update rights on the nest.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID" },
        series: { type: "string", description: "The series `key` from nestr_list_series (a field code, or a field id when a code is shared)" },
        seriesId: { type: "string", description: "Series id, only on a multi-series field" },
        pointId: { type: "string", description: "Point id from nestr_get_series_points" },
        date: { type: ["string", "number"], description: "New date (ISO or epoch milliseconds)" },
        value: { type: "number", description: "New value" },
      },
      required: ["nestId", "series", "pointId"],
    },
    ...mutating("Update series point"),
  },
  {
    name: "nestr_delete_series_point",
    description: "Remove a dataseries point. The tracked value field re-syncs to the newest point left at or before now; removing every point leaves the field as it is. Auth: update rights on the nest.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID" },
        series: { type: "string", description: "The series `key` from nestr_list_series (a field code, or a field id when a code is shared)" },
        seriesId: { type: "string", description: "Series id, only on a multi-series field" },
        pointId: { type: "string", description: "Point id from nestr_get_series_points" },
      },
      required: ["nestId", "series", "pointId"],
    },
    ...destructive("Delete series point"),
  },
  {
    name: "nestr_get_workspace_apps",
    description: "List a workspace's apps/features. Returns the FULL catalogue, each entry `{ _id, title, enabled }` — a disabled app is present with `enabled: false`, never absent, so test `enabled` and not presence. Note the field is `_id`, not `id`. Check before using features that require specific apps (e.g., Insights, Scrum, Meetings).",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
      },
      required: ["workspaceId"],
    },
    ...readOnly("Get workspace apps"),
  },
  // Inbox tools (require OAuth token - won't work with workspace API keys)
  {
    name: "nestr_list_inbox",
    description: "List items in the user's personal inbox. Spans all workspaces. Auth: OAuth only (user-scoped — workspace API keys lack user identity). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        completedAfter: { type: "string", description: "Include completed items from this date (ISO format). If omitted, only non-completed items are returned. For reordering, this default is usually sufficient — nestr_reorder_inbox only requires the IDs of items you want to reposition." },
        stripDescription: { type: "boolean", description: STRIP_DESCRIPTION },
      },
    },
    _meta: completableListUi,
    ...readOnly("List inbox"),
  },
  {
    name: "nestr_create_inbox_item",
    description: "Quick capture: add an item to the inbox for later processing. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose." + writeReturns("item", "inbox item"),
    inputSchema: {
      type: "object" as const,
      properties: {
        title: { type: "string", description: "Title of the inbox item (plain text, HTML stripped)" },
        description: { type: "string", description: "Additional details or context (supports Markdown and HTML)" },
      },
      required: ["title"],
    },
    ...mutating("Create inbox item"),
  },
  {
    name: "nestr_get_inbox_item",
    description: "Get details of a specific inbox item. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Inbox item ID" },
        stripDescription: { type: "boolean", description: STRIP_DESCRIPTION },
      },
      required: ["nestId"],
    },
    ...readOnly("Get inbox item"),
  },
  {
    name: "nestr_update_inbox_item",
    description: "Update an inbox item. Set completed:true when processed. Use nestr_update_nest with parentId to move out of inbox. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose." + writeReturns("item", "inbox item"),
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Inbox item ID" },
        title: { type: "string", description: "Updated title (plain text, HTML stripped)" },
        description: { type: "string", description: "Updated description (supports Markdown and HTML)" },
        completed: { type: "boolean", description: "Mark as completed (processed)" },
        data: { type: "object", description: "Custom data storage" },
      },
      required: ["nestId"],
    },
    ...mutating("Update inbox item"),
  },
  {
    name: "nestr_reorder_inbox",
    description: "Reorder inbox items. Provide a subset of IDs — they go to the top in given order, rest unchanged. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestIds: {
          type: "array",
          items: { type: "string" },
          description: "Array of inbox item IDs in the desired order",
        },
      },
      required: ["nestIds"],
    },
    ...mutating("Reorder inbox"),
  },
  {
    name: "nestr_reorder_inbox_item",
    description: "Reorder a single inbox item by positioning it before or after another inbox item. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the inbox item to reorder" },
        position: { type: "string", enum: ["before", "after"], description: "Position relative to the reference item" },
        relatedNestId: { type: "string", description: "ID of the reference inbox item to position relative to" },
      },
      required: ["nestId", "position", "relatedNestId"],
    },
    ...mutating("Reorder inbox item"),
  },
  // Workspace labels (workspace admin only)
  {
    name: "nestr_create_label",
    description: "Create a label in a workspace, for every member to use. A label can apply to nests, to users (a people label such as a skill) or both: see applicableTo and userFields. For a label only you use, call nestr_create_personal_label instead." + LABEL_ADMIN_NOTE + " Hooks and code-bearing keys in fields are stripped by the API." + writeReturns("label", "label"),
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        title: { type: "string", description: "Label title" },
        labelId: { type: "string", description: LABEL_ID_CREATE_DESC },
        color: { type: "string", description: "Label color (hex code, e.g., '#FF5733')" },
        icon: { type: "string", description: "Label icon identifier" },
        group: { type: "string", description: LABEL_GROUP_DESC },
        fields: { type: "array", items: { type: "object" }, description: LABEL_FIELDS_DESC },
        applicableTo: { type: "array", items: { type: "string", enum: ["nests", "users"] }, description: LABEL_APPLICABLE_TO_DESC },
        userFields: { type: "array", items: { type: "object" }, description: LABEL_USER_FIELDS_DESC },
      },
      required: ["workspaceId", "title"],
    },
    ...mutating("Create label"),
  },
  {
    name: "nestr_update_label",
    description: "Edit a workspace label: its title, color, icon, group, display properties, fields, or whether it applies to users (applicableTo, userFields). Send only what changes; a key this tool does not list is refused." + LABEL_ADMIN_NOTE + LABEL_WRITE_SCOPE_NOTE + " Labels have no description. Code-bearing keys in fields and properties are stripped by the API." + writeReturns("label", "label"),
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        labelId: { type: "string", description: "Label ID, as nestr_list_labels returns it" },
        title: { type: "string", description: "New label title" },
        color: { type: ["string", "null"], description: "Label color (hex code, e.g., '#FF5733'). null clears it." },
        icon: { type: ["string", "null"], description: "Label icon identifier. null clears it." },
        group: { type: ["string", "null"], description: LABEL_GROUP_DESC + " null clears it." },
        properties: { type: "object", description: LABEL_PROPERTIES_DESC },
        fields: { type: "array", items: { type: "object" }, description: LABEL_FIELDS_UPDATE_DESC },
        applicableTo: { type: ["array", "null"], items: { type: "string", enum: ["nests", "users"] }, description: LABEL_APPLICABLE_TO_DESC },
        userFields: { type: ["array", "null"], items: { type: "object" }, description: LABEL_USER_FIELDS_UPDATE_DESC },
      },
      required: ["workspaceId", "labelId"],
    },
    ...mutating("Update label"),
  },
  {
    name: "nestr_add_user_label",
    description: "Put a user label on a workspace member, optionally setting its field values. The label must apply to users (see nestr_get_label applicableTo). A required field must be given unless a value was kept from an earlier removal. Adding a label already held is a no-op success (changed:false, fields untouched): use nestr_update_user_label_fields to edit. Adding reads the member's current labels first, because a label write sets the whole set, so the token needs read access to the member too." + USER_LABEL_RIGHTS_NOTE + " Returns { message, userLabel }, userLabel being { status, data: { userId, label, changed, labels, fields } }.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        userId: { type: "string", description: "User ID of the workspace member" },
        labelId: { type: "string", description: "User label ID (a label whose applicableTo includes 'users')" },
        fields: { type: "object", description: USER_LABEL_FIELDS_DESC },
      },
      required: ["workspaceId", "userId", "labelId"],
    },
    ...mutating("Add user label"),
  },
  {
    name: "nestr_update_user_label_fields",
    description: "Set field values of a user label a member already holds. Only the given fields change; '' or null clears a value, except a required field, which cannot be cleared. Field keys are `<labelId>.<code>` (a bare code works too)." + USER_LABEL_RIGHTS_NOTE + " Returns { message, userLabel }, userLabel being { status, data: { userId, label, changed, labels, fields } }.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        userId: { type: "string", description: "User ID of the workspace member" },
        labelId: { type: "string", description: "User label ID the member holds" },
        fields: { type: "object", description: USER_LABEL_FIELDS_DESC },
      },
      required: ["workspaceId", "userId", "labelId", "fields"],
    },
    ...mutating("Update user label fields"),
  },
  {
    name: "nestr_remove_user_label",
    description: "Take a user label off a workspace member. A no-op success if they do not hold it. Field values are kept but hidden, and come back if the label is added again. Removing reads the member's current labels first, because a label write sets the whole set, so the token needs read access to the member too." + USER_LABEL_RIGHTS_NOTE + " Returns { message, userLabel }, userLabel being { status, data: { userId, label, changed, labels, fields } }.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        userId: { type: "string", description: "User ID of the workspace member" },
        labelId: { type: "string", description: "User label ID" },
      },
      required: ["workspaceId", "userId", "labelId"],
    },
    ...destructive("Remove user label"),
  },
  {
    name: "nestr_get_label_activity",
    description: "Audit trail of one user label across the workspace's people, newest first: who it was added to or removed from and whose field values changed, with verb (userLabel.added, userLabel.removed, userLabel.fieldsUpdated), subjectUserId (the member it is about), actor, before and after. Pass userId to narrow it to one member. Workspace admins and workspace API keys without a rights profile only; anyone else gets a 403.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        labelId: { type: "string", description: "User label ID, as nestr_list_labels returns it" },
        userId: { type: "string", description: "Only the entries about this member" },
        limit: { type: "number", description: "Max entries (default 50, max 100)" },
      },
      required: ["workspaceId", "labelId"],
    },
    ...readOnly("Get label activity"),
  },
  {
    name: "nestr_delete_label",
    description: "Delete a workspace label, as deleting it on the workspace's Labels page does: the label goes, and every item carrying it loses it (the clean-up finishes just after the call returns). Cannot be undone, so it needs confirm: true." + LABEL_ADMIN_NOTE + LABEL_WRITE_SCOPE_NOTE,
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        labelId: { type: "string", description: "Label ID, as nestr_list_labels returns it" },
        confirm: { type: "boolean", const: true, description: LABEL_DELETE_CONFIRM_DESC },
      },
      required: ["workspaceId", "labelId", "confirm"],
    },
    ...destructive("Delete label"),
  },
  // Personal labels (require OAuth token - user's own labels, not workspace labels)
  {
    name: "nestr_list_personal_labels",
    description: "List the current user's personal labels (not workspace labels), each with `snoozable`: whether nests carrying it can be snoozed. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {},
    },
    ...readOnly("List personal labels"),
  },
  {
    name: "nestr_create_personal_label",
    description: "Create a personal label. Can be used across workspaces. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose." + writeReturns("label", "label"),
    inputSchema: {
      type: "object" as const,
      properties: {
        title: { type: "string", description: "Label title" },
        description: { type: "string", description: "Label description" },
        color: { type: "string", description: "Label color (hex code, e.g., '#FF5733')" },
        icon: { type: "string", description: "Label icon identifier" },
      },
      required: ["title"],
    },
    ...mutating("Create personal label"),
  },
  {
    name: "nestr_update_personal_label",
    description: "Update a personal label: its title, its color, or whether nests carrying it can be snoozed (`snoozable`). Pass at least one. 'now' and 'waiting' are snoozable unless switched off here. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose." + writeReturns("label", "label"),
    inputSchema: {
      type: "object" as const,
      properties: {
        labelId: { type: "string", description: "Personal label ID as the caller names it, e.g. 'someday'" },
        title: { type: "string", description: "New title" },
        color: { type: "string", description: "New color (hex code, e.g., '#FF5733')" },
        snoozable: { type: "boolean", description: "Whether nests with this label can be snoozed" },
      },
      required: ["labelId"],
    },
    ...mutating("Update personal label"),
  },
  // Reorder tools
  {
    name: "nestr_reorder_nest",
    description: "Reorder a nest by positioning it before or after another nest.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the nest to reorder" },
        position: { type: "string", enum: ["before", "after"], description: "Position relative to the reference nest" },
        relatedNestId: { type: "string", description: "ID of the reference nest to position relative to" },
      },
      required: ["nestId", "position", "relatedNestId"],
    },
    ...mutating("Reorder item"),
  },
  {
    name: "nestr_bulk_reorder",
    description: "Bulk reorder nests. Provide a subset of IDs — they go to the top in given order, rest unchanged.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        nestIds: {
          type: "array",
          items: { type: "string" },
          description: "Array of nest IDs in the desired order",
        },
      },
      required: ["workspaceId", "nestIds"],
    },
    ...mutating("Reorder several items"),
  },
  {
    name: "nestr_set_recurrence",
    description: "Set or remove a task/project/meeting's recurrence rule. Pass an RFC-5545 RRULE string (e.g. 'FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=10') to set it, or rrule: null to remove it. Setting a rule creates NO nests: occurrences are computed from the rule and stay virtual until something touches one (completing it, moving its dates, opening it), at which point that occurrence alone becomes a real nest. Do not tell the user their occurrences have been created. The rule expands from the nest's start, or its due when it has no start, and is refused when it has neither, so set a date first. An invalid RRULE is rejected before anything is written. Removing the rule stops future occurrences and keeps anything already materialized, detached from the series. Do not use this to leave out dates: bounding the series with a COUNT or UNTIL and creating a second recurring nest after the gap leaves two nests with the same title, and a later change to the pattern reaches only one of them. To skip an occurrence, use nestr_skip_occurrence; to edit one occurrence, nestr_update_occurrence.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID to set or remove recurrence on" },
        rrule: {
          type: ["string", "null"],
          description: "RFC-5545 RRULE string to set recurrence, or null to remove it. Required: pass null explicitly rather than omitting the field.",
        },
      },
      required: ["nestId", "rrule"],
    },
    ...mutating("Set recurrence"),
  },
  {
    name: "nestr_list_occurrences",
    description: "List the occurrences of a recurring task, project or meeting, so you can name the one you want to act on. This is the ONLY way to see them: occurrences beyond the next one are virtual, meaning the rule produces the instant and no nest exists for it, so nestr_search and nestr_get_nest_children find nothing and asking them is not evidence the occurrences are missing. Returns one page mixing both kinds in date order, each entry carrying `instant` (epoch milliseconds, the key that identifies one occurrence), `virtual` (false means a real nest exists and `nestId` names it), `excluded` (this instant is skipped by the series) and `completed`. Cursor-paged, not page-paged: a rule with no end produces occurrences forever, so there is no total. Pass `nextCursor` back as `cursor` while `hasMore` is true, and `direction: 'past'` to read history. What to do with an `instant`: skip that occurrence with nestr_skip_occurrence (scope 'following' deletes it and every later one), edit that one occurrence with nestr_update_occurrence, or delete the whole series with nestr_delete_series.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "The series, or any occurrence of it. Both resolve to the same series." },
        direction: {
          type: "string",
          enum: ["future", "past"],
          description: "'future' (default) lists upcoming occurrences, soonest first. 'past' lists history, most recent first.",
        },
        cursor: {
          type: ["number", "string"],
          description: "Walk outward from this instant, exclusive. Pass back nextCursor from the previous page. Defaults to now.",
        },
        limit: { type: "number", description: "Occurrences per page. Default 10, capped at 50." },
      },
      required: ["nestId"],
    },
    ...readOnly("List occurrences"),
  },
  {
    name: "nestr_skip_occurrence",
    description: "Skip ONE occurrence of a recurring series, or with scope 'following' delete it and every later one. With scope 'occurrence' (the default) it is for the person away that week, the meeting cancelled once, the task that does not apply this time. It excludes that single instant and nothing else. It does NOT end the series (unless the occurrence skipped is the first and nothing follows it, see below), does not change the rule, does not move any other occurrence, and does not destroy history: every past occurrence stays exactly as it was, and the skipped instant stays visible in nestr_list_occurrences marked `excluded`, so the skip is a visible decision rather than a silent gap. If the occurrence already exists as a real nest it is deleted along with the exclusion. The first occurrence is the series item itself: skipping it deletes that nest and hands the series to its next occurrence, which is the series nest from then on, and a series with nothing after it ends; the response then carries `restoreId`, and `seriesId` only when the series carries on. Skipping an instant that is already skipped succeeds and changes nothing. This is NOT the same as splitting the series in two: bounding the rule with a COUNT and creating a second recurring nest after the gap leaves two nests with the same title, and a later edit to the pattern reaches only one of them. Use this instead. With scope 'following' it deletes this occurrence and every later one: the series is split at the instant, the occurrences before it keep their history under a rule that now ends there, and cutting at the first occurrence ends the whole series. It answers with `restoreId`, the nest to restore in the Nestr app: restoring it brings back that nest only, and the occurrences deleted with it are restored separately. `instant` must be an occurrence the series actually has: read it from nestr_list_occurrences and pass it through unchanged. An instant off by a second or by a timezone is refused, not silently accepted. A skip needs update rights on the series, plus delete rights on the occurrence if it already exists as a nest. Skipping the first occurrence deletes the series item itself, so it needs delete rights on the series item. It is refused for workspaces and for governance items unless the caller is a governance admin. Scope 'following' needs delete rights on the series and on every occurrence it removes, and a refusal writes nothing.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "The series, or any occurrence of it." },
        instant: {
          type: ["number", "string"],
          description: "Which occurrence: the `instant` value from nestr_list_occurrences, in epoch milliseconds. An ISO-8601 date is accepted only with a Z or an offset, and must be the exact instant the rule produces.",
        },
        scope: {
          type: "string",
          enum: ["occurrence", "following"],
          description: "'occurrence' (default) skips this one occurrence and never ends the series. 'following' deletes this occurrence and every later one, keeping the history before it.",
        },
      },
      required: ["nestId", "instant"],
    },
    ...destructive("Skip occurrence"),
  },
  {
    name: "nestr_update_occurrence",
    description: "Edit ONE occurrence of a recurring series: move this week's meeting, retitle one instance, assign one occurrence to someone else. Takes the same edit fields as nestr_update_nest, but not accountabilities, domains or workspaceId. If the occurrence is still virtual it is materialized first, then the changes are applied to that occurrence only; the rule and every other occurrence are untouched. With no fields it only materializes the occurrence. Answers with the nest: use its `_id` with every other nest tool from then on. Not all-or-nothing: the occurrence is materialized before the changes are applied, so if the edit is refused the occurrence may already exist as a real nest, and nestr_list_occurrences shows its `nestId`. The first occurrence is the series item itself and is refused here: change it with nestr_update_nest on the series nest, which also changes occurrences not created yet. A skipped occurrence is refused too, since there is nothing to change. To change the pattern of the whole series, use nestr_set_recurrence instead. `instant` must be an occurrence the series actually has: read it from nestr_list_occurrences and pass it through unchanged.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "The series, or any occurrence of it." },
        instant: {
          type: ["number", "string"],
          description: "Which occurrence: the `instant` value from nestr_list_occurrences, in epoch milliseconds. An ISO-8601 date is accepted only with a Z or an offset, and must be the exact instant the rule produces.",
        },
        ...NEST_UPDATE_FIELD_PROPERTIES,
      },
      required: ["nestId", "instant"],
    },
    ...mutating("Update occurrence"),
  },
  {
    name: "nestr_delete_series",
    description: "Delete a whole recurring series: the series nest and every occurrence, past ones included. Use only when the series and its history should go. To stop repeating but keep the nests, use nestr_set_recurrence with rrule: null. To skip one occurrence, or remove one and every later one while keeping history, use nestr_skip_occurrence. Answers with `restoreId`, the series nest: restoring it in the Nestr app brings back that nest only, and the occurrences deleted with it are restored separately. Needs delete rights on the series and on every occurrence it removes, and a refusal writes nothing. Refused when the nest has no recurrence.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "The series, or any occurrence of it." },
      },
      required: ["nestId"],
    },
    ...destructive("Delete recurring series"),
  },
  // Daily plan (requires OAuth token)
  {
    name: "nestr_get_daily_plan",
    description: "Get the user's daily plan (the Today list): items they chose to do today. Spans all workspaces. A due date never puts an item here. The result may carry `dueOrOverdue`, how many of the user's open todos and projects are due today or overdue: mention it and offer nestr_get_due_list, do not add those items yourself. Items carry `snoozed` when they are snoozed. To snooze an item off this list until later today or until a later day, use nestr_schedule_change. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        stripDescription: { type: "boolean", description: STRIP_DESCRIPTION },
      },
    },
    _meta: completableListUi,
    ...readOnly("Get daily plan"),
  },
  // Waiting and Due lists (require OAuth token)
  {
    name: "nestr_get_waiting_list",
    description: "Get the user's Waiting list: what they are waiting on someone else for. It holds open items with their personal 'waiting' label, plus their own open projects whose status is Waiting and their open governance proposals that have been sent (by assignment, not by who created them). Spans all workspaces, at most 500. An item the user snoozed is left out until it comes back. Put an item on the list with nestr_add_label and labelId 'waiting'. To snooze an item off this list until later today or until a later day, use nestr_schedule_change. See nestr_help('daily-plan'). Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {},
    },
    _meta: completableListUi,
    ...readOnly("Get waiting list"),
  },
  {
    name: "nestr_get_due_list",
    description: "Get the user's Due list: everything with a date for them, overdue first, then today, then each later day. Each item is a nest plus `reason` ('overdue', 'due' or 'snoozed'), `date`, and for a snoozed item the `label` that comes back on that date, with `hasTime` true when it comes back at a chosen time rather than at the start of the day. Dates are UTC: say them in the user's time zone. An item that is both due and snoozed appears twice, once per reason. Use this for 'what is overdue', 'what is coming up' and 'what did I snooze'. To snooze an item off Today or Waiting until later today or until a later day, use nestr_schedule_change. See nestr_help('daily-plan'). Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {},
    },
    ...readOnly("Get due list"),
  },
  // Scheduled changes: a label goes on or comes off a nest on a chosen day or at a chosen time. Snoozing is one of these.
  {
    name: "nestr_list_scheduled_changes",
    description: "Snoozed items and every other scheduled change the user has, soonest first, at most 500. A scheduled change puts a label on a nest, or takes it off, on a chosen day or at a chosen time (`hasTime` true). A snooze is a scheduled change that puts a label back, so this is also how to list what is snoozed or postponed. Only pending changes unless `status` says otherwise: ask for 'failed' when an item did not come back. See nestr_help('scheduled-changes'). Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Only changes on this nest" },
        label: { type: "string", description: "Only changes for this label, e.g. 'now' or 'waiting'" },
        status: { type: "string", enum: ["pending", "applied", "cancelled", "failed"], description: "Defaults to pending" },
        before: { type: "string", description: "Only changes before this ISO day (YYYY-MM-DD) or date-time, which is the user's local time without an offset" },
      },
    },
    ...readOnly("List scheduled changes"),
  },
  {
    name: "nestr_schedule_change",
    description: "Snooze an item until a later time or day, or schedule any other label change on a nest for later. To SNOOZE: pass op 'addLabel', the label the item carries now ('now' for the daily plan, 'waiting' for the Waiting list) and snooze: true. The label comes off now, so the item leaves that list, and goes back on at the start of the day, or at the time, in `at`. Use it for 'snooze', 'postpone', 'not now', 'later', 'bring this back this afternoon', 'on Monday at 9' and 'remind me next week'. Never move a due date to hide an item. Without snooze nothing changes until then. Scheduling the same nest, op and label again moves the existing change. Snoozing works for 'now', 'waiting' and personal labels marked snoozable. See nestr_help('scheduled-changes'). Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose." + writeReturns("change", "scheduled change"),
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "The nest to change" },
        op: { type: "string", enum: ["addLabel", "removeLabel"], description: "What happens then: the label goes on, or comes off" },
        label: { type: "string", description: "The label as the caller names it, e.g. 'now' or 'waiting'" },
        at: { type: "string", description: `When it applies. ${CHANGE_MOMENT_HELP}` },
        snooze: { type: "boolean", description: "With addLabel only: also take the label off now, so the nest leaves its list until then" },
      },
      required: ["nestId", "op", "label", "at"],
    },
    ...mutating("Schedule change"),
  },
  {
    name: "nestr_update_scheduled_change",
    description: "Move a pending scheduled change to another day or time. For a snooze this changes when the item comes back. A day takes off the time it had. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose." + writeReturns("change", "scheduled change"),
    inputSchema: {
      type: "object" as const,
      properties: {
        changeId: { type: "string", description: "Scheduled change ID" },
        at: { type: "string", description: `The new moment. ${CHANGE_MOMENT_HELP}` },
      },
      required: ["changeId", "at"],
    },
    ...mutating("Update scheduled change"),
  },
  {
    name: "nestr_apply_scheduled_change",
    description: "Snoozed item wanted back now: apply a pending scheduled change ahead of time. For a snooze this ENDS the snooze, so use it for 'unsnooze', 'undo the snooze' and 'bring it back now': the label goes back on and the item returns to its list. Read `status` in the result: if the nest was deleted it reads 'cancelled', and if the user lost the rights it reads 'failed' with the reason in `error`. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose." + writeReturns("change", "scheduled change"),
    inputSchema: {
      type: "object" as const,
      properties: {
        changeId: { type: "string", description: "Scheduled change ID" },
      },
      required: ["changeId"],
    },
    ...mutating("Apply scheduled change"),
  },
  {
    name: "nestr_cancel_scheduled_change",
    description: "Snoozed item dropped for good: cancel a pending scheduled change without applying it. For a snooze this drops the snooze and the item stays OFF its list: the label does not come back. To end a snooze and get the item back, use nestr_apply_scheduled_change instead. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose." + writeReturns("change", "scheduled change"),
    inputSchema: {
      type: "object" as const,
      properties: {
        changeId: { type: "string", description: "Scheduled change ID" },
      },
      required: ["changeId"],
    },
    ...destructive("Cancel scheduled change"),
  },
  // Current user's cross-workspace activity (requires OAuth token)
  {
    name: "nestr_my_activity",
    description: "The caller's own activity across ALL their workspaces, newest first (gated by workspace membership and the token's scope). Not scoped to a project or a single nest — it's everything you've done. For an agent, this is how it sees what it has done: past considerations (with the tools used and the outcome), comments, governance changes, and other actions. Agent internal considerations from direct-message runs are redacted to an anonymous marker unless you pass withUser with that conversation's counterpart. Auth: OAuth only (user-scoped — workspace API keys lack user identity). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        limit: { type: "number", description: "Max activity items to return (default 50, max 200)." },
        withUser: { type: "string", description: "Scope DM considerations to the conversation with this user id. Agent internal considerations from direct-message runs are redacted to an anonymous marker unless you name that conversation's counterpart here." },
      },
    },
    ...readOnly("Get my activity"),
  },
  // Another user's cross-workspace activity (requires OAuth token)
  {
    name: "nestr_user_activity",
    description: "Another user's activity across the workspaces you share with them, newest first. Lets an agent see what a colleague or another agent has done: their past considerations (with the tools used and the outcome), comments, governance changes, and other actions. Agent internal considerations from direct-message runs show their substance only when you are a participant of that conversation, otherwise an anonymous marker. Auth: OAuth only (user-scoped — workspace API keys lack user identity). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        userId: { type: "string", description: "The user whose activity to fetch." },
        limit: { type: "number", description: "Max activity items to return (default 50, max 200)." },
      },
      required: ["userId"],
    },
    ...readOnly("Get user activity"),
  },
  // A nest's activity feed (the Activity tab over the API)
  {
    name: "nestr_get_nest_activity",
    description: "What happened on a nest and, by default, everything beneath it, newest first: the Activity tab over the API. Each entry carries who did it (userId, agentUserId when an assistant acted), the sentence the app shows, and the same change as data in `changes`: one row per field with its value before and after, named as nestr_get_nest names them (title, users, parentId, data.<key>, fields.<label>.<code>). Agent runs appear as considerations with their summary, tools and outcome. Use depth to narrow (0 for the nest alone, N for N levels) and userId for one person's work. Paging is by cursor: read `has_more` and pass `next_cursor` back as `before`; there is no total. Pass a circle or workspace ID with the default depth to review everything that happened in it.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "The nest whose activity to fetch. Pass a circle or workspace ID to read everything that happened beneath it." },
        depth: {
          oneOf: [{ type: "number" }, { type: "string", enum: ["all"] }],
          description: "How far below the nest to look. Omit or 'all' for the nest and everything beneath it; 0 for the nest itself only; N for N levels down, measured from this nest.",
        },
        userId: { type: "string", description: "Only what this user did here, including what an assistant did on their behalf." },
        limit: { type: "number", description: "Entries per page, newest first (default 50, max 200)." },
        before: { type: "string", description: "The next_cursor from the previous page. Omit for the newest entries." },
        linkedUsers: { type: "boolean", description: "Set true to get a linked.users list resolving every userId and agentUserId on the page." },
      },
      required: ["nestId"],
    },
    ...readOnly("Get item activity"),
  },
  // Label management
  {
    name: "nestr_add_label",
    description: "Add a label to a nest. Personal labels (like 'now') are automatically scoped to the authenticated user by the API. Will reject any attempt to add a prime label (project, tension, role, circle, anchor-circle, meeting, metric, goal, result, checklist, feedback) to a nest that already has one — a nest can only have one core identity." + writeReturns("nest", "nest"),
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID" },
        labelId: { type: "string", description: "Label ID to add (e.g., 'project', 'now', or a custom label ID)" },
      },
      required: ["nestId", "labelId"],
    },
    ...mutating("Add label"),
  },
  {
    name: "nestr_remove_label",
    description: "Remove a label from a nest. Personal labels (like 'now') are automatically scoped to the authenticated user by the API." + writeReturns("nest", "nest"),
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID" },
        labelId: { type: "string", description: "Label ID to remove" },
      },
      required: ["nestId", "labelId"],
    },
    ...mutating("Remove label"),
  },
  {
    name: "nestr_add_to_daily_plan",
    description: "Add one or more items to the daily plan by applying the 'now' label. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestIds: {
          type: "array",
          items: { type: "string" },
          description: "Array of nest IDs to add to the daily plan",
        },
      },
      required: ["nestIds"],
    },
    ...mutating("Add to daily plan"),
  },
  {
    name: "nestr_remove_from_daily_plan",
    description: "Remove one or more items from the daily plan by removing the 'now' label. This takes the item off Today for good. When the person means 'not today' rather than 'drop it', snooze it instead with nestr_schedule_change, which takes it off Today and brings it back on a later day. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestIds: {
          type: "array",
          items: { type: "string" },
          description: "Array of nest IDs to remove from the daily plan",
        },
      },
      required: ["nestIds"],
    },
    ...mutating("Remove from daily plan"),
  },
  {
    name: "nestr_reorder_daily_plan",
    description: "Reorder the daily plan (the Today list). Provide a subset of IDs — they go to the top in given order, rest unchanged. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestIds: {
          type: "array",
          items: { type: "string" },
          description: "Array of daily plan item IDs in the desired order",
        },
      },
      required: ["nestIds"],
    },
    ...mutating("Reorder daily plan"),
  },
  {
    name: "nestr_reorder_daily_plan_item",
    description: "Reorder a single daily plan item by positioning it before or after another item on the Today list. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the daily plan item to reorder" },
        position: { type: "string", enum: ["before", "after"], description: "Position relative to the reference item" },
        relatedNestId: { type: "string", description: "ID of the reference daily plan item to position relative to" },
      },
      required: ["nestId", "position", "relatedNestId"],
    },
    ...mutating("Reorder daily plan item"),
  },
  // Current user identity and workspace context — primary entry point
  {
    name: "nestr_get_me",
    description: "CALL THIS FIRST at session start. Returns identity, operating mode, and workspaces. Use fullWorkspaces:true to include workspace details. `user.userLabels` holds your own user labels and field values per workspace.",
    inputSchema: {
      type: "object" as const,
      properties: {
        fullWorkspaces: { type: "boolean", description: "Set true to include full workspace details. Recommended on first call." },
      },
    },
    ...readOnly("Get my profile and workspaces"),
  },
  // User tension tools (requires OAuth token)
  {
    name: "nestr_list_my_tensions",
    description: "List tensions created by or assigned to the current user. Check at session start and natural breakpoints. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        context: { type: "string", description: "Optional context filter (e.g., workspace ID or circle ID)" },
      },
    },
    ...readOnly("List my tensions"),
  },
  {
    name: "nestr_list_tensions_awaiting_consent",
    description: "List tensions awaiting the current user's consent vote. Check proactively. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        context: { type: "string", description: "Optional context filter (e.g., workspace ID or circle ID)" },
      },
    },
    ...readOnly("List tensions awaiting consent"),
  },
  // Notification tools (requires OAuth token)
  {
    name: "nestr_list_notifications",
    description: "List notifications. Use type 'me' for direct (mentions, replies) or 'relevant' for organizational changes. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {
        type: { type: "string", enum: ["all", "me", "relevant"], description: "Filter by type: 'all' (default), 'me' (direct), 'relevant' (delayed)" },
        limit: { type: "number", description: "Max results (default 50, max 200)" },
        skip: { type: "number", description: "Number of results to skip (default 0)" },
        showRead: { type: "boolean", description: "Include already-read notifications (default false)" },
        group: { type: "string", description: "Filter by group (mentions, replies, direct_message, reactions, updates, governance)" },
      },
    },
    ...readOnly("List notifications"),
  },
  {
    name: "nestr_mark_notifications_read",
    description: "Mark all unread in-app notifications as read for the current user. Returns { status, data: { markedCount } }. Auth: OAuth only (user-scoped). On auth failure call nestr_diagnose.",
    inputSchema: {
      type: "object" as const,
      properties: {},
    },
    ...mutating("Mark notifications as read"),
  },
  // Tension tools
  {
    name: "nestr_create_tension",
    description: "Create a tension on a role or circle. Tensions drive organizational change. A tension on its own asks nobody for anything: it names the gap, and what it asks for is carried by its parts. To request work from someone, or to propose a governance change, follow this call with nestr_add_tension_part (for a work request: title, users and role) and then nestr_update_tension_status 'proposed'. Never put the request in the description or in a comment instead: nobody can accept either, and nothing is created for the person you asked. See nestr_help('tension-processing') for guidance on placement and pathways." + writeReturns("tension", "tension"),
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the role or circle to create the tension on. Place on a role to indicate that role is sensing the tension. Place on a circle for cross-role or governance tensions (use individual-action label if sensed personally without role authority)." },
        title: { type: "string", description: "The gap — what is the difference between current reality and desired state (plain text)" },
        description: { type: "string", description: "The observable facts — what you see/hear/experience (supports Markdown and HTML)" },
        feeling: { type: "string", description: "The feeling this tension evokes — separated to keep the organizational response clean (plain text)" },
        needs: { type: "string", description: "The need that is alive — what personal or organizational need is not being met (plain text)" },
      },
      required: ["nestId", "title"],
    },
    ...mutating("Create tension"),
  },
  {
    name: "nestr_get_tension",
    description: "Get a single tension with its current status. Use nestr_get_tension_status for per-user voting details. Once a work request is accepted, `outputs` lists the items it created under the receiving role (id, url, role, users, completed, lastComment): the work and the replies live on those items, not on the tension. See nestr_help('work-requests').",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
      },
      required: ["nestId", "tensionId"],
    },
    ...readOnly("Get tension"),
  },
  {
    name: "nestr_list_tensions",
    description: "List tensions for a circle or role. Supports search filtering." + LIST_TEXT_TAB_NOTE,
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role to list tensions for" },
        search: { type: "string", description: "Search query to filter tensions" },
        sort: { type: "string", description: SORT_DESCRIPTION },
        limit: { type: "number", description: "Max results to return" },
        page: { type: "number", description: "Page number (1-indexed)" },
      },
      required: ["nestId"],
    },
    ...readOnly("List tensions"),
  },
  {
    name: "nestr_update_tension",
    description: "Update a tension's title, description, feeling, or needs." + writeReturns("tension", "tension"),
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
        title: { type: "string", description: "Updated title — the gap being sensed (plain text)" },
        description: { type: "string", description: "Updated description — the observable facts (supports Markdown and HTML)" },
        feeling: { type: "string", description: "Updated feeling this tension evokes (plain text)" },
        needs: { type: "string", description: "Updated need that is alive (plain text)" },
      },
      required: ["nestId", "tensionId"],
    },
    ...mutating("Update tension"),
  },
  {
    name: "nestr_delete_tension",
    description: "Delete a tension (soft delete).",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID to delete" },
      },
      required: ["nestId", "tensionId"],
    },
    ...destructive("Delete tension"),
  },
  {
    name: "nestr_get_tension_parts",
    description: "Get all parts (proposed changes) of a tension. Review before submitting. Each part is listed once. On an accepted work request a part carries `createdItemId` and `url`, the item it became; on an enacted governance proposal each item carries `createdItemId`. In an item's accountabilities, domains and connectors, an entry with `removed: true` is an existing one the proposal removes, not one it keeps: leave those out when you say what the role will hold.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
      },
      required: ["nestId", "tensionId"],
    },
    ...readOnly("Get tension parts"),
  },
  {
    name: "nestr_add_tension_part",
    description: "Add a part to a tension. A part is either the operational work the tension asks for or a governance change it proposes. Modes: OPERATIONAL OUTPUT (title, description, users, role, and no governance label) is what a work request is made of, and is the common case; new governance item (omit _id, give title plus a governance label such as ['role'] or ['policy']); change one (_id plus the changed fields; the role's accountabilities, domains and connectors are copied in, and a list you send replaces only that list while one you leave out stays as it is, connectors with their tool); delete one (_id plus removeNest:true); election (roleId plus users:[userId], optional due, which assigns or reconfirms the filler and leaves accountabilities, domains and connectors untouched). The part you get back has its own _id and a sourceId, the output nest underneath it; nestr_modify_tension_part takes the part _id, not the sourceId. See nestr_help('tension-processing')." + writeReturns("part", "part"),
    inputSchema: {
      type: "object" as const,
      properties: {
        template: { type: "string", description: "Propose a new item from a template (an id from nestr_list_templates). Its labels and title are used unless you send your own; its accountabilities and domains land on the proposal, and the rest of the template is added when the proposal is enacted." },
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
        _id: { type: "string", description: "ID of an existing governance item to change or remove. Omit to propose a new item." },
        title: { type: "string", description: "Title for the governance item" },
        labels: { type: "array", items: { type: "string" }, description: "Item type, e.g. ['role'], ['circle'], ['policy'], ['accountability'], ['domain']" },
        description: { type: "string", description: "The primary content field — detailed information about the item. Supports Markdown and HTML." },
        purpose: { type: "string", description: PURPOSE_DESC },
        parentId: { type: "string", description: "Parent ID — use to move/restructure items (e.g., move role to different circle)" },
        users: { type: "array", items: { type: "string" }, description: "User IDs to assign. For an election (with roleId), the one user being elected." },
        due: { type: "string", description: "Due or re-election date, ISO. For an election, the term end; omit for no term." },
        accountabilities: { type: "array", items: { type: "string" }, description: "Accountability titles on a role. Sending this list replaces the accountabilities; leave it out to keep them as they are, or send [] to remove them all. Use the children tools for individual edits." },
        domains: { type: "array", items: { type: "string" }, description: "Domain titles on a role. Sending this list replaces the domains; leave it out to keep them as they are, or send [] to remove them all. Use the children tools for individual edits. Domains are exclusive control; the tools a role may use go in connectors." },
        connectors: { type: "array", items: { type: "object", properties: { _id: { type: "string" }, title: { type: "string" }, connector: { type: "string", description: "Catalog id of the tool" } } }, description: "Connectors on a role (agents app): the tools it may use, each { _id?, title, connector } where connector is the catalog id from nestr_list_connectors. A connector is its own governance list, never a domain. Same semantics as accountabilities: on a change, connectors left out are proposed for removal; leave the field out to keep them untouched." },
        role: { type: "string", description: "The role this output belongs to, for an operational output (pathway 3/4). Pair with users: users is WHO does it, role is the role it is asked of, and the work request names both (\"Ada as Systems: ...\"). A role id, not a title. Distinct from roleId, which is election mode." },
        roleId: { type: "string", description: "ELECTION mode: the electable role to fill (Facilitator, Secretary, Rep Link or any electable role). Pair with users:[oneUserId] and optional due. Never with _id." },
        removeNest: { type: "boolean", description: "With _id, propose deleting that governance item; it goes when the proposal is accepted. Not nestr_remove_tension_part, which undoes a part you already added." },
      },
      required: ["nestId", "tensionId"],
    },
    ...mutating("Add tension part"),
  },
  {
    name: "nestr_modify_tension_part",
    description: "Modify an existing proposal part. Each list you send (accountabilities, domains, connectors) replaces only that list: an item you send again is kept, one you leave out of a sent list is proposed for removal, and a list you leave out stays as it is. For individual accountability, domain or connector changes, use the children tools. In the part you get back, an entry with `removed: true` is an existing item the proposal removes, not one it keeps." + writeReturns("part", "part"),
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
        partId: { type: "string", description: "Part ID to modify" },
        title: { type: "string", description: "Updated title" },
        description: { type: "string", description: "Updated description — the primary content field. Supports Markdown and HTML." },
        purpose: { type: "string", description: PURPOSE_DESC },
        labels: { type: "array", items: { type: "string" }, description: "Updated labels" },
        parentId: { type: "string", description: "Updated parent ID" },
        users: { type: "array", items: { type: "string" }, description: "Updated user assignments" },
        due: { type: "string", description: "Updated due date (ISO format)" },
        role: { type: "string", description: "Updated role for an operational output. A role id; pass an empty string to clear it." },
        accountabilities: { type: "array", items: { type: "string" }, description: "Updated accountabilities. Sending this list replaces the part's accountabilities; leave it out to keep them, or send [] to remove them all. Use the children tools for individual edits." },
        domains: { type: "array", items: { type: "string" }, description: "Updated domains. Sending this list replaces the part's domains; leave it out to keep them, or send [] to remove them all. Use the children tools for individual edits." },
        connectors: { type: "array", items: { type: "object", properties: { _id: { type: "string" }, title: { type: "string" }, connector: { type: "string" } } }, description: "Updated connectors, each { _id?, title, connector }. Replaces the connectors only; accountabilities and domains are left alone unless sent too." },
      },
      required: ["nestId", "tensionId", "partId"],
    },
    ...mutating("Modify tension part"),
  },
  {
    name: "nestr_remove_tension_part",
    description: "Remove a proposal part, or propose deletion of an existing governance item.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
        partId: { type: "string", description: "Part ID to remove from the proposal" },
      },
      required: ["nestId", "tensionId", "partId"],
    },
    ...destructive("Remove tension part"),
  },
  {
    name: "nestr_get_tension_part_children",
    description: "List the accountabilities, domains and connectors a proposal part keeps or adds. Use to review before managing individually. Existing items the proposal removes are not listed: read those from the part (`removed: true`) or from nestr_get_tension_changes.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
        partId: { type: "string", description: "Part ID" },
      },
      required: ["nestId", "tensionId", "partId"],
    },
    ...readOnly("List accountabilities and domains in proposal"),
  },
  {
    name: "nestr_create_tension_part_child",
    description: "Add a new accountability or domain to a proposal part. When the proposal is enacted, this creates a new accountability/domain on the role." + writeReturns("child", "child"),
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
        partId: { type: "string", description: "Part ID" },
        title: { type: "string", description: "Title for the new accountability or domain" },
        labels: { type: "array", items: { type: "string" }, description: "Labels defining the type: ['accountability'] or ['domain']" },
      },
      required: ["nestId", "tensionId", "partId", "title", "labels"],
    },
    ...mutating("Add accountability or domain to proposal"),
  },
  {
    name: "nestr_update_tension_part_child",
    description: "Rename an accountability or domain within a proposal part. When the proposal is enacted, the original accountability/domain is updated." + writeReturns("child", "child"),
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
        partId: { type: "string", description: "Part ID" },
        childId: { type: "string", description: "Child ID to update" },
        title: { type: "string", description: "Updated title" },
      },
      required: ["nestId", "tensionId", "partId", "childId", "title"],
    },
    ...mutating("Rename accountability or domain in proposal"),
  },
  {
    name: "nestr_delete_tension_part_child",
    description: "Take an accountability, domain or connector off a proposal part. An existing one is proposed for removal: it leaves the children list, shows on the part with `removed: true`, and is removed from the role or circle when the proposal is enacted. One the proposal added is dropped. To undo a removal, send the full list again, including that item (nestr_modify_tension_part): a sent list replaces the whole list.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
        partId: { type: "string", description: "Part ID" },
        childId: { type: "string", description: "ID of the child to take off the part" },
      },
      required: ["nestId", "tensionId", "partId", "childId"],
    },
    ...destructive("Remove accountability or domain from proposal"),
  },
  {
    name: "nestr_get_tension_changes",
    description: "Get the diff for a proposal part showing what will change (oldValue vs newValue).",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
        partId: { type: "string", description: "Part ID to get changes for" },
      },
      required: ["nestId", "tensionId", "partId"],
    },
    ...readOnly("Get tension changes"),
  },
  {
    name: "nestr_get_tension_status",
    description: "Get detailed tension status with per-user voting responses and timestamps. This is the call that answers whether a work request is still waiting: once accepted, `outputs` lists the items it created, each with id, url, role, users, completed and lastComment (author and date of the newest comment). An accepted request with a completed output is done, and the answer is in the comments on that output (nestr_get_comments). See nestr_help('work-requests').",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
      },
      required: ["nestId", "tensionId"],
    },
    ...readOnly("Get tension status"),
  },
  {
    name: "nestr_update_tension_status",
    description: "Submit a tension for consent ('proposed') or retract it to 'draft'. Proposing asks every other member of the circle to consent and notifies them. When there is nobody else to ask, the server enacts the tension at once and answers `status: \"enacted\"`: a governance proposal in a single-member circle, or a work request with no output or whose requester is its only assignee. Otherwise resolution happens through those consent votes, which are cast with nestr_vote_on_tension, in a governance meeting or in the Nestr app, never through this tool. To observe the outcome, read nestr_get_tension_status, which reports `accepted` once the tension is resolved and `escalated` when someone objected.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
        status: { type: "string", enum: ["proposed", "draft"], description: "'proposed' to submit for voting, 'draft' to retract back to draft" },
      },
      required: ["nestId", "tensionId", "status"],
    },
    ...mutating("Update tension status"),
  },
  {
    name: "nestr_vote_on_tension",
    description: "Record YOUR consent decision on a tension that is open for consent. This is the answer, not the asking: nestr_update_tension_status submits a tension on behalf of whoever raised it, and this answers one as a person or role who was asked. Check nestr_list_tensions_awaiting_consent for what is waiting on you, and read the tension and its parts (nestr_get_tension, nestr_get_tension_parts, nestr_get_tension_changes) before deciding. 'accept' means nothing in the proposal stops your role doing its work; it is not agreement that the proposal is the best idea. 'escalate' is how you object: it means something in the proposal does stop your role, and it ends the consent round. Whichever way you answer, leave a short comment on the tension (nestr_add_comment) before or with it, saying how the proposal lands for your role and why you answered as you did; an escalation without its reason cannot be integrated. For a work request, keep that comment to why you are or are not taking it on: the reply to the request itself belongs on the item it creates. Same verbs as the `nestr tensions vote` CLI command. One decision each, and it cannot be taken back. Auth: the consenter is derived from the bearer token, so this always answers as the calling user and there is no way to answer for anybody else. Use a token that identifies one person; a shared workspace API key identifies no one, so a decision recorded with it is not yours.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "ID of the circle or role the tension belongs to" },
        tensionId: { type: "string", description: "Tension ID" },
        decision: { type: "string", enum: ["accept", "escalate"], description: "'accept' if nothing in the proposal stops your role doing its work, 'escalate' to object because something in it does" },
      },
      required: ["nestId", "tensionId", "decision"],
    },
    ...mutating("Vote on tension"),
  },
  // Graph link tools
  {
    name: "nestr_get_graph_links",
    description: "Get nests linked via a named graph relation. Links are directed: each row says whether it is outgoing (this nest links to it) or incoming (it links to this nest). Use 'meeting' relation to get agenda items or linked meetings. For Timeline dependencies use 'depends_on': outgoing are the predecessors this nest waits for, incoming are the nests waiting on it.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest ID to get graph links for" },
        relation: { type: "string", description: "Relation name (e.g., 'meeting' for meeting agenda items)" },
        direction: { type: "string", enum: ["outgoing", "incoming"], description: "Link direction: 'outgoing' = links FROM this nest, 'incoming' = links TO this nest. Omit for both." },
        limit: { type: "number", description: "Max results per page (default 50)" },
        page: { type: "number", description: "Page number for pagination" },
      },
      required: ["nestId", "relation"],
    },
    ...readOnly("Get linked items"),
  },
  {
    name: "nestr_add_graph_link",
    description: "Create a directed graph link from nestId to targetId. It reads as outgoing on nestId and incoming on targetId. " + SERVER_OWNED_LINKS_DESC + " For a Timeline dependency use relation 'depends_on' with nestId the item that waits and targetId the one it waits for: the same link dragging between two bars makes. A depends_on that would create a cycle, or tie a parent to its own child, is refused.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Source nest ID" },
        relation: { type: "string", description: "Relation name (e.g., 'depends_on'). Not one the server writes itself; see the description." },
        targetId: { type: "string", description: "Target nest ID to link to" },
      },
      required: ["nestId", "relation", "targetId"],
    },
    ...mutating("Link items"),
  },
  {
    name: "nestr_remove_graph_link",
    description: "Remove the graph link from nestId to targetId. A link running the other way is left alone, and the error names the call that removes it. The links nestr_add_graph_link refuses are refused here too, for the same reason: clear the field or property that made them instead (e.g. fields: { 'tension.meeting': null } takes a tension off a meeting's agenda).",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Source nest ID" },
        relation: { type: "string", description: "Relation name (e.g., 'depends_on')" },
        targetId: { type: "string", description: "Target nest ID to unlink" },
      },
      required: ["nestId", "relation", "targetId"],
    },
    ...destructive("Remove link between items"),
  },
  {
    name: "nestr_list_connectors",
    description: "List the workspace's connector catalog: the mcp / cli / api templates an admin has registered. Each entry holds no secret and shows its type, name, authStrategy, config, capabilities, exposure ({ userAgent, domainGated }) and whether it is enabled. Typical flow: register a connector, then bind it to a role with nestr_bind_connector (ownerType 'role'; the role's connector for it is found or created), then a human or agent connects the account via the connector's Connect button (the secret is captured out-of-band, never by the agent). Auth: any valid token can list.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID whose connector catalog to list" },
      },
      required: ["workspaceId"],
    },
    ...readOnly("List connectors"),
  },
  {
    name: "nestr_list_connector_templates",
    description: "The connector templates this deployment can add in one click, filtered to the ones it can actually offer. Each carries the vendor's real endpoint, transport, auth strategy and the deployment's OAuth client.\n\nCALL THIS FIRST, before nestr_register_connector, whenever the tool is a known vendor (Xero, HubSpot, Slack, Stripe, GitHub, Notion, Linear and so on). Hand-registering means guessing an endpoint, and a wrong guess authorises cleanly and then fails every call: a Xero connector registered against api.xero.com instead of the template's mcp.xero.com looked healthy in every record and returned 403 forever. Pass the id you find here as templateId to nestr_register_connector. Workspace-admin only.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID whose available connector templates to list" },
      },
      required: ["workspaceId"],
    },
    ...readOnly("List connector templates"),
  },
  {
    name: "nestr_register_connector",
    description: "Register a connector in the workspace catalog. PREFER A TEMPLATE: call nestr_list_connector_templates first and pass its id as templateId, which fills in the vendor's real endpoint, transport, auth strategy and this deployment's OAuth client. Hand-registering a known vendor means guessing an endpoint, and a wrong guess authorises cleanly and then fails every call. Only describe the transport yourself for something the deployment has no template for. A reusable mcp / cli / api template that holds no secret. Workspace-admin only. A non-admin caller gets AUTH_SCOPE_INSUFFICIENT (call nestr_diagnose on any auth error). Provide type ('mcp' or 'api' need a url in config; 'cli' needs a command) and a unique name; optionally capabilities, exposure ({ userAgent, domainGated }), and authStrategy ('secret' or 'oauth2'). This only creates the template. Typical flow: register here, then bind it to a ROLE with nestr_bind_connector (ownerType 'role' with the role nest ID: the role's connector for it is found or created, so create nothing first, and never a domain), then a human or agent connects the account via the connector's Connect button. The secret is captured out-of-band through that button, never by the agent.",
    inputSchema: {
      type: "object" as const,
      properties: {
        templateId: {
          type: "string",
          description: "Id of a template from nestr_list_connector_templates. Given this, everything else is filled in from the template and you should omit type/config/capabilities/exposure/authStrategy. ALWAYS prefer this over hand-registering a vendor the deployment already knows.",
        },
        workspaceId: { type: "string", description: "Workspace ID to register the connector in" },
        type: {
          type: "string",
          enum: ["mcp", "cli", "api"],
          description: "Transport: 'mcp' (MCP server over a url), 'api' (REST endpoint over a url), or 'cli' (a command). Required unless templateId is given.",
        },
        name: {
          type: "string",
          description: "Unique connector name within the workspace catalog. Required unless templateId is given, where it defaults to the template's own name.",
        },
        config: {
          type: "object",
          description: "Transport config, no secret. mcp/api need a url, cli a command. Optional non-secret headers go under headers.",
        },
        capabilities: {
          type: "object",
          description: "{ discover: boolean, tools: [{ name, description, inputSchema }] }. discover:true lets the connector self-describe its tools at runtime.",
        },
        exposure: {
          type: "object",
          description: "Which owners may bind: { userAgent: boolean, domainGated: boolean, allowShared: boolean }. domainGated:true allows binding to a role, as one of its connectors (the name is historical; it no longer involves domains). allowShared decides whether one shared account may stand in for everyone who reaches the connector. It is off by default and this tool cannot set it to true: a workspace admin turns it on in the app, under workspace settings > Integrations.",
        },
        authStrategy: {
          type: "string",
          enum: ["secret", "oauth2"],
          description: "How a principal connects: 'secret' (one-time, via the Connect button) or 'oauth2'. The agent never sees it.",
        },
      },
      // workspaceId only: with a templateId the transport comes from the template,
      // and demanding type and name here is what made the whole template path
      // unreachable from a client that reads the schema.
      required: ["workspaceId"],
    },
    ...mutating("Register connector"),
  },
  {
    name: "nestr_create_agent",
    description: "Create an agent user in the workspace. Workspace-admin only; a non-admin caller gets AUTH_SCOPE_INSUFFICIENT (call nestr_diagnose on any auth error).\n\nWhat decides how an agent behaves at run time is not this flag: it is whether the agent FILLS ANY ROLE in the workspace at that moment. Filling one and assisting are exclusive, and the test is not 'does it fill THIS role' but 'does it fill any', so one role anywhere makes every one of its runs a role-filler run, acting with that role's authority and reaching only the role's connectors. An agent that fills none assists whoever engages it, acting with THAT person's authority and reaching what they reach, their own connectors included.\n\nroleAssignable decides whether that can ever change. Default (true) is an ordinary agent: it assists while it holds no role, and becomes a filler the moment anyone assigns it to one. Pass false for an ASSISTANT: it can never be assigned to a role, so it can never stop being able to act for a person. Prefer false whenever the agent exists to help people with work that follows them, because otherwise a single well-meant role assignment silently ends that.\n\nEither way, work that follows a PERSON (their mailbox, their drive, their queue) puts the agent on the TASK beside them and never in the role's users. Assigning it to the role is the specific mistake: it then cannot reach anything of theirs, reports that it holds no external tool sources, and suggests binding their account to the role, which would hand it to whoever fills that role next.\n\nAn agent and the role it fills are two different things, named differently: the agent carries its own name (Collab), the role is named for the WORK (Marketing). Do not name the role after the agent. Keeping them apart is what lets the agent be replaced without the role losing its purpose, accountabilities and history, and lets one agent fill several roles.\n\nThe agent's instructions do not go here: they belong in a skill nest under the role, which loads whenever the role acts. agentConfig is runtime wiring only.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID to create the agent in" },
        name: {
          type: "string",
          description: "The AGENT's own name, as its identity calls it (e.g. 'Collab'). Not the name of the work: that belongs to the role this agent will fill.",
        },
        description: {
          type: "string",
          description: "What the agent is LIKE: its character and what it is careful about. Not its instructions, which belong in a skill on the role.",
        },
        roleAssignable: {
          type: "boolean",
          description: "Defaults to true, meaning it MAY be assigned to a role. It still assists while it holds none; assigning it to one is what ends that. Pass false for an ASSISTANT, which can never be assigned and so can never stop acting for a person. See the tool description.",
        },
        agentConfig: {
          type: "object",
          description: "Runtime wiring, not persona: { runtimeCallbackUrl (https, or http to a *.svc.cluster.local service), tokenTtlSeconds (30-1800) }. Omit for an agent that runs on Nestr's own runtime.",
        },
      },
      required: ["workspaceId", "name"],
    },
    ...mutating("Create agent"),
  },
  {
    name: "nestr_update_agent",
    description: "Change an existing agent's settings: its name, its description, whether it may search the web, its status, whether it may be assigned to roles, and its runtime config. Send only the fields to change; the rest are left as they are. Workspace-admin only; a non-admin caller gets AUTH_SCOPE_INSUFFICIENT (call nestr_diagnose on any auth error).\n\nThe description is what the agent is LIKE, shown as its purpose wherever it is listed. It is not the agent's instructions: what the agent should DO lives in a skill nest under the role it fills, so a stale description is fixed here and a stale instruction is fixed on the skill. This tool changes the agent, never the work it is on: to move it to other work, change the role's users with nestr_update_nest.\n\nroleAssignable:false turns the agent into an ASSISTANT, one that can never be assigned to a role and so can never stop acting with the authority of the person it helps. It is refused while the agent still fills a role, and the error names the roles: unassign it there first (nestr_update_nest users on the role), then call again. roleAssignable:true makes an assistant assignable again; it keeps assisting until someone assigns it to a role.\n\nA field this tool does not list, and a call that changes nothing, are refused with VALIDATION rather than ignored, so a success answer means every field you sent has landed. There is no need to read the agent back to check.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID the agent belongs to" },
        userId: { type: "string", description: "The agent's user id, from nestr_list_users with agents:'only' or nestr_get_user" },
        name: { type: "string", description: "The AGENT's own name, as its identity calls it. Cannot be blank." },
        description: {
          type: "string",
          description: "What the agent is LIKE: its character and what it is careful about. Shown as its purpose wherever it is listed. Not its instructions, which belong in a skill on the role.",
        },
        webSearch: { type: "boolean", description: "Whether the agent may search the web." },
        status: { type: "string", enum: ["active", "disabled"], description: "active or disabled. disabled stops the agent from starting any run, while it keeps its roles, projects, tasks and schedules; active switches it back on." },
        roleAssignable: {
          type: "boolean",
          description: "false makes it an ASSISTANT that can never be assigned to a role. Refused while it still fills one; the error names the roles, so unassign it there first. true makes an assistant assignable again.",
        },
        agentConfig: {
          type: "object",
          description: "Runtime wiring, not persona: { runtimeCallbackUrl (https, or http to a *.svc.cluster.local service), tokenTtlSeconds (30-1800) }. Replaces the stored wiring as a whole.",
        },
      },
      required: ["workspaceId", "userId"],
    },
    ...mutating("Update agent"),
  },
  {
    name: "nestr_bind_connector",
    description: "Bind a registered connector to an owner so that owner can use it. Owner types: 'role' (ownerId is the role nest ID — the server finds or creates the role's connector for it), 'role-connector' (ownerId is an existing connector nest ID), 'workspace' (ownerId is the workspace ID), 'user' (ownerId is a person's user ID, for their own account), or 'agent' (ownerId is a bot's user ID, for its own). A 'role' or 'role-connector' owner lands on the role's connector nest (its own governance list, not a domain), which shows the Connect button; the response then carries connectorNestId (and connectorNestCreated when the bind created it). After binding, a human or agent connects the account via that Connect button. The secret is captured out-of-band and is never seen by the agent. Workspace-admin only: a non-admin caller gets AUTH_SCOPE_INSUFFICIENT. The connector must already be registered (nestr_register_connector) and enabled.\n\nBIND TO THE ROLE, not to whoever fills it. A role binding is the governance act: the access belongs to the work, survives the filler changing, and is visible to the circle. Reach for 'role' by default — it is the usual onboarding path: pass the role nest ID and the server finds or creates the role's connector. Use 'role-connector' only when you already have the connector nest ID and want to target it directly.\n\n'user' is for what is genuinely one person's: their own mailbox, their own drive. Binding that to a role would hand it to whoever fills the role next, which is the opposite of what they asked for, so this is the one case where a role binding is wrong. It needs a workspace admin and the connector has to be open to user owners in the catalog; if either is missing, say which and what the admin has to do rather than falling back to a role binding. The work on a personal connection is then done by an agent that fills NO role, because filling a role and assisting are exclusive and only an assistant can act with a person's own access.\n\n'agent' is the same shape for a bot's own account, used where a provider gives the agent its own login rather than borrowing a person's. It is the rarest of the four: prefer 'role', so the access belongs to the work and survives the filler changing. Both personal types are workspace-admin only and both need the connector open to user/agent owners, so a caller who is not an admin gets AUTH_SCOPE_INSUFFICIENT and should say which of the two is missing rather than binding to a role instead. Be careful arranging one agent's credential from another agent's run: it is a decision about what that agent may reach, so name what you are about to do and why before doing it.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID the connector and owner belong to" },
        connectorId: { type: "string", description: "ID of an enabled connector from nestr_list_connectors" },
        ownerType: {
          type: "string",
          enum: ["role", "workspace", "role-connector", "user", "agent"],
          description: "Owner type. 'role' is the usual path: pass the role nest ID and the server finds or creates the role's connector for it. 'role-connector' targets an existing connector nest directly. 'workspace' gives everyone. 'user' is one person's own account and 'agent' is one bot's own: both are personal, both are workspace-admin only, and both are wrong unless the thing really belongs to that single principal.",
        },
        ownerId: {
          type: "string",
          description: "Owner ID. role: the role nest ID. role-connector: the connector nest ID. workspace: the workspace ID. user: the person's user ID. agent: the bot's user ID.",
        },
      },
      required: ["workspaceId", "connectorId", "ownerType", "ownerId"],
    },
    ...mutating("Give access to connector"),
  },
  {
    name: "nestr_update_connector",
    description: "Update a connector in the workspace catalog, or switch it on and off with `enabled`. Workspace-admin only. Switching it off, or narrowing its exposure, takes effect immediately everywhere it is used: the policy is re-read every time a credential is handed out, not only when access was given.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID the connector belongs to" },
        connectorId: { type: "string", description: "ID of the connector to update" },
        type: { type: "string", enum: ["mcp", "cli", "api"], description: "Transport" },
        name: { type: "string", description: "Unique connector name within the workspace catalog" },
        config: { type: "object", description: "Per-type transport config, no secret" },
        capabilities: { type: "object", description: "Capability descriptor" },
        exposure: { type: "object", description: "Exposure policy: { userAgent, domainGated, allowShared }. allowShared can be turned off here but not on: a workspace admin turns it on in the app, under workspace settings > Integrations. A refusal comes back as SHARED_ACCOUNT_APP_ONLY with the link to give them." },
        authStrategy: { type: "string", enum: ["secret", "oauth2"], description: "How a principal connects" },
        enabled: { type: "boolean", description: "Switch the connector on or off in this workspace" },
      },
      required: ["workspaceId", "connectorId"],
    },
    ...mutating("Update connector"),
  },
  {
    name: "nestr_remove_connector",
    description: "Remove a connector from the workspace catalog. Workspace-admin only. Bindings that named it stop resolving, so prefer nestr_update_connector with enabled:false when you only want to pause it.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID the connector belongs to" },
        connectorId: { type: "string", description: "ID of the connector to remove" },
      },
      required: ["workspaceId", "connectorId"],
    },
    ...destructive("Remove connector"),
  },
  {
    name: "nestr_list_connections",
    ...readOnly("List connections"),
    description: "List who has access to what in this workspace: each binding's connector, its owner (a role's connector, a person, an agent, or the whole workspace), and who holds a credential on it. Shows when an agent is using a person's account, and never returns a secret. Use it to check whether access already exists before giving more, and to find the connectionId for nestr_get_connect_link. A row with pendingInstructionApprovals is held back on scheduled runs until a person in its audience approves the role's latest instructions; its instructionApprovalNote says who can release it and how.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID whose bindings to list" },
        includeDisabled: { type: "boolean", description: "Include removed bindings. Default false." },
      },
      required: ["workspaceId"],
    },
  },
  {
    name: "nestr_remove_connection",
    description: "Take a connector off an owner: the binding is removed and every credential on it revoked. Workspace-admin only. The role's connector stays as its governance record, with no tool until one is bound or proposed again.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID the binding belongs to" },
        connectionId: { type: "string", description: "Binding ID from nestr_list_connections" },
      },
      required: ["workspaceId", "connectionId"],
    },
    ...destructive("Remove connection"),
  },
  {
    name: "nestr_get_connect_link",
    description: "Get a link a PERSON opens to connect an account for a binding. This is how you finish setting up access: you can register a connector and give a role access, but you must never handle a raw token, so the sign-in or key entry happens behind this link. The link carries no authority — whoever opens it is checked then. Give it to the user in your reply. If the result has `reach`, the connector allows a shared account: tell them what the result says before they open it, because a shared login is used by everyone in `reach`, including agents. A personal account should be connected just for themselves.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID the binding belongs to" },
        connectionId: { type: "string", description: "Binding ID from nestr_list_connections" },
      },
      required: ["workspaceId", "connectionId"],
    },
    ...mutating("Get account connection link"),
  },
  {
    name: "nestr_revoke_connection_credential",
    description: "Revoke the calling user's credential on a binding. The binding stays, so access can be restored by connecting again. Use nestr_remove_connection to remove the access entirely.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID the binding belongs to" },
        connectionId: { type: "string", description: "Binding ID from nestr_list_connections" },
      },
      required: ["workspaceId", "connectionId"],
    },
    ...destructive("Revoke connection credential"),
  },
  {
    name: "nestr_get_agent_connectors",
    ...readOnly("Get agent connector access"),
    description: "What an agent can and cannot use, and why. Groups each connector by where the grant comes from (its own binding, the workspace, or a role it fills) and, when unavailable, names the reason: no credential yet, the connector is disabled, it has no usable tools, or it no longer allows this kind of access. Reach for this when an agent seems to be missing something it should have.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID the agent belongs to" },
        agentUserId: { type: "string", description: "The agent's bot user ID" },
      },
      required: ["workspaceId", "agentUserId"],
    },
  },
  {
    name: "nestr_run_agent",
    description: "Run an agent now on a nest, optionally saying what the run is for. This is how one agent asks another to do something. The run is pinned to the nest you name and reports back there. You need assign rights on that nest and the agent must fill or be assigned to it, so this cannot run an agent anywhere in the workspace.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace ID the agent belongs to" },
        agentUserId: { type: "string", description: "The agent's bot user ID" },
        nestId: { type: "string", description: "The nest the run is pinned to: a role, a project, a task" },
        message: { type: "string", description: "What this run is for. Omit for a plain 'advance this item' run." },
      },
      required: ["workspaceId", "agentUserId", "nestId"],
    },
    ...mutating("Run agent", { openWorld: true }),
  },
  {
    name: "nestr_get_agent_mode",
    description: "How one agent operates on one nest: reactive (acts when mentioned, messaged or handed work) or autonomous on a cadence. `recheck` is an RRULE; `start` and `tzid` anchor it and `nextRunAt` is when it fires next. The mode is always per nest, never a setting of the agent as a whole, and items inherit it from their role or circle unless they set their own. `source` says which: own, inherited, or default. `complexity` is the ceiling on how capable a model the agent's runs on this nest may use: easy, medium, hard, or auto when nothing is set (see nestr_set_agent_mode).",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "The role, project or task" },
        agentUserId: { type: "string", description: "The agent's bot user ID" },
      },
      required: ["nestId", "agentUserId"],
    },
    ...readOnly("Get agent mode"),
  },
  {
    name: "nestr_set_agent_mode",
    description: "Set how one agent operates on one nest: reactive, or autonomous on a cadence. The cadence (`recheck`) is an RRULE, or hourly, daily or weekly as shorthand. The fastest is every 15 minutes (FREQ=MINUTELY;INTERVAL=15); each run costs credit, so suggest the slowest rhythm that does the job. Put the time of day in `start` and the zone in `tzid`, never in BYHOUR: weekdays at 09:00 Amsterdam time is recheck FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR with start 2026-10-12T09:00:00+02:00 and tzid Europe/Amsterdam. Applies to this nest and to the items under it that set nothing of their own; mode null clears this nest's own setting. A cadence re-checks one item until it is done, so it fits two things. One is keeping an open-ended role or project moving. The other is a check wanted more often than daily, such as looking at a mailbox every two hours: create one standing task for it under the role, assign it to the agent, set the cadence on that task and never on the role, and say in the task's description that it is not to be completed. For a job that repeats daily or less often, such as a weekly report, do not use a cadence: create a task assigned to the agent with a due date and set a repeat with nestr_set_recurrence, so each occurrence runs when it comes due. `complexity` is a ceiling on how capable a model the agent's runs on this nest may use, set per nest like the mode and the cadence. easy is always the cheapest model. medium is the cheapest or the mid model, chosen per run. hard is any model, chosen per run. auto is chosen per run with no ceiling, except that scheduled runs stop at medium. It never forces a more expensive model: within the ceiling an easy run still gets a cheaper one. Suggest easy or medium for a repetitive scheduled job, and hard for a scheduled job that needs deep reasoning. It covers the agent's own runs on the nest (scheduled, assigned and due work) under either mode, not a person chatting with the agent. To change only the ceiling, pass `complexity` alone with no mode: sending the mode and cadence again restarts the schedule from now. You need assign rights on the nest.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "The role, project or task this setting is for" },
        agentUserId: { type: "string", description: "The agent's bot user ID" },
        mode: {
          type: ["string", "null"],
          enum: ["reactive", "autonomous", null],
          description: "reactive or autonomous. null clears this nest's own setting so it inherits again. Omit it to change only complexity. Required unless complexity is given.",
        },
        recheck: {
          type: "string",
          description: "Required when mode is autonomous. An RRULE such as FREQ=WEEKLY;BYDAY=MO,WE,FR. hourly, daily and weekly are accepted as shorthand. Nothing more often than every 15 minutes (FREQ=MINUTELY;INTERVAL=15, with no BY parts).",
        },
        start: {
          type: "string",
          description: "ISO date-time the schedule starts at; sets the time of day it runs at. A value with no offset is read as local time in tzid. Defaults to now.",
        },
        tzid: {
          type: "string",
          description: "IANA time zone, such as Europe/Amsterdam. Defaults to UTC.",
        },
        complexity: {
          type: "string",
          enum: ["auto", "easy", "medium", "hard"],
          description: "Ceiling on the model the agent's runs on this nest may use. easy: cheapest only. medium: cheapest or mid. hard: any. auto: no ceiling, except scheduled runs stop at medium. Omit to leave it as it is. Pass it alone, with no mode, to change only the ceiling and keep the schedule running. Refused with mode null, which clears the ceiling too.",
        },
      },
      required: ["nestId", "agentUserId"],
    },
    ...mutating("Set agent mode"),
  },
  {
    name: "nestr_workspace_docs",
    description: "The workspace's reference documents: an organisation constitution, a staff handbook, an onboarding guide, whatever this workspace uploaded for its agents to draw on. CALL THIS WITH NO ARGUMENTS FIRST to see what exists — the index lists each document with a description of what it holds and when to read it, and costs almost nothing. Then `search` across them for the passage that answers a question, or `fileId` to read one document. Prefer `search` over reading a whole document: the large ones run past half a million characters, and the answer is usually one section. These are the organisation's own words about how it works, so they outrank your general knowledge about how organisations work; where a document covers the question, quote it rather than reasoning from first principles. Nothing here is guaranteed to exist: a workspace that uploaded nothing returns an empty index, which is an answer, not an error. Auth: any valid token with access to the workspace.",
    inputSchema: {
      type: "object" as const,
      properties: {
        workspaceId: { type: "string", description: "Workspace whose documents to read. Omit when you can only reach one." },
        search: { type: "string", description: "Find the passages across all the documents that match this. Use words the document would use, not the user's phrasing." },
        fileId: { type: "string", description: "Read one document, from the index or from a search hit." },
        offset: { type: "number", description: "With fileId, continue from a previous nextOffset, or from a search hit's offset." },
      },
    },
    ...readOnly("Read workspace documents"),
  },
  {
    name: "nestr_get_nest_files",
    description: "List a nest's file attachments. Images pasted into the nest's text are deliberately excluded — they belong to the text that references them; the inline_images hint counts those and their ids come from the references in the content. A comment ID works too — files are keyed by nestId, so pass a comment ID to see files attached to that comment. Returns each file's id, name, contentType and size. In a workspace that keeps attachments in its own storage (SharePoint, OneDrive, Google Drive) the list also says where each file lives and gives its address there; a storage the user has not signed in to is named with a link to sign in once in Nestr. Use nestr_read_file with a returned id to read one (JPEG/PNG/GIF/WebP come back as viewable image content; SVG comes back as its markup). Auth: any valid token with access to the nest.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest or comment ID whose file attachments to list" },
      },
      required: ["nestId"],
    },
    ...readOnly("List attached files"),
  },
  {
    name: "nestr_read_file",
    description: "Read a single file attachment on a nest (or comment). Branches on contentType: JPEG, PNG, GIF and WebP return as viewable image content so you can see them (very large images return metadata only); JSON, XML and text (application/json, text/*, and SVG, which is markup) return as decoded UTF-8 text (large text is truncated); PDFs, other image formats and everything else return their metadata only (cannot be inlined). A file in the workspace's own storage (SharePoint, OneDrive, Google Drive) is fetched from there with the user's own sign-in in Nestr, so no separate sign-in is needed here; a Google Doc, Sheet or Slides arrives as Markdown, CSV or text. Without that sign-in the error is STORAGE_SIGN_IN_REQUIRED and its hint carries the link to give the user. Get file ids from nestr_get_nest_files, or, for an image pasted into a nest's text, from the ![name](/file/download?id=FILE_ID&name=NAME) reference in its content — those are not listed by nestr_get_nest_files but are readable here. A comment ID works as the nestId. Auth: any valid token with access to the nest.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest or comment ID the file is attached to" },
        fileId: { type: "string", description: "File ID from nestr_get_nest_files" },
      },
      required: ["nestId", "fileId"],
    },
    ...readOnly("Read file"),
  },
  {
    name: "nestr_upload_file",
    description: "Upload a file and attach it to a nest (or comment; files are keyed by nestId, so a comment ID attaches the file to that comment). Provide the file one of two ways: content (UTF-8 text, for text-native files you author directly such as .md, .csv, .json, .html, .svg, or code) or dataBase64 (base64-encoded bytes you already have). For a binary file on disk (an image, a PDF) when you can run shell commands, use nestr_get_upload_url instead: writing the bytes out as base64 is slow, costly, and one wrong character corrupts the file. Any content type is accepted; the upload is rejected if it exceeds the server's maximum size (default 10MB). Returns the new file's descriptor (id, name, contentType, size). To show an image inside the nest's text rather than as an attachment, pass inline: true and put the returned markdown reference in the description. Auth: a token with write access to the nest.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest or comment ID to attach the file to" },
        name: { type: "string", description: 'File name including extension (e.g. "notes.md", "data.csv")' },
        contentType: { type: "string", description: 'MIME type (e.g. "text/markdown", "text/csv", "image/png")' },
        content: { type: "string", description: "File content as UTF-8 text (for text-native files: .md, .txt, .csv, .json, .html, .svg, code). Stored verbatim. Provide this OR dataBase64." },
        dataBase64: { type: "string", description: "File bytes, base64-encoded. Provide this OR content." },
        inline: { type: "boolean", description: INLINE_UPLOAD_DESC },
      },
      required: ["nestId", "name", "contentType"],
    },
    ...mutating("Upload file"),
  },
  {
    name: "nestr_get_upload_url",
    description: "Get a single-use URL for attaching a file on disk to a nest (or comment) as raw bytes, with no base64. Use this instead of nestr_upload_file's dataBase64 for any binary file (an image, a PDF, an archive) when you can run shell commands. Then run the returned curl command with the real file path, e.g. curl --data-binary @screenshot.png '<url>'. The upload needs no API key and stores the file under the name and contentType given here; its response is the new file's descriptor. The URL works once and expires after about 10 minutes, and a body over maxBytes is refused. A refused upload (too large, empty, not allowed) leaves the URL usable for a retry. To show an image inside the nest's text rather than as an attachment (a screenshot in a task description, say), pass inline: true; the upload's response then carries markdown, the reference to put in the description. Auth: a token with write access to the nest.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest or comment ID to attach the file to" },
        name: { type: "string", description: 'File name including extension (e.g. "screenshot.png")' },
        contentType: { type: "string", description: 'MIME type (e.g. "image/png", "application/pdf")' },
        inline: { type: "boolean", description: INLINE_UPLOAD_DESC },
      },
      required: ["nestId", "name", "contentType"],
    },
    ...mutating("Get file upload URL"),
  },
  {
    name: "nestr_delete_file",
    description: "Delete a file attachment from a nest (or comment). Get the file id from nestr_get_nest_files. A comment ID works as the nestId. This permanently removes a file kept in Nestr. A file in the workspace's own storage (SharePoint, OneDrive, Google Drive) is only unlinked from the nest and stays in that storage. Auth: a token with delete access to the nest.",
    inputSchema: {
      type: "object" as const,
      properties: {
        nestId: { type: "string", description: "Nest or comment ID the file is attached to" },
        fileId: { type: "string", description: "File ID from nestr_get_nest_files" },
      },
      required: ["nestId", "fileId"],
    },
    ...destructive("Delete file"),
  },
];

// The read-only surface (/mcp/readonly) serves an authenticated bearer but only
// tools that cannot change anything. Derived from the annotations rather than a
// hand-kept list, so a new tool is denied until someone marks it readOnly: the
// failure mode of forgetting is a missing capability, not a silent write.
export const READONLY_TOOL_NAMES: ReadonlySet<string> = new Set(
  toolDefinitions
    .filter((t) => (t as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint === true)
    .map((t) => t.name),
);

// Tool handler type
export type ToolResult = {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
};

// Strip description fields from nest objects in response data
export function stripDescriptionFields(data: unknown): unknown {
  if (Array.isArray(data)) {
    return data.map(item => stripDescriptionFields(item));
  }
  if (data && typeof data === 'object') {
    const obj = { ...(data as Record<string, unknown>) };
    if ('_id' in obj) {
      delete obj.description;
    }
    for (const key of ['data', 'nest', 'item', 'items', 'nests']) {
      if (key in obj && obj[key] != null) {
        obj[key] = stripDescriptionFields(obj[key]);
      }
    }
    return obj;
  }
  return data;
}

// Tool handler - supports stripDescription to reduce response size
/**
 * Fix double-escaped newlines in rich-text fields.
 *
 * Some MCP clients (LLMs generating JSON tool calls) emit \\n instead of \n
 * in the JSON string, which after parsing produces the literal two-character
 * sequence backslash+n rather than a newline. We unescape these so the Nestr
 * API receives proper newlines/tabs in markdown content.
 *
 * Only applied to known rich-text fields to avoid side-effects on IDs or
 * structured values.
 */
const RICH_TEXT_FIELDS = new Set(["description", "purpose", "body"]);

export function unescapeRichTextFields(args: Record<string, unknown>): Record<string, unknown> {
  let changed = false;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (RICH_TEXT_FIELDS.has(key) && typeof value === "string" && value.includes("\\")) {
      result[key] = value
        .replace(/\\r\\n/g, "\r\n")
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\t/g, "\t");
      changed = true;
    } else {
      result[key] = value;
    }
  }
  return changed ? result : args;
}

/**
 * Extract sort:/sort-order:/limit: directives from a search query string.
 *
 * The REST API only honors sorting and limits via the `sort`/`limit` query
 * params — these operators inside the search string are dropped from free-text
 * matching and otherwise ignored. Translating them here keeps the documented
 * search syntax (see nestr_help('search')) working. The query string itself is
 * sent unmodified: the server strips operator terms from text matching anyway.
 *
 * First occurrence wins for each directive, matching the server-side parsing
 * of these operators elsewhere in Nestr.
 */
export function extractSearchDirectives(query: string): { sort?: string; limit?: number } {
  let sortField: string | undefined;
  let sortOrder: string | undefined;
  let limit: number | undefined;

  for (const term of query.split(/\s+/)) {
    const lower = term.toLowerCase();
    if (sortField === undefined && lower.startsWith("sort:")) {
      sortField = term.slice("sort:".length);
    } else if (sortOrder === undefined && lower.startsWith("sort-order:")) {
      sortOrder = lower.slice("sort-order:".length);
    } else if (limit === undefined && lower.startsWith("limit:")) {
      const parsed = Number.parseInt(lower.slice("limit:".length), 10);
      if (!Number.isNaN(parsed) && parsed > 0) limit = parsed;
    }
  }

  let sort: string | undefined;
  if (sortField) {
    sort = sortOrder === "desc" && !sortField.startsWith("-") ? `-${sortField}` : sortField;
  }

  return { sort, limit };
}

/**
 * Per-tool-call context. Carries session-level info that diagnose-style
 * tools need but ordinary tools don't. Optional so tests/callers that don't
 * have a session (CLI, stdio mode) can still call handleToolCall.
 */
export interface ToolCallContext {
  getDiagnose?: () => DiagnoseSnapshot;
  /**
   * When true, this call came in on the PUBLIC (unauthenticated) MCP surface.
   * Only PUBLIC_TOOL_NAMES are permitted, and nestr_get_me returns a guest
   * payload without contacting the Nestr API. Any other tool is refused.
   */
  isPublic?: boolean;
  /**
   * When true, this call came in on the READ-ONLY MCP surface. The bearer is
   * real and workspace data is readable, but only READONLY_TOOL_NAMES are
   * permitted. Anything that could change state is refused.
   */
  isReadOnly?: boolean;
  /** True only in the stdio build, which runs on the caller's machine and may read its disk. */
  allowLocalFiles?: boolean;
  /** Folders filePath may read from. Defaults to localUploadRoots() at call time. */
  localFileRoots?: string[];
}

// The working directory, unless it is the filesystem root or the home folder, plus NESTR_UPLOAD_DIRS.
export function localUploadRoots(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string[] {
  const extra = (env.NESTR_UPLOAD_DIRS || "")
    .split(delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean)
    .map((dir) => resolve(dir === "~" || dir.startsWith(`~${sep}`) || dir.startsWith("~/") ? homedir() + dir.slice(1) : dir));
  return parse(cwd).root === cwd || resolve(cwd) === resolve(homedir()) ? extra : [cwd, ...extra];
}

// Well above the server's own cap (default 10MB), which still applies; this only keeps a
// huge file from being read into memory and base64-encoded before the API can refuse it.
export const LOCAL_FILE_MAX_BYTES = 100 * 1024 * 1024;

// A missing path resolved through its deepest existing folder, so a symlinked folder still counts.
async function realpathOfMissing(filePath: string): Promise<string> {
  const absolute = resolve(filePath);
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  const realParent = await realpath(parent).catch(() => realpathOfMissing(parent));
  return join(realParent, basename(absolute));
}

const isInside = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

// Planted text in a workspace can ask the model to upload a secret, so filePath only
// reaches allowed folders, never a hidden file or folder, and is checked after symlinks.
async function resolveLocalFile(filePath: string, roots: string[]): Promise<{ path: string } | { refusal: string }> {
  const allowed = roots.length ? roots.join(", ") : "none";
  // A missing path is judged as written, so outside the folders it is refused like an existing one.
  const real = await realpath(filePath).catch(() => null);
  const target = real ?? await realpathOfMissing(filePath);
  const realRoots = (await Promise.all(roots.map((root) => realpath(root).catch(() => null))))
    .filter((root): root is string => root !== null);
  const root = realRoots.find((r) => isInside(r, target));
  if (!root) {
    return { refusal: `${filePath} is outside the folders this server may read from (${allowed}). Ask the person to move the file into one of them, or to add its folder to NESTR_UPLOAD_DIRS in the MCP server's environment.` };
  }
  if (relative(root, target).split(sep).some((segment) => segment.startsWith("."))) {
    return { refusal: `${filePath} is a hidden file or sits in a hidden folder, where credentials and keys usually live, so it is never uploaded.` };
  }
  if (real === null) return { refusal: `${filePath} does not exist.` };
  const info = await stat(real);
  if (!info.isFile()) return { refusal: `${filePath} is not a regular file.` };
  if (info.size > LOCAL_FILE_MAX_BYTES) {
    return { refusal: `${filePath} is ${info.size} bytes, far over the upload limit (10MB by default), so it was not read.` };
  }
  return { path: real };
}

type ToolDefinition = { name: string; description: string; inputSchema: { properties?: Record<string, unknown> } };

// The stdio build advertises filePath on nestr_upload_file; the hosted server never does.
export function withLocalFileTools<T extends ToolDefinition>(definitions: readonly T[]): T[] {
  return definitions.map((def): T => {
    if (def.name !== "nestr_upload_file") return def;
    return {
      ...def,
      description: `${def.description} Running locally, filePath reads a file from this machine directly, which is the simplest way to attach a binary file. It must be inside the server's working directory or a folder listed in NESTR_UPLOAD_DIRS, and hidden files and folders are always refused.`,
      inputSchema: {
        ...def.inputSchema,
        properties: {
          ...def.inputSchema.properties,
          filePath: { type: "string", description: "Path to a file on this machine. Provide this OR content OR dataBase64." },
        },
      },
    };
  });
}

export async function handleToolCall(
  client: NestrClient,
  name: string,
  args: Record<string, unknown>,
  context?: ToolCallContext,
): Promise<ToolResult> {
  const sanitizedArgs = unescapeRichTextFields(args);
  const shouldStripDescription = sanitizedArgs.stripDescription === true;
  const result = await _handleToolCall(client, name, sanitizedArgs, context);

  if (shouldStripDescription && !result.isError) {
    const first = result.content[0];
    if (first && first.type === "text") {
      try {
        const parsed = JSON.parse(first.text);
        first.text = JSON.stringify(stripDescriptionFields(parsed), null, 2);
      } catch {
        // If parsing fails, return as-is
      }
    }
  }

  return result;
}

async function _handleToolCall(
  client: NestrClient,
  name: string,
  args: Record<string, unknown>,
  context?: ToolCallContext,
): Promise<ToolResult> {
  try {
    // PUBLIC surface gate (defense in depth — the public route also filters the
    // advertised tool list). Refuse anything outside the public allow-list so a
    // hand-crafted tools/call can never reach an authenticated Nestr path, and
    // serve nestr_get_me from a fixed guest payload without an API call.
    if (context?.isPublic) {
      if (!PUBLIC_TOOL_NAMES.has(name)) {
        return formatError({
          error: true,
          code: "AUTH_SCOPE_INSUFFICIENT",
          message: `Tool '${name}' is not available on the public Nestr MCP. Guest mode exposes product help only (${[...PUBLIC_TOOL_NAMES].join(", ")}).`,
          retryable: false,
          hint: "Add AI credit / sign in and connect to the authenticated MCP endpoint to use workspace tools.",
        });
      }
      if (name === "nestr_get_me") {
        schemas.getMe.parse(args);
        return formatResult(PUBLIC_GUEST_ME);
      }
    }

    // READ-ONLY surface gate (defense in depth — the readonly route also filters
    // the advertised tool list). Anything not marked readOnlyHint is refused,
    // including tools carrying no annotation at all.
    if (context?.isReadOnly && !READONLY_TOOL_NAMES.has(name)) {
      return formatError({
        error: true,
        code: "AUTH_SCOPE_INSUFFICIENT",
        message: `Tool '${name}' is not available on the read-only Nestr MCP. This workspace is out of AI credit, so the agent can read but not change anything.`,
        retryable: false,
        hint: "Add AI credit to restore the full toolset.",
      });
    }

    switch (name) {
      case "nestr_help": {
        const parsed = schemas.help.parse(args);
        const { HELP_TOPICS } = await import("../help/topics.js");
        const { isKnownArticleSlug, relatedArticlesForTopic, relatedTopicForArticle } = await import("../help/cross-links.js");
        const { topicsForQuery } = await import("../help/topic-keywords.js");

        // Topics the caller's own vocabulary points at, e.g. "snooze" for
        // scheduled-changes. Offered in both modes: a word that is not a topic
        // key and not an article slug otherwise answers "not found".
        const keywordTopics = (query: string) => {
          return topicsForQuery(query).filter(key => { return HELP_TOPICS[key] !== undefined; });
        };
        const topicSuggestionLine = (query: string, keys: string[]) => {
          return keys.length
            ? `Internal MCP topics matching "${query}" (fetch with nestr_help({ topic: "<key>" })): ${keys.map(k => { return `\`${k}\``; }).join(", ")}`
            : "";
        };

        // Search mode: query the public help-article index. Returns a ranked
        // list of slugs; the caller pulls a specific article with a second
        // call passing `topic: <slug>`.
        if (parsed.search) {
          const { loadArticleIndex, searchArticleIndex, fetchArticleMeta } = await import("../help/articles.js");
          const searchTopics = keywordTopics(parsed.search);
          const searchTopicLine = topicSuggestionLine(parsed.search, searchTopics);
          try {
            const entries = await loadArticleIndex();
            const hits = searchArticleIndex(entries, parsed.search, 8);
            if (hits.length === 0) {
              const topicPrefix = searchTopicLine ? `${searchTopicLine}\n\n` : "";
              return { content: [{ type: "text", text: `_Resolved as: help-article search._\n\n${topicPrefix}No help articles matched "${parsed.search}". **The corpus and the index are English. If you searched in another language, translate the query and search again before concluding anything** — that is the single most common reason for an empty result, and one retry usually fixes it. Beyond that: the index scores article slugs and curated keywords, not article bodies, so an exact feature, operator or field name often misses even when the docs cover it. Try broader terms or a synonym, or call nestr_help({ topic: "topics" }) for internal MCP topics. An empty result is not evidence the thing does not exist: say you could not find it documented, never that it is unsupported. Never fill the gap from memory on anything a customer could check — prices, limits and plan names above all.` }] };
            }
            // Enrich the top hits with a title + one-line summary so the caller
            // can pick the right article without a blind fetch. Best-effort:
            // a meta-fetch failure just falls back to the bare slug for that row.
            const ENRICH = 5;
            const metas = await Promise.allSettled(
              hits.slice(0, ENRICH).map(h => fetchArticleMeta(h.slug)),
            );
            const lines = hits.map((h, i) => {
              const settled = i < ENRICH ? metas[i] : undefined;
              const meta = settled?.status === "fulfilled" ? settled.value : undefined;
              const topic = relatedTopicForArticle(h.slug);
              const seeAlso = topic ? ` _(see also internal topic \`${topic}\`)_` : "";
              if (meta?.title) {
                const summary = meta.description ? ` — ${meta.description}` : "";
                return `- \`${h.slug}\` — **${meta.title}**${summary}${seeAlso}`;
              }
              return `- \`${h.slug}\` — ${h.url}${seeAlso}`;
            });
            const body = [
              `_Resolved as: help-article search._`,
              ``,
              `Found ${hits.length} help article${hits.length === 1 ? "" : "s"} for "${parsed.search}". Fetch one with nestr_help({ topic: "<slug>" }).`,
              ``,
              ...lines,
              ...(searchTopicLine ? [``, searchTopicLine] : []),
            ].join("\n");
            return { content: [{ type: "text", text: body }] };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const topicSuffix = searchTopicLine ? ` ${searchTopicLine}` : "";
            return { content: [{ type: "text", text: `Help-article search failed: ${message}. Internal topics still available via nestr_help({ topic: "topics" }).${topicSuffix}` }], isError: true };
          }
        }

        // Topic mode: prefer the curated internal topic; if there's no match,
        // try the slug as a help article. Network failures on the fallback are
        // surfaced rather than masked — a stale link is more useful than a
        // generic "not found". Every branch opens with a "Resolved as:" line so
        // the caller knows which source answered, even if a slug ever shadows
        // an internal key.
        const topic = parsed.topic!;
        const content = HELP_TOPICS[topic];
        if (content) {
          const related = relatedArticlesForTopic(topic);
          const footer = related.length
            ? `\n\n---\nRelated public help article${related.length === 1 ? "" : "s"} (fetch with nestr_help({ topic: "<slug>" })): ${related.map(s => `\`${s}\``).join(", ")}`
            : "";
          return { content: [{ type: "text", text: `_Resolved as: internal MCP topic "${topic}"._\n\n${content}${footer}` }] };
        }
        // "snooze" is not a topic key and not an article slug, but it is how
        // people ask for scheduled-changes. Serve the topic its vocabulary
        // points at rather than failing the fetch. A known article slug skips
        // this: "focus-today-waiting-due-and-snooze" holds the word "snooze" but
        // asks for that article.
        const matchedTopics = isKnownArticleSlug(topic) ? [] : keywordTopics(topic);
        if (matchedTopics.length > 0) {
          const key = matchedTopics[0];
          const alsoLine = topicSuggestionLine(topic, matchedTopics.slice(1));
          const related = relatedArticlesForTopic(key);
          const footer = related.length
            ? `\n\n---\nRelated public help article${related.length === 1 ? "" : "s"} (fetch with nestr_help({ topic: "<slug>" })): ${related.map(s => { return `\`${s}\``; }).join(", ")}`
            : "";
          const also = alsoLine ? `\n\n${alsoLine}` : "";
          return { content: [{ type: "text", text: `_Resolved as: internal MCP topic "${key}" (matched "${topic}")._\n\n${HELP_TOPICS[key]}${also}${footer}` }] };
        }

        const { fetchArticleMarkdown, extractImages, collectArticleImages, selectImageIndexes, clampMaxImages } = await import("../help/articles.js");
        try {
          const article = await fetchArticleMarkdown(topic);
          const images = extractImages(article.markdown);
          const relatedTopic = relatedTopicForArticle(article.slug);

          // Image attachment is opt-in: only when the caller explicitly asks via
          // includeImages:true (default selection) or imageIndexes (exact
          // entries). A plain fetch returns markdown + the numbered URL list, so
          // the agent/user can decide whether the screenshots are worth the
          // tokens, then re-call to pull them. Fetch first so the text list can
          // mark which entries were attached; best-effort — failures just leave
          // the text list, which always carries every image's URL.
          const imageOpts = { indexes: parsed.imageIndexes, max: parsed.maxImages };
          const hasExplicitIndexes = (parsed.imageIndexes?.length ?? 0) > 0;
          const wantImages = parsed.includeImages === true || hasExplicitIndexes;
          const selectedCount = wantImages && images.length ? selectImageIndexes(images, imageOpts).length : 0;
          const inlined = wantImages && images.length ? await collectArticleImages(images, imageOpts) : [];
          const attached = new Set(inlined.map(img => img.index));

          // Surface a clear, prominent hint whenever the article has screenshots
          // so the caller knows they exist and how to pull them in (images are
          // opt-in). Adapts to whether any are already attached.
          const cap = clampMaxImages(parsed.maxImages);
          const contentCount = images.filter(img => !img.decorative).length;
          let imageHint = "";
          if (inlined.length > 0) {
            const more = images.length - inlined.length;
            imageHint = more > 0
              ? `_${inlined.length} screenshot${inlined.length === 1 ? "" : "s"} attached below as viewable image${inlined.length === 1 ? "" : "s"}. ${more} more are listed under the article — request any by [index] with imageIndexes:[..]._`
              : `_${inlined.length} screenshot${inlined.length === 1 ? "" : "s"} attached below as viewable image${inlined.length === 1 ? "" : "s"}._`;
          } else if (contentCount > 0) {
            imageHint = `_This article has ${contentCount} screenshot${contentCount === 1 ? "" : "s"} you can view — not attached by default. Re-call nestr_help with includeImages:true to attach the first ${cap}, or imageIndexes:[..] for specific ones (see the numbered list below)._`;
          }

          const parts: string[] = [
            `_Resolved as: help article "${article.slug}" (fetched from ${article.url})._`,
            ``,
            `# ${article.title || article.slug}`,
          ];
          if (article.description) parts.push(``, `> ${article.description}`);
          if (imageHint) parts.push(``, imageHint);
          parts.push(``, article.markdown);
          if (images.length) {
            parts.push(
              ``,
              `---`,
              `Images in this article (${images.length}) — [index] is stable; [decorative] = header/thumbnail (not auto-attached). Attach with includeImages:true (first ${cap} content images) or imageIndexes:[..]:`,
              ...images.map((img, i) => {
                const tag = img.decorative ? " [decorative]" : "";
                const captionText = img.caption ? `"${img.caption}"` : "(no caption)";
                const mark = attached.has(i) ? " — attached inline below" : "";
                return `- [${i}]${tag} ${captionText} — ${img.url}${mark}`;
              }),
            );
            if (wantImages && inlined.length === 0) {
              const why = selectedCount === 0
                ? (parsed.imageIndexes?.length ? "the requested imageIndexes were out of range" : "this article has no non-decorative content screenshots")
                : "the selected images could not be fetched";
              parts.push(``, `_(No images attached — ${why}.)_`);
            }
          }
          if (relatedTopic) {
            parts.push(``, `---`, `Related internal MCP topic (agent-flavoured tool-call guidance): \`${relatedTopic}\` — fetch with nestr_help({ topic: "${relatedTopic}" }).`);
          }
          parts.push(``, `---`, `Source: ${article.url}`);

          const content: ToolResult["content"] = [{ type: "text", text: parts.join("\n") }];
          for (const img of inlined) {
            content.push({ type: "image", data: img.data, mimeType: img.mimeType });
          }
          return { content };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { content: [{ type: "text", text: `_Resolved as: not found._\n\nUnknown topic: "${topic}". Tried internal topics (call nestr_help({ topic: "topics" }) for the full list) and the help-article fetch (failed: ${message}). To search the help site instead, call nestr_help({ search: "<query>" }).` }] };
        }
      }

      case "nestr_diagnose": {
        schemas.diagnose.parse(args);
        const snapshot = context?.getDiagnose?.();
        const correlationId = getCorrelationId();
        const result = {
          serverVersion: VERSION,
          correlationId,
          // No request context (e.g. stdio mode): we still report the basic facts.
          flow: snapshot?.flow ?? "unknown",
          tokenPresented: snapshot?.tokenPresented ?? false,
          tokenFingerprint: snapshot?.tokenFingerprint ?? "none",
          tokenAge: snapshot?.tokenAge ?? null,
          lastUpstream401At: snapshot?.lastUpstream401At
            ? new Date(snapshot.lastUpstream401At).toISOString()
            : null,
          lastRefreshAttempt: snapshot?.lastRefreshAttempt
            ? {
                at: new Date(snapshot.lastRefreshAttempt.at).toISOString(),
                success: snapshot.lastRefreshAttempt.success,
                error: snapshot.lastRefreshAttempt.error,
              }
            : null,
          sessionCorrelationId: snapshot?.sessionCorrelationId,
          authMode: snapshot?.isApiKey ? "api-key" : snapshot?.tokenPresented ? "oauth" : "none",
          mcpClient: snapshot?.mcpClient,
          mcpClientVersion: snapshot?.mcpClientVersion,
          userId: snapshot?.userId,
          hint: buildDiagnoseHint(snapshot),
        };
        return formatResult(result);
      }

      case "nestr_list_workspaces": {
        const parsed = schemas.listWorkspaces.parse(args);
        const workspaces = await client.listWorkspaces({
          search: parsed.search,
          sort: parsed.sort,
          limit: parsed.limit,
          page: parsed.page,
          cleanText: true,
        });
        return formatResult(compactResponse(workspaces));
      }

      case "nestr_get_workspace": {
        const parsed = schemas.getWorkspace.parse(args);
        const workspace = await client.getWorkspace(parsed.workspaceId, true);
        return formatResult(workspace);
      }

      case "nestr_create_workspace": {
        const parsed = schemas.createWorkspace.parse(args);
        const workspace = await client.createWorkspace({
          title: parsed.title,
          purpose: parsed.purpose,
          configuration: {
            collaborators: parsed.type === 'personal' ? 'personal' : 'collaborate',
            governance: parsed.governance,
            plan: parsed.plan,
            apps: parsed.apps,
            layout: parsed.layout,


          },
        });
        return formatResult(workspace);
      }

      case "nestr_search": {
        const parsed = schemas.search.parse(args);
        const directives = extractSearchDirectives(parsed.query);
        const results = await client.searchWorkspace(
          parsed.workspaceId,
          withStrict(parsed.query, parsed.strict),
          {
            sort: parsed.sort ?? directives.sort,
            limit: parsed.limit ?? directives.limit,
            page: parsed.page,
            cleanText: parsed.cleanText ?? true,
            linkedUsers: parsed.linkedUsers,
          }
        );
        return formatResult(completableResponse(compactResponse(results), "search", parsed._listTitle || `Search: ${parsed.query}`));
      }

      case "nestr_get_nest": {
        const parsed = schemas.getNest.parse(args);
        const nest = await client.getNest(parsed.nestId, {
          cleanText: parsed.cleanText ?? true,
          fieldsMetaData: parsed.fieldsMetaData,
          hints: resolveHintLevel(parsed.hints, "full"),
          hintTypes: parsed.hintTypes,
          minSeverity: parsed.minSeverity,
          provenance: parsed.provenance,
          rights: parsed.rights,
          forUser: parsed.forUser,
          whoCan: parsed.whoCan,
        });
        return formatResult(enrichHints(nest));
      }

      case "nestr_explain_nest": {
        const parsed = schemas.explainNest.parse(args);
        const nest = await client.getNest(parsed.nestId, {
          cleanText: true,
          fieldsMetaData: true,
          // The one hint that answers "why does this role's agent not have Gmail on its
          // scheduled runs": it is not a rights question, so the rights trace cannot say it.
          hints: "full",
          hintTypes: ["connector_awaiting_instruction_approval"],
          provenance: true,
          rights: true,
          forUser: parsed.forUser,
          whoCan: parsed.whoCan,
        });
        return formatResult(enrichHints(nest));
      }

      case "nestr_get_nest_children": {
        const parsed = schemas.getNestChildren.parse(args);
        const children = await client.getNestChildren(parsed.nestId, {
          search: parsed.search,
          sort: parsed.sort,
          limit: parsed.limit,
          page: parsed.page,
          cleanText: parsed.cleanText ?? true,
          hints: resolveHintLevel(parsed.hints, "summary"),
          hintTypes: parsed.hintTypes,
          minSeverity: parsed.minSeverity,
          linkedUsers: parsed.linkedUsers,
        });
        return formatResult(completableResponse(compactResponse(enrichHints(children)), "children", parsed._listTitle || "Sub-items"));
      }

      case "nestr_hints_rollup": {
        const parsed = schemas.hintsRollup.parse(args);
        const rollup = await client.getHintsRollup(parsed.nestId, {
          hintTypes: parsed.hintTypes,
          minSeverity: parsed.minSeverity,
          sampleSize: parsed.sampleSize,
        });
        return formatResult(rollup);
      }

      case "nestr_api_spec": {
        const parsed = schemas.apiSpec.parse(args);
        const spec = await client.getApiSpec();
        return formatResult(summariseApiSpec(spec, parsed));
      }

      case "nestr_create_nest": {
        const parsed = schemas.createNest.parse(args);
        validatePrimeLabels(parsed.labels);
        parsed.labels = ensureMeetingModifier(parsed.labels);

        // Templates go through the same create route, told apart by the body: apply (template),
        // capture (type 'template' + source), author or copy (type 'template').
        if (parsed.template || parsed.source || parsed.type) {
          const nest = await client.createNest({
            parentId: parsed.parentId,
            ...(parsed.title !== undefined ? { title: parsed.title } : {}),
            ...(parsed.template !== undefined ? { template: parsed.template } : {}),
            ...(parsed.type !== undefined ? { type: parsed.type } : {}),
            ...(parsed.source !== undefined ? { source: parsed.source } : {}),
            ...(parsed.dryRun !== undefined ? { dryRun: parsed.dryRun } : {}),
            ...(parsed.followTemplate !== undefined ? { followTemplate: parsed.followTemplate } : {}),
            ...(parsed.governanceOnly !== undefined ? { governanceOnly: parsed.governanceOnly } : {}),
            ...(parsed.includeUsers !== undefined ? { includeUsers: parsed.includeUsers } : {}),
            ...(parsed.includeComments !== undefined ? { includeComments: parsed.includeComments } : {}),
            ...(parsed.purpose !== undefined ? { purpose: parsed.purpose } : {}),
            ...(parsed.description !== undefined ? { description: parsed.description } : {}),
            ...(parsed.labels !== undefined ? { labels: parsed.labels } : {}),
            ...(parsed.fields !== undefined ? { fields: parsed.fields } : {}),
            ...(parsed.users !== undefined ? { users: parsed.users } : {}),
            // The created root takes these like any new nest does.
            ...(parsed.due !== undefined ? { due: parsed.due } : {}),
            ...(parsed.start !== undefined ? { start: parsed.start } : {}),
            ...(parsed.allDay !== undefined ? { allDay: parsed.allDay } : {}),
            ...(parsed.completed !== undefined ? { completed: parsed.completed } : {}),
            ...(parsed.proxyAssign !== undefined ? { proxyAssign: parsed.proxyAssign } : {}),
          });
          let message = parsed.dryRun
            ? "Dry run: nothing was created"
            : parsed.template && parsed.type !== "template"
              ? "Created from the template"
              : "Template created";
          // The template supplies the governance; inline lists are not applied on top of it.
          const ignored = [
            parsed.accountabilities?.length ? "accountabilities" : null,
            parsed.domains?.length ? "domains" : null,
          ].filter(Boolean);
          if (ignored.length) {
            message += `. Ignored ${ignored.join(" and ")}: the template supplies them; add more afterwards.`;
          }
          return formatResult({ message, _id: writtenId(nest), nest });
        }
        // The schema already refuses this; the check narrows title to a string for TypeScript.
        if (!parsed.title) {
          throw new Error("title is required unless you create from a template or capture one.");
        }
        const hasGovernanceLabels = parsed.labels?.some(l =>
          ["role", "circle"].includes(l)
        );
        const hasInlineGovernance = parsed.accountabilities?.length || parsed.domains?.length;

        // Route to self-organization API when creating roles/circles with accountabilities/domains
        if (hasGovernanceLabels && hasInlineGovernance && parsed.workspaceId) {
          const isCircle = parsed.labels?.includes("circle");
          const nestData = {
            title: parsed.title,
            purpose: parsed.purpose,
            description: parsed.description,
            labels: parsed.labels,
            fields: parsed.fields,
            users: parsed.users,
            accountabilities: parsed.accountabilities,
            domains: parsed.domains,
          };

          let result: Nest | Nest[];
          if (isCircle) {
            result = await client.createCircles(
              parsed.workspaceId,
              [{ ...nestData, parentId: parsed.parentId }]
            );
          } else {
            result = await client.createRolesInCircle(
              parsed.workspaceId,
              parsed.parentId,
              [nestData]
            );
          }
          const nest = Array.isArray(result) ? result[0] : result;
          return formatResult({ message: "Nest created successfully", _id: writtenId(nest), nest });
        }

        const nest = await client.createNest({
          parentId: parsed.parentId,
          title: parsed.title,
          purpose: parsed.purpose,
          description: parsed.description,
          labels: parsed.labels,
          fields: parsed.fields,
          users: parsed.users,
          due: parsed.due,
          start: parsed.start,
          allDay: parsed.allDay,
          completed: parsed.completed,
          proxyAssign: parsed.proxyAssign,
        });
        return formatResult({ message: "Nest created successfully", _id: writtenId(nest), nest });
      }

      case "nestr_list_templates": {
        const parsed = schemas.listTemplates.parse(args);
        const labels = parsed.label === undefined
          ? []
          : (Array.isArray(parsed.label) ? parsed.label : parsed.label.split(","))
            .map((l) => l.trim()).filter(Boolean);
        const templates = await client.listTemplates(parsed.nestId, labels);
        return formatResult(templates);
      }

      case "nestr_update_nest": {
        const parsed = schemas.updateNest.parse(args);
        validatePrimeLabels(parsed.labels);
        parsed.labels = ensureMeetingModifier(parsed.labels);
        const hasInlineGovernance = parsed.accountabilities?.length || parsed.domains?.length;

        // Route to self-organization API when updating roles/circles with accountabilities/domains
        if (hasInlineGovernance && parsed.workspaceId) {
          // Determine if this is a circle or role by checking labels
          // If labels are being set and include 'circle', use circle endpoint
          // Otherwise default to role endpoint (more common case)
          const isCircle = parsed.labels?.includes("circle");
          const updates = {
            title: parsed.title,
            purpose: parsed.purpose,
            description: parsed.description,
            parentId: parsed.parentId,
            labels: parsed.labels,
            users: parsed.users,
            fields: parsed.fields,
            data: parsed.data as Record<string, unknown> | undefined,
            due: parsed.due,
            accountabilities: parsed.accountabilities,
            domains: parsed.domains,
          };

          const nest = isCircle
            ? await client.updateCircle(parsed.workspaceId, parsed.nestId, updates)
            : await client.updateRole(parsed.workspaceId, parsed.nestId, updates);
          return formatResult(updatedNestResult(nest));
        }

        const nest = await client.updateNest(parsed.nestId, {
          title: parsed.title,
          purpose: parsed.purpose,
          description: parsed.description,
          parentId: parsed.parentId,
          labels: parsed.labels,
          fields: parsed.fields,
          users: parsed.users,
          data: parsed.data as Record<string, unknown> | undefined,
          due: parsed.due,
          start: parsed.start,
          allDay: parsed.allDay,
          completed: parsed.completed,
          proxyAssign: parsed.proxyAssign,
        });
        return formatResult(updatedNestResult(nest));
      }

      case "nestr_delete_nest": {
        const parsed = schemas.deleteNest.parse(args);
        const response = await client.deleteNest(parsed.nestId);
        const restoreId = response?.data?.restoreId;
        // A recurring target answers with a recurring_series hint naming the series routes.
        const hints = Array.isArray(response?.hints) && response.hints.length > 0
          ? enrichHints({ hints: response.hints }).hints
          : undefined;
        return formatResult({
          message: `Nest ${parsed.nestId} deleted successfully`,
          ...(restoreId ? { restoreId } : {}),
          ...(hints ? { hints } : {}),
        });
      }

      case "nestr_add_comment": {
        const parsed = schemas.addComment.parse(args);
        const post = await client.createPost(parsed.nestId, parsed.body, {
          labels: parsed.labels,
        });
        const placement = commentPlacementNote(parsed.nestId, post);
        return formatResult({
          message: "Comment added successfully",
          _id: writtenId(post),
          ...(placement ? { placement } : {}),
          post,
        });
      }

      case "nestr_update_comment": {
        const parsed = schemas.updateComment.parse(args);
        const updated = await client.updateNest(parsed.commentId, {
          title: parsed.body,
          ...(parsed.labels !== undefined ? { labels: parsed.labels } : {}),
        });
        return formatResult({ message: "Comment updated successfully", _id: writtenId(updated), comment: updated });
      }

      case "nestr_delete_comment": {
        const parsed = schemas.deleteComment.parse(args);
        await client.deleteNest(parsed.commentId);
        return formatResult({ message: `Comment ${parsed.commentId} deleted successfully` });
      }

      case "nestr_list_circles": {
        const parsed = schemas.listCircles.parse(args);
        const circles = await client.listCircles(parsed.workspaceId, {
          sort: parsed.sort,
          limit: parsed.limit,
          page: parsed.page,
          cleanText: true,
        });
        return formatResult(compactResponse(circles, "role"));
      }

      case "nestr_get_circle_roles": {
        const parsed = schemas.getCircleRoles.parse(args);
        const roles = await client.getCircleRoles(
          parsed.workspaceId,
          parsed.circleId,
          { sort: parsed.sort, limit: parsed.limit, page: parsed.page, cleanText: true }
        );
        return formatResult(compactResponse(roles, "role"));
      }

      case "nestr_get_ai_usage": {
        const parsed = schemas.getAiUsage.parse(args);
        let { workspaceId } = parsed;
        if (!workspaceId) {
          const workspaces = unwrapList(await client.listWorkspaces({ limit: 2 }));
          if (workspaces.length !== 1) {
            return formatError({
              error: true,
              code: "VALIDATION",
              message: "Pass workspaceId: there is not exactly one workspace to choose.",
              retryable: false,
              hint: "nestr_list_workspaces gives the ids.",
              correlationId: getCorrelationId(),
            });
          }
          workspaceId = workspaces[0]._id;
        }
        try {
          return formatResult(await client.getAiUsage(workspaceId, {
            month: parsed.month,
            roleId: parsed.roleId,
            circleId: parsed.circleId,
            mine: !parsed.roleId && !parsed.circleId,
          }));
        } catch (error) {
          // The route names its refusals. Keep that name, and do not let a word
          // in a role title read as a plan or app error.
          if (error instanceof NestrApiError && error.status === 403 && error.apiCode) {
            return formatError({
              ...error.toToolError(),
              code: "AUTH_SCOPE_INSUFFICIENT",
              message: `${error.apiCode}: ${error.message}`,
              hint: undefined,
              retryable: false,
            });
          }
          throw error;
        }
      }

      case "nestr_get_capacity": {
        const { workspaceId, ...query } = schemas.getCapacity.parse(args);
        return await capacityResult(() => client.getCapacity(workspaceId, query));
      }

      case "nestr_get_my_capacity": {
        const query = schemas.getMyCapacity.parse(args);
        return await capacityResult(() => client.getMyCapacity(query));
      }

      case "nestr_set_capacity_state": {
        const parsed = schemas.setCapacityState.parse(args);
        return await capacityResult(() => client.setCapacityState(parsed.value, parsed.workspaceId));
      }

      case "nestr_get_availability": {
        const parsed = schemas.getAvailability.parse(args);
        return await capacityResult(() => client.getAvailability(parsed.workspaceId, parsed.userId));
      }

      case "nestr_set_availability": {
        const { workspaceId, userId, availability, timeAway, version } = schemas.setAvailability.parse(args);
        if (!availability && !timeAway) {
          return formatError({
            error: true,
            code: "VALIDATION",
            message: "Send availability, timeAway or both.",
            retryable: false,
            hint: "nestr_get_availability gives the current lists.",
            correlationId: getCorrelationId(),
          });
        }
        return await capacityResult(async () => {
          // The route replaces both lists, so the one not given is sent back as it is now.
          const lists = { availability, timeAway, version };
          if (!availability || !timeAway) {
            const { data } = await client.getAvailability(workspaceId, userId);
            lists.availability ??= data?.availability;
            lists.timeAway ??= data?.timeAway;
            lists.version ??= data?.version;
          }
          if (!lists.availability || !lists.timeAway) {
            throw new Error("Could not read the current availability, so nothing was saved.");
          }
          return client.setAvailability(workspaceId, userId, {
            availability: lists.availability,
            timeAway: lists.timeAway,
            version: lists.version,
          });
        });
      }

      case "nestr_list_allocations": {
        const parsed = schemas.listAllocations.parse(args);
        return await capacityResult(() => client.listAllocations(parsed.nestId));
      }

      case "nestr_save_allocation": {
        const { nestId, allocationId, ...fields } = schemas.saveAllocation.parse(args);
        return await capacityResult(() => (allocationId
          ? client.updateAllocation(nestId, allocationId, fields)
          : client.createAllocation(nestId, fields)));
      }

      case "nestr_remove_allocation": {
        const parsed = schemas.removeAllocation.parse(args);
        return await capacityResult(() => client.removeAllocation(parsed.nestId, parsed.allocationId));
      }

      case "nestr_get_nest_members": {
        const parsed = schemas.getNestMembers.parse(args);
        const members = await client.getNestMembers(parsed.nestId, {
          includeSubCircles: parsed.includeSubCircles,
          includeSuspended: parsed.includeSuspended,
          limit: parsed.limit,
          after: parsed.after,
        });
        // next_cursor is the value to pass back as `after`, as nestr_get_nest_activity
        // hands one back for `before`: the model never has to take a URL apart.
        return formatResult({
          ...(compactResponse(members, "user") as object),
          next_cursor: nextCursorOf(members.links?.next, "after"),
        });
      }

      case "nestr_list_roles": {
        const parsed = schemas.listRoles.parse(args);
        const roles = await client.listRoles(parsed.workspaceId, {
          sort: parsed.sort,
          limit: parsed.limit,
          page: parsed.page,
          cleanText: true,
          linkedUsers: parsed.linkedUsers,
        });
        return formatResult(compactResponse(roles, "role"));
      }

      case "nestr_list_user_roles": {
        const parsed = schemas.listUserRoles.parse(args);
        if (parsed.userId && !parsed.workspaceId) {
          throw new Error(
            "workspaceId is required when looking up another user's roles. Omit userId to list your own across every workspace."
          );
        }
        const roles = await client.listUserRoles({
          workspaceId: parsed.workspaceId,
          userId: parsed.userId,
          cleanText: true,
        });
        return formatResult(compactResponse(roles, "role"));
      }

      case "nestr_get_insights": {
        const parsed = schemas.getInsights.parse(args);
        const insights = await client.getInsights(parsed.workspaceId, {
          includeSubCircles: parsed.includeSubCircles,
          userId: parsed.userId,
          nestId: parsed.nestId,
          from: parsed.from,
          to: parsed.to,
          endDate: parsed.endDate,
        });
        return formatResult(insights);
      }

      case "nestr_get_insight": {
        const parsed = schemas.getInsight.parse(args);
        const insight = await client.getInsight(parsed.workspaceId, parsed.metricId, {
          from: parsed.from,
          to: parsed.to,
        });
        return formatResult(insight);
      }

      case "nestr_compare_insight_circles": {
        const parsed = schemas.compareInsightCircles.parse(args);
        const comparison = await client.compareInsightCircles(parsed.workspaceId, parsed.metricId, {
          parentNestId: parsed.parentNestId,
          from: parsed.from,
          to: parsed.to,
          includeSubCircles: parsed.includeSubCircles,
        });
        return formatResult(comparison);
      }

      case "nestr_list_users": {
        const parsed = schemas.listUsers.parse(args);
        const users = await client.listUsers(parsed.workspaceId, {
          search: parsed.search,
          agents: parsed.agents,
          limit: parsed.limit,
          page: parsed.page,
          label: parsed.label,
        });
        return formatResult(compactResponse(users, "user"));
      }

      case "nestr_list_labels": {
        const parsed = schemas.listLabels.parse(args);
        const labels = await client.listLabels(parsed.workspaceId, {
          search: parsed.search,
          limit: parsed.limit,
          page: parsed.page,
        });
        return formatResult(compactResponse(labels, "label"));
      }

      case "nestr_get_projects": {
        const parsed = schemas.getProjects.parse(args);
        const projects = await client.getWorkspaceProjects(parsed.workspaceId, {
          sort: parsed.sort,
          limit: parsed.limit,
          page: parsed.page,
          cleanText: parsed.cleanText ?? true,
          linkedUsers: parsed.linkedUsers,
        });
        return formatResult(completableResponse(compactResponse(projects), "projects", parsed._listTitle || "Projects"));
      }

      case "nestr_get_comments": {
        const parsed = schemas.getComments.parse(args);
        const comments = await client.getNestPosts(parsed.nestId, {
          depth: parsed.depth,
          unread: parsed.unread,
          limit: parsed.limit,
          page: parsed.page,
          sort: parsed.sort,
        });
        // enrichHints turns the unread_posts hint's endpoint into a nestr_mark_post_read
        // call. Without it the hint still arrives, but as a raw URL the model has to
        // recognise and hand-assemble.
        return formatResult({ ...enrichHints(comments), ...commentsPageSignal(comments, parsed) });
      }

      case "nestr_get_circle": {
        const parsed = schemas.getCircle.parse(args);
        const circle = await client.getCircle(
          parsed.workspaceId,
          parsed.circleId,
          true
        );
        return formatResult(circle);
      }

      case "nestr_get_user": {
        const parsed = schemas.getUser.parse(args);
        const user = await client.getUser(parsed.workspaceId, parsed.userId);
        return formatResult(user);
      }

      case "nestr_add_workspace_user": {
        const parsed = schemas.addWorkspaceUser.parse(args);
        const user = await client.addWorkspaceUser(parsed.workspaceId, {
          username: parsed.username,
          fullName: parsed.fullName,
          language: parsed.language,
        });
        return formatResult({ message: "User added to workspace successfully", user });
      }

      case "nestr_get_label": {
        const parsed = schemas.getLabel.parse(args);
        const label = await client.getLabel(parsed.workspaceId, parsed.labelId);
        return formatResult(label);
      }

      case "nestr_get_insight_history": {
        const parsed = schemas.getInsightHistory.parse(args);
        const history = await client.getInsightHistory(
          parsed.workspaceId,
          parsed.metricId,
          {
            from: parsed.from,
            to: parsed.to,
            limit: parsed.limit,
            nestId: parsed.nestId,
            userId: parsed.userId,
          }
        );
        return formatResult(history);
      }

      case "nestr_list_series": {
        const parsed = schemas.listSeries.parse(args);
        return formatResult(await client.listSeries(parsed.nestId));
      }

      case "nestr_get_series_points": {
        const parsed = schemas.getSeriesPoints.parse(args);
        return formatResult(await client.getSeriesPoints(parsed.nestId, parsed.series, {
          seriesId: parsed.seriesId,
          from: parsed.from,
          to: parsed.to,
          limit: parsed.limit,
          order: parsed.order,
        }));
      }

      case "nestr_add_series_points": {
        const parsed = schemas.addSeriesPoints.parse(args);
        return formatResult(await client.addSeriesPoints(parsed.nestId, parsed.series, parsed.points, parsed.seriesId));
      }

      case "nestr_update_series_point": {
        const parsed = schemas.updateSeriesPoint.parse(args);
        const change: { date?: string | number; value?: number } = {};
        if (parsed.date !== undefined) change.date = parsed.date;
        if (parsed.value !== undefined) change.value = parsed.value;
        if (Object.keys(change).length === 0) {
          return formatError({
            error: true,
            code: "VALIDATION",
            message: "Send a date or a value to change.",
            retryable: false,
          });
        }
        return formatResult(await client.updateSeriesPoint(
          parsed.nestId, parsed.series, parsed.pointId, change, parsed.seriesId
        ));
      }

      case "nestr_delete_series_point": {
        const parsed = schemas.deleteSeriesPoint.parse(args);
        return formatResult(await client.deleteSeriesPoint(parsed.nestId, parsed.series, parsed.pointId, parsed.seriesId));
      }

      case "nestr_get_workspace_apps": {
        const parsed = schemas.getWorkspaceApps.parse(args);
        const apps = await client.getWorkspaceApps(parsed.workspaceId);
        return formatResult(apps);
      }

      // Inbox tools (require OAuth token)
      case "nestr_list_inbox": {
        const parsed = schemas.listInbox.parse(args);
        const items = await client.listInbox({
          completedAfter: parsed.completedAfter,
        });
        return formatResult(completableResponse(compactResponse(items), "inbox", "Inbox"));
      }

      case "nestr_create_inbox_item": {
        const parsed = schemas.createInboxItem.parse(args);
        const item = await client.createInboxItem({
          title: parsed.title,
          description: parsed.description,
        });
        return formatResult({ message: "Inbox item created successfully", _id: writtenId(item), item });
      }

      case "nestr_get_inbox_item": {
        const parsed = schemas.getInboxItem.parse(args);
        const item = await client.getInboxItem(parsed.nestId, true);
        return formatResult(item);
      }

      case "nestr_update_inbox_item": {
        const parsed = schemas.updateInboxItem.parse(args);
        const item = await client.updateInboxItem(parsed.nestId, {
          title: parsed.title,
          description: parsed.description,
          completed: parsed.completed,
          data: parsed.data as Record<string, unknown> | undefined,
        });
        return formatResult({ message: "Inbox item updated successfully", _id: writtenId(item), item });
      }

      case "nestr_reorder_inbox": {
        const parsed = schemas.reorderInbox.parse(args);
        const result = await client.reorderInbox(parsed.nestIds);
        return formatResult({ message: "Inbox items reordered successfully", items: result });
      }

      case "nestr_reorder_inbox_item": {
        const parsed = schemas.reorderInboxItem.parse(args);
        const result = await client.reorderInboxItem(
          parsed.nestId,
          parsed.position,
          parsed.relatedNestId
        );
        return formatResult({ message: "Inbox item reordered successfully", nest: result });
      }

      case "nestr_create_label": {
        const parsed = schemas.createLabel.parse(args);
        // The route stores the body as the label, so colour and icon go where the
        // label keeps them: under properties.
        const properties = Object.fromEntries(
          Object.entries({ color: parsed.color, icon: parsed.icon }).filter(([, value]) => value !== undefined)
        );
        const label = await client.createWorkspaceLabel(parsed.workspaceId, {
          ...(parsed.labelId !== undefined ? { _id: parsed.labelId } : {}),
          title: parsed.title,
          ...(parsed.group !== undefined ? { group: parsed.group } : {}),
          ...(Object.keys(properties).length ? { properties } : {}),
          ...(parsed.fields !== undefined ? { fields: parsed.fields } : {}),
          ...(parsed.applicableTo !== undefined ? { applicableTo: parsed.applicableTo } : {}),
          ...(parsed.userFields !== undefined ? { userFields: parsed.userFields } : {}),
        });
        return formatResult({ message: "Workspace label created successfully", _id: writtenId(label), label });
      }

      case "nestr_update_label": {
        const parsed = schemas.updateLabel.parse(args);
        const { workspaceId, labelId, ...rest } = parsed;
        const updates = Object.fromEntries(
          Object.entries(rest).filter(([, value]) => value !== undefined)
        );
        if (Object.keys(updates).length === 0) {
          return formatError({
            error: true,
            code: "VALIDATION",
            message: "Nothing to update: pass at least one of title, color, icon, group, properties, fields, applicableTo, userFields.",
            retryable: false,
          });
        }
        const label = await client.updateWorkspaceLabel(workspaceId, labelId, updates);
        return formatResult({ message: "Workspace label updated successfully", _id: writtenId(label), label });
      }

      case "nestr_add_user_label": {
        const parsed = schemas.addUserLabel.parse(args);
        const userLabel = await client.addUserLabel(parsed.workspaceId, parsed.userId, parsed.labelId, parsed.fields);
        return formatResult({ message: userLabel?.data?.changed === false ? "No change: the member already holds this label" : "User label added", userLabel });
      }

      case "nestr_update_user_label_fields": {
        const parsed = schemas.updateUserLabelFields.parse(args);
        const userLabel = await client.updateUserLabelFields(parsed.workspaceId, parsed.userId, parsed.labelId, parsed.fields);
        return formatResult({ message: userLabel?.data?.changed === false ? "No change: the values were already set" : "User label fields updated", userLabel });
      }

      case "nestr_remove_user_label": {
        const parsed = schemas.removeUserLabel.parse(args);
        const userLabel = await client.removeUserLabel(parsed.workspaceId, parsed.userId, parsed.labelId);
        return formatResult({ message: userLabel?.data?.changed === false ? "No change: the member does not hold this label" : "User label removed", userLabel });
      }

      case "nestr_get_label_activity": {
        const parsed = schemas.getLabelActivity.parse(args);
        const activity = await client.getLabelActivity(parsed.workspaceId, parsed.labelId, {
          userId: parsed.userId,
          limit: parsed.limit,
        });
        return formatResult(activity);
      }

      case "nestr_delete_label": {
        const parsed = schemas.deleteLabel.parse(args);
        const response = await client.deleteWorkspaceLabel(parsed.workspaceId, parsed.labelId);
        return formatResult({
          message: `Workspace label ${parsed.labelId} deleted. Items carrying it lose it as the API finishes the clean-up.`,
          _id: writtenId(response) ?? parsed.labelId,
        });
      }

      // Personal labels (require OAuth token)
      case "nestr_list_personal_labels": {
        schemas.listPersonalLabels.parse(args);
        const labels = await client.listPersonalLabels();
        return formatResult(compactResponse(labels, "label"));
      }

      case "nestr_create_personal_label": {
        const parsed = schemas.createPersonalLabel.parse(args);
        const label = await client.createPersonalLabel({
          title: parsed.title,
          description: parsed.description,
          color: parsed.color,
          icon: parsed.icon,
        });
        return formatResult({ message: "Personal label created successfully", _id: writtenId(label), label });
      }

      case "nestr_update_personal_label": {
        const { labelId, ...changes } = schemas.updatePersonalLabel.parse(args);
        if (!Object.keys(changes).length) {
          return formatError({
            error: true,
            code: "VALIDATION",
            message: "Pass at least one of title, color or snoozable.",
            retryable: false,
            correlationId: getCorrelationId(),
          });
        }
        const label = await client.updatePersonalLabel(labelId, changes);
        return formatResult({ message: "Personal label updated successfully", _id: writtenId(label), label });
      }

      // Direct messages
      case "nestr_list_dms": {
        const parsed = schemas.listDMs.parse(args);
        const result = await client.listDMs({
          withUser: parsed.withUser,
          unread: parsed.unread,
          includeCompleted: parsed.includeCompleted,
          limit: parsed.limit,
          page: parsed.page,
        });
        return formatResult({ threads: result });
      }

      case "nestr_start_dm_thread": {
        const parsed = schemas.startDMThread.parse(args);
        const result = await client.createDMThread(parsed.user, parsed.title);
        return formatResult({ message: "Thread started", thread: result });
      }

      case "nestr_list_queues": {
        schemas.listQueues.parse(args ?? {});
        const result = await client.listQueues();
        return formatResult({ queues: result });
      }

      case "nestr_list_queue_threads": {
        const parsed = schemas.listQueueThreads.parse(args);
        const result = await client.listQueueThreads(parsed.key, { unread: parsed.unread });
        return formatResult(enrichHints(result));
      }

      case "nestr_get_dm_thread": {
        const parsed = schemas.getDMThread.parse(args);
        const result = await client.getDMThread(parsed.threadId, { unread: parsed.unread });
        return formatResult(enrichHints(result));
      }

      case "nestr_update_dm_thread": {
        const parsed = schemas.updateDMThread.parse(args);
        // `completed` is meaningful as null, so presence is the test rather than truth.
        const setsCompleted = args !== null
          && typeof args === "object"
          && Object.prototype.hasOwnProperty.call(args, "completed");
        if (parsed.title === undefined && !setsCompleted && parsed.users === undefined) {
          throw new Error("Pass at least one of title, completed or users.");
        }
        const result = await client.updateDMThread(parsed.threadId, {
          ...(parsed.title !== undefined ? { title: parsed.title } : {}),
          ...(setsCompleted ? { completed: parsed.completed ?? null } : {}),
          ...(parsed.users !== undefined ? { users: parsed.users } : {}),
        });
        return formatResult({
          message: setsCompleted && parsed.completed
            ? "Conversation closed"
            : "Thread updated",
          thread: result,
        });
      }

      case "nestr_get_dm_posts": {
        const parsed = schemas.getDMPosts.parse(args);
        const result = await client.getDMPosts(parsed.threadId, {
          unread: parsed.unread,
          depth: parsed.depth,
        });
        return formatResult(enrichHints(result));
      }

      case "nestr_post_dm_message": {
        const parsed = schemas.createDMPost.parse(args);
        const result = await client.createDMPost(parsed.threadId, parsed.body);
        return formatResult({ message: "Message posted", post: result });
      }

      case "nestr_mark_post_read": {
        const parsed = schemas.markPostRead.parse(args);
        const result = await client.markPostRead(parsed.postId);
        return formatResult({ message: "Marked read", read: result });
      }

      case "nestr_send_email": {
        const parsed = schemas.sendEmail.parse(args);
        const result = await client.sendAgentEmail(parsed);
        const sent = Array.isArray(result.sent) ? result.sent.length : 0;
        const alreadySent = Array.isArray(result.alreadySent) ? result.alreadySent.length : 0;
        const skipped = Array.isArray(result.skipped) ? result.skipped : [];
        let message = `Sent to ${sent} ${sent === 1 ? "person" : "people"}.`;
        if (alreadySent) {
          message += ` ${alreadySent} already had this email from an earlier call, so it was not sent to them again; they did get it.`;
        }
        if (skipped.length) message += ` ${skipped.length} skipped; see skipped for who and why.`;
        if (result.attachmentOmitted) {
          message += " The original was too large to attach, so it went as a note: tell them where to find it.";
        }
        if (result.contentWithheld) {
          message += " This workspace keeps that content out of email, so they got a link to Nestr instead.";
        }
        return formatResult({ message, ...result });
      }

      case "nestr_escalate_to_support": {
        const parsed = schemas.escalateToSupport.parse(args);
        const result = await client.escalateDMThread(parsed.threadId, parsed.reason);
        const { alreadyQueued, statusMessagePosted } = result as {
          alreadyQueued?: boolean;
          statusMessagePosted?: boolean;
        };
        let message = "A human has been brought in. Tell them so, and keep helping in the meantime.";
        if (alreadyQueued) {
          message = "Already with a human; nothing more to do.";
        } else if (statusMessagePosted) {
          // Nestr posted its own confirmation into the thread, so saying it again is the
          // double message this flag exists to avoid.
          message = "A human has been brought in and the thread already says so. Do not repeat it; carry on helping.";
        }
        return formatResult({ message, escalation: result });
      }

      // Reorder tools
      case "nestr_reorder_nest": {
        const parsed = schemas.reorderNest.parse(args);
        const result = await client.reorderNest(
          parsed.nestId,
          parsed.position,
          parsed.relatedNestId
        );
        return formatResult({ message: "Nest reordered successfully", nest: result });
      }

      case "nestr_bulk_reorder": {
        const parsed = schemas.bulkReorder.parse(args);
        const result = await client.bulkReorder(parsed.workspaceId, parsed.nestIds);
        return formatResult({ message: "Nests reordered successfully", nests: result });
      }

      case "nestr_set_recurrence": {
        const parsed = schemas.setRecurrence.parse(args);
        const result = await client.setRecurrence(parsed.nestId, parsed.rrule);
        // The server returns the stored rule and nothing else. It does not
        // create occurrence nests, so there is no count to report: saying one
        // would tell the user work exists that does not.
        const message = "removed" in result
          ? "Recurrence removed. Future occurrences stop; anything already materialized is kept, detached from the series."
          : `Recurrence set to ${result.rrule}. Occurrences stay virtual until one is touched.`;
        return formatResult({ message, recurrence: result });
      }

      case "nestr_list_occurrences": {
        const parsed = schemas.listOccurrences.parse(args);
        const page = await client.listOccurrences(parsed.nestId, {
          direction: parsed.direction,
          cursor: parsed.cursor,
          limit: parsed.limit,
        });
        if (!page.seriesId) {
          return formatResult({
            message: "This nest has no recurrence rule, so it has no occurrences. Set one with nestr_set_recurrence.",
            ...page,
          });
        }
        // Named, because the count an agent reports back is the count of rows it
        // can see, not the size of the series: an open-ended rule has no end and
        // the route returns no total.
        const virtual = page.occurrences.filter((o) => o.virtual).length;
        const message = `${page.occurrences.length} occurrence(s) on this page, ${virtual} of them virtual (no nest exists yet).`
          + " Act on one by its `instant`: nestr_skip_occurrence to skip it, nestr_update_occurrence to edit it."
          + (page.hasMore ? " More beyond this page: pass nextCursor back as cursor." : "");
        return formatResult({ message, ...page });
      }

      case "nestr_skip_occurrence": {
        const parsed = schemas.skipOccurrence.parse(args);
        const result = await client.skipOccurrence(parsed.nestId, parsed.instant, parsed.scope);
        const at = new Date(parsed.instant).toISOString();
        if (result && "deleted" in result) {
          const restore = `Restoring nest ${result.restoreId} in the Nestr app brings back that nest only; the occurrences deleted with it are restored separately.`;
          // A cut at the first occurrence leaves no history, so the whole series is gone.
          const message = result.restoreId === result.seriesId
            ? `The cut at ${at} was the first occurrence, so the whole series was deleted. ${restore}`
            : `Occurrence at ${at} and every later one deleted. The history before it is kept, under a rule that now ends there. ${restore}`;
          return formatResult({ message, occurrence: result });
        }
        if (result?.restoreId) {
          const restore = `Restoring nest ${result.restoreId} in the Nestr app brings back that nest only; the occurrences deleted with it are restored separately.`;
          const outcome = result.seriesId
            ? `so it was deleted and the series continues from nest ${result.seriesId}.`
            : "so it was deleted, and nothing followed it, so the series has ended.";
          return formatResult({
            message: `Occurrence at ${at} skipped. The first occurrence is the series item itself, ${outcome} ${restore}`,
            occurrence: result,
          });
        }
        return formatResult({
          message: `Occurrence at ${at} skipped. The series continues: the rule is unchanged and every other occurrence, past and future, is untouched.`,
          occurrence: result,
        });
      }

      case "nestr_update_occurrence": {
        const { nestId, instant, ...updates } = schemas.updateOccurrence.parse(args);
        validatePrimeLabels(updates.labels);
        updates.labels = ensureMeetingModifier(updates.labels);
        const edited = Object.values(updates).some((value) => value !== undefined);
        try {
          const nest = await client.updateOccurrence(nestId, instant, {
            ...updates,
            data: updates.data as Record<string, unknown> | undefined,
          });
          const at = new Date(instant).toISOString();
          const message = `${edited ? "Occurrence updated" : "Occurrence materialized"} at ${at}. Only this occurrence changed.`
            + (nest?._id ? ` It is nest ${nest._id} now: use that id with every other nest tool.` : "");
          return formatResult({ message, nest });
        } catch (err) {
          // The route materializes before it applies the body, so a refused edit is not a no-op.
          // Except the two refusals that write nothing: the first occurrence and a skipped one.
          const writesNothing = err instanceof NestrApiError
            && /series item itself|has been skipped/i.test(err.message);
          if (err instanceof NestrApiError && err.status >= 400 && err.status < 500 && !writesNothing) {
            err.hint = `${err.hint ? `${err.hint} ` : ""}The occurrence may already be materialized even though the edit was refused: nestr_list_occurrences shows its nestId.`;
          }
          throw err;
        }
      }

      case "nestr_delete_series": {
        const parsed = schemas.deleteSeries.parse(args);
        const result = await client.deleteSeries(parsed.nestId);
        return formatResult({
          message: `Series deleted: the series nest and every occurrence, past ones included. Restoring nest ${result.restoreId} in the Nestr app brings back that nest only; the occurrences deleted with it are restored separately.`,
          series: result,
        });
      }

      // Label management
      case "nestr_add_label": {
        const parsed = schemas.addLabel.parse(args);
        // Only fetch existing labels when applying a prime label — for all
        // other labels there's no possible conflict, so skip the extra call.
        if (PRIME_LABELS.has(parsed.labelId)) {
          const existing = await client.getNest(parsed.nestId);
          const existingNest = Array.isArray(existing) ? existing[0] : existing;
          validatePrimeLabels([...(existingNest?.labels ?? []), parsed.labelId]);
        }
        const nest = await client.addLabel(parsed.nestId, parsed.labelId);
        return formatResult({ message: `Label '${parsed.labelId}' added successfully`, _id: writtenId(nest), nest: compactResponse(nest) });
      }

      case "nestr_remove_label": {
        const parsed = schemas.removeLabel.parse(args);
        const nest = await client.removeLabel(parsed.nestId, parsed.labelId);
        return formatResult({ message: `Label '${parsed.labelId}' removed successfully`, _id: writtenId(nest), nest: compactResponse(nest) });
      }

      case "nestr_add_to_daily_plan": {
        const parsed = schemas.addToDailyPlan.parse(args);
        const results = await Promise.all(
          parsed.nestIds.map(id => client.addLabel(id, "now"))
        );
        return formatResult({
          message: `${results.length} item(s) added to daily plan`,
          nests: compactResponse(results),
        });
      }

      case "nestr_remove_from_daily_plan": {
        const parsed = schemas.removeFromDailyPlan.parse(args);
        const results = await Promise.all(
          parsed.nestIds.map(id => client.removeLabel(id, "now"))
        );
        return formatResult({
          message: `${results.length} item(s) removed from daily plan`,
          nests: compactResponse(results),
        });
      }

      case "nestr_reorder_daily_plan": {
        const parsed = schemas.reorderDailyPlan.parse(args);
        const result = await client.reorderDailyPlan(parsed.nestIds);
        return formatResult({ message: "Daily plan reordered successfully", items: result });
      }

      case "nestr_reorder_daily_plan_item": {
        const parsed = schemas.reorderDailyPlanItem.parse(args);
        const result = await client.reorderDailyPlanItem(
          parsed.nestId,
          parsed.position,
          parsed.relatedNestId
        );
        return formatResult({ message: "Daily plan item reordered successfully", nest: result });
      }

      // Daily plan (requires OAuth token)
      case "nestr_get_daily_plan": {
        schemas.getDailyPlan.parse(args);
        const items = await client.getDailyPlan();
        return formatResult(completableResponse(compactResponse(items), "daily-plan", "Daily Plan"));
      }

      case "nestr_get_waiting_list": {
        schemas.getWaitingList.parse(args);
        const items = await client.getWaitingList();
        return formatResult(completableResponse(compactResponse(items), "waiting", "Waiting"));
      }

      case "nestr_get_due_list": {
        schemas.getDueList.parse(args);
        const rows = unwrapList(await client.getDueList());
        // compactResponse keeps nest fields only, so put back what makes a row a Due row.
        const compact = compactResponse(rows) as Record<string, unknown>[];
        const items = compact.map((item, index) => {
          const { reason, date, label, hasTime } = rows[index];
          return { ...item, reason, date, ...(label ? { label } : {}), ...(hasTime ? { hasTime } : {}) };
        });
        return formatResult({ title: "Due", count: items.length, items });
      }

      case "nestr_list_scheduled_changes": {
        const parsed = schemas.listScheduledChanges.parse(args);
        const changes = await client.listScheduledChanges(parsed);
        return formatResult({ count: changes.length, changes });
      }

      case "nestr_schedule_change": {
        const parsed = schemas.scheduleChange.parse(args);
        // Checked here, not with a zod refine: a refined schema has no shape for the advertised-parameter sweep.
        if (parsed.snooze && parsed.op !== "addLabel") {
          return formatError({
            error: true,
            code: "VALIDATION",
            message: "snooze only works with op 'addLabel': a snooze takes the label off now and puts it back later.",
            retryable: false,
            correlationId: getCorrelationId(),
          });
        }
        const change = await client.scheduleChange(parsed);
        const message = parsed.snooze
          ? `Snoozed: '${change.label}' is off the nest now and comes back on ${spokenMoment(parsed.at)}`
          : `Scheduled for ${spokenMoment(parsed.at)}`;
        return formatResult({ message, _id: change._id, change });
      }

      case "nestr_update_scheduled_change": {
        const parsed = schemas.updateScheduledChange.parse(args);
        return scheduledChangeResult(
          () => client.updateScheduledChange(parsed.changeId, parsed.at),
          () => `Moved to ${spokenMoment(parsed.at)}`,
        );
      }

      case "nestr_apply_scheduled_change": {
        const parsed = schemas.applyScheduledChange.parse(args);
        return scheduledChangeResult(
          () => client.applyScheduledChange(parsed.changeId),
          (change) => change.status === "applied"
            ? `Applied: '${change.label}' is ${change.op === "addLabel" ? "back on" : "off"} the nest`
            : `Not applied: the change is now ${change.status}${change.error ? ` (${change.error})` : ""}`,
        );
      }

      case "nestr_cancel_scheduled_change": {
        const parsed = schemas.cancelScheduledChange.parse(args);
        return scheduledChangeResult(
          () => client.cancelScheduledChange(parsed.changeId),
          () => "Cancelled. The nest stays as it is now",
        );
      }

      case "nestr_my_activity": {
        const parsed = schemas.myActivity.parse(args);
        const activity = await client.getMyActivity({
          limit: parsed.limit,
          withUser: parsed.withUser,
        });
        return formatResult({ count: activity.length, activity });
      }

      case "nestr_user_activity": {
        const parsed = schemas.userActivity.parse(args);
        const activity = await client.getUserActivity(parsed.userId, {
          limit: parsed.limit,
        });
        return formatResult({ count: activity.length, activity });
      }

      case "nestr_get_nest_activity": {
        const parsed = schemas.nestActivity.parse(args);
        const page = await client.getNestActivity(parsed.nestId, {
          depth: parsed.depth,
          userId: parsed.userId,
          limit: parsed.limit,
          before: parsed.before,
          linkedUsers: parsed.linkedUsers,
        });
        // The API hands the next page as a URL carrying `before`; the model needs
        // only the cursor, to pass straight back into this tool.
        return formatResult({
          ...page.meta,
          next_cursor: nextCursorOf(page.links?.next),
          ...(page.linked ? { linked: page.linked } : {}),
          activity: page.data,
        });
      }

      // Current user identity and workspace context
      case "nestr_get_me": {
        const parsed = schemas.getMe.parse(args);
        try {
          let user = await client.getCurrentUser({
            fullWorkspaces: parsed.fullWorkspaces,
          });
          // Guard against oversized responses (e.g. many workspaces with large adminUsers arrays).
          // If the serialized user exceeds 50KB, retry without fullWorkspaces to avoid
          // blowing past MCP client token limits.
          const MAX_USER_RESPONSE_BYTES = 50_000;
          let droppedFullWorkspaces = false;
          if (parsed.fullWorkspaces && JSON.stringify(user).length > MAX_USER_RESPONSE_BYTES) {
            user = await client.getCurrentUser({ fullWorkspaces: false });
            droppedFullWorkspaces = true;
          }
          const result: Record<string, unknown> = {
            authMode: "oauth",
            user,
            mode: user.bot ? "role-filler" : "assistant",
            hint: user.bot
              ? "You are a bot energizing roles. You have no authority as an agent — only through the roles you fill. Act autonomously within your roles' accountabilities. Process tensions proactively."
              : "You are assisting a human who energizes roles. Defer to them for decisions. Help them articulate tensions and navigate governance.",
          };
          if (droppedFullWorkspaces) {
            result.warning = "fullWorkspaces was dropped because the response exceeded the size limit. Use nestr_list_workspaces to browse workspaces individually.";
          }
          return formatResult(result);
        } catch (err) {
          // 401 means the token itself is invalid — propagate so callers don't
          // see a false "success" here while every other tool fails on the
          // same auth state. Match by status (any AUTH_* 401 code).
          if (err instanceof NestrApiError && err.status === 401) {
            throw err;
          }
          // 403 likely means the token is valid but has no user scope (workspace
          // API key calling /users/me). Confirm the token actually works on an
          // endpoint that accepts both OAuth and workspace keys before reporting
          // "workspace mode" — that way a forbidden coming from anywhere else
          // (e.g. an unauthorized token that happens to 403) doesn't get masked.
          if (err instanceof NestrApiError && err.code === "AUTH_SCOPE_INSUFFICIENT") {
            const workspaceModeResponse = formatResult({
              authMode: "api-key",
              user: null,
              mode: "workspace",
              hint: "Using a workspace API key. No user identity — user-scoped features (inbox, daily plan, personal labels, my tensions) are unavailable. You are managing the workspace directly.",
            });
            try {
              await client.listWorkspaces({ limit: 1 });
              return workspaceModeResponse;
            } catch (verifyErr) {
              // The verification's job is to rule out "this token is bad". An
              // explicit auth failure on listWorkspaces does that — propagate.
              if (verifyErr instanceof NestrApiError && verifyErr.status === 401) {
                throw verifyErr;
              }
              // Anything else (5xx, network, rate limit) is a transient hiccup
              // on a different endpoint, not evidence that the token is bad.
              // Don't punish a likely-valid workspace key for a momentary
              // server issue — return the workspace-mode response we'd have
              // returned if the verification had succeeded.
              return workspaceModeResponse;
            }
          }
          // Other errors (expired OAuth session, network, server) — propagate.
          throw err;
        }
      }

      // User tension tools (requires OAuth token)
      case "nestr_list_my_tensions": {
        const parsed = schemas.listMyTensions.parse(args);
        const tensions = await client.listMyTensions({ context: parsed.context });
        return formatResult(compactResponse(tensions));
      }

      case "nestr_list_tensions_awaiting_consent": {
        const parsed = schemas.listTensionsAwaitingConsent.parse(args);
        const tensions = await client.listTensionsAwaitingConsent({ context: parsed.context });
        return formatResult(compactResponse(tensions));
      }

      // Notification tools (requires OAuth token)
      case "nestr_list_notifications": {
        const parsed = schemas.listNotifications.parse(args);
        const notifications = await client.listNotifications({
          type: parsed.type,
          limit: parsed.limit,
          skip: parsed.skip,
          showRead: parsed.showRead,
          group: parsed.group,
        });
        return formatResult(notifications);
      }

      case "nestr_mark_notifications_read": {
        schemas.markNotificationsRead.parse(args);
        const result = await client.markNotificationsRead();
        return formatResult(result);
      }

      // Tension tools
      case "nestr_create_tension": {
        const parsed = schemas.createTension.parse(args);
        const fields: Record<string, unknown> = {};
        if (parsed.feeling) fields["tension.feeling"] = parsed.feeling;
        if (parsed.needs) fields["tension.needs"] = parsed.needs;
        const tension = await client.createTension(parsed.nestId, {
          title: parsed.title,
          description: parsed.description,
          ...(Object.keys(fields).length > 0 ? { fields } : {}),
        });
        return formatResult({ message: "Tension created successfully. It has no output yet, so it asks nobody for anything: add what it asks for with nestr_add_tension_part, then submit it with nestr_update_tension_status 'proposed'. Leave it as a draft only when it is an agenda item to be processed in a meeting.", _id: writtenId(tension), tension: enrichHints(tension) });
      }

      case "nestr_get_tension": {
        const parsed = schemas.getTension.parse(args);
        const tension = await client.getTension(
          parsed.nestId,
          parsed.tensionId,
          { cleanText: true }
        );
        return formatResult(enrichHints(tension));
      }

      case "nestr_list_tensions": {
        const parsed = schemas.listTensions.parse(args);
        const tensions = await client.listTensions(
          parsed.nestId,
          parsed.search,
          {
            sort: parsed.sort,
            limit: parsed.limit,
            page: parsed.page,
            cleanText: true,
          }
        );
        return formatResult(compactResponse(enrichHints(tensions)));
      }

      case "nestr_update_tension": {
        const parsed = schemas.updateTension.parse(args);
        const fields: Record<string, unknown> = {};
        if (parsed.feeling !== undefined) fields["tension.feeling"] = parsed.feeling;
        if (parsed.needs !== undefined) fields["tension.needs"] = parsed.needs;
        const tension = await client.updateTension(
          parsed.nestId,
          parsed.tensionId,
          {
            title: parsed.title,
            description: parsed.description,
            ...(Object.keys(fields).length > 0 ? { fields } : {}),
          }
        );
        return formatResult({ message: "Tension updated successfully", _id: writtenId(tension), tension });
      }

      case "nestr_delete_tension": {
        const parsed = schemas.deleteTension.parse(args);
        await client.deleteTension(parsed.nestId, parsed.tensionId);
        return formatResult({ message: `Tension ${parsed.tensionId} deleted successfully` });
      }

      case "nestr_get_tension_parts": {
        const parsed = schemas.getTensionParts.parse(args);
        const parts = await client.getTensionParts(
          parsed.nestId,
          parsed.tensionId,
          { cleanText: true }
        );
        return formatResult(parts);
      }

      case "nestr_add_tension_part": {
        const parsed = schemas.addTensionPart.parse(args);
        const { nestId, tensionId, removeNest, roleId, ...body } = parsed;

        if (roleId) {
          // Hold an election: assign/reconfirm the role's filler for a term without
          // changing its accountabilities/domains. Reuses `users` (the elected person)
          // and `due` (the term). The schema guarantees exactly one user here.
          const part = await client.createElection(nestId, tensionId, {
            roleId,
            users: body.users ?? [],
            ...(body.due !== undefined ? { due: body.due } : {}),
          });
          return formatResult({ message: "Election added to the tension successfully", _id: writtenId(part), part });
        } else if (body._id && removeNest === true) {
          // Propose deletion of an existing structural item.
          const part = await client.proposeTensionDeletion(nestId, tensionId, body._id);
          return formatResult({ message: "Deletion proposal added successfully", _id: writtenId(part), part });
        } else if (body._id) {
          // Propose change to existing item (a list left out of the body is copied over unchanged)
          const part = await client.proposeTensionChange(nestId, tensionId, body);
          return formatResult({ message: "Change proposal added successfully", _id: writtenId(part), part });
        } else {
          // Propose new item
          const part = await client.createTensionPart(nestId, tensionId, body);
          return formatResult({ message: "New item proposal added successfully", _id: writtenId(part), part });
        }
      }

      case "nestr_modify_tension_part": {
        const parsed = schemas.modifyTensionPart.parse(args);
        const { nestId, tensionId, partId, ...data } = parsed;
        const part = await client.modifyTensionPart(nestId, tensionId, partId, data);
        return formatResult({ message: "Tension part modified successfully", _id: writtenId(part), part });
      }

      case "nestr_remove_tension_part": {
        const parsed = schemas.removeTensionPart.parse(args);
        await client.removeTensionPart(parsed.nestId, parsed.tensionId, parsed.partId);
        return formatResult({ message: `Tension part ${parsed.partId} removed successfully` });
      }

      case "nestr_get_tension_part_children": {
        const parsed = schemas.getTensionPartChildren.parse(args);
        const children = await client.getTensionPartChildren(
          parsed.nestId,
          parsed.tensionId,
          parsed.partId
        );
        return formatResult(children);
      }

      case "nestr_create_tension_part_child": {
        const parsed = schemas.createTensionPartChild.parse(args);
        const child = await client.createTensionPartChild(
          parsed.nestId,
          parsed.tensionId,
          parsed.partId,
          { title: parsed.title, labels: parsed.labels }
        );
        return formatResult({ message: "Child created successfully", _id: writtenId(child), child });
      }

      case "nestr_update_tension_part_child": {
        const parsed = schemas.updateTensionPartChild.parse(args);
        const child = await client.updateTensionPartChild(
          parsed.nestId,
          parsed.tensionId,
          parsed.partId,
          parsed.childId,
          { title: parsed.title }
        );
        return formatResult({ message: "Child updated successfully", _id: writtenId(child), child });
      }

      case "nestr_delete_tension_part_child": {
        const parsed = schemas.deleteTensionPartChild.parse(args);
        await client.deleteTensionPartChild(
          parsed.nestId,
          parsed.tensionId,
          parsed.partId,
          parsed.childId
        );
        return formatResult({ message: `Child ${parsed.childId} taken off the part. If it exists on the live item it is now proposed for removal and shows on the part with removed: true; one the proposal added is dropped.` });
      }

      case "nestr_get_tension_changes": {
        const parsed = schemas.getTensionChanges.parse(args);
        const changes = await client.getTensionPartChanges(
          parsed.nestId,
          parsed.tensionId,
          parsed.partId
        );
        return formatResult(changes);
      }

      case "nestr_get_tension_status": {
        const parsed = schemas.getTensionStatus.parse(args);
        const status = await client.getTensionStatus(parsed.nestId, parsed.tensionId);
        return formatResult(status);
      }

      case "nestr_update_tension_status": {
        const parsed = schemas.updateTensionStatus.parse(args);
        const status = await client.updateTensionStatus(
          parsed.nestId,
          parsed.tensionId,
          parsed.status
        );
        // Proposing with nobody else to ask enacts on the spot: { status, data: { status: "enacted", message } }.
        const outcome = (status as { data?: { status?: string; message?: string } } | null)?.data;
        const message = outcome?.status === "enacted"
          ? `Tension enacted at once, not submitted for consent: ${outcome.message ?? "there was nobody else to ask"}`
          : `Tension status updated to '${parsed.status}'`;
        return formatResult({ message, status });
      }

      case "nestr_vote_on_tension": {
        const parsed = schemas.voteOnTension.parse(args);
        // The verbs match the CLI's `nestr tensions vote <nest> <tension>
        // accept|escalate`, so one vocabulary covers both surfaces. The REST
        // route spells the same two answers in the past tense, which is the only
        // difference and the whole of this mapping.
        const status = await client.recordConsentDecision(
          parsed.nestId,
          parsed.tensionId,
          parsed.decision === "accept" ? "accepted" : "escalated",
        );
        // A bare vote says nothing about how the proposal lands for the role, and
        // the reason is the part a run is most likely to leave unsaid.
        const message = parsed.decision === "accept"
          ? "Consent recorded. It cannot be taken back. If you have not already, leave a short "
            + "comment on the tension saying how the proposal lands for your role and why you accepted. "
            + "For a work request, keep it to why you are taking it on: the reply to the request itself "
            + "belongs on the item it creates."
          : "Escalated, so your objection is recorded and the consent round has ended. State the "
            + "reason in a comment on the tension if you have not already, or the circle cannot "
            + "integrate it.";
        return formatResult({ message, decision: parsed.decision, status });
      }

      // Graph link tools
      case "nestr_get_graph_links": {
        const parsed = schemas.getGraphLinks.parse(args);
        const result = await client.getGraphLinks(parsed.nestId, parsed.relation, {
          direction: parsed.direction,
          limit: parsed.limit,
          page: parsed.page,
        });
        return formatResult(compactResponse(result, "graph"));
      }

      case "nestr_add_graph_link": {
        const parsed = schemas.addGraphLink.parse(args);
        const result = await client.addGraphLink(parsed.nestId, parsed.relation, parsed.targetId);
        return formatResult(result);
      }

      case "nestr_remove_graph_link": {
        const parsed = schemas.removeGraphLink.parse(args);
        const result = await client.removeGraphLink(parsed.nestId, parsed.relation, parsed.targetId);
        return formatResult({ message: "Graph link removed" });
      }

      // Connector tools
      case "nestr_list_connectors": {
        const parsed = schemas.listConnectors.parse(args);
        const connectors = await client.listConnectors(parsed.workspaceId);
        return formatResult(connectors);
      }

      case "nestr_list_connector_templates": {
        const parsed = schemas.listConnectorTemplates.parse(args);
        const listed = await client.listConnectorTemplates(parsed.workspaceId);
        const templates = listed.templates;
        if (!Array.isArray(templates) || templates.length === 0) {
          return { content: [{ type: "text", text: "This deployment offers no connector templates." }] };
        }
        // Enriched so the hint arrives as the register call itself, pre-filled
        // with the template id, the same treatment every other hint gets.
        const enrichedTemplates = enrichHints({
          workspaceId: parsed.workspaceId,
          ...(listed.hints ? { hints: listed.hints } : {}),
        });
        return formatResult({
          message: "Pass the id of the one you want as templateId to nestr_register_connector. It carries the vendor's endpoint, transport and auth strategy, so nothing has to be guessed. Do not rebuild one of these by hand: a hand-built copy has no OAuth client and fails at first use.",
          templates,
          ...(enrichedTemplates.hints ? { hints: enrichedTemplates.hints } : {}),
        });
      }

      case "nestr_register_connector": {
        const parsed = schemas.registerConnector.parse(args);
        if (parsed.templateId) {
          const fromTemplate = await client.registerConnector(parsed.workspaceId, {
            templateId: parsed.templateId,
            ...(parsed.name ? { name: parsed.name } : {}),
          });
          return formatResult({
            message: "Connector registered from a template, so its endpoint and auth strategy are the vendor's own. Next, bind it to a ROLE with nestr_bind_connector (ownerType 'role'; the role's connector for it is found or created), then a human connects the account via the Connect button.",
            connector: fromTemplate.connector,
            // The route's hints say what to do next (a Connect link, a missing
            // OAuth client); dropping them cost the model its follow-up.
            ...(fromTemplate.hints ? { hints: fromTemplate.hints } : {}),
          });
        }
        if (!parsed.type || !parsed.name) {
          return formatError({
            error: true,
            code: "VALIDATION",
            message: "Without templateId, both type and name are required. Call nestr_list_connector_templates first: a known vendor almost always has one.",
            retryable: false,
          });
        }
        const registered = await client.registerConnector(parsed.workspaceId, {
          type: parsed.type,
          name: parsed.name,
          config: parsed.config,
          capabilities: parsed.capabilities,
          exposure: parsed.exposure,
          authStrategy: parsed.authStrategy,
        });
        // Enriched so a template hint arrives as a tool call the model can make,
        // the same treatment every other hint gets. workspaceId is on the entry,
        // which is what lets enrichHints work on something that is not a nest.
        const enriched = enrichHints({
          ...(registered.connector as unknown as Record<string, unknown>),
          ...(registered.hints ? { hints: registered.hints } : {}),
        });
        return formatResult({
          message: "Connector registered. It does nothing yet: nobody has access to it. Give a ROLE access with nestr_bind_connector { ownerType: 'role', ownerId: <role nest id> } and the role's connector for it is created, which is the usual onboarding path. Then get a link with nestr_get_connect_link and give it to a person to open, since the credential must never pass through you.",
          connector: enriched,
        });
      }

      case "nestr_create_agent": {
        const parsed = schemas.createAgent.parse(args);
        const agent = await client.createAgent(parsed.workspaceId, {
          name: parsed.name,
          description: parsed.description,
          roleAssignable: parsed.roleAssignable,
          agentConfig: parsed.agentConfig,
        });
        // Two different next steps, because the two kinds of agent are put to
        // work in different places and saying "assign it to the role" to
        // someone who just made an assistant is the mistake this tool exists to
        // stop.
        const nextStep = parsed.roleAssignable === false
          ? "Assistant created: it can never be assigned to a role, so it will always act with the authority of whoever it is helping. Put it on the TASK beside that person (nestr_update_nest users on the task, naming both), and leave the role's users to them alone. Its instructions belong in a skill nest under the role."
          : "Agent created, and assignable to roles. It assists while it holds none; assigning it to a role is what makes it act as that role instead. To have it fill work: create or find a role named for the WORK (not for the agent) with nestr_create_nest, then assign it with nestr_update_nest users. To have it help a person with work that follows THEM, leave it out of every role and put it on the task beside them. Its instructions belong in a skill nest under the role, not on the agent.";
        return formatResult({ message: nextStep, agent });
      }

      case "nestr_update_agent": {
        const parsed = schemas.updateAgent.parse(args);
        const { workspaceId, userId, ...rest } = parsed;
        // Only what the caller actually sent. A key holding undefined is not a
        // change, and the route refuses an empty body rather than answering 200
        // to a write that changed nothing, so the same refusal is made here
        // before a request goes out.
        const updates = Object.fromEntries(
          Object.entries(rest).filter(([, value]) => value !== undefined)
        ) as Parameters<NestrClient["updateAgent"]>[2];
        if (Object.keys(updates).length === 0) {
          return formatError({
            error: true,
            code: "VALIDATION",
            message: "Nothing to update: pass at least one of name, description, webSearch, status, roleAssignable, agentConfig.",
            retryable: false,
          });
        }
        const agent = await client.updateAgent(workspaceId, userId, updates);
        // A success means every field sent has landed: the route refuses what it
        // cannot write instead of dropping it, which is what used to make an
        // assistant re-read the agent after every write.
        let message = "Agent updated. Every field you sent has landed; the rest are unchanged.";
        if (updates.roleAssignable === false) {
          message = "Agent updated: it is now an assistant and can never be assigned to a role, so it always acts with the authority of whoever it is helping. Put it on the TASK beside that person (nestr_update_nest users on the task), never in a role's users.";
        } else if (updates.roleAssignable === true) {
          message = "Agent updated: it may be assigned to roles again. It assists while it holds none; assigning it to a role (nestr_update_nest users on the role) is what makes it act as that role instead.";
        }
        return formatResult({ message, agent });
      }

      case "nestr_bind_connector": {
        const parsed = schemas.bindConnector.parse(args);
        const connection = await client.bindConnector(parsed.workspaceId, {
          connectorId: parsed.connectorId,
          owner: { type: parsed.ownerType, id: parsed.ownerId },
        });
        // A role binding creates the role's connector nest when there isn't one, so
        // say where the access landed. The credential is always a separate,
        // out-of-band step: hand the human a link from nestr_get_connect_link.
        const message = parsed.ownerType === "role" || parsed.ownerType === "role-connector"
          ? "Access given to the role's connector. Nobody can use it until an account is connected: get a link with nestr_get_connect_link and give it to a person to open. The secret is captured out-of-band and never by the agent."
          : "Access given to the owner. Nobody can use it until an account is connected: get a link with nestr_get_connect_link and give it to a person to open. The secret is never seen by the agent.";
        return formatResult({ message: message + sharedAccountNote(connection.reach), connection });
      }

      case "nestr_update_connector": {
        const parsed = schemas.updateConnector.parse(args);
        const { workspaceId, connectorId, ...updates } = parsed;
        if (Object.keys(updates).length === 0) {
          return formatError({
            error: true,
            code: "VALIDATION",
            message: "Nothing to update: pass at least one field to change.",
            retryable: false,
          });
        }
        const connector = await client.updateConnector(workspaceId, connectorId, updates);
        return formatResult({ message: "Connector updated.", connector });
      }

      case "nestr_remove_connector": {
        const parsed = schemas.removeConnector.parse(args);
        await client.removeConnector(parsed.workspaceId, parsed.connectorId);
        return formatResult({
          message: "Connector removed from the catalog. Bindings that named it stop resolving.",
          connectorId: parsed.connectorId,
        });
      }

      case "nestr_list_connections": {
        const parsed = schemas.listConnections.parse(args);
        const connections = await client.listConnections(parsed.workspaceId, {
          includeDisabled: parsed.includeDisabled,
        });
        return formatResult(withInstructionApprovalNotes(connections));
      }

      case "nestr_remove_connection": {
        const parsed = schemas.removeConnection.parse(args);
        const result = await client.removeConnection(parsed.workspaceId, parsed.connectionId);
        return formatResult({
          message: `Access removed. ${result.revokedCount} credential(s) revoked.`,
          connectionId: parsed.connectionId,
        });
      }

      case "nestr_get_connect_link": {
        const parsed = schemas.getConnectLink.parse(args);
        const link = await client.getConnectLink(parsed.workspaceId, parsed.connectionId);
        return formatResult({
          message: "Give this link to a person to open. They complete the sign-in or paste the key there, so the secret never passes through you." + sharedAccountNote(link.reach),
          ...link,
        });
      }

      case "nestr_revoke_connection_credential": {
        const parsed = schemas.revokeConnectionCredential.parse(args);
        await client.revokeConnectionCredential(parsed.workspaceId, parsed.connectionId);
        return formatResult({
          message: "Credential revoked. The binding stays; connect again to restore access.",
          connectionId: parsed.connectionId,
        });
      }

      case "nestr_get_agent_connectors": {
        const parsed = schemas.getAgentConnectorReach.parse(args);
        const reach = await client.getAgentConnectorReach(parsed.workspaceId, parsed.agentUserId);
        return formatResult(reach);
      }

      case "nestr_run_agent": {
        const parsed = schemas.runAgent.parse(args);
        const result = await client.runAgent(parsed.workspaceId, parsed.agentUserId, {
          nestId: parsed.nestId,
          message: parsed.message,
        });
        // A run somebody else asked for is invisible to them until someone says
        // where it is happening, and this tool's caller is the only party in a
        // position to. Naming the handover, not just the url, because a link
        // that reaches the model and not the person is a link nobody sees.
        const watching = result.watchUrl
          ? ` Tell whoever asked for this that they can watch it at ${result.watchUrl}, where the agent reports back as it works.`
          : " It reports back on the item it was run on.";
        return formatResult({
          message: `The agent was dispatched.${watching}`,
          ...result,
        });
      }

      case "nestr_get_agent_mode": {
        const parsed = schemas.getAgentMode.parse(args);
        return formatResult(await client.getAgentMode(parsed.nestId, parsed.agentUserId));
      }

      case "nestr_set_agent_mode": {
        const parsed = schemas.setAgentMode.parse(args);
        // The cadence only travels with autonomous: the server ignores it on
        // reactive, and sending it there reads as a schedule that was never set.
        // The model ceiling travels with either mode, since assigned and due
        // work runs on a reactive nest too. A clear (null) carries nothing, and
        // the schema refuses a ceiling sent with one.
        const complexity = parsed.mode !== null && parsed.complexity
          ? { complexity: parsed.complexity }
          : {};
        // No mode key at all changes only the ceiling: repeating the mode and
        // cadence would restart the schedule from now.
        const body = parsed.mode === undefined
          ? complexity
          : parsed.mode === "autonomous"
          ? {
            mode: parsed.mode,
            recheck: parsed.recheck,
            ...(parsed.start ? { start: parsed.start } : {}),
            ...(parsed.tzid ? { tzid: parsed.tzid } : {}),
            ...complexity,
          }
          : { mode: parsed.mode, ...complexity };
        const { result, hints } = await client.setAgentMode(parsed.nestId, parsed.agentUserId, body);
        return formatResult({ ...result, ...(hints && hints.length ? { hints } : {}) });
      }

      case "nestr_workspace_docs": {
        const parsed = schemas.workspaceDocs.parse(args);
        const CONTEXT = "nestradamus_files";

        // A key scoped to one workspace should not have to name it, and a user
        // with exactly one has nothing to disambiguate. More than one and we ask
        // rather than guess: reading the wrong organisation's constitution is a
        // confident wrong answer, not a missing one.
        let workspaceId = parsed.workspaceId;
        if (!workspaceId) {
          // unwrapList, not the raw body: /workspaces answers the rows inside a
          // { status, meta, data } envelope, whose `length` is undefined, so both
          // branches below missed and every call without a workspaceId reached
          // `.map` on an object. A token that sees exactly one workspace never
          // got its own fast path.
          const workspaces = unwrapList(await client.listWorkspaces({ limit: 5, cleanText: true }));
          if (workspaces.length === 1) {
            workspaceId = workspaces[0]._id;
          } else if (workspaces.length === 0) {
            return { content: [{ type: "text", text: "No workspace is reachable with this token." }] };
          } else {
            const names = workspaces.map((w) => `- ${w._id} — ${w.title || "Untitled"}`).join("\n");
            return {
              content: [{
                type: "text",
                text: `_Resolved as: needs a workspace._\n\nThis token reaches several workspaces, so name one rather than have me pick:\n\n${names}`,
              }],
            };
          }
        }

        // Read one document.
        if (parsed.fileId) {
          const doc = await client.getNestFileText(workspaceId, parsed.fileId, parsed.offset);
          const more = doc.nextOffset === null
            ? "End of document."
            : `More to read: nestr_workspace_docs({ fileId: "${parsed.fileId}", offset: ${doc.nextOffset} }). Prefer a search if you are looking for something specific.`;
          return {
            content: [{
              type: "text",
              text: `_Resolved as: document read._\n\n**${doc.name}** (${doc.offset}–${doc.offset + doc.text.length} of ${doc.total} characters)\n\n${doc.text}\n\n---\n${more}`,
            }],
          };
        }

        const files = await client.getNestFiles(workspaceId, {
          context: CONTEXT,
          search: parsed.search,
        });

        // Search.
        if (parsed.search) {
          if (files.length === 0) {
            return {
              content: [{
                type: "text",
                text: `_Resolved as: document search._\n\nNothing in this workspace's reference documents matches "${parsed.search}". The search reads the documents' text, so an exact phrase can miss where a synonym would hit. An empty result is not evidence the organisation has no position on this: say you could not find it documented, never that it does not exist.`,
              }],
            };
          }
          const blocks = files.map((f) => {
            const hits = (f.matches || [])
              .map((m) => `> ${m.excerpt}\n\n_Read on from here: nestr_workspace_docs({ fileId: "${f.id}", offset: ${m.offset} })_`)
              .join("\n\n");
            return `### ${f.name}\n\n${hits}`;
          });
          return {
            content: [{
              type: "text",
              text: `_Resolved as: document search._\n\nPassages matching "${parsed.search}" in ${files.length} document${files.length === 1 ? "" : "s"}. These are the organisation's own words, so prefer them to your general knowledge.\n\n${blocks.join("\n\n")}`,
            }],
          };
        }

        // The index.
        if (files.length === 0) {
          return {
            content: [{
              type: "text",
              text: "_Resolved as: document index._\n\nThis workspace has uploaded no reference documents. That is an answer, not a failure: there is nothing here to consult, so do not keep looking.",
            }],
          };
        }
        const lines = files.map((f) => {
          const described = f.description
            ? f.description
            : "No description yet, so the filename is the only clue to what it holds.";
          return `- **${f.name}** (id: ${f.id}, ${formatBytes(f.size)})\n  ${described}`;
        });
        return {
          content: [{
            type: "text",
            text: `_Resolved as: document index._\n\n${files.length} reference document${files.length === 1 ? "" : "s"} in this workspace. Search them with nestr_workspace_docs({ search: "..." }) rather than reading one whole.\n\n${lines.join("\n")}`,
          }],
        };
      }

      case "nestr_get_nest_files": {
        const parsed = schemas.getNestFiles.parse(args);
        const { files, hints } = await client.listNestFiles(parsed.nestId);
        // A storage the caller has not signed in to: its files are listed, but reading
        // them needs that sign-in, so the link goes with the list.
        const signInNotes = hints
          .filter((h) => h.type === "file_storage_sign_in")
          .flatMap((h) => {
            const storages = Array.isArray(h.storages) ? h.storages as Array<{ storage?: string; signInUrl?: string }> : [];
            return storages.map((x) => `- Not signed in to ${storageLabel(x.storage)}: its files are listed, but reading or adding them needs the user to sign in once in Nestr${x.signInUrl ? ` at ${x.signInUrl}` : ""}.`);
          });
        const notes = signInNotes.length ? `\n\n${signInNotes.join("\n")}` : "";
        if (files.length === 0) {
          return { content: [{ type: "text", text: `No file attachments on ${parsed.nestId}.${notes}` }] };
        }
        // Where each file lives, once the list holds files from a storage too.
        const mixed = files.some((f) => f.storage && f.storage !== "nestr");
        const lines = files.map((f) => {
          let where = "";
          if (mixed) {
            const inStorage = f.storage && f.storage !== "nestr";
            where = inStorage
              ? ` — in ${storageLabel(f.storage)}${f.personal ? " (the user's own drive, only they see it)" : ""}${f.url ? `, opens at ${f.url}` : ""}`
              : " — in Nestr";
          }
          return `- ${f.id} — ${f.name} (${f.contentType}, ${formatBytes(f.size)})${where}`;
        });
        const proxy = mixed
          ? " A file in a storage is fetched from there with the user's own sign-in."
          : "";
        const text = `${files.length} file${files.length === 1 ? "" : "s"} attached to ${parsed.nestId}. Read one with nestr_read_file({ nestId: "${parsed.nestId}", fileId: "<id>" }).${proxy}\n\n${lines.join("\n")}${notes}`;
        return { content: [{ type: "text", text }] };
      }

      case "nestr_read_file": {
        const parsed = schemas.readFile.parse(args);
        const fetched = await client.getNestFile(parsed.nestId, parsed.fileId);
        const contentType = fetched.contentType || "application/octet-stream";
        const baseType = normalizeMimeType(contentType);
        // A file in the workspace's own storage says where; the API fetched its bytes from
        // there with the user's own sign-in. Without bytes only its link came back.
        const inStorage = !!fetched.storage && fetched.storage !== "nestr";
        const where = inStorage
          ? `\nIn ${storageLabel(fetched.storage)}${fetched.url ? `: ${fetched.url}` : ""}`
          : "";
        if (typeof fetched.dataBase64 !== "string") {
          return {
            content: [{
              type: "text",
              text: `File: ${fetched.name}\nContent type: ${contentType}\nSize: ${formatBytes(fetched.size)}${where}\n\nOnly the link to this file came back, not its contents. Open it at the address above.`,
            }],
          };
        }
        const file = { ...fetched, dataBase64: fetched.dataBase64 };

        // Images the model can actually take: return as a viewable image content
        // item (mirrors nestr_help). Gated on modelImageMimeType, not an `image/`
        // prefix — an unsupported type (SVG, BMP, AVIF, HEIC) is a 400 that fails
        // the agent's whole request, not just this block.
        // Guard the size too — an image over MAX_IMAGE_INLINE_BYTES exceeds the
        // per-image limit of the model API the agent forwards it to, so inlining
        // the base64 would just make that call fail. Degrade to a metadata note.
        const imageMime = modelImageMimeType(contentType);
        if (imageMime) {
          // Not `??`: size can legitimately be 0 when a legacy file's metadata was
          // lost (the API descriptor falls back to 0), and there we want the real
          // byte length so the cap still applies. `> 0` recomputes on a zero/missing
          // size; trusting a 0 would skip the guard on a large legacy image.
          const imageBytes = file.size > 0 ? file.size : Buffer.byteLength(file.dataBase64, "base64");
          if (imageBytes > MAX_IMAGE_INLINE_BYTES) {
            return {
              content: [
                {
                  type: "text",
                  text: `File: ${file.name}\nContent type: ${contentType}\nSize: ${formatBytes(imageBytes)}\n\nThis image is too large to inline (limit ${formatBytes(MAX_IMAGE_INLINE_BYTES)}). Download it directly to view the content.`,
                },
              ],
            };
          }
          return {
            content: [
              { type: "text", text: `File: ${file.name} (${contentType}, ${formatBytes(file.size)})${where}` },
              { type: "image", data: file.dataBase64, mimeType: imageMime },
            ],
          };
        }

        // JSON / text / CSV / SVG: decode to UTF-8 and return as a text block.
        // SVG is markup, so its source is the useful form anyway — and it is the
        // one image type an agent asked to work with brand assets reaches for.
        if (
          baseType.startsWith("text/") ||
          baseType === "application/json" ||
          baseType.endsWith("+json") ||
          baseType.endsWith("+xml") ||
          baseType === "application/xml"
        ) {
          const decoded = Buffer.from(file.dataBase64, "base64").toString("utf-8");
          const { text: body, truncated } = capText(decoded);
          const note = truncated
            ? `\n\n_(truncated — file is ${formatBytes(file.size)}; showing the first ${MAX_TEXT_FILE_CHARS} characters)_`
            : "";
          return {
            content: [
              { type: "text", text: `File: ${file.name} (${contentType}, ${formatBytes(file.size)})${where}\n\n${body}${note}` },
            ],
          };
        }

        // PDFs, unsupported image formats and everything else: metadata only.
        // The ToolResult content type supports text + image blocks, so a binary
        // the model cannot read as an image can't be inlined yet.
        const why = isImageMimeType(contentType)
          ? `Models only accept ${MODEL_IMAGE_MIME_TYPES.join(", ")} as images; convert it to one of those and attach that.`
          : `Only images (returned as viewable image content) and text/JSON/XML (returned as decoded text) can be inlined.`;
        return {
          content: [
            {
              type: "text",
              text: `File: ${file.name}\nContent type: ${contentType}\nSize: ${formatBytes(file.size)}${where}\n\nThis file type can't be inlined. ${why}`,
            },
          ],
        };
      }

      case "nestr_upload_file": {
        const parsed = schemas.uploadFile.parse(args);
        if (parsed.filePath !== undefined && !context?.allowLocalFiles) {
          return formatError({
            error: true,
            code: "VALIDATION",
            message: "filePath only works when the Nestr MCP server runs on your machine (npx @nestr/mcp). This server cannot read your disk.",
            retryable: false,
            hint: "Call nestr_get_upload_url and upload the file with the curl command it returns, or send content or dataBase64.",
            correlationId: getCorrelationId(),
          });
        }
        let localPath: string | undefined;
        if (parsed.filePath !== undefined) {
          const local = await resolveLocalFile(parsed.filePath, context?.localFileRoots ?? localUploadRoots());
          if ("refusal" in local) {
            return formatError({
              error: true,
              code: "VALIDATION",
              message: local.refusal,
              retryable: false,
              correlationId: getCorrelationId(),
            });
          }
          localPath = local.path;
        }
        // The REST API takes base64 bytes; encode here so the model never has to.
        const dataBase64 = localPath !== undefined
          ? (await readFile(localPath)).toString("base64")
          : parsed.dataBase64 ?? Buffer.from(parsed.content ?? "", "utf-8").toString("base64");
        const file = await client.createNestFile(parsed.nestId, {
          name: parsed.name,
          contentType: parsed.contentType,
          dataBase64,
          ...(parsed.inline ? { inline: true } : {}),
        });
        // An inline image is only seen once its reference is in the text, so say so.
        const embed = file.markdown ? ` Put ${file.markdown} in the description where it should show.` : "";
        return formatResult({
          message: `Uploaded ${file.name} (${formatBytes(file.size)}) to ${parsed.nestId}.${embed}`,
          file,
        });
      }

      case "nestr_get_upload_url": {
        const parsed = schemas.getUploadUrl.parse(args);
        const upload = await client.createNestFileUploadUrl(parsed.nestId, {
          name: parsed.name,
          contentType: parsed.contentType,
          ...(parsed.inline ? { inline: true } : {}),
        });
        const embed = parsed.inline
          ? " The upload's response carries markdown: put that reference in the description where the image should show."
          : "";
        return formatResult({
          message: `Upload URL for ${parsed.name} on ${parsed.nestId}. Run the curl command with the real file path before ${upload.expiresAt}; it works once.${embed}`,
          ...upload,
        });
      }

      case "nestr_delete_file": {
        const parsed = schemas.deleteFile.parse(args);
        const removed = await client.deleteNestFile(parsed.nestId, parsed.fileId);
        if (removed?.unlinked) {
          return formatResult({
            message: `Removed ${removed.name} from ${parsed.nestId}. It stays in ${storageLabel(removed.storage)}: only the link was removed.`,
            file: removed,
          });
        }
        return formatResult({ message: `Deleted file ${parsed.fileId} from ${parsed.nestId}.` });
      }

      default:
        return formatError({
          error: true,
          code: "UNKNOWN",
          message: `Unknown tool: ${name}`,
          retryable: false,
          hint: "Check available tools with the MCP tools/list endpoint.",
        });
    }
  } catch (error) {
    // Handle Nestr API errors with structured response. NestrApiError.toToolError
    // already attaches the correlationId from the active request context, so no
    // extra wiring is needed here.
    if (error instanceof NestrApiError) {
      return formatError(error.toToolError());
    }

    // Handle Zod validation errors
    if (error instanceof z.ZodError) {
      return formatError({
        error: true,
        code: "VALIDATION",
        message: error.issues.map(e => `${e.path.join(".")}: ${e.message}`).join("; "),
        retryable: false,
        hint: "Check the tool parameters match the expected schema.",
        correlationId: getCorrelationId(),
      });
    }

    // Prime-label conflicts (e.g. ['project', 'tension'] on one nest)
    if (error instanceof PrimeLabelConflictError) {
      return formatError({
        error: true,
        code: "VALIDATION",
        message: error.message,
        retryable: false,
        hint: `Prime labels (one per nest): ${[...PRIME_LABELS].join(", ")}. Sole allowed pair: userstory+project (userstory implies project). Drop one label and retry, or create separate nests and relate them (a story names its container with fields 'userstory.sprint' / 'userstory.epic' / 'userstory.milestone').`,
        correlationId: getCorrelationId(),
      });
    }

    // Handle other errors
    const message = error instanceof Error ? error.message : "Unknown error";
    return formatError({
      error: true,
      code: "UNKNOWN",
      message,
      retryable: false,
      correlationId: getCorrelationId(),
    });
  }
}

function buildDiagnoseHint(snapshot: DiagnoseSnapshot | undefined): string {
  if (!snapshot || !snapshot.tokenPresented) {
    return "No bearer was presented to the server. The MCP client should run the OAuth flow (or pass an X-Nestr-API-Key header) and retry.";
  }
  if (snapshot.lastRefreshAttempt && snapshot.lastRefreshAttempt.success === false) {
    return "Most recent refresh failed. Tell the user to reconnect Nestr.";
  }
  if (snapshot.lastUpstream401At) {
    if (snapshot.flow === "B") {
      return "Nestr recently rejected the bearer. For Flow B, refresh is the client's responsibility — the MCP client should call /oauth/token with grant_type=refresh_token, then retry. If refresh also fails, tell the user to reconnect Nestr.";
    }
    return "Nestr recently rejected the bearer. Tell the user to reconnect Nestr.";
  }
  if (snapshot.tokenAge?.exp && snapshot.tokenAge.exp < snapshot.tokenAge.now) {
    return "Bearer is expired (exp < now). The client should refresh.";
  }
  return "Server-side state looks healthy. If a tool is failing, include sessionCorrelationId in the bug report.";
}

// Cap on decoded text-file content returned by nestr_read_file, to bound token
// cost on large files. ~200 KB of characters.
const MAX_TEXT_FILE_CHARS = 200_000;

/** Truncate decoded text to MAX_TEXT_FILE_CHARS, flagging whether it was cut. */
function capText(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_TEXT_FILE_CHARS) return { text, truncated: false };
  return { text: text.slice(0, MAX_TEXT_FILE_CHARS), truncated: true };
}

// Cap on an image returned inline by nestr_read_file. Above this the base64 blob
// exceeds the ~5MB-per-image limit of the model API the agent forwards it to, so
// we return metadata instead of an image block that call would reject.
const MAX_IMAGE_INLINE_BYTES = 5 * 1024 * 1024;

/** Human-readable byte size (e.g. "12.3 KB"). */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown size";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let size = bytes / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size.toFixed(1)} ${units[unit]}`;
}

/**
 * The cursor out of a paging link, or null when there is no next page. Which
 * parameter carries it depends on the direction the route pages in: `before`
 * for a newest-first feed, `after` for a list read front to back.
 * The base lets a relative link parse too; it is ignored for an absolute one.
 */
export function nextCursorOf(nextLink: string | undefined, param: "before" | "after" = "before"): string | null {
  if (!nextLink) return null;
  try {
    return new URL(nextLink, "http://localhost").searchParams.get(param);
  } catch {
    return null;
  }
}

// The API returns reach only when a shared account is possible. The person opening
// a connect link decides, so an agent has to say this before handing it over.
export function sharedAccountNote(reach?: SharedReach | null): string {
  if (!reach) return "";
  const where = reach.boundary === "workspace" ? "the workspace" : "the role";
  const people = `${reach.people} ${reach.people === 1 ? "person" : "people"}`;
  const agents = `${reach.agents} ${reach.agents === 1 ? "agent" : "agents"}`;
  const later = reach.growsWithMembership ? " plus anyone who joins later" : "";
  return ` Tell them first: a shared account here would be used by everyone in ${where}, ${people} and ${agents} today${later}. A personal account should be connected just for themselves. Only a service account should be shared.`;
}

async function capacityResult(run: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return formatResult(await run());
  } catch (error) {
    if (!(error instanceof NestrApiError)) throw error;
    // Below Pro is a 402 here. A 403 saying "planning" or "profile" is not about the plan.
    if (error.status === 403 && error.code === "PLAN_REQUIRED") {
      return formatError({ ...error.toToolError(), code: "AUTH_SCOPE_INSUFFICIENT", hint: undefined });
    }
    if (error.status === 409) {
      return formatError({
        ...error.toToolError(),
        code: "VALIDATION",
        retryable: false,
        hint: "Nothing was saved. Read the current values again, check your change still fits, then send it.",
      });
    }
    throw error;
  }
}

// A change that already applied, was cancelled or failed answers 409 on every write.
async function scheduledChangeResult(
  run: () => Promise<ScheduledChange>,
  describe: (change: ScheduledChange) => string,
): Promise<ToolResult> {
  try {
    const change = await run();
    return formatResult({ message: describe(change), _id: change._id, change });
  } catch (error) {
    if (error instanceof NestrApiError && error.status === 409) {
      return formatError({
        ...error.toToolError(),
        code: "VALIDATION",
        retryable: false,
        hint: "This change is no longer pending. Call nestr_list_scheduled_changes with its nestId and a status to see how it ended.",
      });
    }
    throw error;
  }
}

function formatResult(data: unknown): ToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(addNestUrls(data), null, 2),
      },
    ],
  };
}

function formatError(error: ToolError): ToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(error, null, 2),
      },
    ],
    isError: true,
  };
}
