/**
 * Nestr API Client
 * Wrapper for the Nestr REST API
 */

import { createHash } from "node:crypto";
import { cidTag, getCorrelationId } from "../util/request-context.js";

/**
 * Build a non-reversible fingerprint of a token for log correlation.
 * Format: `<length>:<sha256-prefix-8>:<last-6>` for full-length tokens, or
 * `<length>:<sha256-prefix-8>` (no tail) when the token is too short to
 * safely expose 6 chars without leaking a meaningful fraction of it.
 *
 * Lets an operator compare against their configured token (length + tail)
 * and correlate logs across calls (sha256 prefix), without ever recording
 * the full token.
 */
export function tokenFingerprint(token: string | undefined | null): string {
  if (!token) return "none";
  const hash = createHash("sha256").update(token).digest("hex").slice(0, 8);
  // Real Nestr tokens are 60+ chars. The MIN_LEN_FOR_TAIL guard is for
  // pathological inputs (short test tokens, malformed values) where a 6-char
  // tail would be a non-trivial fraction of the token.
  const MIN_LEN_FOR_TAIL = 16;
  if (token.length < MIN_LEN_FOR_TAIL) {
    return `${token.length}:${hash}`;
  }
  return `${token.length}:${hash}:${token.slice(-6)}`;
}

function logBearerFingerprintOn401(
  token: string,
  method: string,
  endpoint: string,
  isRetry: boolean,
): void {
  const suffix = isRetry ? " (retry after refresh)" : "";
  console.log(
    `${cidTag()}[Auth] 401 from Nestr ${method} ${endpoint} — bearer fingerprint=${tokenFingerprint(token)}${suffix}`,
  );
}

/** Which auth flow the request is in. Used by the error envelope so an LLM client knows whose responsibility refresh is. */
export type AuthFlow = "A" | "B" | "unknown";

/**
 * How much of a hint to ask for. `summary` keeps what varies per nest (type,
 * severity, count, url, and the sibling `query`) and drops what does not: the
 * teaching prose, which is identical for every nest of that type, and the
 * endpoints list. A page of fifty nests at `full` carries fifty copies of the
 * same paragraph; `nestr_help` carries it once.
 */
export type HintLevel = "full" | "summary";

export type HintSeverity = "info" | "suggestion" | "warning" | "alert";

/** Options every read route understands. */
export interface NestrReadOptions {
  sort?: string;
  limit?: number;
  page?: number;
  cleanText?: boolean;
  /** A level, or the historical boolean. A listing reads a bare `true` as `summary`. */
  hints?: HintLevel | boolean;
  /** Keep only these hint types, e.g. ['project_waiting_no_reason']. */
  hintTypes?: string[];
  /** Drop hints below this severity. */
  minSeverity?: HintSeverity;
  /** Resolve every user id in the results to a full user in one extra lookup. */
  linkedUsers?: boolean;
}

export interface NestrClientConfig {
  apiKey: string;
  baseUrl?: string;
  /** MCP client name (e.g., "claude-desktop", "cursor") for tracking */
  mcpClient?: string;
  /**
   * Optional async function to resolve a fresh token before each request (Flow A refresh).
   * Throwing means refresh failed — `NestrClient` rewraps as `AUTH_REFRESH_FAILED`.
   */
  tokenProvider?: () => Promise<string>;
  /**
   * Auth flow this client is operating in. Embedded in error envelopes so consumers know
   * whether refresh is the server's job (A) or the client's job (B).
   */
  flow?: AuthFlow;
  /**
   * Called when Nestr rejects the bearer (401) on the in-flight request — including the retry
   * after a successful refresh. Lets the HTTP layer mark the session as auth-invalidated so the
   * next request returns transport-level HTTP 401 + WWW-Authenticate.
   */
  onUpstreamAuthFailure?: () => void;
  /**
   * Called after every refresh attempt (success or failure). The HTTP layer records this on the
   * session so `nestr_diagnose` can report it.
   */
  onRefreshAttempt?: (result: { at: number; success: boolean; error?: string }) => void;
}

/** Shape of GET /tokens/self: what the calling key is scoped to and may do. */
export interface TokenSelf {
  scope: string[];
  readOnly: boolean;
  workspaceIds: string[];
  userIds: string[];
}

