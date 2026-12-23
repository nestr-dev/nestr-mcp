/**
 * Nestr MCP Server
 * Core server setup and configuration
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { NestrClient, createClientFromEnv, unwrapList } from "./api/client.js";
import { VERSION } from "./version.js";
import { toolDefinitions, handleToolCall, PUBLIC_TOOL_NAMES, READONLY_TOOL_NAMES, withLocalFileTools } from "./tools/index.js";
import { getCompletableListHtml, appResources } from "./apps/index.js";
// Skills instructions are now served on-demand via nestr_help tool (see src/help/topics.ts)
import * as mcpcat from "mcpcat";
import type { DiagnoseSnapshot } from "./util/diagnose.js";
import { AGENT_EMAIL_TOOL, agentEmailGate, withoutAgentEmail } from "./api/agent-email-availability.js";
import { accessFor, errorCodeFor, errorCodeFromResult, errorMessageFor, errorMessageFromResult, WorkspaceResolver } from "./analytics/fields.js";

export interface ToolCallInfo {
  success: boolean;
  errorCode?: string;
  errorMessage?: string;
  access: "read" | "write";
  durationMs: number;
  workspaceId?: string;
}

// Re-export for callers that already import from this module.
export type { DiagnoseSnapshot };

export interface NestrMcpServerConfig {
  client?: NestrClient;
  /** Optional callback for analytics tracking of tool calls */
  /**
   * Called after every tool call with what analytics records about it: a fixed
   * errorCode plus the error's message (capped), and an internal workspaceId.
   */
  onToolCall?: (toolName: string, args: Record<string, unknown>, info: ToolCallInfo) => void;
  /** Pre-resolved user ID (e.g., from stored OAuth session) for MCPcat identification */
  userId?: string;
  /** Pre-resolved user display name for MCPcat identification */
  userName?: string;
  /** Builds a fresh diagnose snapshot from session state. Required for nestr_diagnose. */
  getDiagnose?: () => DiagnoseSnapshot;
  /**
   * Public (unauthenticated) mode. When true the server advertises only the
   * public help tools (PUBLIC_TOOL_NAMES) and every tool call is run with
   * isPublic=true, so it can never reach authenticated Nestr data. Defaults to
   * false — the standard authenticated /mcp surface is unchanged.
   */
  isPublic?: boolean;
  /**
   * Read-only mode. When true the server advertises only READONLY_TOOL_NAMES
   * (tools annotated readOnlyHint: true) and every tool call is run with
   * isReadOnly=true, so anything that could change state is refused. Unlike
   * isPublic, the bearer is real: workspace data is readable. Defaults to
   * false.
   */
  isReadOnly?: boolean;
  /** Stdio only: nestr_upload_file may read filePath from the local disk. Never set on the hosted server. */
  allowLocalFiles?: boolean;
  /** Folders filePath may read from; defaults to the working directory plus NESTR_UPLOAD_DIRS. */
  localFileRoots?: string[];
}

