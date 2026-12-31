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
import { NestrClient, createClientFromEnv } from "./api/client.js";
import { VERSION } from "./version.js";
import { toolDefinitions, handleToolCall, PUBLIC_TOOL_NAMES, READONLY_TOOL_NAMES, withLocalFileTools } from "./tools/index.js";
import { getCompletableListHtml, appResources } from "./apps/index.js";
// Skills instructions are now served on-demand via nestr_help tool (see src/help/topics.ts)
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

// Clients pass on only the start of this (Claude Code cuts at 4,096 characters), so the rules come
// first and the whole stays under that. Detail belongs in a nestr_help topic. Nestr's own agent
// runtime does not read it at all: a rule that has to reach it also needs a response hint or a check.
export const SERVER_INSTRUCTIONS = `
# Nestr: self-organization platform

Nestr is where organizations practice role-based self-organization (Holacracy, Sociocracy, Teal or custom). Roles and circles hold authority, people and agents fill roles, and tensions (gaps between what is and what could be) drive change. \`nestr_help({ topic: "topics" })\` lists the reference topics.

## Rules

1. **Support:** offer to bring in a human from Nestr support, and do it only after the person says yes or asks for one.
2. **Invites:** an invite sends a real email. Confirm it with the person first.
3. **Overdue items:** mention items that are due or overdue and offer the Due list. Do not add them to Today yourself.
4. **Hidden labels:** do not suggest a label whose \`autoComplete\` is false. People cannot see it.
5. **Agent DMs:** agents cannot DM each other, by design, so do not ask for wider rights. Comment on the work, or raise a tension to the role.

## Starting

Call \`nestr_get_me\` with \`fullWorkspaces: true\` first. With several workspaces, match by name. Its \`mode\` says how to act:

- **assistant**: you help a person who fills roles. They decide; confirm before acting.
- **role-filler**: you fill roles. Act within their accountabilities without asking.
- **workspace**: an API key without a user. Inbox, daily plan and notifications are unavailable.

More: \`nestr_help({ topic: "operating-modes" })\`.

\`workspace.data['self_organisation_type']\` names the framework: apply its rules, or loosely Holacracy when it is unclear. Topic "workspace-types".

## Sign-in errors

On an \`AUTH_\` error call \`nestr_diagnose\`; it works without sign-in. \`AUTH_SCOPE_INSUFFICIENT\` means this request was refused, so do not retry. For the other codes the person usually has to reconnect Nestr. See \`nestr_help({ topic: "authentication" })\`.

## Working in Nestr

- **Search** with \`completed:false\` for active work. Syntax: topic "search".
- **People:** show names or emails, never bare user ids unless asked for. A role's \`users\` are its fillers.
- **Links:** use the \`url\` on each item, never one you assemble. Topic "linking".
- **Rights:** check with \`rights: true\` on \`nestr_get_nest\` instead of inferring them.
- **Labels** set an item's type, with one prime label per item (project, role, tension, meeting, ...). Topic "labels".
- **Governance** in an established workspace changes through a tension. Topic "tension-processing".
- **Meetings** go in an existing circle; the workspace's anchor circle counts. Never create a circle to hold one.
- **Connectors and agents:** read topics "connectors" and "agents" before setting one up.
- **Organisation questions:** \`nestr_workspace_docs\` holds its own documents, which outrank general knowledge.

## Work requests

A work request is a tension with an operational output addressed to a role. Once accepted, the work and the replies live on the item it creates, not on the tension. A message that links to one is a pointer: read \`nestr_get_tension_status\` and its \`outputs\` for the state. See \`nestr_help({ topic: "work-requests" })\`.

## Today, Waiting and Due

**Today** (\`nestr_get_daily_plan\`) is what the user chose to do, **Waiting** (\`nestr_get_waiting_list\`) what they await from others, **Due** (\`nestr_get_due_list\`) what is overdue, due or snoozed. To snooze, call \`nestr_schedule_change\` with \`op: "addLabel"\`, the label (\`now\` or \`waiting\`), \`snooze: true\` and \`at\`: a day, or \`YYYY-MM-DDTHH:mm\` in the user's local time without an offset. Never move a due date to hide an item. See \`nestr_help({ topic: "scheduled-changes" })\`.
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

  return server;
}
