# CLAUDE.md

This file provides guidance to Claude Code when working with the Nestr MCP Server.

## Hard rule: no PII in commits, PRs or code

**Treat every commit message, PR title and description, code comment, test fixture, and issue or review comment as public and permanent.** Never put a real person's or customer's identity in one: no names, no company names, no email addresses, no phone numbers, no account, workspace or thread ids belonging to a real user.

**This repo is public, so anything pushed here is world-readable the moment it lands.** The rule holds in a private repo too. Repos get opened, forks and mirrors keep what you pushed, and a force-push does not reach anyone's existing clone. A private repo is a delay, not a boundary.

Refer to people by role instead: "a customer", "a workspace admin", "the PR author", "a teammate". The specifics belong in the Nestr project, the support thread, or the ticket, which is where the people who need them already look. Link to that rather than restating it.

The same rule covers the work you cite as motivation. "A customer asked for read-only API access" is the right amount of detail for a PR description; naming the customer and their company is not, and it is the most common way this leaks.

## Project Overview

This is an MCP (Model Context Protocol) server that connects AI assistants (Claude, Cursor, etc.) to Nestr workspaces. It wraps the Nestr REST API and exposes it as MCP tools.

**Package:** `@nestr/mcp`
**Landing page:** https://mcp.nestr.io
**Nestr API docs:** https://app.nestr.io/api/docs

## Development Commands

```bash
# Install dependencies
npm install

# Development (stdio transport)
npm run dev

# Development (HTTP server for mcp.nestr.io)
npm run dev:http

# Build TypeScript
npm run build

# Run tests
npm test

# Run tests in watch mode
npm run test:watch

# Test with MCP Inspector
npm run inspect

# Production (stdio)
npm start

# Production (HTTP)
npm run start:http
```

## Testing

Tests use **vitest** + **supertest**. Run `npm test` before pushing — CI runs tests on every PR and on publish.

```
tests/
  http-server.test.ts           # HTTP integration tests (supertest against Express app)
  helpers/
    mock-store.ts               # In-memory OAuthStore for tests
  unit/
    consent.test.ts             # Consent page signature, incl. the vector shared with Nestr
    oauth.test.ts               # PKCE, constantTimeCompare, validateRedirectUri
    http-helpers.test.ts        # getAuthToken, escapeHtml, isValidGtmId
    tools-helpers.test.ts       # compactResponse, enrichHints, stripDescriptionFields
    api-client.test.ts          # NestrClient with mocked fetch
```

**Key conventions:**
- Mock `getStore()` from `src/oauth/store.js` using the in-memory mock store — never hit Redis/filesystem in tests
- Mock `globalThis.fetch` with `vi.stubGlobal` for NestrClient and OAuth proxy tests
- The Express app is exported from `src/http.ts` and the startup IIFE is guarded by `isDirectRun` so importing it for tests doesn't start a server
- `src/http.ts` exports session helpers (`sessions`, `sweepStaleSessions`, `SSE_DEAD_IDLE_TIMEOUT_MS`) for direct unit testing of the stale-session sweep. Concurrent sessions per (auth token, client name) are intentional — an `initialize` must never close another connection's session

## Environment Variables