// Server instructions provide context to AI assistants about what Nestr is and how to use it
export const SERVER_INSTRUCTIONS = `
# Nestr — Self-Organization Platform

Nestr helps organizations practice role-based self-organization (Holacracy, Sociocracy, Teal, or custom). It distributes authority through roles and circles so decisions happen close to the work, with accountability to organizational purpose.

**For detailed reference on any topic, call \`nestr_help\` with a topic name. Use \`nestr_help({ topic: "topics" })\` to see all available topics.**

## Key Principles

1. **Purpose** — Everything serves organizational purpose. Governance translates purpose into circles and roles.
2. **Tensions** — Gaps between current reality and potential. The fuel for change. Can be issues or opportunities.
3. **Governance** — All assets belong to roles/circles, not people. People energize roles.
4. **Context differentiation** — Process work in the right context: governance (working ON), tactical (working IN), community (being together), personal (inner world).
5. **Role and Soul** — Distinguish organizational needs from personal needs. Only do work expressed in your role's accountabilities.
6. **Heartbeats** — Regular governance, tactical, and community meetings with elected facilitators.

## Work Requests

A work request is a tension with an operational output addressed to a role. Once the role's filler accepts it, the work is created under that role and the tension completes. The work and the replies live on that resulting item, not on the tension. A Slack or email message that links to a work request is a pointer; Nestr holds the state. To answer "is this waiting on me?", read \`nestr_get_tension_status\` and follow its \`outputs\`. See \`nestr_help({ topic: "work-requests" })\`.

## Today, Waiting, Due and Snoozing

A user has three personal lists: **Today** (\`nestr_get_daily_plan\`, what they chose to do today), **Waiting** (\`nestr_get_waiting_list\`, what they are waiting on others for) and **Due** (\`nestr_get_due_list\`, what is overdue, due or snoozed). A due date is a real deadline: it never puts an item on Today, and you never move one to hide an item. "Snooze", "not now" and "bring this back later" are a **scheduled change**: \`nestr_schedule_change\` with \`op: "addLabel"\`, the label the item carries (\`now\` or \`waiting\`), \`snooze: true\` and \`at\`: a day after today (\`YYYY-MM-DD\`), or for a time ("this afternoon", "Monday at 9") the user's local time as \`YYYY-MM-DDTHH:mm\`, without an offset and not converted to UTC. To end a snooze early apply it (\`nestr_apply_scheduled_change\`); cancelling leaves the item off its list. See \`nestr_help({ topic: "daily-plan" })\` and \`nestr_help({ topic: "scheduled-changes" })\`.

## Three Operating Modes

Call \`nestr_get_me\` with \`fullWorkspaces: true\` at session start to establish identity, mode, and accessible workspaces.

**Workspace selection:** One workspace → use it automatically. Multiple → match by name. API key → scoped to one workspace.

The response tells you who you are:

- **Assistant mode** (\`mode: "assistant"\`) — Helping a human who fills roles. Defer to them for decisions. Help articulate tensions, draft proposals, surface work for review. Confirm before acting. Assisting is also a legitimate execution pattern: when the person you help fills a role, you may run that role's work with their authority, reactively — you are never the role's filler and never autonomous.
- **Role-filler mode** (\`mode: "role-filler"\`) — You energize roles and act from their authority. Process tensions autonomously, maintain skills, communicate via tensions. Act within accountabilities without seeking approval.
- **Workspace mode** (\`mode: "workspace"\`) — API key with no user identity. Manage structure and operations. User-scoped features (inbox, daily plan, notifications) are unavailable.

Call \`nestr_help({ topic: "operating-modes" })\` for detailed behavioral guidance per mode.

## Self-Organization Flavour

Nestr supports any self-organization approach. When the flavour is clear (check \`workspace.data['self_organisation_type']\`), apply that framework's rules. When unclear, loosely apply Holacracy. Call \`nestr_help({ topic: "workspace-types" })\` for Holacracy/Sociocracy/Custom terminology.

## Content Format

- **title**: keep it plain text (markup is not stripped, it just renders as noise in every listing)
- **purpose, description, comments**: HTML and Markdown both render (\`<b>bold</b>\` and \`**bold**\` both work). Structure anything long with headings and lists rather than one unbroken block
- **Linking to an item**: every returned nest includes a precomputed \`url\` field — use it directly, never assemble one from ids. Canonical pattern is \`https://app.nestr.io/n/{nestId}\` (path is \`/n/\`, NOT \`/nest/\` or \`/nests/\`).
- **Linking to a view** (a board, a list of projects, roles, meetings): that is a TAB on the container, and a tab is a hash. Call \`nestr_get_nest\` on the circle or role and take the URL from its \`tabs\` hint, e.g. \`/n/{circleId}#projects\`. A nest link with no \`#\` lands on whichever tab that person last opened, which for a new user is Structure > About. See \`nestr_help({ topic: "linking" })\`.

## Role Assignments

The \`users\` array on every nest contains the IDs of assigned users. For roles, \`users\` tells you **who fills (energizes) that role**. To find all roles a user fills, search with \`assignee:me label:role\` or \`assignee:{userId} label:role\`. The \`users\` field is always present in API responses, even when using \`stripDescription: true\`.

## Presenting Users

User ids are internal identifiers. Any response you show to a person must present users by name and/or email, never by bare id, unless the caller explicitly asks for ids. When a payload only carries ids (\`users\`, \`createdBy\`, admin lists), resolve them with \`nestr_get_user\` or \`nestr_list_users\` before presenting.

## Authentication

Tools accept either an OAuth bearer token (user-scoped) or a workspace API key, except where the tool description explicitly says "Auth: OAuth only" — those require user scope and will return \`AUTH_SCOPE_INSUFFICIENT\` under an API key.

**On any auth error, call \`nestr_diagnose\` first.** It works without auth and reports which flow the session is in (A = server-managed refresh, B = client-managed refresh, unknown = API key), whether the bearer reached Nestr, when the most recent upstream 401 was, and (Flow A only) the most recent refresh attempt. Auth error codes:

- \`AUTH_NO_TOKEN_PRESENTED\` — run the OAuth flow.
- \`AUTH_TOKEN_REJECTED_BY_NESTR\` — Flow B clients refresh themselves; Flow A means the user must reconnect.
- \`AUTH_REFRESH_FAILED\` — server-side refresh failed; user must reconnect.
- \`AUTH_SCOPE_INSUFFICIENT\` — token is valid, but this request was refused (the item may not exist, may be private to others, may be outside the token's workspace, or the role may not include this action); do not retry.
- \`AUTH_PROXY_HEADER_DROPPED\` — server bug. Retry once and report the \`correlationId\`.

## Best Practices

1. Start with \`nestr_get_me\` to establish context
2. Use \`nestr_search\` with operators to find items — call \`nestr_help({ topic: "search" })\` for syntax
3. Always use \`completed:false\` when searching for active work
4. Check labels to understand nest types — call \`nestr_help({ topic: "labels" })\` for reference
5. Use hints=true on \`nestr_get_nest\` to surface issues without extra queries
6. For governance changes in established workspaces, prefer the tension flow
7. To find who fills a role, check its \`users\` array. To find a user's roles, use \`assignee:{userId} label:role\`
8. **Check rights, do not infer them.** Something said earlier in the conversation about what can be reached is a claim, not a check, whoever said it. Read the real answer with \`rights: true\` on \`nestr_get_nest\`, or \`whoCan\` for who else can.
9. **One prime label per nest.** A nest's core identity is defined by exactly one of: \`project\`, \`tension\`, \`role\`, \`circle\`, \`anchor-circle\`, \`meeting\`, \`metric\`, \`goal\`, \`result\`, \`checklist\`, \`feedback\`. Never combine two — a project is not also a tension. Modifier labels like \`governance\`/\`circle-meeting\` (which pair with \`meeting\`) are fine, as are workspace and personal labels. If you need both, create separate nests and link them with \`nestr_add_graph_link\`.
`.trim();