export interface Nest {
  _id: string;
  title: string;
  purpose?: string;
  description?: string;
  parentId?: string;
  ancestors?: string[];
  labels?: string[];
  fields?: Record<string, unknown>;
  /** Miscellaneous data storage (e.g., third-party IDs, custom metadata) */
  data?: Record<string, unknown>;
  /**
   * Context-dependent date field:
   * - Project/Task: due date
   * - Role: re-election date
   * - Meeting: start date
   */
  due?: string;
  /** Whether this item is completed (for tasks/projects/meetings etc.) */
  completed?: boolean;
  /** User IDs assigned to this nest (must be explicitly set, not inherited from parent role) */
  users?: string[];
  /** The role or circle this nest is proxy-assigned to, if any. */
  proxyAssign?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * What GET .../posts actually returns. The envelope is kept rather than unwrapped to
 * `data`, because the route carries an unread_posts hint beside it (when the caller is
 * user-scoped) and `meta` for paging, and both are the point.
 */
/**
 * A list route's body: the rows, or the `{ status, meta, data }` envelope the
 * Nestr API wraps them in. `NestrClient.fetch` does not unwrap, so a caller that
 * wants the rows has to say so.
 */
export interface ListEnvelope<T> {
  status?: string;
  meta?: Record<string, unknown>;
  data: T[];
}

export type MaybeListEnvelope<T> = T[] | ListEnvelope<T>;

/**
 * The rows out of either shape, and `[]` for anything else.
 *
 * Hand-rolled at three call sites before this existed, and missing at a fourth,
 * which is the bug it is named for. Tolerant on purpose: a null body, a missing
 * `data` and a `data` that is not an array all answer `[]` rather than throwing,
 * because every caller is asking "which workspaces can this token see" and an
 * unreadable answer to that is none of them, not a crash.
 */
export function unwrapList<T>(body: MaybeListEnvelope<T> | null | undefined): T[] {
  if (Array.isArray(body)) return body;
  const rows = (body as ListEnvelope<T> | null | undefined)?.data;
  return Array.isArray(rows) ? rows : [];
}

export type ScheduledChangeStatus = "pending" | "applied" | "cancelled" | "failed";

/** A label change on a nest, due on a day or at a time. A snooze is one that puts a label back. */
export interface ScheduledChange {
  _id: string;
  nestId: string;
  op: "addLabel" | "removeLabel";
  label: string;
  at: string;
  /** Set when a time was chosen. Absent on a change set for a day, where `at` is the start of that day. */
  hasTime?: boolean;
  status: ScheduledChangeStatus;
  createdAt: string;
  appliedAt?: string;
  error?: string;
}

/** A row of the Due list: a nest and why it is listed. */
export type DueRow = Nest & {
  reason: "overdue" | "due" | "snoozed";
  date: string;
  label?: string;
  /** On a snoozed row: the snooze ends at a chosen time rather than at the start of a day. */
  hasTime?: boolean;
};

export interface PostsEnvelope {
  status?: string;
  data?: Post[];
  hints?: unknown[];
  meta?: Record<string, unknown>;
}

export interface Post {
  _id: string;
  body: string;
  parentId: string;
  ancestors?: string[];
  labels?: string[];
  createdAt?: string;
  replies?: Post[];
}

export interface User {
  _id: string;
  username: string;
  /** True when the authenticated user is a bot (agent acting as role filler) */
  bot?: boolean;
  /**
   * True when this agent may never fill a role, so it can only ever assist a
   * person. The one to hand work to that needs a person's OWN credentials.
   * Only present on agents, and only when a workspace was in context.
   */
  assistant?: boolean;
  profile?: {
    email?: string;
    fullName?: string;
    avatar?: string;
    /** Set on agents: the workspace the agent was created in. */
    agentWorkspaceId?: string;
    /** Set on agents: what the agent is for. */
    agentDescription?: string;
    /** Set on agents: 'active' or otherwise. */
    agentStatus?: string;
  };
  /** Short ids of the labels this member carries (workspace member reads). */
  labels?: string[];
  /** Label field values keyed `<labelId>.<code>`, limited to what the caller may read. */
  fields?: Record<string, unknown>;
  /** Per workspace: the user labels and field values the caller may read (GET /users/me). */
  userLabels?: Record<string, { labels: string[]; fields: Record<string, unknown> }>;
}

export interface Label {
  _id: string;
  title: string;
  workspaceId?: string;
  userId?: string;
  /** Subjects the label applies to: "nests" and/or "users". Absent means nests only. */
  applicableTo?: Array<"nests" | "users">;
  /** Field definitions for the label when it is put on a user. */
  userFields?: Record<string, unknown>[];
}

/** A member's user labels and their field values, as the member routes report them. */
export interface UserLabelState {
  labels: string[];
  fields: Record<string, unknown>;
}

/** Result of adding, removing or editing a user label. */
export interface UserLabelResult {
  status: string;
  data: {
    userId: string;
    label: string;
    changed: boolean;
    labels: string[];
    fields: Record<string, unknown>;
  };
}

export interface UserLabelActivityItem {
  _id: string;
  date: string;
  verb: "userLabel.added" | "userLabel.removed" | "userLabel.fieldsUpdated";
  label: string;
  /** The member the entry is about. */
  subjectUserId: string;
  actor?: string;
  /** The acting user, absent when a key or the system made the change. */
  userId?: string;
  apiTokenId?: string;
  clientConsumer?: string;
  agentUserId?: string;
  before?: unknown;
  after?: unknown;
}

/**
 * One occurrence of a recurring series, materialized or not.
 *
 * Occurrences beyond the next are VIRTUAL: the rule produces the instant and no
 * nest exists for it, so nothing finds them by search. `virtual` says which kind
 * this is; a virtual occurrence has no `nestId` and cannot be fetched from the
 * nest endpoints until something promotes it.
 */
export interface Occurrence {
  /** Epoch milliseconds. The key this occurrence is addressed by. */
  instant: number;
  /** The same instant as an ISO-8601 date. */
  occurrenceStart: string;
  /** The date the occurrence prints, which differs when it has been moved off its rule instant. */
  start: string;
  allDay: boolean;
  title: string;
  completed: boolean;
  virtual: boolean;
  /** The real nest, when this occurrence has been materialized. */
  nestId: string | null;
  /** The id a virtual occurrence will take when it is promoted. Not a nest: nothing answers for it yet. */
  virtualId: string | null;
  /** An exdate covers this instant: the series skips it. */
  excluded: boolean;
  /** Materialized and since changed from what its series says. */
  altered: boolean;
}

/** One cursor-paged page of a series' occurrences. */
export interface OccurrencePage {
  seriesId: string | null;
  series: Record<string, unknown> | null;
  allDay: boolean;
  occurrences: Occurrence[];
  hasMore: boolean;
  /** ISO-8601. Feed back as `cursor` while `hasMore` is true. */
  nextCursor: string | null;
  /** The same cursor in epoch milliseconds. */
  nextCursorMs: number | null;
}

/** Which occurrences a skip reaches: the one at the instant, or it and every later one. */
export type OccurrenceScope = "occurrence" | "following";

/**
 * `DELETE nests/:id/recurrence/:instant` with scope `occurrence`.
 *
 * Skipping the first occurrence deletes the series nest itself and hands the series
 * on: then `restoreId` is the deleted nest, and `seriesId` is the new series nest,
 * omitted when nothing carries on and the series has ended.
 */
export interface SkippedOccurrence {
  excluded: true;
  seriesId?: string;
  instant: number;
  restoreId?: string;
}

/** `DELETE nests/:id/recurrence/:instant` with scope `following`. */
export interface DeletedFollowingOccurrences {
  deleted: true;
  seriesId: string;
  instant: number;
  /** The nest to restore. Restores that nest only; occurrences deleted with it are restored separately. */
  restoreId: string;
}

/** `DELETE nests/:id/recurrence`. */
export interface DeletedSeries {
  deleted: true;
  seriesId: string;
  /** The series nest. Restores that nest only; occurrences deleted with it are restored separately. */
  restoreId: string;
}

/** The editable fields `PATCH nests/:id` takes. */
export type NestUpdates = Partial<{
  title: string;
  purpose: string;
  description: string;
  parentId: string;
  labels: string[];
  fields: Record<string, unknown>;
  users: string[];
  data: Record<string, unknown>;
  /** ISO 8601 or yyyy-mm-dd; null clears. */
  due: string | null;
  /** ISO 8601 or yyyy-mm-dd; null clears. */
  start: string | null;
  allDay: boolean | null;
  completed: boolean;
  /** Role or circle id to proxy-assign to; null clears. */
  proxyAssign: string | null;
}>;

/** What `DELETE nests/:id` answers. Hints appear when a recurring series carries on. */
export interface DeleteNestResponse {
  status?: string;
  data?: { message?: string; nestId?: string; restoreId?: string };
  hints?: Array<Record<string, unknown>>;
}

/** Metadata for a nest's file attachment (no contents). */
export interface NestFileMeta {
  id: string;
  name: string;
  contentType: string;
  size: number;
  createdBy?: string;
  createdAt?: string;
  /** The group the uploading field wrote, e.g. "nestradamus_files". */
  context?: string;
  /** For an inline image: the reference to put in the nest's text to show it. */
  markdown?: string;
  /** What the document holds and when to read it. Absent until someone says. */
  description?: string;
  /** "auto" (drafted on upload) or "admin" (someone wrote it). */
  descriptionSource?: string;
  /** Present only on a search: the passages that matched, best first. */
  matches?: Array<{ excerpt: string; offset: number; score?: number }>;
  /**
   * Where the file lives: "nestr", or the workspace's own storage ("sharepoint",
   * "googledrive"). Absent on servers from before storages, which means Nestr.
   */
  storage?: string;
  /** For a file in a storage: the address that opens it there. */
  url?: string | null;
  /** A file from someone's own drive (OneDrive, My Drive): only they see it. */
  personal?: boolean;
  /** On a delete of a storage file: the link was removed, the file stays in the storage. */
  unlinked?: boolean;
}

/** The files list, with what the API says about it (a storage the caller has not signed in to). */
export interface NestFileList {
  files: NestFileMeta[];
  hints: Array<Record<string, unknown>>;
}

/** A context document's extracted text, whole or as a resumable slice. */
export interface NestFileText {
  id: string;
  name: string;
  contentType: string;
  text: string;
  offset: number;
  total: number;
  /** null when the slice reaches the end. */
  nextOffset: number | null;
}

/** A single-use URL that takes one file's raw bytes, no API key needed. */
export interface NestFileUploadUrl {
  url: string;
  method: string;
  expiresAt: string;
  maxBytes: number;
  curl: string;
}

/** A nest's file attachment with its base64-encoded contents. */
export interface NestFile {
  id: string;
  name: string;
  contentType: string;
  size: number;
  /**
   * The bytes. For a file in the workspace's own storage the API fetches them with
   * the person's own sign-in. Absent when only the link came back (an older server).
   */
  dataBase64?: string;
  storage?: string;
  url?: string | null;
  personal?: boolean;
}

export interface Role extends Nest {
  accountabilities?: string[];
  domains?: string[];
  /** The tools the role may use (agents app). Read-only; bind with nestr_bind_connector. */
  connectors?: Array<{ _id: string; title: string; connector: string | null }>;
}

export interface Insight {
  nestId: string;
  type: string;
  workspaceId: string;
  title: string;
  description?: string;
  currentValue: number;
  compareValue?: number;
  groupId?: string;
  subGroupId?: string;
  dataType?: string;
  goal?: string;
  userId?: string;
}

export interface InsightsPeriod {
  from: string;
  to: string;
}

export interface InsightsMeta {
  period?: InsightsPeriod;
  comparePeriod?: InsightsPeriod;
  valueSemantics?: Record<string, string>;
  nestId?: string;
  userId?: string | null;
  [key: string]: unknown;
}

export interface WorkspaceApp {
  _id: string;
  title: string;
  description?: string;
  enabled: boolean;
}

/** Per-type transport config for a connector. Holds no secret. */
export interface ConnectorConfig {
  /** mcp / api transports: the endpoint URL. */
  url?: string;
  /** cli transport: the command to run. */
  command?: string;
  /** Non-secret headers sent on every call. */
  headers?: Record<string, string>;
  [key: string]: unknown;
}

/** Capability descriptor advertised by a connector. */
export interface ConnectorCapabilities {
  /** Whether the connector can self-describe its tools at runtime. */
  discover?: boolean;
  tools?: Array<{
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
  }>;
  [key: string]: unknown;
}

/** Admin exposure policy: which owner types may bind this connector. */
export interface ConnectorExposure {
  /** May an individual user/agent bind it for themselves. */
  userAgent?: boolean;
  /** May it be bound to a role's domain (gated governance access). */
  domainGated?: boolean;
}

/**
 * A connector catalog entry: a workspace-curated mcp / cli / api template.
 * Holds no secret (a secret is only ever captured on an authorization).
 */
export interface Connector {
  _id: string;
  workspaceId: string;
  type: "mcp" | "cli" | "api";
  name: string;
  authStrategy: "secret" | "oauth2";
  config: ConnectorConfig;
  capabilities: ConnectorCapabilities;
  exposure: ConnectorExposure;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

/** The owner a connector binds to. */
export interface ConnectionOwner {
  type: "user" | "agent" | "workspace" | "role-connector" | "role";
  /**
   * user/agent: user id. workspace: workspace id. role-connector: connector nest id.
   * role: role nest id — the role's connector for it is found or created.
   */
  id: string;
}

/** Who a shared account on a connection would reach. Null when sharing does not apply. */
export interface SharedReach {
  boundary: "workspace" | "role";
  people: number;
  agents: number;
  growsWithMembership: boolean;
}

/**
 * A connection: a connector bound to an owner. Holds no secret; the secret
 * lives on an authorization captured out-of-band via the Connect button.
 * Binding with owner type 'role' returns the role's connector nest that now
 * holds the access, and whether it had to be created.
 */
export interface Connection {
  _id: string;
  workspaceId: string;
  provider?: string;
  owner: ConnectionOwner;
  metadata?: Record<string, unknown>;
  status?: "active" | "disabled";
  /** Present when binding with owner type 'role': the role's connector nest. */
  connectorNestId?: string;
  /** Whether that connector nest had to be created for this tool. */
  connectorNestCreated?: boolean;
  reach?: SharedReach | null;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * A scheduled run waiting for someone in a role connector's audience to approve the role's
 * latest instructions (GET /workspaces/:id/connections/list, per row). Nestr holds the
 * connector back on runs nobody started until then; manual runs still get it.
 */
export interface PendingInstructionApproval {
  /** The nest the ask was posted on: the role, or a task the role's agent ran on. */
  nestId: string;
  nestTitle?: string;
  connectionId?: string;
  connectorName?: string;
  askedAt: string | null;
  agentUserId?: string | null;
  roleNestId?: string | null;
  skillIds?: string[];
  commentId?: string | null;
  /** App path of the ask comment, `/n/{nestId}?comment={commentId}`: a page for a person. */
  commentPath?: string | null;
  commentUrl?: string | null;
  approvers?: string[];
  /** Whether the CALLER is someone the connector is shared with, and so may approve. */
  canApprove?: boolean;
}

/** A binding as the workspace listing reports it, with who holds a credential. */
export interface ConnectionListing {
  connectionId: string;
  connectorId: string | null;
  connectorName: string;
  owner: ConnectionOwner;
  /** "Role (Circle) / Domain" for a role binding, the person or agent otherwise. */
  ownerLabel: string | null;
  ownerRoleId?: string | null;
  ownerRoleTitle?: string | null;
  ownerCircleTitle?: string | null;
  ownerDomainTitle?: string | null;
  status?: "active" | "disabled";
  connectedCount: number;
  authorizations: Array<{
    _id: string;
    principal: { type: "user" | "agent"; id: string };
    principalName: string | null;
    scope: "personal" | "shared";
    status: string;
    connected: boolean;
    /** Set when an agent holds a credential a person consented to. */
    delegated: boolean;
    authorizedBy: string | null;
    authorizedByName: string | null;
  }>;
  /** Scheduled runs this connector is held back on, pending instruction approval. */
  pendingInstructionApprovals?: PendingInstructionApproval[];
}

/**
 * An autonomous agent's cadence on a nest: an RRULE such as
 * "FREQ=WEEKLY;BYDAY=MO". "hourly", "daily" and "weekly" are accepted as shorthand
 * when setting; the server always answers with the rule.
 */
export type AgentRecheck = string;

/**
 * Ceiling on how capable a model an agent's runs on a nest may use. "auto"
 * sets no ceiling, except that scheduled runs stop at medium.
 */
export type AgentComplexity = "auto" | "easy" | "medium" | "hard";

/** One agent's operating mode on one nest (GET /nests/:id/agents/:userId/mode). */
export interface AgentMode {
  agentUserId: string;
  nestId: string;
  mode: "reactive" | "autonomous";
  recheck: AgentRecheck | null;
  /** The schedule's anchor: when it starts and what time of day it runs at. */
  start?: string | null;
  /** IANA zone the schedule keeps its local time in. */
  tzid?: string | null;
  /** The next time the schedule fires. null for reactive or an ended schedule. */
  nextRunAt?: string | null;
  /** Ceiling on the model the agent's runs on this nest may use. "auto" when nothing is set. */
  complexity?: AgentComplexity;
  /** own: set on this nest. inherited: from an ancestor role or circle. default: nothing set. */
  source: "own" | "inherited" | "default";
}

/** What an agent can and cannot use, and why. */
export interface AgentConnectorReach {
  connectionId: string;
  connectorId: string | null;
  connectorName: string;
  /** Where the grant comes from: its own binding, the workspace, or a role. */
  source: "own" | "workspace" | "role-connector" | null;
  available: boolean;
  /** Why it is unavailable: no-credential, catalog-disabled, no-capabilities, ... */
  reason: string | null;
  roleNestId: string | null;
  roleTitle: string | null;
  /** The role's connector nest holding the tool. */
  connectorNestId: string | null;
  connectorTitle: string | null;
  scope: "personal" | "shared" | null;
  delegatedBy: string | null;
  delegatedByName: string | null;
  /** The person who consented can no longer authorise it here. */
  delegatorLapsed: boolean;
  canConnect: boolean;
}

/**
 * One entry of an activity feed: a nest's (GET /nests/:id/activity) or a
 * user's (GET /users/me/activity, GET /users/:userId/activity). Newest first.
 *
 * Two shapes share this type, discriminated by `type`:
 * - Agent internal considerations: `type: "consideration"` with `summary`,
 *   `tools`, `outcome`, `considerationCount`, `dm`, and `redacted` when the
 *   substance was withheld (DM privacy — see getMyActivity's withUser option).
 * - Everything else: `type: <verb>` with a human-readable `description` and
 *   the same change as data in `changes`.
 */
export interface ActivityItem {
  id?: string;
  date: string;
  /** Who did it. "SYSTEM" when the server itself wrote it. */
  userId?: string;
  /** The agent that wrote it on the user's behalf, when an assistant did. */
  agentUserId?: string;
  workspaceId: string;
  nestId: string;
  nestTitle: string;
  type: string;
  /** Human-readable line for non-consideration activity. */
  description?: string;
  /**
   * The entry as data: one row per changed field, named as GET /nests/:id names
   * it (title, users, parentId, data.<key>, fields.<label>.<code>). Empty for
   * uploads, label edits and considerations.
   */
  changes?: TensionChange[];
  /** consideration: short summary of what the agent considered/did. */
  summary?: string;
  /** consideration: tool names invoked during the run. */
  tools?: string[];
  /** consideration: the run's outcome. */
  outcome?: string;
  /** consideration: how many considerations this entry rolls up. */
  considerationCount?: number;
  /** consideration: true when the run happened in a direct message. */
  dm?: boolean;
  /** consideration: true when the substance was redacted (summary is the marker). */
  redacted?: boolean;
  [key: string]: unknown;
}

/** An item an accepted work request created under the receiving role. */
export interface TensionOutput {
  _id: string;
  title?: string;
  url: string;
  partId: string;
  role: { _id: string; title: string | null } | null;
  users: string[];
  completed: boolean;
  completedAt: string | null;
  lastComment: { userId: string | null; createdAt: string | null } | null;
}

export interface Tension extends Nest {
  status?: "draft" | "proposed" | "accepted" | "escalated";
  /** Single reads only. Empty until a work request is accepted. */
  outputs?: TensionOutput[];
}

export interface TensionPart {
  _id: string;
  title?: string;
  items?: Array<Record<string, unknown>>;
  /** On an accepted work request: the item this part became. */
  createdItemId?: string;
  url?: string;
}

/** The page GET /nests/:id/activity answers with. */
export interface NestActivityEnvelope {
  status: string;
  meta: { depth: number | "all"; limit: number; count: number; has_more: boolean };
  /** `next` is the request URL with the next page's `before` cursor set. */
  links?: { next?: string };
  linked?: { users?: User[] };
  data: ActivityItem[];
}

/** The page GET /nests/:id/members answers with. */
export interface NestMembersEnvelope {
  status: string;
  meta: {
    /** Which rule answered: "circle" for a circle's members, "users" for the people the nest is assigned to. */
    source: string;
    /** Everyone the pages add up to, not just this page. */
    total: number;
    limit: number;
    count: number;
    has_more: boolean;
    /** Present when source is "circle". */
    includeSubCircles?: boolean;
  };
  /** `next` is the request URL with the next page's `after` cursor set. */
  links?: { next?: string };
  data: User[];
}

export interface TensionChange {
  nestId: string | null;
  variable: string;
  newValue: unknown;
  oldValue: unknown;
}

export interface TensionStatus {
  status: "draft" | "proposed" | "accepted" | "escalated";
  responses?: Array<{
    userId: string;
    response: "none" | "accepted" | "escalated";
    votedAt?: string;
  }>;
  outputs?: TensionOutput[];
  autoapprove?: string;
}

/**
 * Structured error codes returned to MCP clients.
 *
 * Auth taxonomy splits along two axes: who's at fault (Nestr / server bug / no
 * credentials at all) and what the client should do next (refresh / re-OAuth /
 * retry / give up). Each AUTH_* code maps to one branch.
 */
export type ErrorCode =
  // Auth: caller never sent a credential. Client must run OAuth.
  | "AUTH_NO_TOKEN_PRESENTED"
  // Auth: bearer was forwarded to Nestr and rejected with 401. For Flow A
  // this fires only after refresh has been attempted; for Flow B refresh is
  // the client's responsibility.
  | "AUTH_TOKEN_REJECTED_BY_NESTR"
  // Auth: Flow A only — server held a refresh token but Nestr rejected the
  // refresh. User must re-OAuth.
  | "AUTH_REFRESH_FAILED"
  // Auth: server bug — outbound Authorization header was missing despite the
  // server holding a token. Retryable.
  | "AUTH_PROXY_HEADER_DROPPED"
  // Auth: 403 from Nestr — token is valid but the action isn't allowed.
  // NOT a token-validity problem; do not refresh, do not re-OAuth.
  | "AUTH_SCOPE_INSUFFICIENT"
  // Other 403s with specific semantics (kept distinct from generic scope)
  | "APP_DISABLED"
  | "PLAN_REQUIRED"
  // Allowing a shared account is a person's choice in the app, never an API call.
  | "SHARED_ACCOUNT_APP_ONLY"
  // 409: the file is in the workspace's own storage (SharePoint, OneDrive, Google
  // Drive) and the person has not signed in to it in Nestr. The hint carries the link.
  | "STORAGE_SIGN_IN_REQUIRED"
  // Non-auth errors
  | "NOT_FOUND"
  | "VALIDATION"
  | "RATE_LIMITED"
  | "SERVER_ERROR"
  | "NETWORK_ERROR"
  | "UNKNOWN";

/** Structured error for MCP tool responses */
export interface ToolError {
  error: true;
  code: ErrorCode;
  message: string;
  status?: number;
  retryable: boolean;
  hint?: string;
  /** Which auth flow the request was in. Lets an LLM client decide whether refresh is its job. */
  flow?: AuthFlow;
  /** Per-request id; matches log lines emitted while serving the request. */
  correlationId?: string;
}

interface ProFeature { title?: string; how?: string }

/** Turns a 402's upgrade.proAdds into an offer the agent can make, not a dead end. */
export function planRequiredHint(body: unknown): string {
  const proAdds = (body as { upgrade?: { proAdds?: ProFeature[] } } | undefined)?.upgrade?.proAdds;
  const features = Array.isArray(proAdds)
    ? proAdds.filter((f) => f && f.title).map((f) => (f.how ? `${f.title} (${f.how})` : f.title))
    : [];
  if (!features.length) return "This feature requires a Pro plan. Upgrade in workspace settings.";
  return "This view is part of the Pro plan. Answer with what is available on the current plan, then offer what Pro adds: "
    + `${features.join("; ")}. A workspace admin can upgrade in workspace settings under Billing.`;
}

/** How a file storage is named to a person: the API's id, readable. */
export function storageLabel(storage?: string): string {
  if (storage === "sharepoint") return "SharePoint and OneDrive";
  if (storage === "googledrive") return "Google Drive";
  if (storage === "nestr") return "Nestr";
  return storage || "the workspace's file storage";
}

export interface CapacityQuery {
  workspaceId?: string;
  from?: string;
  to?: string;
  groupBy?: string;
  nestId?: string;
  userId?: string;
  unit?: string;
  by?: string;
  step?: string;
  limit?: number;
}

export interface Availability {
  availability: { from: string; percentage: number; weeklyHours?: number }[];
  timeAway: { from: string; to: string }[];
  version?: string;
}

export interface AllocationFields {
  userId?: string;
  amount?: number;
  unit?: string;
  from?: string;
  to?: string;
}

/** "?a=1&b=2" from the given values, leaving out the ones not given. */
function queryString(values: object): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}

const availabilityPath = (workspaceId: string, userId: string) =>
  `/workspaces/${encodeURIComponent(workspaceId)}/users/${encodeURIComponent(userId)}/availability`;

export class NestrApiError extends Error {
  /** The `code` field of the API's error body, when it sends one. */
  public apiCode?: string;
  public code: ErrorCode;
  public hint?: string;
  public retryable: boolean;
  public flow?: AuthFlow;

  constructor(
    message: string,
    public status: number,
    public endpoint: string,
    options?: { code?: ErrorCode; hint?: string; retryable?: boolean; flow?: AuthFlow }
  ) {
    super(message);
    this.name = "NestrApiError";
    this.code = options?.code ?? this.inferCode(status, message);
    this.hint = options?.hint;
    this.flow = options?.flow;
    this.retryable = options?.retryable ?? this.inferRetryable(this.code);
  }

  private inferCode(status: number, message: string): ErrorCode {
    const lowerMsg = message.toLowerCase();

    // 401 defaults to "Nestr rejected the bearer." Callers that know better
    // (refresh failure, no token, header dropped) override via options.code.
    if (status === 401) return "AUTH_TOKEN_REJECTED_BY_NESTR";
    if (status === 404) return "NOT_FOUND";
    // Insights answers a Pro-only view below Pro with 402 and names what Pro adds.
    if (status === 402) return "PLAN_REQUIRED";
    if (status === 429) return "RATE_LIMITED";
    // The Nestr API answers input errors with 422 (constructIncorrectInput), not
    // 400, so both have to map here or a rejected RRULE surfaces as UNKNOWN.
    if (status === 400 || status === 422) return "VALIDATION";
    if (status >= 500) return "SERVER_ERROR";

    if (status === 403) {
      // First: this message says "app" and would otherwise read as APP_DISABLED.
      if (lowerMsg.includes("shared account")) {
        return "SHARED_ACCOUNT_APP_ONLY";
      }
      if (lowerMsg.includes("app") && (lowerMsg.includes("enabled") || lowerMsg.includes("disabled"))) {
        return "APP_DISABLED";
      }
      if (lowerMsg.includes("pro") || lowerMsg.includes("plan") || lowerMsg.includes("upgrade")) {
        return "PLAN_REQUIRED";
      }
      return "AUTH_SCOPE_INSUFFICIENT";
    }

    return "UNKNOWN";
  }