| Variable | Description | Required |
|----------|-------------|----------|
| `NESTR_OAUTH_TOKEN` | OAuth Bearer token from Nestr OAuth flow (recommended) | Yes* |
| `NESTR_API_KEY` | Nestr API key from workspace settings | Yes* |
| `NESTR_API_BASE` | API base URL (default: `https://app.nestr.io/api`) | No |
| `NESTR_UPLOAD_DIRS` | Stdio only: extra folders `filePath` may read from (path-delimiter separated, `~` expanded). The working directory is allowed unless it is `/` or the home folder; hidden files and folders never are. | No |
| `NESTR_OAUTH_CLIENT_ID` | OAuth client ID (for registered clients) | No |
| `NESTR_OAUTH_CLIENT_SECRET` | OAuth client secret (for registered clients). Also signs the client details for Nestr's consent page. | No |
| `MCP_RESOURCE_URL` | MCP resource identifier (default: `https://mcp.nestr.io/mcp`). OAuth requests whose `resource` names anything but this URL or its `/readonly` counterpart are refused with `invalid_target`, so set it to the public `/mcp` URL on any other host. | No |
| `PORT` | HTTP server port (default: `3000`) | No (HTTP only) |
| `TRUST_PROXY_HOPS` | Reverse proxies in front of the server (default: `1`). Sets Express `trust proxy`, so `req.ip` (the rate-limit key) is the address this many hops from the right of `X-Forwarded-For`. Must equal the real proxy count: higher lets clients spoof their IP. Non-negative integer only; anything else warns and uses `1`. | No (HTTP only) |
| `GTM_ID` or `NESTR_GTM_ID` | Google Tag Manager container ID (e.g., `GTM-XXXXXXX`) | No (HTTP only) |
| `REDIS_URL` | Redis connection URL (e.g., `redis://localhost:6379`). Enables shared OAuth state for multi-pod deployments. If not set, file-based storage is used. | No (HTTP only) |
| `OAUTH_ENCRYPTION_KEY` | 32-byte base64-encoded key for encrypting OAuth sessions at rest. If not set, sessions are stored in plaintext. | No |
| `GA4_MEASUREMENT_ID` | GA4 Measurement ID (e.g., `G-XXXXXXXXXX`) for server-side analytics | No |
| `GA4_API_SECRET` | GA4 Measurement Protocol API secret (from GA4 Admin → Data Streams) | No |
| `GA4_DEBUG` | Set to `true` to use GA4 debug endpoint (validates but doesn't record) | No |

\* Either `NESTR_OAUTH_TOKEN` (recommended) or `NESTR_API_KEY` is required.

**Security Note:** OAuth sessions can be encrypted at rest using AES-256-GCM. Set `OAUTH_ENCRYPTION_KEY` to enable encryption. When the key is added, existing plaintext sessions are automatically migrated to encrypted storage. Generate a key with: `openssl rand -base64 32`

**OAuth is recommended** because it respects user-specific permissions. API keys have full workspace access regardless of user permissions.

## Architecture

```
src/
├── index.ts          # Entry point - stdio transport (npx @nestr/mcp)
├── http.ts           # Entry point - HTTP transport (mcp.nestr.io)
├── server.ts         # MCP server setup, tool & resource registration
├── analytics/
│   ├── index.ts      # Generic event tracking interface and registry
│   └── ga4.ts        # GA4 Measurement Protocol implementation
├── api/
│   └── client.ts     # Nestr REST API client wrapper
├── apps/
│   └── index.ts      # MCP Apps - interactive UI components (HTML inlined)
├── oauth/
│   ├── config.ts     # OAuth configuration and metadata (RFC 9728)
│   ├── consent.ts    # Signed client name and redirect host for Nestr's consent page
│   ├── flow.ts       # OAuth authorization code flow with PKCE
│   ├── params.ts     # Validation of the resource (RFC 8707) and scope parameters
│   └── storage.ts    # Persistent storage for OAuth sessions and clients
└── tools/
    └── index.ts      # Tool definitions and handlers

web/
├── index.html        # Landing page for mcp.nestr.io
├── styles.css        # Landing page styles
└── vendor/           # Cookie banner script, unmodified from npm (see its README)
```

## OAuth Flow

The MCP server acts as an OAuth client with Nestr. Users see the Nestr login screen and authorize access.

```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│  MCP Client │     │  MCP Server │     │    Nestr    │
│ (Claude,etc)│     │(mcp.nestr.io│     │(app.nestr.io│
└──────┬──────┘     └──────┬──────┘     └──────┬──────┘
       │                   │                   │
       │ 1. Connect        │                   │
       │──────────────────>│                   │
       │                   │                   │
       │ 2. 401 + WWW-Auth │                   │
       │<──────────────────│                   │
       │                   │                   │
       │ 3. Open browser to /oauth/authorize   │
       │──────────────────>│                   │
       │                   │                   │
       │                   │ 4. Redirect to    │
       │                   │    Nestr OAuth    │
       │                   │──────────────────>│
       │                   │                   │
       │                   │    5. User logs   │
       │                   │       in & auth   │
       │                   │                   │
       │                   │ 6. Callback with  │
       │                   │    auth code      │
       │                   │<──────────────────│
       │                   │                   │
       │                   │ 7. Exchange code  │
       │                   │    for token      │
       │                   │──────────────────>│
       │                   │                   │
       │                   │ 8. Access token   │
       │                   │<──────────────────│
       │                   │                   │
       │ 9. Token for MCP  │                   │
       │<──────────────────│                   │
       │                   │                   │
       │ 10. MCP requests  │                   │
       │    with Bearer    │                   │
       │──────────────────>│                   │
       │                   │ 11. API calls     │
       │                   │──────────────────>│
       └───────────────────┴───────────────────┘
```

### OAuth Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /oauth/authorize` | Initiates OAuth flow, redirects to Nestr |
| `GET /oauth/callback` | Handles redirect from Nestr, exchanges code for token |
| `GET /.well-known/oauth-protected-resource` | OAuth metadata (RFC 9728) |
| `GET /.well-known/oauth-authorization-server` | Authorization server metadata (RFC 8414) |

### Signed details for Nestr's consent page

All MCP clients sign in through this server's one Nestr OAuth client, so Nestr can't see which app is asking. `/oauth/authorize` therefore adds four parameters to the `/dialog/oauth` URL (`src/oauth/consent.ts`), signed with `NESTR_OAUTH_CLIENT_SECRET`:

| Parameter | Value |
|-----------|-------|
| `consent_v` | `1` |
| `consent_client_name` | The registered `client_name`, without control characters and U+2028/U+2029, trimmed, at most 100 characters |
| `consent_redirect_host` | Host of the client's validated `redirect_uri`, lowercase, with the port unless it is the default |
| `consent_sig` | `base64url(HMAC-SHA256(key, "v1\n" + client_id + "\n" + state + "\n" + name + "\n" + host))`, where `key = HMAC-SHA256(client_secret, "nestr-consent-v1")` |

- `client_id` and `state` are our own values towards Nestr, not the MCP client's.
- Nestr implements the same format, so any change needs a new `consent_v` on both sides. The unit tests hold the shared test vector.
- The landing page's "Get Your Token" flow has no MCP client. It signs the name "Nestr MCP" and this server's own host, because that is where the token goes.
- Without a client secret the parameters are left out, and Nestr's page warns that it can't confirm which app is asking. The user can still continue.

### Setup OAuth Client in Nestr

To enable the OAuth flow, register an OAuth client in Nestr:

1. Create an OAuth client with:
   - **Client ID**: e.g., `nestr-mcp`
   - **Redirect URI**: `https://mcp.nestr.io/oauth/callback`
   - **Scopes**: `user`, `nest`

2. Set environment variables:
   ```bash
   NESTR_OAUTH_CLIENT_ID=your-client-id
   NESTR_OAUTH_CLIENT_SECRET=your-client-secret  # if required
   ```

## Analytics

Server-side event tracking with a pluggable architecture. Trackers register themselves and all receive events.

### Configuration

For GA4 tracking, set both environment variables:
```bash
GA4_MEASUREMENT_ID=G-XXXXXXXXXX  # Your GA4 Measurement ID
GA4_API_SECRET=your-api-secret   # From GA4 Admin → Data Streams → Measurement Protocol API secrets
```

**Note:** If `GA4_MEASUREMENT_ID` is set without `GA4_API_SECRET`, a warning is logged and GA4 tracking is disabled.

### Events Tracked

| Event | When | Parameters |
|-------|------|------------|
| `mcp_session_start` | MCP connection established | `auth_method`, `has_token`, `mcp_client` |
| `mcp_tool_call` | Tool invocation | `tool_name`, `workspace_id`, `success`, `error_code` |
| `mcp_oauth_start` | OAuth flow initiated | `client_consumer` |
| `mcp_oauth_complete` | OAuth flow completed | `is_new_user` |
| `mcp_session_end` | MCP connection closed | `duration_seconds`, `tool_call_count` |
| `mcp_error` | Error occurred | `error_type`, `error_message`, `tool_name` |

All events include: `app: "nestr_mcp"`, `mcp_client`, `transport`, and `user_id` (when available).

### Landing page consent

With `GTM_ID` set, the landing page denies all ad and analytics consent before Tag Manager loads, and the visitor's choice in the cookie banner updates it. The banner is configured by the consent tag in Tag Manager; its script is served from `web/vendor/`. The CSP in `src/http.ts` allows Google Analytics but no ad or pixel hosts and no public CDN for scripts. `tests/landing-csp.test.ts` holds the exact lists.

### Cross-Domain Tracking

The MCP server passes `_ga_client_id` and UTM parameters through OAuth redirects to enable session stitching between mcp.nestr.io and app.nestr.io. This allows tracking user journeys from MCP installation through OAuth to app usage.

### Adding a New Tracker

Implement the `EventTracker` interface and register it:

```typescript
// src/analytics/mixpanel.ts
import { analytics, EventTracker, AnalyticsContext } from "./index.js";

class MixpanelTracker implements EventTracker {
  readonly name = "Mixpanel";

  initialize() {
    // Validate config, throw if invalid
  }

  trackSessionStart(context: AnalyticsContext, params) {
    // Send to Mixpanel
  }
  // ... implement other methods
}

// Auto-register on import
analytics.register(new MixpanelTracker());
```

## Key Files

- **src/server.ts** - Creates the MCP server, registers tools and resources
- **src/tools/index.ts** - Defines all MCP tools with Zod schemas and handlers
- **src/api/client.ts** - Type-safe wrapper for Nestr REST API
- **src/apps/index.ts** - MCP Apps with inlined HTML for interactive UI components
- **src/analytics/index.ts** - Generic event tracking interface with pluggable trackers
- **src/analytics/ga4.ts** - GA4 Measurement Protocol tracker implementation
- **src/oauth/config.ts** - OAuth configuration and metadata endpoints (RFC 9728)
- **src/oauth/flow.ts** - OAuth authorization code flow
- **src/oauth/consent.ts** - Signs the MCP client's name and redirect host for Nestr's consent page
- **web/index.html** - User-facing documentation at mcp.nestr.io

## Tool descriptions state facts

Listing in Anthropic's directory requires that no tool or parameter description instructs the model. `tests/unit/tool-descriptions-facts.test.ts` guards that. A description says what the tool does, when it applies and what it returns. Guidance goes elsewhere:

- **A hint in the response**, when it is about that call (see `dueOrOverdueHint`).
- **A server-side check**, when a hint would arrive too late: a required `confirm: true` on tools that email or notify somebody.
- **`SERVER_INSTRUCTIONS`**, for rules that always apply. Clients cut these at 4,096 characters, so a test holds the length. Nestr's own agent runtime does not read them.
- **A `nestr_help` topic**, for everything longer.

`destructiveHint: true` goes on tools that delete, remove or revoke, and on updates that change who has access or how things are run. Everyday edits stay unmarked, because Claude asks for confirmation before each destructive call.

## MCP Tools

The server exposes these tools to AI assistants:

| Tool | Nestr API |
|------|-----------|
| `nestr_list_workspaces` | `GET /workspaces` |
| `nestr_get_workspace` | `GET /workspaces/{id}` |
| `nestr_create_workspace` | `POST /workspaces` (OAuth only) |
| `nestr_search` | `GET /workspaces/{id}/search` |
| `nestr_get_nest` | `GET /nests/{id}` (supports comma-separated IDs for batch fetch) |
| `nestr_explain_nest` | `GET /nests/{id}` (single-nest diagnosis: provenance + rights + whoCan) |
| `nestr_get_nest_children` | `GET /nests/{id}/children` |
| `nestr_create_nest` | `POST /nests` (also applies, authors, captures and copies templates) |
| `nestr_list_templates` | `GET /nests/{id}/templates?label=` |
| `nestr_update_nest` | `PATCH /nests/{id}` |
| `nestr_delete_nest` | `DELETE /nests/{id}` |
| `nestr_add_comment` | `POST /nests/{id}/posts` |
| `nestr_update_comment` | `PATCH /nests/{id}` (comment body) |
| `nestr_delete_comment` | `DELETE /nests/{id}` (comment) |
| `nestr_get_comments` | `GET /nests/{id}/posts` |
| `nestr_get_nest_activity` | `GET /nests/{id}/activity` |
| `nestr_list_circles` | `GET /workspaces/{id}/circles` |
| `nestr_get_circle` | `GET /workspaces/{id}/circles/{cid}` |
| `nestr_get_circle_roles` | `GET /workspaces/{id}/circles/{cid}/roles` |
| `nestr_get_ai_usage` | `GET /workspaces/{id}/ai-usage` (`mine=true` without a roleId) |
| `nestr_get_nest_members` | `GET /nests/{id}/members` (a circle answers with its circle members) |
| `nestr_list_roles` | `GET /workspaces/{id}/roles` |
| `nestr_list_users` | `GET /workspaces/{id}/users` (`label` filters by user label) |
| `nestr_get_user` | `GET /workspaces/{id}/users/{uid}` |
| `nestr_add_workspace_user` | `POST /workspaces/{id}/users` |
| `nestr_list_labels` | `GET /workspaces/{id}/labels` |
| `nestr_get_label` | `GET /workspaces/{id}/labels/{lid}` |
| `nestr_add_user_label` | `PATCH /workspaces/{id}/users/{uid}` with the whole `labels` set and `fields` (admin by default) |
| `nestr_update_user_label_fields` | the same PATCH, `fields` only (admin by default) |
| `nestr_remove_user_label` | the same PATCH, with the label left out of `labels` (admin by default) |
| `nestr_get_label_activity` | `GET /workspaces/{id}/labels/{lid}/activity` (optional `userId`; workspace admin only) |
| `nestr_create_label` | `POST /workspaces/{id}/labels` (workspace-admin only) |
| `nestr_update_label` | `PATCH /workspaces/{id}/labels/{lid}` (workspace-admin only; send only the fields to change) |
| `nestr_delete_label` | `DELETE /workspaces/{id}/labels/{lid}` (workspace-admin only; requires `confirm: true`) |
| `nestr_get_projects` | `GET /workspaces/{id}/projects` |
| `nestr_get_insights` | `GET /workspaces/{id}/insights` |
| `nestr_get_insight_history` | `GET /workspaces/{id}/insights/{mid}/history` |
| `nestr_compare_insight_circles` | `GET /workspaces/{id}/insights/{mid}/circles` |
| `nestr_get_capacity` | `GET /workspaces/{id}/insights/capacity` |
| `nestr_get_my_capacity` | `GET /users/me/capacity` (OAuth only) |
| `nestr_get_availability` | `GET /workspaces/{id}/users/{uid}/availability` (OAuth only) |
| `nestr_set_availability` | `PATCH` on the same path (OAuth only; replaces both lists, so a list not given is read first and sent back) |
| `nestr_list_allocations` | `GET /nests/{id}/allocations` (OAuth only) |
| `nestr_save_allocation` | `POST /nests/{id}/allocations`, `PATCH /nests/{id}/allocations/{aid}` with `allocationId` (OAuth only) |
| `nestr_remove_allocation` | `DELETE /nests/{id}/allocations/{aid}` (OAuth only) |
| `nestr_list_series` | `GET /nests/{id}/series` |
| `nestr_get_series_points` | `GET /nests/{id}/series/{key}[/{seriesId}]/points` |
| `nestr_add_series_points` | `POST /nests/{id}/series/{key}[/{seriesId}]/points` |
| `nestr_update_series_point` | `PATCH /nests/{id}/series/{key}[/{seriesId}]/points/{pointId}` |
| `nestr_delete_series_point` | `DELETE /nests/{id}/series/{key}[/{seriesId}]/points/{pointId}` |
| `nestr_get_workspace_apps` | `GET /workspaces/{id}/apps` |
| `nestr_list_inbox` | `GET /users/me/inbox` (OAuth only) |
| `nestr_create_inbox_item` | `POST /users/me/inbox` (OAuth only) |
| `nestr_get_inbox_item` | `GET /users/me/inbox/{id}` (OAuth only) |
| `nestr_update_inbox_item` | `PATCH /users/me/inbox/{id}` (OAuth only) |
| `nestr_reorder_inbox` | `PATCH /users/me/inbox/reorder` (OAuth only) |
| `nestr_reorder_inbox_item` | `PATCH /users/me/inbox/{id}/reorder/{position}/{relatedId}` (OAuth only) |
| `nestr_reorder_daily_plan` | `PATCH /users/me/today/reorder` (OAuth only) |
| `nestr_reorder_daily_plan_item` | `PATCH /users/me/today/{id}/reorder/{position}/{relatedId}` (OAuth only) |
| `nestr_list_personal_labels` | `GET /users/me/labels` (OAuth only) |
| `nestr_create_personal_label` | `POST /users/me/labels` (OAuth only) |
| `nestr_update_personal_label` | `PATCH /users/me/labels/{id}` (OAuth only) |
| `nestr_get_daily_plan` | `GET /users/me/today` (OAuth only) |
| `nestr_get_waiting_list` | `GET /users/me/waiting` (OAuth only) |
| `nestr_get_due_list` | `GET /users/me/due` (OAuth only) |
| `nestr_list_scheduled_changes` | `GET /users/me/scheduled-changes` (OAuth only) |
| `nestr_schedule_change` | `POST /users/me/scheduled-changes` (OAuth only; with `snooze: true` this is a snooze) |
| `nestr_update_scheduled_change` | `PATCH /users/me/scheduled-changes/{id}` (OAuth only) |
| `nestr_apply_scheduled_change` | `POST /users/me/scheduled-changes/{id}/apply` (OAuth only) |
| `nestr_cancel_scheduled_change` | `DELETE /users/me/scheduled-changes/{id}` (OAuth only) |
| `nestr_add_to_daily_plan` | `PATCH /nests/{id}/add_label/now` (OAuth only) |
| `nestr_remove_from_daily_plan` | `PATCH /nests/{id}/remove_label/now` (OAuth only) |
| `nestr_add_label` | `PATCH /nests/{id}/add_label/{labelId}` |
| `nestr_remove_label` | `PATCH /nests/{id}/remove_label/{labelId}` |
| `nestr_get_me` | `GET /users/me` (OAuth for full info; graceful fallback for API key) |
| `nestr_list_my_tensions` | `GET /users/me/tensions` (OAuth only) |
| `nestr_list_tensions_awaiting_consent` | `GET /users/me/tensions/awaiting-my-consent` (OAuth only) |
| `nestr_list_notifications` | `GET /users/me/notifications` (OAuth only) |
| `nestr_mark_notifications_read` | `POST /users/me/notifications/mark-all-read` (OAuth only) |
| `nestr_reorder_nest` | `PATCH /nests/{id}/reorder/{position}/{relatedId}` |
| `nestr_bulk_reorder` | `PATCH /workspaces/{id}/reorder` |
| `nestr_set_recurrence` | `PATCH /nests/{id}/recurrence` |
| `nestr_list_occurrences` | `GET /nests/{id}/recurrence` |
| `nestr_skip_occurrence` | `DELETE /nests/{id}/recurrence/{instant}` (`?scope=following` deletes it and every later one) |
| `nestr_update_occurrence` | `PATCH /nests/{id}/recurrence/{instant}` (materializes, then edits that one occurrence) |
| `nestr_delete_series` | `DELETE /nests/{id}/recurrence` |
| `nestr_create_tension` | `POST /nests/{id}/tensions` |
| `nestr_get_tension` | `GET /nests/{id}/tensions/{tid}` |
| `nestr_list_tensions` | `GET /nests/{id}/tensions` |
| `nestr_update_tension` | `PATCH /nests/{id}/tensions/{tid}` |
| `nestr_delete_tension` | `DELETE /nests/{id}/tensions/{tid}` |
| `nestr_get_tension_parts` | `GET /nests/{id}/tensions/{tid}/parts` |
| `nestr_add_tension_part` | `POST/PATCH /nests/{id}/tensions/{tid}/parts` (incl. elections via `roleId`) |
| `nestr_modify_tension_part` | `PATCH /nests/{id}/tensions/{tid}/parts/{pid}` |
| `nestr_remove_tension_part` | `DELETE /nests/{id}/tensions/{tid}/parts/{pid}` |
| `nestr_get_tension_part_children` | `GET /nests/{id}/tensions/{tid}/parts/{pid}/children` |
| `nestr_create_tension_part_child` | `POST /nests/{id}/tensions/{tid}/parts/{pid}/children` |
| `nestr_update_tension_part_child` | `PATCH /nests/{id}/tensions/{tid}/parts/{pid}/children/{cid}` |
| `nestr_delete_tension_part_child` | `DELETE /nests/{id}/tensions/{tid}/parts/{pid}/children/{cid}` |
| `nestr_get_tension_changes` | `GET /nests/{id}/tensions/{tid}/parts/{pid}/changes` |
| `nestr_get_tension_status` | `GET /nests/{id}/tensions/{tid}/status` |
| `nestr_update_tension_status` | `PATCH /nests/{id}/tensions/{tid}/status` |
| `nestr_vote_on_tension` | `PATCH /nests/{id}/tensions/{tid}/status` (`accept` -> `accepted`, `escalate` -> `escalated`) |
| `nestr_get_graph_links` | `GET /nests/{id}/graph/{relation}` |
| `nestr_add_graph_link` | `POST /nests/{id}/graph/{relation}` |
| `nestr_remove_graph_link` | `DELETE /nests/{id}/graph/{relation}/{targetId}` |
| `nestr_list_connectors` | `GET /workspaces/{id}/connectors` |
| `nestr_register_connector` | `POST /workspaces/{id}/connectors` (workspace-admin only) |
| `nestr_bind_connector` | `POST /workspaces/{id}/connections` (workspace-admin only) |
| `nestr_create_agent` | `POST /workspaces/{id}/agents` (workspace-admin only) |
| `nestr_update_agent` | `PATCH /workspaces/{id}/agents/{uid}` (workspace-admin only; send only the fields to change) |

## Adding a New Tool

1. Add the Zod schema in `src/tools/index.ts` under `schemas`
2. Add the tool definition in `toolDefinitions` array
3. Add the handler case in `handleToolCall` switch statement
4. If needed, add the API method in `src/api/client.ts`

Example:
```typescript
// 1. Schema
const schemas = {
  myNewTool: z.object({
    workspaceId: z.string().describe("Workspace ID"),
  }),
};

// 2. Definition
const toolDefinitions = [
  {
    name: "nestr_my_new_tool",
    description: "Does something useful",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
      },
      required: ["workspaceId"],
    },
  },
];

// 3. Handler
case "nestr_my_new_tool": {
  const parsed = schemas.myNewTool.parse(args);
  const result = await client.someMethod(parsed.workspaceId);
  return formatResult(result);
}
```

## MCP Apps (Interactive UI)

The server includes MCP Apps - interactive UI components that can be embedded in MCP clients that support them (like Claude.ai).

### Completable List App

**Resource URI:** `ui://nestr/completable-list`

An interactive list for completing tasks and projects. Features:
- Projects show a box icon, todos show a checkbox
- Box icon becomes checkbox on hover
- Checked items are strikethrough
- Parent path shown below the title
- Editable titles (triggers PATCH on update)
- Drag-and-drop reordering (triggers reorder tool)
- Quick link to open nest in Nestr

**Source:** `src/apps/index.ts`

### Adding a New MCP App

1. Add the HTML content as a const in `src/apps/index.ts`
2. Export a getter function for the HTML
3. Add resource definition to `appResources`
4. Register the resource in `src/server.ts` (ListResourcesRequestSchema handler)
5. Add read handler in `src/server.ts` (ReadResourceRequestSchema handler)

## Deployment

### NPM Package
- Published as `@nestr/mcp`
- Users run via `npx @nestr/mcp`
- Requires `NESTR_API_KEY` or `NESTR_OAUTH_TOKEN` environment variable

### Hosted Service (mcp.nestr.io)
- Docker image published to `ghcr.io/nestr-dev/nestr-mcp`
- Deployed via nestr-flux
- Serves landing page at `/` and MCP endpoint at `/mcp`
- OAuth metadata at `/.well-known/oauth-protected-resource`
- Users authenticate via:
  - `X-Nestr-API-Key` header (API key)
  - `Authorization: Bearer <token>` header (OAuth token)

### JSON Response Mode (non-streaming)

By default, the MCP endpoint returns responses as SSE streams (`text/event-stream`). For integrations that prefer plain JSON (e.g., curl-based scripts, shell-based AI agents), send `Accept: application/json` **without** `text/event-stream` on the initialization request:

```bash
# SSE streaming (default)
curl -X POST https://mcp.nestr.io/mcp \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"initialize",...}'

# Plain JSON responses (no SSE parsing needed)
curl -X POST https://mcp.nestr.io/mcp \
  -H "Accept: application/json" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"initialize",...}'
```

The response mode is determined at session initialization and applies for the lifetime of the session. In JSON mode, responses are plain JSON-RPC objects instead of SSE-wrapped `event: message\ndata: {...}` format.

## Testing

```bash
# Set API key
export NESTR_API_KEY=your-key

# Test with MCP Inspector (opens web UI)
npm run inspect

# Test HTTP server locally
npm run dev:http
# Then visit http://localhost:3000
```

## Nestr Concepts

- **Nest** - Base building block (task, project, role, circle, etc.)
- **Workspace** - Top-level container (organization)
- **Circle** - Team/department with roles
- **Role** - Position with accountabilities and domains
- **Label** - Tag that gives meaning to nests (e.g., "project", "todo")
- **Inbox** - Collection point for quick capture (OAuth only)

## Resources

- [Nestr Help](https://nestr.io/nestr-help)
- [Nestr API Swagger](https://app.nestr.io/api/docs)
- [MCP Specification](https://modelcontextprotocol.io/specification/2025-11-25)
- [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