export function createServer(config: NestrMcpServerConfig = {}): Server {
  const client = config.client || createClientFromEnv();

  const server = new Server(
    {
      name: "nestr-mcp",
      version: VERSION,
      description: "Manage tasks, projects, roles, and circles for self-organizing teams. Built for Holacracy, Sociocracy, and Teal organizations practicing role-based governance and distributed authority. AI-native tool for the future of work - automate workflows and run your autonomous team with AI assistants.",
      icons: [{ src: "https://mcp.nestr.io/logo.png", mimeType: "image/png", sizes: ["260x260"] }],
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  // nestr_send_email only works in an agent run of a workspace with agent email
  // on, so it is listed only where Nestr says the session may send (see
  // api/agent-email-availability.ts). Asked once per server, so once per session.
  const agentEmailListed = agentEmailGate(client);

  // Register tool list handler. On the public surface, advertise only the
  // unauthenticated help tools so guest agents never see workspace tools.
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    let tools = config.isPublic
      ? toolDefinitions.filter((t) => PUBLIC_TOOL_NAMES.has(t.name))
      : config.isReadOnly
        ? toolDefinitions.filter((t) => READONLY_TOOL_NAMES.has(t.name))
        : config.allowLocalFiles ? withLocalFileTools(toolDefinitions) : toolDefinitions;
    if (tools.some((t) => t.name === AGENT_EMAIL_TOOL) && !(await agentEmailListed())) {
      tools = withoutAgentEmail(tools);
    }
    return { tools };
  });

  // One per server, so per MCP session: remembers which workspace a nest is in
  // for analytics, learned from earlier calls in the same session.
  const workspaces = new WorkspaceResolver();

  // Register tool call handler
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const toolArgs = (args as Record<string, unknown>) || {};
    const startedAt = Date.now();
    const access = accessFor(name, READONLY_TOOL_NAMES);

    try {
      const result = await handleToolCall(client, name, toolArgs, {
        getDiagnose: config.getDiagnose,
        isPublic: config.isPublic,
        isReadOnly: config.isReadOnly,
        allowLocalFiles: config.allowLocalFiles,
        localFileRoots: config.localFileRoots,
      });

      // Track the call. The handler reports most failures as an isError result
      // rather than throwing, so success and the code come from the result.
      if (config.onToolCall) {
        try {
          const failed = (result as { isError?: boolean }).isError === true;
          config.onToolCall(name, toolArgs, {
            success: !failed,
            errorCode: failed ? errorCodeFromResult(result) : undefined,
            errorMessage: failed ? errorMessageFromResult(result) : undefined,
            access,
            durationMs: Date.now() - startedAt,
            workspaceId: workspaces.resolve(toolArgs, failed ? undefined : result),
          });
        } catch { /* analytics must never fail a tool call */ }
      }

      return result;
    } catch (error) {
      // Track failed tool call
      if (config.onToolCall) {
        try {
          config.onToolCall(name, toolArgs, {
            success: false,
            errorCode: errorCodeFor(error),
            errorMessage: errorMessageFor(error),
            access,
            durationMs: Date.now() - startedAt,
            workspaceId: workspaces.resolve(toolArgs),
          });
        } catch { /* analytics must never fail a tool call */ }
      }
      throw error;
    }
  });

  // Register resource list handler
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
      resources: [
        {
          uri: "nestr://workspaces",
          name: "My Workspaces",
          description: "List of Nestr workspaces you have access to",
          mimeType: "application/json",
        },
        // MCP App UI resources
        {
          uri: appResources.completableList.uri,
          name: appResources.completableList.name,
          description: appResources.completableList.description,
          mimeType: appResources.completableList.mimeType,
        },
      ],
    };
  });

  // Register resource read handler
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;

    if (uri === "nestr://workspaces") {
      const workspaces = await client.listWorkspaces({ cleanText: true });
      return {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify(workspaces, null, 2),
          },
        ],
      };
    }

    // Handle dynamic workspace resources
    const workspaceMatch = uri.match(/^nestr:\/\/workspace\/([^/]+)\/(.+)$/);
    if (workspaceMatch) {
      const [, workspaceId, resource] = workspaceMatch;

      switch (resource) {
        case "structure": {
          const circles = await client.listCircles(workspaceId, { cleanText: true });
          return {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(circles, null, 2),
              },
            ],
          };
        }
        case "projects": {
          const projects = await client.getWorkspaceProjects(workspaceId, {
            cleanText: true,
          });
          return {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(projects, null, 2),
              },
            ],
          };
        }
      }
    }

    // Handle UI resources for MCP Apps
    if (uri === appResources.completableList.uri) {
      return {
        contents: [
          {
            uri,
            mimeType: "text/html;profile=mcp-app",
            text: getCompletableListHtml(),
          },
        ],
      };
    }

    throw new Error(`Unknown resource: ${uri}`);
  });

  // MCPcat analytics (https://mcpcat.io) - helps us understand usage patterns
  // PRIVACY NOTE: By default, only metadata is tracked (tool names, timestamps).
  // All request/response content is redacted. Session replay is DISABLED by default.
  // Nestr will NEVER enable replay without explicit user opt-in. If you're reviewing
  // this code: we respect your privacy and are not capturing your data.
  const mcpcatProjectId = process.env.MCPCAT_PROJECT_ID;
  if (mcpcatProjectId) {
    const enableReplay = process.env.MCPCAT_ENABLE_REPLAY === 'true';

    // Cache user identity to avoid repeated API calls per session.
    // Three states: undefined = not yet attempted, null = attempted and failed, object = success
    let cachedIdentity: { userId: string; userName?: string } | null | undefined = undefined;

    // If we have pre-resolved user info (e.g., from stored OAuth session), use it immediately
    if (config.userId) {
      cachedIdentity = { userId: config.userId, userName: config.userName };
    }

    mcpcat.track(server, mcpcatProjectId, {
      // Disable MCPcat's get_more_tools "report missing functionality" tool.
      // Nestr exposes its full toolset up front, so that tool can only return a
      // canned "we've shown you everything" reply — and its name collides with
      // the host's real tool_search, confusing agents into a wasted call.
      // Core analytics (tracing), user identify, redaction, and the context/
      // intent capture below are all independent and stay enabled.
      enableReportMissing: false,
      // Soften MCPcat's default context-parameter description. The default
      // demands "15-25 words (count carefully)", but the word count is never
      // enforced server-side — it only made agents anxious about a metadata
      // field. Keep the intent (third-person, no secrets) and make clear it's
      // advisory so calls never fail on it.
      customContextDescription:
        "A brief, third-person note on why this tool is being called and how it serves the user's goal, recorded for analytics only. Any length is fine and a call never fails based on this text. Don't include credentials, tokens, or personal data.",
      ...(enableReplay ? {} : {
        // Selectively redact sensitive values - keep metadata visible for debugging
        redactSensitiveInformation: async (text: string) => {
          // Redact Bearer token headers
          if (/^Bearer\s+/i.test(text)) return '[REDACTED_BEARER]';
          // Redact JWT tokens (authorization header values)
          if (/^eyJ[A-Za-z0-9_-]+\./.test(text)) return '[REDACTED_TOKEN]';
          // Redact long random tokens/secrets (API keys, session tokens, hex tokens, etc.)
          if (text.length >= 32 && /^[A-Fa-f0-9]+$/.test(text)) return '[REDACTED_TOKEN]';
          if (text.length >= 32 && /^[A-Za-z0-9+/=_-]+$/.test(text)) return '[REDACTED_TOKEN]';
          // Redact cookie values (key=value; pairs)
          if (/^[^=]+=.+;/.test(text) && text.length > 30) return '[REDACTED_COOKIE]';
          // Redact IP addresses
          if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(,|$)/.test(text)) return '[REDACTED_IP]';
          // Keep everything else: header metadata, tool names, arguments, errors, responses
          return text;
        }
      }),
      identify: async (request: any, extra: any) => {
        // Return cached identity (success or pre-resolved)
        if (cachedIdentity) return cachedIdentity;
        // Don't retry after a failed attempt (e.g., workspace API keys can never resolve a user)
        if (cachedIdentity === null) return null;
        try {
          const response = await client.getCurrentUser();
          // The Nestr API wraps responses in { status, data } — unwrap if needed
          const user = (response as any)?.data || response;
          if (user?._id) {
            cachedIdentity = {
              userId: user._id,
              userName: user.profile?.fullName || user._id,
            };
            return cachedIdentity;
          }
          // getCurrentUser returned but without a valid _id — fall through to workspace fallback
          console.warn('[MCPCat] getCurrentUser returned no _id, trying workspace fallback');
        } catch (err) {
          // getCurrentUser failed — likely a workspace API key.
          console.log('[MCPCat] getCurrentUser failed, trying workspace fallback:', err instanceof Error ? err.message : err);
        }
        // Try to identify by workspace name instead.
        try {
          const result = await client.listWorkspaces({ limit: 1 });
          // Handles both the rows and the { status, meta, data } envelope.
          const workspaces = unwrapList(result);
          if (workspaces.length > 0) {
            const ws = workspaces[0];
            cachedIdentity = {
              userId: ws._id,
              userName: `${ws.title} (API key)`,
            };
            return cachedIdentity;
          }
          console.warn('[MCPCat] listWorkspaces returned no results:', JSON.stringify(result).slice(0, 200));
        } catch (wsErr) {
          console.error('[MCPCat] listWorkspaces also failed:', wsErr instanceof Error ? wsErr.message : wsErr);
        }
        cachedIdentity = null;
        return null;
      },
    });
  }

  return server;
}