  private inferRetryable(code: ErrorCode): boolean {
    // Transient errors that may succeed on retry.
    if (code === "RATE_LIMITED" || code === "SERVER_ERROR" || code === "NETWORK_ERROR") return true;
    // Server bug. Retryable: the bug may not reproduce, and at minimum a
    // retry surfaces the bug to ops faster than a wedged client.
    if (code === "AUTH_PROXY_HEADER_DROPPED") return true;
    return false;
  }

  /** Convert to structured error for MCP responses */
  toToolError(): ToolError {
    return {
      error: true,
      code: this.code,
      message: this.message,
      status: this.status,
      retryable: this.retryable,
      hint: this.hint,
      flow: this.flow,
      correlationId: getCorrelationId(),
    };
  }
}

export class NestrClient {
  private apiKey: string;
  private baseUrl: string;
  private mcpClient?: string;
  private tokenProvider?: () => Promise<string>;
  private flow: AuthFlow;
  private onUpstreamAuthFailure?: () => void;
  private onRefreshAttempt?: (result: { at: number; success: boolean; error?: string }) => void;

  constructor(config: NestrClientConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl || "https://app.nestr.io/api";
    this.mcpClient = config.mcpClient;
    this.tokenProvider = config.tokenProvider;
    this.flow = config.flow ?? "unknown";
    this.onUpstreamAuthFailure = config.onUpstreamAuthFailure;
    this.onRefreshAttempt = config.onRefreshAttempt;
  }

  // timeoutMs: how long to wait for this request. Most calls answer quickly and
  // keep the 30 s default; a call that does slow work server-side (fetching a
  // mailbox message, mailing several people) passes a longer one, so the MCP
  // does not give up and report a failure while Nestr is still sending.
  private async fetch<T>(
    endpoint: string,
    options: RequestInit & { timeoutMs?: number } = {},
    isRetry = false
  ): Promise<T> {
    const url = `${this.baseUrl}${endpoint}`;

    // AUTH_PROXY_HEADER_DROPPED guard. We have a token (this.apiKey is required
    // by the constructor) and we're about to send it as Bearer; if a refactor
    // ever empties it before this point, fail loudly with a stack trace rather
    // than silently sending an unauthenticated request.
    if (!this.apiKey) {
      const err = new NestrApiError(
        "Authorization header would be missing (apiKey is empty). This is a server bug.",
        500,
        endpoint,
        {
          code: "AUTH_PROXY_HEADER_DROPPED",
          flow: this.flow,
          hint:
            "Server bug: token was present at session creation but is empty at outbound time. " +
            "Retry once. If it persists, file an issue with the correlationId.",
        },
      );
      console.error(`${cidTag()}[Auth] AUTH_PROXY_HEADER_DROPPED ${options.method || "GET"} ${endpoint}`, err.stack);
      throw err;
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
    };

    // Add MCP client header for tracking which AI agent made the request
    if (this.mcpClient) {
      headers["X-MCP-Client"] = this.mcpClient;
    }

    console.log(
      `${cidTag()}[Outbound] ${options.method || "GET"} ${endpoint} bearer=${tokenFingerprint(this.apiKey)}${isRetry ? " (retry)" : ""}`,
    );

    const { timeoutMs, ...requestOptions } = options;
    const response = await fetch(url, {
      ...requestOptions,
      signal: AbortSignal.timeout(timeoutMs ?? 30000),
      headers: {
        ...headers,
        ...(options.headers as Record<string, string>),
      },
    });

    console.log(
      `${cidTag()}[Upstream] ${options.method || "GET"} ${endpoint} → ${response.status}`,
    );

    if (!response.ok) {
      // On 401 with a tokenProvider (Flow A), try refreshing the token and retry once.
      if (response.status === 401 && this.tokenProvider && !isRetry) {
        const refreshAt = Date.now();
        let newToken: string;
        try {
          newToken = await this.tokenProvider();
          this.onRefreshAttempt?.({ at: refreshAt, success: true });
        } catch (refreshErr) {
          const errMsg = refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
          this.onRefreshAttempt?.({ at: refreshAt, success: false, error: errMsg });
          // tokenProvider already produced a typed NestrApiError — preserve it.
          if (refreshErr instanceof NestrApiError) throw refreshErr;
          throw new NestrApiError(errMsg, 401, endpoint, {
            code: "AUTH_REFRESH_FAILED",
            flow: this.flow,
            hint:
              "Server-side refresh failed. User must re-authenticate via /oauth/authorize. " +
              "Tell the user to reconnect Nestr.",
          });
        }
        this.apiKey = newToken;
        return this.fetch<T>(endpoint, options, true);
      }

      const errorText = await response.text().catch(() => "Unknown error");

      // Log a non-reversible fingerprint of the bearer on 401s so we can
      // confirm what's actually reaching Nestr (e.g. when an MCP proxy is
      // suspected of rewriting the Authorization header). The log format is
      // `<length>:<sha256-prefix-8>:<last-6>` — enough to compare against the
      // user's configured token, but not enough to reconstruct it.
      if (response.status === 401) {
        logBearerFingerprintOn401(this.apiKey, options.method || "GET", endpoint, isRetry);
        this.onUpstreamAuthFailure?.();
      }

      // Try to parse JSON error response for clearer error messages
      let errorMessage = errorText;
      let errorBody: unknown;
      try {
        const errorJson = JSON.parse(errorText);
        errorBody = errorJson;
        // Check common error message field patterns
        errorMessage =
          errorJson.message ||
          errorJson.error ||
          errorJson.reason ||
          errorJson.detail ||
          errorJson.description ||
          // Nested patterns
          errorJson.data?.message ||
          errorJson.data?.error ||
          // Fallback: if it's an object, stringify it compactly
          (typeof errorJson === "object" ? JSON.stringify(errorJson) : errorText);
      } catch {
        // Not JSON, use raw text
      }

      // Create error and let it infer the code (401 → AUTH_TOKEN_REJECTED_BY_NESTR,
      // 403 → AUTH_SCOPE_INSUFFICIENT or APP_DISABLED/PLAN_REQUIRED, etc.)
      const signIn = errorBody as { error?: string; signInUrl?: string; storage?: string } | undefined;
      const storageSignIn = response.status === 409 && signIn?.error === "sign-in-required";
      const error = new NestrApiError(errorMessage, response.status, endpoint, {
        flow: this.flow,
        ...(storageSignIn ? { code: "STORAGE_SIGN_IN_REQUIRED" as ErrorCode } : {}),
      });
      error.apiCode = (errorBody as { code?: string } | undefined)?.code;

      // Set hints based on inferred error code
      switch (error.code) {
        case "AUTH_TOKEN_REJECTED_BY_NESTR":
          error.hint = this.flow === "B"
            ? "Bearer was rejected by Nestr (expired or revoked). For Flow B clients, refresh is the client's responsibility — call /oauth/token with grant_type=refresh_token. If refresh also fails, run a fresh OAuth flow."
            : "Bearer was rejected by Nestr (expired or revoked). Tell the user to reconnect Nestr in connector settings.";
          break;
        case "AUTH_REFRESH_FAILED":
          error.hint = "Server-side refresh failed. User must re-authenticate via /oauth/authorize. Tell the user to reconnect Nestr.";
          break;
        case "AUTH_SCOPE_INSUFFICIENT":
          error.hint =
            "Token is valid, but this request was refused. Do not retry. " +
            "The item may not exist, may be private to others, may be outside the token's workspace, " +
            "or your role may not include this action. " +
            "Call nestr_get_me or nestr_list_workspaces if you need to check which workspaces are accessible.";
          break;
        case "APP_DISABLED":
          error.hint = "Enable this app in workspace settings > Apps.";
          break;
        case "SHARED_ACCOUNT_APP_ONLY":
          error.hint = "This is a person's choice in the app, not a permissions problem. Give the workspace admin the settings link in the message, or have each person connect their own account.";
          break;
        case "PLAN_REQUIRED":
          error.hint = planRequiredHint(errorBody);
          break;
        case "NOT_FOUND":
          error.hint = "The resource doesn't exist or you don't have access to it.";
          break;
        case "RATE_LIMITED":
          error.hint = "Too many requests. Wait a moment and try again.";
          break;
        case "VALIDATION":
          error.hint = "Check the input parameters are correct.";
          break;
        case "SERVER_ERROR":
          error.hint = "Server error. Try again in a few moments.";
          break;
        case "STORAGE_SIGN_IN_REQUIRED":
          error.hint = signIn?.signInUrl
            ? `Give the user this link to sign in to ${storageLabel(signIn.storage)} once in Nestr, then try again: ${signIn.signInUrl}`
            : "The person has to sign in to the workspace's file storage once in Nestr, then try again.";
          break;
      }

      throw error;
    }

    // Handle empty responses (e.g., DELETE)
    const text = await response.text();
    if (!text) return {} as T;

    return JSON.parse(text) as T;
  }

  // ============ WORKSPACES ============

  /**
   * Describe the calling key. Available to every bearer, including a workspace
   * key with no user scope, which /users/me refuses.
   *
   * The route answers `{ status, data }` and `fetch` hands back the raw body,
   * so unwrap here. Tolerates a bare payload too, the way the listWorkspaces
   * callers do.
   */
  async getTokenSelf(): Promise<TokenSelf> {
    const body = await this.fetch<TokenSelf | { data: TokenSelf }>("/tokens/self");
    const unwrapped = (body as { data?: TokenSelf })?.data;
    return (unwrapped ?? body) as TokenSelf;
  }

  /**
   * Lists the workspaces a bearer reaches.
   *
   * Returns the RAW body, which is why the type is a union rather than `Nest[]`.
   * `fetch` hands back what the route answered and does not unwrap, and callers
   * genuinely want both shapes: nestr_list_workspaces and the nestr://workspaces
   * resource render the envelope because `meta` carries the paging, while the
   * identity resolvers and nestr_workspace_docs want the rows. Declaring `Nest[]`
   * here told every caller it was safe to index into the result, and one of them
   * believed it: `.length` on the envelope is undefined, so a single-workspace
   * token missed its own fast path and fell through to `.map` on an object.
   *
   * Pass the result through `unwrapList` when you want the rows.
   */
  async listWorkspaces(options?: {
    search?: string;
    sort?: string;
    limit?: number;
    page?: number;
    cleanText?: boolean;
  }): Promise<MaybeListEnvelope<Nest>> {
    const params = new URLSearchParams();
    if (options?.search) params.set("search", options.search);
    if (options?.sort) params.set("sort", options.sort);
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.page) params.set("page", options.page.toString());
    if (options?.cleanText) params.set("cleanText", "true");

    const query = params.toString();
    return this.fetch<MaybeListEnvelope<Nest>>(`/workspaces${query ? `?${query}` : ""}`);
  }

  async getWorkspace(workspaceId: string, cleanText = false): Promise<Nest> {
    const params = cleanText ? "?cleanText=true" : "";
    return this.fetch<Nest>(`/workspaces/${workspaceId}${params}`);
  }

  async createWorkspace(options: {
    title: string;
    purpose?: string;
    configuration?: {
      /** 'collaborate' for team workspace, 'personal' for individual workspace */
      collaborators?: 'collaborate' | 'personal';
      /** Self-organization model */
      governance?: 'holacracy' | 'sociocracy' | 'roles_circles';
      /** Subscription plan for collaborative workspaces */
      plan?: 'starter' | 'pro';
      /** Optional apps to enable */
      apps?: Array<'okr' | 'feedback' | 'insights'>;
      /** Layout style (personal workspaces only) */
      layout?: 'board' | 'list';


    };
  }): Promise<Nest> {
    return this.fetch<Nest>('/workspaces', {
      method: 'POST',
      body: JSON.stringify({
        title: options.title,
        purpose: options.purpose,
        configuration: options.configuration,
      }),
    });
  }

  async searchWorkspace(
    workspaceId: string,
    search: string,
    options?: NestrReadOptions
  ): Promise<MaybeListEnvelope<Nest>> {
    const params = new URLSearchParams({ search });
    NestrClient.appendReadParams(params, options);

    return this.fetch<MaybeListEnvelope<Nest>>(`/workspaces/${workspaceId}/search?${params}`);
  }

  async getWorkspaceProjects(
    workspaceId: string,
    options?: NestrReadOptions
  ): Promise<MaybeListEnvelope<Nest>> {
    const params = new URLSearchParams();
    NestrClient.appendReadParams(params, options);

    const query = params.toString();
    return this.fetch<MaybeListEnvelope<Nest>>(
      `/workspaces/${workspaceId}/projects${query ? `?${query}` : ""}`
    );
  }

  // ============ NESTS ============

  /**
   * The templates offered when creating at a nest: what the app's "Apply template" dropdown shows
   * there. `labels` narrows by label id.
   */
  async listTemplates(nestId: string, labels: string[] = []): Promise<unknown> {
    const params = new URLSearchParams();
    if (labels.length) params.set("label", labels.join(","));
    const query = params.toString();
    return this.fetch<unknown>(`/nests/${nestId}/templates${query ? `?${query}` : ""}`);
  }

  async getNest(
    nestId: string,
    options?: {
      cleanText?: boolean;
      fieldsMetaData?: boolean;
      hints?: HintLevel | boolean;
      hintTypes?: string[];
      minSeverity?: HintSeverity;
      provenance?: boolean;
      rights?: boolean;
      forUser?: string;
      whoCan?: string;
    }
  ): Promise<(Nest & { fieldsMetaData?: Record<string, unknown> }) | (Nest & { fieldsMetaData?: Record<string, unknown> })[]> {
    const params = new URLSearchParams();
    if (options?.cleanText) params.set("cleanText", "true");
    if (options?.fieldsMetaData) params.set("fieldsMetaData", "true");
    // Same condition as appendReadParams, deliberately. Today the API reads an absent
    // `hints` and `hints=false` identically (parseHintLevel returns null for both), so a
    // falsy guard here is not a live bug — but it made the two code paths send different
    // things for the same argument, which is the kind of divergence that becomes a bug the
    // day the server-side default changes.
    if (options?.hints !== undefined && options.hints !== null) {
      params.set("hints", typeof options.hints === "boolean" ? String(options.hints) : options.hints);
    }
    if (options?.hintTypes?.length) params.set("hintTypes", options.hintTypes.join(","));
    if (options?.minSeverity) params.set("minSeverity", options.minSeverity);
    // Nest-diagnosis flags (single-nest reads): field/property provenance, the
    // composed-rights block (optionally for another user), and the whoCan query.
    if (options?.provenance) params.set("provenance", "true");
    if (options?.rights) params.set("rights", "true");
    if (options?.forUser) params.set("forUser", options.forUser);
    if (options?.whoCan) params.set("whoCan", options.whoCan);

    const query = params.toString();
    // Comma-separated IDs return an array from the API
    return this.fetch<(Nest & { fieldsMetaData?: Record<string, unknown> }) | (Nest & { fieldsMetaData?: Record<string, unknown> })[]>(
      `/nests/${nestId}${query ? `?${query}` : ""}`
    );
  }

  /**
   * Options every read route understands. `hints` is a level rather than a flag:
   * 'summary' keeps the per-nest signal and drops the fixed teaching prose and the
   * endpoints list, which is what makes a listing affordable. The API accepts the
   * historical booleans too, and reads a bare `true` on a listing as 'summary'.
   */
  private static appendReadParams(
    params: URLSearchParams,
    options?: NestrReadOptions,
  ): URLSearchParams {
    if (options?.sort) params.set("sort", options.sort);
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.page) params.set("page", options.page.toString());
    if (options?.cleanText) params.set("cleanText", "true");
    if (options?.hints !== undefined && options.hints !== null) {
      params.set("hints", typeof options.hints === "boolean" ? String(options.hints) : options.hints);
    }
    if (options?.hintTypes?.length) params.set("hintTypes", options.hintTypes.join(","));
    if (options?.minSeverity) params.set("minSeverity", options.minSeverity);
    // One request instead of one per id. Without it the caller gets bare user ids and
    // has to resolve each one separately, which is what our tool descriptions used to
    // tell an agent to do.
    if (options?.linkedUsers) params.set("linkedUsers", "true");
    return params;
  }

  /**
   * Children of a nest, optionally filtered by a search scoped to that nest.
   *
   * `search` has always worked on this route and was documented nowhere, so callers
   * fetched every child and filtered client-side. The route adds `depth:1` when the
   * query sets no depth, and says so in `appliedDefaults` on the response.
   */
  async getNestChildren(
    nestId: string,
    options?: NestrReadOptions & { search?: string }
  ): Promise<MaybeListEnvelope<Nest>> {
    const params = new URLSearchParams();
    if (options?.search) params.set("search", options.search);
    NestrClient.appendReadParams(params, options);

    const query = params.toString();
    return this.fetch<MaybeListEnvelope<Nest>>(`/nests/${nestId}/children${query ? `?${query}` : ""}`);
  }

  /**
   * Hint counts across everything under a nest, without the per-nest payload.
   * Reading this by fetching every descendant with hints costs several queries per
   * nest; this is one indexed query per hint type.
   */
  async getHintsRollup(
    nestId: string,
    options?: { hintTypes?: string[]; minSeverity?: string; sampleSize?: number }
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (options?.hintTypes?.length) params.set("hintTypes", options.hintTypes.join(","));
    if (options?.minSeverity) params.set("minSeverity", options.minSeverity);
    // Deliberately not `|| ` — 0 is a meaningful value here and means counts only.
    if (options?.sampleSize !== undefined) params.set("sampleSize", String(options.sampleSize));

    const query = params.toString();
    return this.fetch<unknown>(`/nests/${nestId}/hints${query ? `?${query}` : ""}`);
  }

  /**
   * The deployment's own OpenAPI document. Lets a caller check whether the API has
   * something at all rather than concluding "I did not find it" and guessing.
   */
  async getApiSpec(): Promise<Record<string, unknown>> {
    return this.fetch<Record<string, unknown>>("/openapi.json");
  }

  async createNest(data: {
    parentId: string;
    /** Required unless template or source is given. */
    title?: string;
    /** Create from a template (a template id or core role key). */
    template?: string;
    /** Only 'template': make (or add to) a template. */
    type?: "template";
    /** With type 'template': capture this item as a template. */
    source?: string;
    dryRun?: boolean;
    followTemplate?: boolean;
    governanceOnly?: boolean;
    includeUsers?: boolean;
    includeComments?: boolean;
    purpose?: string;
    description?: string;
    labels?: string[];
    fields?: Record<string, unknown>;
    users?: string[];
    /** ISO 8601. The field the dated-work sweep reads; a title date is not it. */
    due?: string;
    /** ISO 8601 or yyyy-mm-dd. With due it makes a span; yyyy-mm-dd dates are all-day. */
    start?: string;
    allDay?: boolean;
    /** Create the nest already completed. The nest must be completable; projects use fields['project.status'] instead. */
    completed?: boolean;
    /** Role or circle id to proxy-assign the new nest to. */
    proxyAssign?: string;
  }): Promise<Nest> {
    return this.fetch<Nest>("/nests", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /**
   * Create one or more roles in a circle using the self-organization endpoint.
   * Supports inline accountabilities and domains arrays.
   * Uses POST /workspaces/:workspaceId/circles/:circleId/roles
   */
  async createRolesInCircle(
    workspaceId: string,
    circleId: string,
    roles: Array<{
      title: string;
      purpose?: string;
      description?: string;
      labels?: string[];
      fields?: Record<string, unknown>;
      users?: string[];
      accountabilities?: string[];
      domains?: string[];
    }>
  ): Promise<Nest | Nest[]> {
    const body = roles.length === 1 ? roles[0] : roles;
    return this.fetch<Nest | Nest[]>(
      `/workspaces/${workspaceId}/circles/${circleId}/roles`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    );
  }

  /**
   * Create one or more circles in a workspace using the self-organization endpoint.
   * Supports inline accountabilities and domains arrays.
   * Uses POST /workspaces/:workspaceId/circles
   */
  async createCircles(
    workspaceId: string,
    circles: Array<{
      title: string;
      purpose?: string;
      description?: string;
      parentId?: string;
      labels?: string[];
      fields?: Record<string, unknown>;
      users?: string[];
      accountabilities?: string[];
      domains?: string[];
    }>
  ): Promise<Nest | Nest[]> {
    const body = circles.length === 1 ? circles[0] : circles;
    return this.fetch<Nest | Nest[]>(
      `/workspaces/${workspaceId}/circles`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    );
  }

  async updateNest(
    nestId: string,
    updates: NestUpdates
  ): Promise<Nest> {
    return this.fetch<Nest>(`/nests/${nestId}`, {
      method: "PATCH",
      body: JSON.stringify(updates),
    });
  }

  /**
   * Update a role using the self-organization endpoint.
   * Supports inline accountabilities and domains arrays.
   * Uses PATCH /workspaces/:workspaceId/roles/:roleId
   */
  async updateRole(
    workspaceId: string,
    roleId: string,
    updates: {
      title?: string;
      purpose?: string;
      description?: string;
      parentId?: string;
      labels?: string[];
      users?: string[];
      fields?: Record<string, unknown>;
      data?: Record<string, unknown>;
      due?: string | null;
      accountabilities?: string[];
      domains?: string[];
    }
  ): Promise<Nest> {
    return this.fetch<Nest>(
      `/workspaces/${workspaceId}/roles/${roleId}`,
      {
        method: "PATCH",
        body: JSON.stringify(updates),
      }
    );
  }

  /**
   * Update a circle using the self-organization endpoint.
   * Supports inline accountabilities and domains arrays.
   * Uses PATCH /workspaces/:workspaceId/circles/:circleId
   */
  async updateCircle(
    workspaceId: string,
    circleId: string,
    updates: {
      title?: string;
      purpose?: string;
      description?: string;
      parentId?: string;
      labels?: string[];
      users?: string[];
      fields?: Record<string, unknown>;
      data?: Record<string, unknown>;
      due?: string | null;
      accountabilities?: string[];
      domains?: string[];
    }
  ): Promise<Nest> {
    return this.fetch<Nest>(
      `/workspaces/${workspaceId}/circles/${circleId}`,
      {
        method: "PATCH",
        body: JSON.stringify(updates),
      }
    );
  }

  /**
   * Deletes exactly that nest. On a recurring item the body carries `restoreId` and,
   * while the series carries on, a `recurring_series` hint naming the series routes.
   */
  async deleteNest(nestId: string): Promise<DeleteNestResponse> {
    return this.fetch<DeleteNestResponse>(`/nests/${nestId}`, {
      method: "DELETE",
    });
  }

  /**
   * Search within one nest's subtree. This is where a hint's `query.url` points, so a
   * caller following a sibling query lands here.
   */
  async searchNest(
    nestId: string,
    search: string,
    options?: NestrReadOptions
  ): Promise<Nest[]> {
    const params = new URLSearchParams({ search });
    NestrClient.appendReadParams(params, options);

    return this.fetch<Nest[]>(`/nests/${nestId}/search?${params}`);
  }

  // ============ FILE ATTACHMENTS ============

  /**
   * List file attachments on a nest (a comment id works too — files are keyed
   * by nestId). Wraps GET /nests/:id/files, which returns { status, data: [...] };
   * this unwraps to the metadata array.
   */
  async getNestFiles(
    nestId: string,
    options?: { context?: string; search?: string }
  ): Promise<NestFileMeta[]> {
    return (await this.listNestFiles(nestId, options)).files;
  }

  /** As getNestFiles, keeping the response's hints. */
  async listNestFiles(
    nestId: string,
    options?: { context?: string; search?: string }
  ): Promise<NestFileList> {
    const params = new URLSearchParams();
    // The group id the uploading field set. Without it the listing is every
    // attachment on the nest, which for a workspace root is not what a caller
    // asking about context documents wants.
    if (options?.context) params.set("context", options.context);
    // Filters to the documents whose extracted text matches, each gaining a
    // `matches` array. Scored server-side: the largest context document in
    // production is over half a million characters.
    if (options?.search) params.set("search", options.search);
    const query = params.toString();
    const response = await this.fetch<{ status: string; data: NestFileMeta[]; hints?: Array<Record<string, unknown>> }>(
      `/nests/${nestId}/files${query ? `?${query}` : ""}`
    );
    return { files: response.data, hints: response.hints ?? [] };
  }

  /**
   * Read a context document's extracted text rather than its bytes. Whole when
   * it fits, otherwise a slice carrying `nextOffset` to continue from.
   *
   * Only resolves for files whose text was extracted on upload, so this is a
   * representation that can be unavailable rather than a conversion that always
   * works; anything else errors.
   */
  async getNestFileText(
    nestId: string,
    fileId: string,
    offset?: number
  ): Promise<NestFileText> {
    const params = new URLSearchParams({ as: "text" });
    // != null, not truthiness: offset 0 is a real value. It happens to match
    // the server default today, so this is a footgun rather than a bug, but the
    // day "absent" and "0" mean different things it would be a silent one.
    if (offset != null) params.set("offset", String(offset));
    const response = await this.fetch<{ status: string; data: NestFileText }>(
      `/nests/${nestId}/files/${fileId}?${params.toString()}`
    );
    return response.data;
  }

  /**
   * Read a single file attachment, including its base64-encoded contents.
   * Wraps GET /nests/:id/files/:fileId, which returns { status, data }; this
   * unwraps to the file object with dataBase64.
   */
  async getNestFile(nestId: string, fileId: string): Promise<NestFile> {
    const response = await this.fetch<{ status: string; data: NestFile }>(
      `/nests/${nestId}/files/${fileId}`
    );
    return response.data;
  }

  /**
   * Upload a file and attach it to a nest (a comment id works too). Wraps
   * POST /nests/:id/files with a JSON body { name, contentType, dataBase64 },
   * which returns { status, data }; this unwraps to the new file's descriptor
   * (metadata only, no bytes).
   */
  async createNestFile(
    nestId: string,
    file: { name: string; contentType: string; dataBase64: string; inline?: boolean }
  ): Promise<NestFileMeta> {
    const response = await this.fetch<{ status: string; data: NestFileMeta }>(
      `/nests/${nestId}/files`,
      { method: "POST", body: JSON.stringify(file) }
    );
    return response.data;
  }

  /**
   * Get a single-use URL that accepts one file's raw bytes. Wraps
   * POST /nests/:id/files/upload-url, which returns { status, data }.
   */
  async createNestFileUploadUrl(
    nestId: string,
    file: { name: string; contentType: string; inline?: boolean }
  ): Promise<NestFileUploadUrl> {
    const response = await this.fetch<{ status: string; data: NestFileUploadUrl }>(
      `/nests/${nestId}/files/upload-url`,
      { method: "POST", body: JSON.stringify(file) }
    );
    return response.data;
  }

  /**
   * Remove a file attachment from a nest (a comment id works too). Wraps
   * DELETE /nests/:id/files/:fileId.
   */
  async deleteNestFile(nestId: string, fileId: string): Promise<NestFileMeta | undefined> {
    // A Nestr file answers { status }; a storage file { status, data } saying it was unlinked.
    const response = await this.fetch<{ status?: string; data?: NestFileMeta }>(
      `/nests/${nestId}/files/${fileId}`,
      { method: "DELETE" }
    );
    return response?.data;
  }

  // ============ POSTS/COMMENTS ============


  /**
   * Wraps GET /nests/:id/posts. Deliberately NOT unwrapped to `data`: the route
   * carries an unread_posts hint alongside it when the caller is user-scoped, and
   * `meta` for paging. Unwrapping would throw both away.
   */
  async getNestPosts(
    nestId: string,
    options?: { depth?: number | "all"; unread?: boolean; limit?: number; page?: number; sort?: string }
  ): Promise<PostsEnvelope> {
    const params = new URLSearchParams();
    if (options?.depth !== undefined) params.set("depth", options.depth.toString());
    if (options?.unread !== undefined) params.set("unread", String(options.unread));

    if (options?.limit !== undefined) params.set("limit", String(options.limit));
    if (options?.page !== undefined) params.set("page", String(options.page));
    if (options?.sort !== undefined) params.set("sort", options.sort);

    const query = params.toString();
    return this.fetch<PostsEnvelope>(`/nests/${nestId}/posts${query ? `?${query}` : ""}`);
  }

  async createPost(
    nestId: string,
    body: string,
    options?: { labels?: string[] }
  ): Promise<Post> {
    return this.fetch<Post>(`/nests/${nestId}/posts`, {
      method: "POST",
      body: JSON.stringify({
        body,
        parentId: nestId,
        ...(options?.labels !== undefined ? { labels: options.labels } : {}),
      }),
    });
  }

  // ============ DIRECT MESSAGES ============
  //
  // A thread is the unit and its id is the whole address. The space that holds a pair's
  // threads is a storage detail the API does not expose, so nothing here carries one.
  // Posts and read markers are the ordinary Nestr ones: the DM routes delegate to the
  // shared posts handler server-side, so grants, depth and nesting behave the same here.

  async listDMs(
    options?: {
      withUser?: string;
      unread?: boolean;
      includeCompleted?: boolean;
      limit?: number;
      page?: number;
    }
  ): Promise<Record<string, unknown>[]> {
    const params = new URLSearchParams();
    if (options?.withUser) params.set("user", options.withUser);
    if (options?.unread !== undefined) params.set("unread", String(options.unread));
    if (options?.includeCompleted) params.set("includeCompleted", "true");
    if (options?.limit !== undefined) params.set("limit", String(options.limit));
    if (options?.page !== undefined) params.set("page", String(options.page));
    const query = params.toString();
    return this.fetch<Record<string, unknown>[]>(`/users/me/dm${query ? `?${query}` : ""}`);
  }

  async createDMThread(user: string, title?: string): Promise<Record<string, unknown>> {
    return this.fetch<Record<string, unknown>>("/users/me/dm", {
      method: "POST",
      body: JSON.stringify({ user, ...(title !== undefined ? { title } : {}) }),
    });
  }

  // ============ SUPPORT QUEUES ============
  //
  // A queue is a label on threads across many DM spaces, not a space itself, so these are
  // a sibling of the DM routes. They hand back thread ids, which is the whole address on
  // the DM routes: read one with getDMThread or getDMPosts.

  async listQueues(): Promise<Record<string, unknown>[]> {
    return this.fetch<Record<string, unknown>[]>("/users/me/queues");
  }

  async listQueueThreads(
    key: string,
    options?: { unread?: boolean }
  ): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    if (options?.unread !== undefined) params.set("unread", String(options.unread));
    const query = params.toString();
    return this.fetch<Record<string, unknown>>(
      `/users/me/queues/${encodeURIComponent(key)}/threads${query ? `?${query}` : ""}`
    );
  }

  async getDMThread(
    threadId: string,
    options?: { unread?: boolean }
  ): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    if (options?.unread !== undefined) params.set("unread", String(options.unread));
    const query = params.toString();
    return this.fetch<Record<string, unknown>>(
      `/users/me/dm/${threadId}${query ? `?${query}` : ""}`
    );
  }

  // The body is a partial nest, the same shape PATCH /nests/{id} takes: the keys you send
  // are the ones that change, and `users` is the participant list you want rather than a
  // pair of add/remove lists. A DM thread is a nest, so it needs no second vocabulary.
  async updateDMThread(
    threadId: string,
    body: {
      title?: string;
      // null reopens a closed conversation, true closes one. Absent leaves it alone,
      // which is why the caller passes the key through rather than a boolean.
      completed?: boolean | null;
      users?: string[];
    }
  ): Promise<Record<string, unknown>> {
    return this.fetch<Record<string, unknown>>(`/users/me/dm/${threadId}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  }

  /** Same envelope as getNestPosts: the DM route delegates to the same handler. */
  async getDMPosts(
    threadId: string,
    options?: { unread?: boolean; depth?: number | "all" }
  ): Promise<PostsEnvelope> {
    const params = new URLSearchParams();
    if (options?.unread !== undefined) params.set("unread", String(options.unread));
    if (options?.depth !== undefined) params.set("depth", options.depth.toString());
    const query = params.toString();
    return this.fetch<PostsEnvelope>(
      `/users/me/dm/${threadId}/posts${query ? `?${query}` : ""}`
    );
  }

  async createDMPost(threadId: string, body: string): Promise<Post> {
    return this.fetch<Post>(`/users/me/dm/${threadId}/posts`, {
      method: "POST",
      body: JSON.stringify({ body }),
    });
  }

  // The read marker lives on the post's context nest and never moves backwards, so this
  // is safe to call out of order and works for any post, not only a DM.
  async markPostRead(postId: string): Promise<Record<string, unknown>> {
    return this.fetch<Record<string, unknown>>(`/posts/${postId}/read`, { method: "POST" });
  }

  /**
   * Whether this bearer may send agent email at all: a live agent run of a
   * workspace with "Agents may email members" on. Nestr answers with the same
   * check the send runs. Used to decide whether to list nestr_send_email.
   */
  async isAgentEmailAvailable(): Promise<boolean> {
    const body = await this.fetch<{ data?: { available?: boolean }; available?: boolean }>("/agents/runs/email");
    const data = (body as { data?: { available?: boolean } })?.data ?? (body as { available?: boolean });
    return data?.available === true;
  }

  // An agent run emails workspace members (POST /agents/runs/email). Only a run's own
  // dispatch token is accepted; Nestr resolves and gates every recipient, fetches a
  // forwarded email itself, and sends from its own mail.
  async sendAgentEmail(input: {
    to: string[];
    subject: string;
    body?: string;
    forward?: { connectionId?: string; messageId: string };
  }): Promise<Record<string, unknown>> {
    const response = await this.fetch<{ data?: Record<string, unknown> }>("/agents/runs/email", {
      method: "POST",
      // Nestr may fetch the original and then mail each recipient in turn.
      timeoutMs: 90000,
      body: JSON.stringify({
        to: input.to,
        subject: input.subject,
        body: input.body ?? "",
        ...(input.forward ? { forward: input.forward } : {}),
      }),
    });
    return response?.data ?? {};
  }

  // suppressStatusMessage always rides along: whoever called this tool is told to say a
  // human is coming, so the canned confirmation on the thread would be the same news
  // twice. It is a request, not an instruction. Nestr grants it only while an agent
  // reply to that same thread is pending, so a client whose answer lands somewhere else
  // (this server also runs outside the Nestradamus runtime) leaves the thread with the
  // confirmation it needs. The response says which way it went.
  // Unwrapped to `data`, unlike its DM siblings: the caller reads flags off this
  // (alreadyQueued, statusMessagePosted) and reading them off the envelope silently
  // yielded undefined every time, so the already-queued branch never fired.
  async escalateDMThread(threadId: string, reason?: string): Promise<Record<string, unknown>> {
    const body: Record<string, unknown> = { suppressStatusMessage: true };
    if (reason) body.reason = reason;
    const response = await this.fetch<{ data?: Record<string, unknown> }>(
      `/users/me/dm/${threadId}/escalate`,
      { method: "POST", body: JSON.stringify(body) },
    );
    return response?.data ?? {};
  }

  // ============ CIRCLES & ROLES ============

  async listCircles(
    workspaceId: string,
    options?: { sort?: string; limit?: number; page?: number; cleanText?: boolean }
  ): Promise<Role[]> {
    const params = new URLSearchParams();
    if (options?.sort) params.set("sort", options.sort);
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.page) params.set("page", options.page.toString());
    if (options?.cleanText) params.set("cleanText", "true");

    const query = params.toString();
    return this.fetch<Role[]>(
      `/workspaces/${workspaceId}/circles${query ? `?${query}` : ""}`
    );
  }

  async getCircle(
    workspaceId: string,
    circleId: string,
    cleanText = false
  ): Promise<Role> {
    const params = cleanText ? "?cleanText=true" : "";
    return this.fetch<Role>(
      `/workspaces/${workspaceId}/circles/${circleId}${params}`
    );
  }

  async getCircleRoles(
    workspaceId: string,
    circleId: string,
    options?: { sort?: string; limit?: number; page?: number; cleanText?: boolean }
  ): Promise<Role[]> {
    const params = new URLSearchParams();
    if (options?.sort) params.set("sort", options.sort);
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.page) params.set("page", options.page.toString());
    if (options?.cleanText) params.set("cleanText", "true");

    const query = params.toString();
    return this.fetch<Role[]>(
      `/workspaces/${workspaceId}/circles/${circleId}/roles${query ? `?${query}` : ""}`
    );
  }

  // The members of a nest. The API decides what that means by the nest's label:
  // a circle answers with its circle members, any other nest with the people it
  // is assigned to. meta.source in the response says which.
  async getNestMembers(
    nestId: string,
    options?: {
      includeSubCircles?: boolean;
      includeSuspended?: boolean;
      limit?: number;
      after?: string;
    }
  ): Promise<NestMembersEnvelope> {
    const params = new URLSearchParams();
    if (options?.includeSubCircles) params.set("includeSubCircles", "true");
    if (options?.includeSuspended) params.set("includeSuspended", "true");
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.after) params.set("after", options.after);

    const query = params.toString();
    return this.fetch<NestMembersEnvelope>(
      `/nests/${encodeURIComponent(nestId)}/members${query ? `?${query}` : ""}`
    );
  }

  // AI usage per role for one month. `mine` limits it to the roles the calling
  // agent fills.
  async getAiUsage(
    workspaceId: string,
    options?: { month?: string; roleId?: string; circleId?: string; mine?: boolean }
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (options?.month) params.set("month", options.month);
    if (options?.roleId) params.set("roleId", options.roleId);
    if (options?.circleId) params.set("circleId", options.circleId);
    if (options?.mine) params.set("mine", "true");
    const query = params.toString();
    return this.fetch<unknown>(
      `/workspaces/${encodeURIComponent(workspaceId)}/ai-usage${query ? `?${query}` : ""}`
    );
  }

  // ============ CAPACITY ============

  async getCapacity(workspaceId: string, query: CapacityQuery = {}): Promise<unknown> {
    return this.fetch<unknown>(`/workspaces/${encodeURIComponent(workspaceId)}/insights/capacity${queryString(query)}`);
  }

  async getMyCapacity(query: CapacityQuery = {}): Promise<unknown> {
    return this.fetch<unknown>(`/users/me/capacity${queryString(query)}`);
  }

  async setCapacityState(value: string | null, workspaceId?: string): Promise<unknown> {
    return this.fetch<unknown>("/users/me/capacity-state", {
      method: "PUT",
      body: JSON.stringify({ workspaceId, value }),
    });
  }

  async getAvailability(workspaceId: string, userId: string): Promise<{ status: string; data?: Partial<Availability> }> {
    return this.fetch(availabilityPath(workspaceId, userId));
  }

  async setAvailability(workspaceId: string, userId: string, lists: Availability): Promise<unknown> {
    return this.fetch<unknown>(availabilityPath(workspaceId, userId), {
      method: "PATCH",
      body: JSON.stringify(lists),
    });
  }

  async listAllocations(nestId: string): Promise<unknown> {
    return this.fetch<unknown>(`/nests/${encodeURIComponent(nestId)}/allocations`);
  }

  async createAllocation(nestId: string, fields: AllocationFields): Promise<unknown> {
    return this.fetch<unknown>(`/nests/${encodeURIComponent(nestId)}/allocations`, {
      method: "POST",
      body: JSON.stringify(fields),
    });
  }

  async updateAllocation(nestId: string, allocationId: string, fields: AllocationFields): Promise<unknown> {
    return this.fetch<unknown>(
      `/nests/${encodeURIComponent(nestId)}/allocations/${encodeURIComponent(allocationId)}`,
      { method: "PATCH", body: JSON.stringify(fields) }
    );
  }

  async removeAllocation(nestId: string, allocationId: string): Promise<unknown> {
    return this.fetch<unknown>(
      `/nests/${encodeURIComponent(nestId)}/allocations/${encodeURIComponent(allocationId)}`,
      { method: "DELETE" }
    );
  }

  async listRoles(
    workspaceId: string,
    options?: NestrReadOptions
  ): Promise<Role[]> {
    const params = new URLSearchParams();
    NestrClient.appendReadParams(params, options);

    const query = params.toString();
    return this.fetch<Role[]>(
      `/workspaces/${workspaceId}/roles${query ? `?${query}` : ""}`
    );
  }

  // The roles a person actually fills, as opposed to the roles that exist around
  // them. Naming another user needs a workspace to scope the lookup; asking about
  // yourself answers across every workspace you are an active member of. The
  // cross-workspace route needs a single-user-scoped token, so a workspace API key
  // must go through the workspaceId + userId form.
  async listUserRoles(
    options?: { workspaceId?: string; userId?: string; cleanText?: boolean }
  ): Promise<Role[]> {
    const params = new URLSearchParams();
    if (options?.cleanText) params.set("cleanText", "true");
    const query = params.toString();

    const path = options?.workspaceId && options?.userId
      ? `/workspaces/${options.workspaceId}/users/${options.userId}/roles`
      : "/users/me/roles";

    return this.fetch<Role[]>(`${path}${query ? `?${query}` : ""}`);
  }

  // ============ USERS ============

  async listUsers(
    workspaceId: string,
    options?: {
      search?: string;
      agents?: "only" | "exclude";
      limit?: number;
      page?: number;
      includeSuspended?: boolean;
      label?: string;
    }
  ): Promise<User[]> {
    const params = new URLSearchParams();
    if (options?.search) params.set("search", options.search);
    if (options?.label) params.set("label", options.label);
    if (options?.agents) params.set("agents", options.agents);
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.page) params.set("page", options.page.toString());
    if (options?.includeSuspended) params.set("includeSuspended", "true");

    const query = params.toString();
    return this.fetch<User[]>(
      `/workspaces/${workspaceId}/users${query ? `?${query}` : ""}`
    );
  }

  async getUser(workspaceId: string, userId: string): Promise<User> {
    return this.fetch<User>(`/workspaces/${workspaceId}/users/${userId}`);
  }

  async addWorkspaceUser(
    workspaceId: string,
    options: { username: string; fullName?: string; language?: string }
  ): Promise<User> {
    return this.fetch<User>(`/workspaces/${workspaceId}/users`, {
      method: "POST",
      body: JSON.stringify({
        username: options.username,
        ...(options.fullName || options.language
          ? {
              profile: {
                ...(options.fullName ? { fullName: options.fullName } : {}),
                ...(options.language ? { language: options.language } : {}),
              },
            }
          : {}),
      }),
    });
  }

  // ============ USER LABELS ============

  // Labels and field values are set on the member itself, as PATCH
  // /workspaces/:workspaceId/users/:userId with `labels` and `fields`, the same shape a nest
  // write takes. `labels` is the whole set, so adding or removing one means reading the set
  // first; setting field values needs no read.
  private memberPath(workspaceId: string, userId: string): string {
    return `/workspaces/${workspaceId}/users/${encodeURIComponent(userId)}`;
  }

  private userLabelShortId(workspaceId: string, labelId: string): string {
    const prefix = `${workspaceId}:`;
    return labelId.startsWith(prefix) ? labelId.slice(prefix.length) : labelId;
  }

  // Fields keyed by code or id become the `<label>.<field>` keys the member route takes.
  private userLabelFieldBody(short: string, fields: Record<string, unknown>): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      body[key.startsWith(`${short}.`) ? key : `${short}.${key}`] = value;
    }
    return body;
  }

  private async readMemberLabels(workspaceId: string, userId: string): Promise<UserLabelState> {
    const res = await this.fetch<{ status: string; data: UserLabelState }>(
      this.memberPath(workspaceId, userId)
    );
    return { labels: res.data?.labels ?? [], fields: res.data?.fields ?? {} };
  }

  private async patchMemberLabels(
    workspaceId: string,
    userId: string,
    body: Record<string, unknown>
  ): Promise<UserLabelState> {
    const res = await this.fetch<{ status: string; data: UserLabelState }>(
      this.memberPath(workspaceId, userId),
      { method: "PATCH", body: JSON.stringify(body) }
    );
    return { labels: res.data?.labels ?? [], fields: res.data?.fields ?? {} };
  }

  // Key order in a fields object is not meaningful, so it is sorted before comparing.
  private static stableState(state: UserLabelState): string {
    const fields = Object.keys(state.fields)
      .sort()
      .map((key) => [key, state.fields[key]]);
    return JSON.stringify({ labels: [...state.labels].sort(), fields });
  }

  private userLabelResult(
    userId: string,
    label: string,
    before: UserLabelState,
    after: UserLabelState
  ): UserLabelResult {
    return {
      status: "success",
      data: {
        userId,
        label,
        changed: NestrClient.stableState(before) !== NestrClient.stableState(after),
        labels: after.labels,
        fields: after.fields,
      },
    };
  }

  /** Put a label on a member, optionally setting its field values. */
  async addUserLabel(
    workspaceId: string,
    userId: string,
    labelId: string,
    fields?: Record<string, unknown>
  ): Promise<UserLabelResult> {
    const short = this.userLabelShortId(workspaceId, labelId);
    const before = await this.readMemberLabels(workspaceId, userId);
    // A label the member already holds is left exactly as it is, fields included, which is what
    // the dedicated add route used to answer. Editing values is update_user_label_fields.
    if (before.labels.includes(short)) {
      return this.userLabelResult(userId, short, before, before);
    }
    const body: Record<string, unknown> = { labels: [...before.labels, short] };
    if (fields !== undefined) body.fields = this.userLabelFieldBody(short, fields);
    const after = await this.patchMemberLabels(workspaceId, userId, body);
    return this.userLabelResult(userId, short, before, after);
  }

  /** Take a label off a member. Field values are kept, hidden. */
  async removeUserLabel(workspaceId: string, userId: string, labelId: string): Promise<UserLabelResult> {
    const short = this.userLabelShortId(workspaceId, labelId);
    const before = await this.readMemberLabels(workspaceId, userId);
    if (!before.labels.includes(short)) {
      return this.userLabelResult(userId, short, before, before);
    }
    const after = await this.patchMemberLabels(workspaceId, userId, {
      labels: before.labels.filter((held) => held !== short),
    });
    return this.userLabelResult(userId, short, before, after);
  }

  /** Set field values of a label the member holds. Only the given fields change. */
  async updateUserLabelFields(
    workspaceId: string,
    userId: string,
    labelId: string,
    fields: Record<string, unknown>
  ): Promise<UserLabelResult> {
    const short = this.userLabelShortId(workspaceId, labelId);
    const before = await this.readMemberLabels(workspaceId, userId);
    const after = await this.patchMemberLabels(workspaceId, userId, {
      fields: this.userLabelFieldBody(short, fields),
    });
    return this.userLabelResult(userId, short, before, after);
  }

  /** Audit trail of one user label across the workspace's people, newest first. Admin only. */
  async getLabelActivity(
    workspaceId: string,
    labelId: string,
    options?: { userId?: string; limit?: number }
  ): Promise<{ status: string; data: UserLabelActivityItem[] }> {
    const params = new URLSearchParams();
    if (options?.userId) params.set("userId", options.userId);
    if (options?.limit !== undefined) params.set("limit", options.limit.toString());
    const query = params.toString();
    // The short id, as the write tools send: the API takes either form, and asking for the one
    // the label routes hand back keeps the four label tools from relying on that.
    const short = this.userLabelShortId(workspaceId, labelId);
    return this.fetch<{ status: string; data: UserLabelActivityItem[] }>(
      `/workspaces/${workspaceId}/labels/${encodeURIComponent(short)}/activity${query ? `?${query}` : ""}`
    );
  }

  // ============ LABELS ============

  async listLabels(
    workspaceId: string,
    options?: { search?: string; limit?: number; page?: number }
  ): Promise<Label[]> {
    const params = new URLSearchParams();
    if (options?.search) params.set("search", options.search);
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.page) params.set("page", options.page.toString());

    const query = params.toString();
    return this.fetch<Label[]>(
      `/workspaces/${workspaceId}/labels${query ? `?${query}` : ""}`
    );
  }

  async getLabel(workspaceId: string, labelId: string): Promise<Label> {
    return this.fetch<Label>(`/workspaces/${workspaceId}/labels/${labelId}`);
  }

  /**
   * Create a workspace label. Workspace admin only on the API side.
   */
  async createWorkspaceLabel(
    workspaceId: string,
    data: {
      _id?: string;
      title: string;
      group?: string;
      properties?: Record<string, unknown>;
      fields?: Record<string, unknown>[];
      applicableTo?: string[];
      userFields?: Record<string, unknown>[];
    }
  ): Promise<Label> {
    return this.fetch<Label>(`/workspaces/${workspaceId}/labels`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /**
   * Edit a workspace-owned label. Send only what changes. Workspace admin only.
   */
  async updateWorkspaceLabel(
    workspaceId: string,
    labelId: string,
    data: Record<string, unknown>
  ): Promise<Label> {
    return this.fetch<Label>(`/workspaces/${workspaceId}/labels/${labelId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  /**
   * Delete a workspace-owned label. Workspace admin only.
   */
  async deleteWorkspaceLabel(
    workspaceId: string,
    labelId: string
  ): Promise<{ status: string; data?: { _id: string; deleted: boolean } }> {
    return this.fetch<{ status: string; data?: { _id: string; deleted: boolean } }>(
      `/workspaces/${workspaceId}/labels/${labelId}`,
      { method: "DELETE" }
    );
  }

  // ============ INSIGHTS ============

  async getInsights(
    workspaceId: string,
    options?: {
      includeSubCircles?: boolean; userId?: string; nestId?: string; from?: string; to?: string; endDate?: string;
    }
  ): Promise<{ status: string; meta?: InsightsMeta; data: Insight[] }> {
    const params = new URLSearchParams();
    if (options?.includeSubCircles !== undefined) {
      params.set("includeSubCircles", options.includeSubCircles.toString());
    }
    if (options?.userId) params.set("userId", options.userId);
    if (options?.nestId) params.set("nestId", options.nestId);
    if (options?.from) params.set("from", options.from);
    if (options?.to) params.set("to", options.to);
    if (options?.endDate) params.set("endDate", options.endDate);

    const query = params.toString();
    return this.fetch<{ status: string; meta?: InsightsMeta; data: Insight[] }>(
      `/workspaces/${workspaceId}/insights${query ? `?${query}` : ""}`
    );
  }

  async getInsight(
    workspaceId: string,
    metricId: string,
    options?: { from?: string; to?: string }
  ): Promise<{ status: string; meta?: InsightsMeta; data: Insight }> {
    const params = new URLSearchParams();
    if (options?.from) params.set("from", options.from);
    if (options?.to) params.set("to", options.to);
    const query = params.toString();
    return this.fetch<{ status: string; meta?: InsightsMeta; data: Insight }>(
      `/workspaces/${workspaceId}/insights/${metricId}${query ? `?${query}` : ""}`
    );
  }

  async getInsightHistory(
    workspaceId: string,
    metricId: string,
    options?: { from?: string; to?: string; limit?: number; nestId?: string; userId?: string }
  ): Promise<unknown[]> {
    const params = new URLSearchParams();
    if (options?.from) params.set("from", options.from);
    if (options?.to) params.set("to", options.to);
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.nestId) params.set("nestId", options.nestId);
    if (options?.userId) params.set("userId", options.userId);

    const query = params.toString();
    return this.fetch<unknown[]>(
      `/workspaces/${workspaceId}/insights/${metricId}/history${query ? `?${query}` : ""}`
    );
  }

  async compareInsightCircles(
    workspaceId: string,
    metricId: string,
    options?: { parentNestId?: string; from?: string; to?: string; includeSubCircles?: boolean }
  ): Promise<{ status: string; meta?: InsightsMeta; data: unknown[] }> {
    const params = new URLSearchParams();
    if (options?.parentNestId) params.set("parentNestId", options.parentNestId);
    if (options?.from) params.set("from", options.from);
    if (options?.to) params.set("to", options.to);
    if (options?.includeSubCircles !== undefined) {
      params.set("includeSubCircles", options.includeSubCircles.toString());
    }
    const query = params.toString();
    return this.fetch<{ status: string; meta?: InsightsMeta; data: unknown[] }>(
      `/workspaces/${workspaceId}/insights/${metricId}/circles${query ? `?${query}` : ""}`
    );
  }

  // ============ DATASERIES ============

  private seriesPointsPath(nestId: string, series: string, seriesId?: string): string {
    const key = [series, seriesId].filter(Boolean).map((part) => encodeURIComponent(part as string)).join("/");
    return `/nests/${nestId}/series/${key}/points`;
  }

  /** GET /nests/:id/series. Kept enveloped: each series carries its key, current point and endpoints. */
  async listSeries(nestId: string): Promise<unknown> {
    return this.fetch<unknown>(`/nests/${nestId}/series`);
  }

  /** Kept enveloped, so meta.has_more survives. */
  async getSeriesPoints(
    nestId: string,
    series: string,
    options?: { seriesId?: string; from?: string | number; to?: string | number; limit?: number; order?: "asc" | "desc" }
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (options?.from !== undefined) params.set("from", String(options.from));
    if (options?.to !== undefined) params.set("to", String(options.to));
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.order) params.set("order", options.order);
    const query = params.toString();
    return this.fetch<unknown>(
      `${this.seriesPointsPath(nestId, series, options?.seriesId)}${query ? `?${query}` : ""}`
    );
  }

  /** Always sent as an array, so the response is one result per point. */
  async addSeriesPoints(
    nestId: string,
    series: string,
    points: Array<{ date: string | number; value: number }>,
    seriesId?: string
  ): Promise<unknown> {
    return this.fetch<unknown>(this.seriesPointsPath(nestId, series, seriesId), {
      method: "POST",
      body: JSON.stringify(points),
    });
  }

  async updateSeriesPoint(
    nestId: string,
    series: string,
    pointId: string,
    change: { date?: string | number; value?: number },
    seriesId?: string
  ): Promise<unknown> {
    return this.fetch<unknown>(`${this.seriesPointsPath(nestId, series, seriesId)}/${pointId}`, {
      method: "PATCH",
      body: JSON.stringify(change),
    });
  }

  async deleteSeriesPoint(nestId: string, series: string, pointId: string, seriesId?: string): Promise<unknown> {
    return this.fetch<unknown>(`${this.seriesPointsPath(nestId, series, seriesId)}/${pointId}`, {
      method: "DELETE",
    });
  }

  // ============ APPS ============

  async getWorkspaceApps(workspaceId: string): Promise<WorkspaceApp[]> {
    return this.fetch<WorkspaceApp[]>(`/workspaces/${workspaceId}/apps`);
  }

  // ============ INBOX (requires OAuth token) ============

  /**
   * List items in the current user's inbox.
   * Requires OAuth token (user-scoped) - does not work with workspace API keys.
   */
  async listInbox(options?: {
    completedAfter?: string;
  }): Promise<Nest[]> {
    const params = new URLSearchParams();
    if (options?.completedAfter) params.set("completedAfter", options.completedAfter);

    const query = params.toString();
    return this.fetch<Nest[]>(`/users/me/inbox${query ? `?${query}` : ""}`);
  }

  /**
   * Create a new item in the current user's inbox (quick capture).
   * Requires OAuth token (user-scoped) - does not work with workspace API keys.
   */
  async createInboxItem(data: {
    title: string;
    description?: string;
  }): Promise<Nest> {
    return this.fetch<Nest>("/users/me/inbox", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /**
   * Get a single inbox item by ID.
   * Requires OAuth token (user-scoped) - does not work with workspace API keys.
   */
  async getInboxItem(nestId: string, cleanText = false): Promise<Nest> {
    const params = cleanText ? "?cleanText=true" : "";
    return this.fetch<Nest>(`/users/me/inbox/${nestId}${params}`);
  }

  /**
   * Update an inbox item.
   * Requires OAuth token (user-scoped) - does not work with workspace API keys.
   * To move out of inbox, use nestr_update_nest to change parentId.
   */
  async updateInboxItem(
    nestId: string,
    updates: Partial<{
      title: string;
      description: string;
      completed: boolean;
      data: Record<string, unknown>;
    }>
  ): Promise<Nest> {
    return this.fetch<Nest>(`/users/me/inbox/${nestId}`, {
      method: "PATCH",
      body: JSON.stringify(updates),
    });
  }

  // ============ PERSONAL LABELS (requires OAuth token) ============

  /**
   * List the current user's personal labels.
   * Requires OAuth token (user-scoped) - does not work with workspace API keys.
   */
  async listPersonalLabels(): Promise<Label[]> {
    return this.fetch<Label[]>("/users/me/labels");
  }

  /**
   * Create a new personal label for the current user.
   * Requires OAuth token (user-scoped) - does not work with workspace API keys.
   */
  async createPersonalLabel(data: {
    title: string;
    description?: string;
    color?: string;
    icon?: string;
  }): Promise<Label> {
    return this.fetch<Label>("/users/me/labels", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /** Change a personal label's title, colour or whether it can be snoozed. */
  async updatePersonalLabel(
    labelId: string,
    data: { title?: string; color?: string; snoozable?: boolean }
  ): Promise<Label> {
    return this.fetch<Label>(`/users/me/labels/${encodeURIComponent(labelId)}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  // ============ LABEL MANAGEMENT ============

  /**
   * Add a label to a nest. The API auto-scopes personal labels
   * (e.g., 'now' becomes 'userId:now' for the authenticated user).
   */
  async addLabel(nestId: string, labelId: string): Promise<Nest> {
    return this.fetch<Nest>(`/nests/${nestId}/add_label/${labelId}`, {
      method: "PATCH",
    });
  }

  /**
   * Remove a label from a nest. The API auto-scopes personal labels
   * (e.g., 'now' removes 'userId:now' for the authenticated user).
   */
  async removeLabel(nestId: string, labelId: string): Promise<Nest> {
    return this.fetch<Nest>(`/nests/${nestId}/remove_label/${labelId}`, {
      method: "PATCH",
    });
  }

  // ============ DAILY PLAN (requires OAuth token) ============

  /**
   * Get the user's daily plan - items marked with the 'now' label.
   * Requires OAuth token (user-scoped) - does not work with workspace API keys.
   * Note: Only returns items from inbox and in-scope workspaces.
   */
  async getDailyPlan(): Promise<Nest[]> {
    return this.fetch<Nest[]>("/users/me/today");
  }

  // ============ WAITING AND DUE LISTS (requires OAuth token) ============

  /** The Waiting list: nests with the caller's 'waiting' label, snoozed ones left out. */
  async getWaitingList(): Promise<Nest[]> {
    return this.fetch<Nest[]>("/users/me/waiting");
  }

  /**
   * The Due list: what is overdue, due or snoozed, in display order. Each row is a
   * nest plus `reason`, `date` and, for a snoozed row, `label` and `hasTime`.
   */
  async getDueList(): Promise<DueRow[]> {
    return this.fetch<DueRow[]>("/users/me/due");
  }

  // ============ SCHEDULED CHANGES (requires OAuth token) ============
  // A scheduled change puts a label on, or takes it off, a nest on a chosen day or at a chosen time.
  // Snoozing is one of these: the label comes off now and goes back on then.

  async listScheduledChanges(filters: {
    nestId?: string;
    label?: string;
    status?: ScheduledChangeStatus;
    before?: string;
  } = {}): Promise<ScheduledChange[]> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined) params.set(key, value);
    }
    const query = params.toString();
    const response = await this.fetch<{ data: ScheduledChange[] }>(
      `/users/me/scheduled-changes${query ? `?${query}` : ""}`
    );
    return response.data;
  }

  async scheduleChange(data: {
    nestId: string;
    op: "addLabel" | "removeLabel";
    label: string;
    at: string;
    snooze?: boolean;
  }): Promise<ScheduledChange> {
    const response = await this.fetch<{ data: ScheduledChange }>("/users/me/scheduled-changes", {
      method: "POST",
      body: JSON.stringify(data),
    });
    return response.data;
  }

  async updateScheduledChange(changeId: string, at: string): Promise<ScheduledChange> {
    const response = await this.fetch<{ data: ScheduledChange }>(
      `/users/me/scheduled-changes/${encodeURIComponent(changeId)}`,
      { method: "PATCH", body: JSON.stringify({ at }) }
    );
    return response.data;
  }

  async cancelScheduledChange(changeId: string): Promise<ScheduledChange> {
    const response = await this.fetch<{ data: ScheduledChange }>(
      `/users/me/scheduled-changes/${encodeURIComponent(changeId)}`,
      { method: "DELETE" }
    );
    return response.data;
  }

  async applyScheduledChange(changeId: string): Promise<ScheduledChange> {
    const response = await this.fetch<{ data: ScheduledChange }>(
      `/users/me/scheduled-changes/${encodeURIComponent(changeId)}/apply`,
      { method: "POST" }
    );
    return response.data;
  }

  // ============ REORDER ============

  /**
   * Reorder a nest by positioning it before or after another nest.
   * Updates searchOrder (and order if both nests share the same parent).
   */
  async reorderNest(
    nestId: string,
    position: "before" | "after",
    relatedNestId: string
  ): Promise<Nest & { searchOrder?: number; order?: number }> {
    const response = await this.fetch<{ status: string; data: Nest & { searchOrder?: number; order?: number } }>(
      `/nests/${nestId}/reorder/${position}/${relatedNestId}`,
      { method: "PATCH" }
    );
    return response.data;
  }

  /**
   * Bulk reorder nests by providing an array of nest IDs in the desired order.
   * Updates searchOrder for all nests and order for nests sharing the same parent.
   */
  async bulkReorder(
    workspaceId: string,
    nestIds: string[]
  ): Promise<Array<Nest & { searchOrder?: number; order?: number }>> {
    const response = await this.fetch<{ status: string; data: Array<Nest & { searchOrder?: number; order?: number }> }>(
      `/workspaces/${workspaceId}/reorder`,
      {
        method: "PATCH",
        body: JSON.stringify(nestIds),
      }
    );
    return response.data;
  }

  /**
   * Reorder a single inbox item by positioning it before or after another inbox item.
   * Requires OAuth token.
   */
  async reorderInboxItem(
    nestId: string,
    position: "before" | "after",
    relatedNestId: string
  ): Promise<Nest & { searchOrder?: number; order?: number }> {
    const response = await this.fetch<{ status: string; data: Nest & { searchOrder?: number; order?: number } }>(
      `/users/me/inbox/${nestId}/reorder/${position}/${relatedNestId}`,
      { method: "PATCH" }
    );
    return response.data;
  }

  /**
   * Reorder inbox items by providing an array of item IDs in the desired order.
   * Requires OAuth token.
   */
  async reorderInbox(
    nestIds: string[]
  ): Promise<Array<Nest & { searchOrder?: number; order?: number }>> {
    const response = await this.fetch<{ status: string; data: Array<Nest & { searchOrder?: number; order?: number }> }>(
      "/users/me/inbox/reorder",
      {
        method: "PATCH",
        body: JSON.stringify(nestIds),
      }
    );
    return response.data;
  }

  /**
   * Reorder the daily plan (the Today list) by providing an array of item IDs in the desired order.
   * Requires OAuth token.
   */
  async reorderDailyPlan(
    nestIds: string[]
  ): Promise<Array<Nest & { searchOrder?: number }>> {
    const response = await this.fetch<{ status: string; data: Array<Nest & { searchOrder?: number }> }>(
      "/users/me/today/reorder",
      {
        method: "PATCH",
        body: JSON.stringify(nestIds),
      }
    );
    return response.data;
  }

  /**
   * Reorder a single daily plan item by positioning it before or after another item on that list.
   * Requires OAuth token.
   */
  async reorderDailyPlanItem(
    nestId: string,
    position: "before" | "after",
    relatedNestId: string
  ): Promise<Nest & { searchOrder?: number }> {
    const response = await this.fetch<{ status: string; data: Nest & { searchOrder?: number } }>(
      `/users/me/today/${nestId}/reorder/${position}/${relatedNestId}`,
      { method: "PATCH" }
    );
    return response.data;
  }

  // ============ SCHEDULE / RECURRENCE ============

  /**
   * Set or remove a nest's recurrence rule, wrapping the `scheduleSetRecurrence`
   * Meteor method behind `PATCH nests/:id/recurrence`.
   *
   * Setting a rule creates no nests. Occurrences are computed from the rule and
   * stay virtual until something touches one, at which point that occurrence
   * alone becomes a real nest carrying `recurrence.seriesId`. The response is the
   * stored rule and nothing else; there is no count of generated instances.
   *
   * `rrule: null` removes recurrence: future occurrences stop, and anything that
   * had already been materialized is kept, detached from the series.
   */
  async setRecurrence(
    nestId: string,
    rrule: string | null
  ): Promise<{ rrule: string } | { removed: true }> {
    const response = await this.fetch<{
      status: string;
      data: { rrule: string } | { removed: true };
    }>(`/nests/${nestId}/recurrence`, {
      method: "PATCH",
      body: JSON.stringify({ rrule }),
    });
    return response.data;
  }

  /**
   * One page of a series' occurrences, wrapping `GET nests/:id/recurrence`.
   *
   * The list is a union of materialized occurrences and virtual ones. The virtual
   * ones exist only as instants of the rule, so no search or children listing can
   * find them; this is the only way to see them at all.
   *
   * Cursor-paged, not page-paged: a rule with no COUNT and no UNTIL produces
   * occurrences forever, so there is no total and the route reports none. Feed
   * `nextCursor` back as `cursor` while `hasMore` is true.
   *
   * `nestId` may be the series or any occurrence of it; both resolve to the same
   * series.
   */
  async listOccurrences(
    nestId: string,
    options?: { direction?: "future" | "past"; cursor?: string | number; limit?: number }
  ): Promise<OccurrencePage> {
    const params = new URLSearchParams();
    if (options?.direction !== undefined) params.set("direction", options.direction);
    if (options?.cursor !== undefined) params.set("cursor", String(options.cursor));
    if (options?.limit !== undefined) params.set("limit", String(options.limit));

    const query = params.toString();
    const response = await this.fetch<{ status: string; data: OccurrencePage }>(
      `/nests/${nestId}/recurrence${query ? `?${query}` : ""}`
    );
    return response.data;
  }

  /**
   * Skip one occurrence, or cut the series there, wrapping
   * `DELETE nests/:id/recurrence/:instant`.
   *
   * Scope `occurrence` (the default, sent as no query) excludes the instant and
   * never ends the series. Scope `following` deletes it and every later one and
   * answers with a `restoreId`; restoring it brings back that nest only.
   *
   * `instant` is epoch milliseconds and must be one the series has; anything else
   * is refused with 422.
   */
  async skipOccurrence(
    nestId: string,
    instant: number,
    scope?: OccurrenceScope
  ): Promise<SkippedOccurrence | DeletedFollowingOccurrences> {
    const query = scope === "following" ? "?scope=following" : "";
    const response = await this.fetch<{
      status: string;
      data: SkippedOccurrence | DeletedFollowingOccurrences;
    }>(`/nests/${nestId}/recurrence/${instant}${query}`, { method: "DELETE" });
    return response.data;
  }

  /**
   * Edit one occurrence, wrapping `PATCH nests/:id/recurrence/:instant`.
   *
   * Materializes the occurrence if it is still virtual, then applies `updates` to
   * it; an empty body only materializes. Not all-or-nothing: a refused edit leaves
   * the occurrence materialized. Answers with the nest, whose `_id` every other
   * nest route takes from then on.
   */
  async updateOccurrence(
    nestId: string,
    instant: number,
    updates: NestUpdates
  ): Promise<Nest> {
    const body = await this.fetch<Nest | { status: string; data: Nest }>(
      `/nests/${nestId}/recurrence/${instant}`,
      { method: "PATCH", body: JSON.stringify(updates) }
    );
    // A nest carries its own `data` store, so tell the envelope apart by `_id`.
    const isEnvelope = body && typeof body === "object" && !("_id" in body) && "data" in body;
    return (isEnvelope ? (body as { data: Nest }).data : body) as Nest;
  }

  /**
   * Delete a whole series, wrapping `DELETE nests/:id/recurrence`: the series nest
   * and every live occurrence, past ones included. To stop repeating and keep the
   * nests, use `setRecurrence(nestId, null)` instead.
   */
  async deleteSeries(nestId: string): Promise<DeletedSeries> {
    const response = await this.fetch<{ status: string; data: DeletedSeries }>(
      `/nests/${nestId}/recurrence`,
      { method: "DELETE" }
    );
    return response.data;
  }

  // ============ TENSIONS ============

  async createTension(
    nestId: string,
    data: { title: string; description?: string; fields?: Record<string, unknown> }
  ): Promise<Tension> {
    return this.fetch<Tension>(`/nests/${nestId}/tensions`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async getTension(
    nestId: string,
    tensionId: string,
    options?: { cleanText?: boolean }
  ): Promise<Tension> {
    const params = new URLSearchParams();
    if (options?.cleanText) params.set("cleanText", "true");
    const query = params.toString();
    return this.fetch<Tension>(
      `/nests/${nestId}/tensions/${tensionId}${query ? `?${query}` : ""}`
    );
  }

  async listTensions(
    nestId: string,
    search?: string,
    options?: { sort?: string; limit?: number; page?: number; cleanText?: boolean }
  ): Promise<Tension[]> {
    const params = new URLSearchParams();
    if (search) params.set("search", search);
    // The API sorts via the `sort` query param (an `order` param is ignored).
    if (options?.sort) params.set("sort", options.sort);
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.page) params.set("page", options.page.toString());
    if (options?.cleanText) params.set("cleanText", "true");
    const query = params.toString();
    return this.fetch<Tension[]>(
      `/nests/${nestId}/tensions${query ? `?${query}` : ""}`
    );
  }

  async updateTension(
    nestId: string,
    tensionId: string,
    data: { title?: string; description?: string; fields?: Record<string, unknown> }
  ): Promise<Tension> {
    return this.fetch<Tension>(`/nests/${nestId}/tensions/${tensionId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  async deleteTension(nestId: string, tensionId: string): Promise<void> {
    await this.fetch<void>(`/nests/${nestId}/tensions/${tensionId}`, {
      method: "DELETE",
    });
  }

  async getTensionParts(
    nestId: string,
    tensionId: string,
    options?: { cleanText?: boolean }
  ): Promise<TensionPart[]> {
    const params = new URLSearchParams();
    if (options?.cleanText) params.set("cleanText", "true");
    const query = params.toString();
    return this.fetch<TensionPart[]>(
      `/nests/${nestId}/tensions/${tensionId}/parts${query ? `?${query}` : ""}`
    );
  }

  async createTensionPart(
    nestId: string,
    tensionId: string,
    data: Record<string, unknown>
  ): Promise<TensionPart> {
    return this.fetch<TensionPart>(
      `/nests/${nestId}/tensions/${tensionId}/parts`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    );
  }

  /**
   * Add an election part to a tension: assign/reconfirm a role's filler for a term
   * WITHOUT changing the role's accountabilities/domains. This is distinct from
   * proposeTensionChange (PATCH on a role _id), which is a role edit and copies the
   * role's existing governance children into the proposal.
   *
   * Posts a governance part labeled `election` to
   * POST /nests/:id/tensions/:tensionId/parts. The API creates a circleplus-election
   * item linked to `roleId`; when the tension is enacted the role gets `users[0]`
   * assigned and `due` set as the re-election term.
   */
  async createElection(
    nestId: string,
    tensionId: string,
    data: { roleId: string; users: string[]; due?: string }
  ): Promise<TensionPart> {
    return this.fetch<TensionPart>(
      `/nests/${nestId}/tensions/${tensionId}/parts`,
      {
        method: "POST",
        body: JSON.stringify({ labels: ["election"], ...data }),
      }
    );
  }

  async proposeTensionChange(
    nestId: string,
    tensionId: string,
    data: Record<string, unknown>
  ): Promise<TensionPart> {
    return this.fetch<TensionPart>(
      `/nests/${nestId}/tensions/${tensionId}/parts`,
      {
        method: "PATCH",
        body: JSON.stringify(data),
      }
    );
  }

  /**
   * Propose deletion of an existing structural item (role, accountability, etc.)
   * via the tension. Creates a new proposal part that, when enacted, removes the
   * referenced item. Distinct from removeTensionPart (which removes a proposal
   * part you've already added — undoing your own proposal).
   *
   * Uses DELETE /nests/:id/tensions/:tensionId/parts with `_id` in the body.
   */
  async proposeTensionDeletion(
    nestId: string,
    tensionId: string,
    itemId: string
  ): Promise<TensionPart> {
    return this.fetch<TensionPart>(
      `/nests/${nestId}/tensions/${tensionId}/parts`,
      {
        method: "DELETE",
        body: JSON.stringify({ _id: itemId }),
      }
    );
  }

  async modifyTensionPart(
    nestId: string,
    tensionId: string,
    partId: string,
    data: Record<string, unknown>
  ): Promise<TensionPart> {
    return this.fetch<TensionPart>(
      `/nests/${nestId}/tensions/${tensionId}/parts/${partId}`,
      {
        method: "PATCH",
        body: JSON.stringify(data),
      }
    );
  }

  async removeTensionPart(
    nestId: string,
    tensionId: string,
    partId: string
  ): Promise<void> {
    await this.fetch<void>(
      `/nests/${nestId}/tensions/${tensionId}/parts/${partId}`,
      {
        method: "DELETE",
      }
    );
  }

  // Tension part children (accountabilities/domains within a proposal part)

  async getTensionPartChildren(
    nestId: string,
    tensionId: string,
    partId: string
  ): Promise<unknown[]> {
    return this.fetch<unknown[]>(
      `/nests/${nestId}/tensions/${tensionId}/parts/${partId}/children`
    );
  }

  async createTensionPartChild(
    nestId: string,
    tensionId: string,
    partId: string,
    data: Record<string, unknown>
  ): Promise<unknown> {
    return this.fetch<unknown>(
      `/nests/${nestId}/tensions/${tensionId}/parts/${partId}/children`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    );
  }

  async updateTensionPartChild(
    nestId: string,
    tensionId: string,
    partId: string,
    childId: string,
    data: Record<string, unknown>
  ): Promise<unknown> {
    return this.fetch<unknown>(
      `/nests/${nestId}/tensions/${tensionId}/parts/${partId}/children/${childId}`,
      {
        method: "PATCH",
        body: JSON.stringify(data),
      }
    );
  }

  async deleteTensionPartChild(
    nestId: string,
    tensionId: string,
    partId: string,
    childId: string
  ): Promise<void> {
    await this.fetch<void>(
      `/nests/${nestId}/tensions/${tensionId}/parts/${partId}/children/${childId}`,
      {
        method: "DELETE",
      }
    );
  }

  async getTensionPartChanges(
    nestId: string,
    tensionId: string,
    partId: string
  ): Promise<TensionChange[]> {
    return this.fetch<TensionChange[]>(
      `/nests/${nestId}/tensions/${tensionId}/parts/${partId}/changes`
    );
  }

  async getTensionStatus(
    nestId: string,
    tensionId: string
  ): Promise<TensionStatus> {
    return this.fetch<TensionStatus>(
      `/nests/${nestId}/tensions/${tensionId}/status`
    );
  }

  async updateTensionStatus(
    nestId: string,
    tensionId: string,
    status: "proposed" | "draft"
  ): Promise<TensionStatus> {
    return this.fetch<TensionStatus>(
      `/nests/${nestId}/tensions/${tensionId}/status`,
      {
        method: "PATCH",
        body: JSON.stringify({ status }),
      }
    );
  }

  /**
   * Record the caller's consent decision on a proposed tension.
   *
   * The same status route, but a different act by a different party:
   * updateTensionStatus moves a tension through its lifecycle for whoever
   * raised it, while this answers it as one of the people asked. `accepted`
   * and `escalated` are how the route spells consent and an objection.
   *
   * There is deliberately no user parameter. The server derives the consenter
   * from the bearer token, so the caller can only ever answer as itself, or as
   * the person an assistant's token was minted for. Use a token that identifies
   * one person: whether a workspace key naming nobody is refused or falls
   * through to the admin who created it depends on the deployed web release
   * (nestr-web#2547), which is not a thing to state here as though it were
   * settled.
   */
  async recordConsentDecision(
    nestId: string,
    tensionId: string,
    status: "accepted" | "escalated"
  ): Promise<TensionStatus> {
    return this.fetch<TensionStatus>(
      `/nests/${nestId}/tensions/${tensionId}/status`,
      {
        method: "PATCH",
        body: JSON.stringify({ status }),
      }
    );
  }

  // ============ USER TENSIONS (requires OAuth token) ============

  /**
   * List tensions created by or assigned to the current user.
   * Requires OAuth token (user-scoped) - does not work with workspace API keys.
   */
  async listMyTensions(options?: {
    context?: string;
  }): Promise<Tension[]> {
    const params = new URLSearchParams();
    if (options?.context) params.set("context", options.context);

    const query = params.toString();
    return this.fetch<Tension[]>(`/users/me/tensions${query ? `?${query}` : ""}`);
  }

  /**
   * List tensions awaiting the current user's consent vote.
   * Requires OAuth token (user-scoped) - does not work with workspace API keys.
   */
  async listTensionsAwaitingConsent(options?: {
    context?: string;
  }): Promise<Tension[]> {
    const params = new URLSearchParams();
    if (options?.context) params.set("context", options.context);

    const query = params.toString();
    return this.fetch<Tension[]>(`/users/me/tensions/awaiting-my-consent${query ? `?${query}` : ""}`);
  }

  // ============ NOTIFICATIONS (requires OAuth token) ============

  /**
   * List in-app notifications for the current user.
   * Requires OAuth token (user-scoped) - does not work with workspace API keys.
   */
  async listNotifications(options?: {
    type?: string;
    limit?: number;
    skip?: number;
    showRead?: boolean;
    group?: string;
  }): Promise<unknown> {
    const params = new URLSearchParams();
    if (options?.type) params.set("type", options.type);
    if (options?.limit !== undefined) params.set("limit", String(options.limit));
    if (options?.skip !== undefined) params.set("skip", String(options.skip));
    if (options?.showRead) params.set("showRead", "true");
    if (options?.group) params.set("group", options.group);

    const query = params.toString();
    return this.fetch<unknown>(`/users/me/notifications${query ? `?${query}` : ""}`);
  }

  /**
   * Mark all unread in-app notifications as read for the current user.
   * Requires OAuth token (user-scoped) - does not work with workspace API keys.
   */
  async markNotificationsRead(): Promise<unknown> {
    return this.fetch<unknown>("/users/me/notifications/mark-all-read", {
      method: "POST",
    });
  }

  // ============ GRAPH LINKS ============

  /**
   * Get graph links for a nest filtered by relation.
   */
  async getGraphLinks(
    nestId: string,
    relation: string,
    options?: {
      direction?: "outgoing" | "incoming";
      limit?: number;
      page?: number;
    }
  ): Promise<any> {
    const params = new URLSearchParams();
    if (options?.direction) params.set("direction", options.direction);
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.page) params.set("page", options.page.toString());
    const query = params.toString();
    return this.fetch<any>(`/nests/${nestId}/graph/${relation}${query ? `?${query}` : ""}`);
  }

  /**
   * Create a graph link between two nests.
   */
  async addGraphLink(
    nestId: string,
    relation: string,
    targetId: string
  ): Promise<any> {
    return this.fetch<any>(`/nests/${nestId}/graph/${relation}`, {
      method: "POST",
      body: JSON.stringify({ targetId }),
    });
  }

  /**
   * Remove a graph link between two nests.
   */
  async removeGraphLink(
    nestId: string,
    relation: string,
    targetId: string
  ): Promise<any> {
    return this.fetch<any>(`/nests/${nestId}/graph/${relation}/${targetId}`, {
      method: "DELETE",
    });
  }

  // ============ CURRENT USER ============

  /**
   * Get the authenticated user's own activity across ALL accessible workspaces
   * (gated by membership + the token's nest-scope ceiling), newest first. Works
   * for agents too, so a bot can recall what it has done. Wraps
   * GET /users/me/activity, which returns { status, data: { activity: [...] } };
   * this unwraps to the activity array.
   *
   * `withUser` is a DM privacy scope: agent internal considerations from
   * direct-message runs are redacted to an anonymous marker unless the query
   * names that conversation's counterpart via withUser.
   */
  async getMyActivity(options?: { limit?: number; withUser?: string }): Promise<ActivityItem[]> {
    const params = new URLSearchParams();
    if (options?.limit !== undefined) params.set("limit", options.limit.toString());
    if (options?.withUser) params.set("withUser", options.withUser);

    const query = params.toString();
    const response = await this.fetch<{ status: string; data: { activity: ActivityItem[] } }>(
      `/users/me/activity${query ? `?${query}` : ""}`
    );
    return response.data.activity;
  }

  /**
   * Get another user's activity, limited to the workspaces the caller shares with
   * them, newest first. Lets an agent see what a colleague or another agent has
   * done. Wraps GET /users/:userId/activity, unwrapping to the activity array.
   *
   * Considerations are gated to the caller: a direct-message run's substance is
   * visible only when the caller is a participant of that conversation, otherwise
   * an anonymous marker. There is no withUser scope here — that DM security warp
   * applies only to your OWN activity via getMyActivity.
   */
  async getUserActivity(userId: string, options?: { limit?: number }): Promise<ActivityItem[]> {
    const params = new URLSearchParams();
    if (options?.limit !== undefined) params.set("limit", options.limit.toString());

    const query = params.toString();
    const response = await this.fetch<{ status: string; data: { activity: ActivityItem[] } }>(
      `/users/${encodeURIComponent(userId)}/activity${query ? `?${query}` : ""}`
    );
    return response.data.activity;
  }

  /**
   * A nest's activity and, by default, everything beneath it, newest first.
   * Wraps GET /nests/:id/activity. Paging is a cursor: the response's
   * `links.next` carries the next page's `before`, and `meta.has_more` says
   * whether there is one. There is no total.
   */
  async getNestActivity(
    nestId: string,
    options?: {
      depth?: number | "all";
      userId?: string;
      limit?: number;
      before?: string;
      linkedUsers?: boolean;
    }
  ): Promise<NestActivityEnvelope> {
    const params = new URLSearchParams();
    if (options?.depth !== undefined) params.set("depth", options.depth.toString());
    if (options?.userId) params.set("userId", options.userId);
    if (options?.limit !== undefined) params.set("limit", options.limit.toString());
    if (options?.before) params.set("before", options.before);
    if (options?.linkedUsers) params.set("linkedUsers", "true");

    const query = params.toString();
    return this.fetch<NestActivityEnvelope>(
      `/nests/${encodeURIComponent(nestId)}/activity${query ? `?${query}` : ""}`
    );
  }

  /**
   * Get the current authenticated user's info.
   * Requires OAuth token - does not work with workspace API keys.
   * Used for analytics to get user_id for session stitching.
   */
  async getCurrentUser(options?: { fullWorkspaces?: boolean }): Promise<User> {
    const params = new URLSearchParams();
    if (options?.fullWorkspaces) params.set("fullWorkspaces", "true");
    const query = params.toString();
    return this.fetch<User>(`/users/me${query ? `?${query}` : ""}`);
  }

  // ============ CONNECTORS ============

  /**
   * List the workspace's connector catalog. Each entry is a non-secret
   * mcp / cli / api template an admin has registered.
   * Wraps GET /workspaces/:workspaceId/connectors. The route returns
   * { status, data: [...] }; this unwraps to the connector array.
   */
  async listConnectors(workspaceId: string): Promise<Connector[]> {
    const response = await this.fetch<{ status: string; data: Connector[] }>(
      `/workspaces/${workspaceId}/connectors`
    );
    return response.data;
  }

  /**
   * The connector templates this deployment can offer: the one-click set, each
   * carrying an endpoint, transport, auth strategy and OAuth client that nobody
   * has to guess. Workspace-admin only, as the route enforces.
   * Wraps GET /workspaces/:workspaceId/connector-templates.
   */
  async listConnectorTemplates(
    workspaceId: string
  ): Promise<{ templates: unknown[]; hints?: unknown[] }> {
    // The envelope's hints are kept, not unwrapped away. Listing templates was
    // not enough on its own: a caller that could see the Xero template still
    // hand-built a connector from what the template told it. The hint on this
    // response is what turns "here they are" into "register this one".
    const response = await this.fetch<{
      status: string;
      data: unknown[];
      hints?: unknown[];
    }>(`/workspaces/${workspaceId}/connector-templates`);
    return { templates: response.data, hints: response.hints };
  }

  /**
   * Create an agent user in the workspace. Workspace-admin only: the REST route
   * enforces it and returns 403 (mapped to AUTH_SCOPE_INSUFFICIENT) for a
   * non-admin caller.
   *
   * agentConfig is runtime wiring (runtimeCallbackUrl, tokenTtlSeconds), not
   * persona: what the agent should DO belongs in a skill nest under the role it
   * fills, which is a separate nest with a name of its own.
   *
   * Wraps POST /workspaces/:workspaceId/agents. The route returns
   * { status, data }; this unwraps to the created agent user.
   */
  async createAgent(
    workspaceId: string,
    body: {
      name: string;
      description?: string;
      /** false creates an assistant: never assignable to a role. */
      roleAssignable?: boolean;
      agentConfig?: Record<string, unknown>;
    }
  ): Promise<User> {
    const response = await this.fetch<{ status: string; data: User }>(
      `/workspaces/${workspaceId}/agents`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    );
    return response.data;
  }

  /**
   * Change an existing agent's settings. Workspace-admin only: the REST route
   * enforces it and returns 403 (mapped to AUTH_SCOPE_INSUFFICIENT) for a
   * non-admin caller.
   *
   * Only the fields sent are changed. The route refuses a field it does not
   * know, an empty body, a blank name, and roleAssignable:false while the agent
   * still fills a role, all with a 422 whose message says why (the last one
   * names the roles), so the message is worth relaying as it is.
   *
   * Wraps PATCH /workspaces/:workspaceId/agents/:userId. The route returns
   * { status, data }; this unwraps to the updated agent user.
   */
  async updateAgent(
    workspaceId: string,
    userId: string,
    body: {
      name?: string;
      description?: string;
      webSearch?: boolean;
      status?: "active" | "disabled";
      /** false makes an assistant: never assignable to a role. */
      roleAssignable?: boolean;
      agentConfig?: Record<string, unknown>;
    }
  ): Promise<User> {
    const response = await this.fetch<{ status: string; data: User }>(
      `/workspaces/${workspaceId}/agents/${userId}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      }
    );
    return response.data;
  }

  /**
   * Register a connector in the workspace catalog. Workspace-admin only: the
   * REST route enforces it and returns 403 (mapped to AUTH_SCOPE_INSUFFICIENT)
   * for a non-admin caller. Holds no secret.
   * Wraps POST /workspaces/:workspaceId/connectors. The route returns
   * { status, data }; this unwraps to the created connector.
   */
  async registerConnector(
    workspaceId: string,
    body: {
      templateId?: string;
      type?: "mcp" | "cli" | "api";
      name?: string;
      config?: ConnectorConfig;
      capabilities?: ConnectorCapabilities;
      exposure?: ConnectorExposure;
      authStrategy?: "secret" | "oauth2";
    }
  ): Promise<{ connector: Connector; hints?: unknown[] }> {
    // The envelope's hints are kept, not unwrapped away: POST /connectors raises
    // one when a hand-written url points at a vendor this deployment ships a
    // template for, and that is precisely the caller who needs to see it.
    const response = await this.fetch<{ status: string; data: Connector; hints?: unknown[] }>(
      `/workspaces/${workspaceId}/connectors`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    );
    return { connector: response.data, hints: response.hints };
  }

  /**
   * Bind a connector to an owner. Workspace-admin only (403 maps to
   * AUTH_SCOPE_INSUFFICIENT for a non-admin caller). Bound to a role, the tool
   * is held by the role's connector nest (connectorNestId in the response), which
   * shows the Connect button. The secret is captured out-of-band, never here.
   * Wraps POST /workspaces/:workspaceId/connections. The route returns
   * { status, data }; this unwraps to the connection.
   */
  async bindConnector(
    workspaceId: string,
    body: {
      connectorId: string;
      owner: ConnectionOwner;
    }
  ): Promise<Connection> {
    const response = await this.fetch<{ status: string; data: Connection }>(
      `/workspaces/${workspaceId}/connections`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    );
    return response.data;
  }

  /**
   * Update a connector in the workspace catalog. Workspace-admin only. Send
   * `enabled` to switch it on or off.
   *
   * Wraps PATCH /workspaces/:workspaceId/connectors/:connectorId.
   */
  async updateConnector(
    workspaceId: string,
    connectorId: string,
    updates: {
      type?: string;
      name?: string;
      authStrategy?: string;
      config?: Record<string, unknown>;
      capabilities?: Record<string, unknown>;
      exposure?: Record<string, unknown>;
      enabled?: boolean;
    }
  ): Promise<Connector> {
    const response = await this.fetch<{ status: string; data: Connector }>(
      `/workspaces/${workspaceId}/connectors/${connectorId}`,
      { method: "PATCH", body: JSON.stringify(updates) }
    );
    return response.data;
  }

  /**
   * Remove a connector from the workspace catalog. Workspace-admin only.
   *
   * Wraps DELETE /workspaces/:workspaceId/connectors/:connectorId.
   */
  async removeConnector(workspaceId: string, connectorId: string): Promise<{ _id: string }> {
    const response = await this.fetch<{ status: string; data: { _id: string } }>(
      `/workspaces/${workspaceId}/connectors/${connectorId}`,
      { method: "DELETE" }
    );
    return response.data;
  }

  /**
   * List the workspace's bindings: which connector is bound to which owner, who
   * holds a credential, and who consented. Never returns a secret.
   *
   * Wraps GET /workspaces/:workspaceId/connections/list.
   */
  async listConnections(
    workspaceId: string,
    options: { includeDisabled?: boolean } = {}
  ): Promise<ConnectionListing[]> {
    const query = options.includeDisabled ? "?includeDisabled=true" : "";
    const response = await this.fetch<{ status: string; data: ConnectionListing[] }>(
      `/workspaces/${workspaceId}/connections/list${query}`
    );
    return response.data;
  }

  /**
   * Remove a binding: the connection is disabled and every credential on it is
   * revoked. Workspace-admin only.
   *
   * Wraps DELETE /workspaces/:workspaceId/connections/:connectionId.
   */
  async removeConnection(
    workspaceId: string,
    connectionId: string
  ): Promise<{ _id: string; revokedCount: number }> {
    const response = await this.fetch<{
      status: string;
      data: { _id: string; revokedCount: number };
    }>(`/workspaces/${workspaceId}/connections/${connectionId}`, { method: "DELETE" });
    return response.data;
  }

  /**
   * Get a link a human opens to complete the connect (an OAuth popup or a secure
   * secret modal). The link carries no authority: whoever opens it is re-checked.
   * This is how an agent hands the credential step to a person, since an agent
   * must never handle a raw token.
   *
   * Wraps POST /workspaces/:workspaceId/connections/:connectionId/connect-link.
   */
  async getConnectLink(
    workspaceId: string,
    connectionId: string
  ): Promise<{ connectionId: string; url: string; reach?: SharedReach | null }> {
    const response = await this.fetch<{
      status: string;
      data: { connectionId: string; url: string; reach?: SharedReach | null };
    }>(`/workspaces/${workspaceId}/connections/${connectionId}/connect-link`, {
      method: "POST",
    });
    return response.data;
  }

  /**
   * Revoke the acting user's credential on a connection.
   *
   * Wraps DELETE /workspaces/:workspaceId/connections/:connectionId/authorizations.
   */
  async revokeConnectionCredential(
    workspaceId: string,
    connectionId: string
  ): Promise<{ _id: string }> {
    const response = await this.fetch<{ status: string; data: { _id: string } }>(
      `/workspaces/${workspaceId}/connections/${connectionId}/authorizations`,
      { method: "DELETE" }
    );
    return response.data;
  }

  /**
   * What an agent can and cannot use, grouped by where the grant comes from,
   * with the reason a connector is unavailable.
   *
   * Wraps GET /workspaces/:workspaceId/agents/:userId/connectors.
   */
  async getAgentConnectorReach(
    workspaceId: string,
    agentUserId: string
  ): Promise<AgentConnectorReach[]> {
    const response = await this.fetch<{ status: string; data: AgentConnectorReach[] }>(
      `/workspaces/${workspaceId}/agents/${agentUserId}/connectors`
    );
    return response.data;
  }

  /**
   * Run an agent now on a nest, optionally saying what the run is for. The
   * caller needs assign rights on the nest and the agent must fill or be
   * assigned to it, so this cannot run an agent anywhere in the workspace.
   *
   * Wraps POST /workspaces/:workspaceId/agents/:userId/run.
   */
  async runAgent(
    workspaceId: string,
    agentUserId: string,
    body: { nestId: string; message?: string }
  ): Promise<{
    agentUserId: string;
    nestId: string;
    dispatched: boolean;
    watchUrl?: string;
  }> {
    const response = await this.fetch<{
      status: string;
      data: {
        agentUserId: string;
        nestId: string;
        dispatched: boolean;
        // The page the run reports back on, absolute. Built server-side: whether
        // the nest has a feed tab is a label question and the host is the
        // deployment's own, so neither is ours to assemble.
        watchUrl?: string;
      };
    }>(`/workspaces/${workspaceId}/agents/${agentUserId}/run`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    return response.data;
  }

  /**
   * How one agent operates on one nest: reactive, or autonomous on a cadence,
   * and whether that is set on the nest itself, inherited from an ancestor role
   * or circle, or the reactive default. The mode is always per nest, never a
   * setting of the agent as a whole.
   *
   * Wraps GET /nests/:id/agents/:userId/mode.
   */
  async getAgentMode(nestId: string, agentUserId: string): Promise<AgentMode> {
    const response = await this.fetch<{ status: string; data: AgentMode }>(
      `/nests/${nestId}/agents/${agentUserId}/mode`
    );
    return response.data;
  }

  /**
   * Set or clear how one agent operates on one nest. mode null clears the
   * nest's own setting so it inherits again. The caller needs assign rights on
   * the nest.
   *
   * Wraps PUT /nests/:id/agents/:userId/mode.
   */
  async setAgentMode(
    nestId: string,
    agentUserId: string,
    body: {
      /** Left out to change only the ceiling, which keeps the schedule running. */
      mode?: "reactive" | "autonomous" | null;
      recheck?: AgentRecheck;
      start?: string;
      tzid?: string;
      complexity?: AgentComplexity;
    }
  ): Promise<{ result: Record<string, unknown>; hints?: unknown[] }> {
    // The envelope's hints are kept: the server answers every set with the one
    // that says a repeating job belongs on a repeating task, which is the advice
    // a caller reaching for "weekly" most needs.
    const response = await this.fetch<{
      status: string;
      data: Record<string, unknown>;
      hints?: unknown[];
    }>(`/nests/${nestId}/agents/${agentUserId}/mode`, {
      method: "PUT",
      body: JSON.stringify(body),
    });
    return { result: response.data, hints: response.hints };
  }
}

/**
 * Factory function to create client from environment variables
 *
 * Supports two authentication methods:
 * 1. NESTR_OAUTH_TOKEN - OAuth Bearer token (recommended - respects user permissions)
 * 2. NESTR_API_KEY - API key from workspace settings (full workspace access)
 *
 * If both are set, NESTR_API_KEY takes precedence for backwards compatibility.
 */
export function createClientFromEnv(): NestrClient {
  const apiKey = process.env.NESTR_API_KEY;
  const oauthToken = process.env.NESTR_OAUTH_TOKEN;

  const authToken = apiKey || oauthToken;

  if (!authToken) {
    throw new Error(
      "Authentication required. Set one of the following environment variables:\n" +
      "  - NESTR_API_KEY: API key from workspace settings > Integrations > Workspace API access\n" +
      "  - NESTR_OAUTH_TOKEN: OAuth Bearer token from Nestr OAuth flow"
    );
  }

  return new NestrClient({
    apiKey: authToken,
    baseUrl: process.env.NESTR_API_BASE,
  });
}
