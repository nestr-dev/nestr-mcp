# @nestr/mcp

MCP (Model Context Protocol) server for [Nestr](https://nestr.io) - connect AI assistants like Claude to your workspace.

## What is this?

This MCP server allows AI assistants to interact with your Nestr workspace:

- Search for tasks, projects, and roles
- Create and update nests
- View organizational structure (circles, roles, accountabilities)
- Get workspace insights and metrics
- Add comments and collaborate

## Quick Start

**Visit [mcp.nestr.io](https://mcp.nestr.io)** for the easiest setup with step-by-step instructions for Claude Desktop, Claude Code, and Cursor.

### Claude Desktop

1. Go to **Settings → Connectors → Add custom connector**
2. Set **Name** to `Nestr` and **Remote MCP URL** to `https://mcp.nestr.io/mcp`
3. Click "Add" then "Authenticate" to log in with Nestr

### Claude Code

```bash
claude mcp add nestr --transport http https://mcp.nestr.io/mcp
```

Then run `/mcp` in Claude Code and click "Authenticate" to log in.

### Using the npm Package (Local)

If you prefer to run the MCP server locally:

```bash
npx @nestr/mcp
```

Configure your AI client with:

```json
{
  "mcpServers": {
    "nestr": {
      "command": "npx",
      "args": ["-y", "@nestr/mcp"],
      "env": {
        "NESTR_API_KEY": "your-api-key-here"
      }
    }
  }
}
```

To get an API key:
1. Go to your [Nestr workspace](https://app.nestr.io)
2. Click **Settings** → **Integrations** → **Workspace API access** → **Configure**
3. Click **"New API key"** and copy it

## Start Using It

Ask your AI assistant things like:

- "What workspaces do I have access to?"
- "Search for tasks related to marketing"
- "Create a new project called 'Q1 Planning'"
- "What are my current projects and their status?"
- "Who is responsible for customer support?"

## Available Tools

### Workspace & Search

| Tool | Description |
|------|-------------|
| `nestr_list_workspaces` | List accessible workspaces |
| `nestr_get_workspace` | Get workspace details |
| `nestr_create_workspace` | Create a new workspace (OAuth only) |
| `nestr_search` | Search for nests (tasks, projects, roles) |
| `nestr_get_me` | Get current user identity and workspace list |

### Nests (Tasks, Projects, Roles)

| Tool | Description |
|------|-------------|
| `nestr_get_nest` | Get details of a specific nest (supports batch fetch with comma-separated IDs; single-nest `provenance`/`rights`/`whoCan` flags available) |
| `nestr_explain_nest` | Diagnose one nest: field/property provenance (which label/circle defines each), the caller's composed rights with a deny trace, and (with `whoCan`) who can act on it and who to contact |
| `nestr_get_nest_children` | Get child nests |
| `nestr_create_nest` | Create a new nest |
| `nestr_update_nest` | Update nest properties |
| `nestr_delete_nest` | Delete a nest |
| `nestr_reorder_nest` | Reorder a nest relative to another |
| `nestr_bulk_reorder` | Bulk reorder multiple nests |
| `nestr_add_label` | Add a label to a nest |
| `nestr_remove_label` | Remove a label from a nest |

### Recurrence

| Tool | Description |
|------|-------------|
| `nestr_set_recurrence` | Set or remove a task, project or meeting's recurrence rule |
| `nestr_list_occurrences` | List a series' occurrences, virtual and materialized, each with the `instant` the tools below take |
| `nestr_skip_occurrence` | Skip one occurrence without ending the series, or with `scope: "following"` delete it and every later one |
| `nestr_update_occurrence` | Edit one occurrence, materializing it first if it is still virtual |
| `nestr_delete_series` | Delete a whole series, past occurrences included |

### Comments & Discussion

| Tool | Description |
|------|-------------|
| `nestr_add_comment` | Add a comment to a nest |
| `nestr_get_comments` | Get comments/discussion on a nest |
| `nestr_get_nest_activity` | What happened on a nest and beneath it, with each change as data |
| `nestr_update_comment` | Update a comment |
| `nestr_delete_comment` | Delete a comment |

### Organization Structure

| Tool | Description |
|------|-------------|
| `nestr_list_circles` | List organizational circles |
| `nestr_get_circle` | Get circle details |
| `nestr_get_circle_roles` | Get roles in a circle with accountabilities and domains |
| `nestr_get_ai_usage` | AI usage per role for one month, with a per-day series; for one circle with its share of the workspace (read-only) |
| `nestr_get_nest_members` | Members of a nest: for a circle its circle members and head count, otherwise the people assigned |
| `nestr_list_roles` | List all roles |
| `nestr_list_users` | List workspace members (filter by user label) |
| `nestr_get_user` | Get user details |
| `nestr_add_workspace_user` | Add a user to the workspace and email them an invite (API provisioning needs a verified domain; the in-app invite does not) |

### Tensions

| Tool | Description |
|------|-------------|
| `nestr_create_tension` | Create a tension on a circle or role |
| `nestr_get_tension` | Get tension details |
| `nestr_list_tensions` | List tensions on a circle or role |
| `nestr_update_tension` | Update a tension |
| `nestr_delete_tension` | Delete a tension |
| `nestr_get_tension_parts` | Get proposal parts of a tension |
| `nestr_add_tension_part` | Add a proposal part (new/changed governance item) |
| `nestr_modify_tension_part` | Modify a proposal part |
| `nestr_remove_tension_part` | Remove a proposal part |
| `nestr_get_tension_part_children` | Get children (accountabilities, domains, connectors) of a proposal part |
| `nestr_create_tension_part_child` | Add a child to a proposal part |
| `nestr_update_tension_part_child` | Update a proposal part child |
| `nestr_delete_tension_part_child` | Delete a proposal part child |
| `nestr_get_tension_changes` | Preview the diff a proposal part would apply |
| `nestr_get_tension_status` | Get voting status for a tension |
| `nestr_update_tension_status` | Submit for voting or retract to draft |

### Graph Links

| Tool | Description |
|------|-------------|
| `nestr_get_graph_links` | Get nests linked via a named relation (e.g., meeting agenda items) |
| `nestr_add_graph_link` | Create a bidirectional link between two nests |
| `nestr_remove_graph_link` | Remove a link between two nests |

### Labels & Projects

| Tool | Description |
|------|-------------|
| `nestr_list_labels` | List workspace labels |
| `nestr_get_label` | Get label details |
| `nestr_create_label` | Create a workspace label (workspace admin) |
| `nestr_update_label` | Edit a workspace label's title, color, icon, group, properties, fields or user applicability (workspace admin) |
| `nestr_add_user_label` | Put a user label on a workspace member, optionally with field values |
| `nestr_update_user_label_fields` | Set field values of a user label a member holds |
| `nestr_remove_user_label` | Take a user label off a member (values are kept, hidden) |
| `nestr_get_label_activity` | Audit trail of one user label across the workspace's people, `userId` to narrow it to a member (workspace admin) |
| `nestr_delete_label` | Delete a workspace label, with `confirm: true` (workspace admin) |
| `nestr_get_projects` | List projects with status |

### Insights & Apps

| Tool | Description |
|------|-------------|
| `nestr_get_insights` | Get workspace metrics |
| `nestr_get_insight_history` | Get historical trend data for a metric |
| `nestr_compare_insight_circles` | Compare one metric across the child circles of a circle (Pro) |
| `nestr_list_series` | List a nest's dataseries (metric history, goal progress, burndown) |
| `nestr_get_series_points` | Read a dataseries' dated points |
| `nestr_add_series_points` | Load up to 500 dated points, e.g. a backfill |
| `nestr_update_series_point` | Change a point's date or value |
| `nestr_delete_series_point` | Remove a point |
| `nestr_get_workspace_apps` | List enabled apps/features |

### Capacity (Capacity Insights app, Pro)

| Tool | Description |
|------|-------------|
| `nestr_get_capacity` | Estimated effort and allocations by person, role or circle (read-only) |
| `nestr_get_my_capacity` | Your own effort by role, availability, state and allocations (read-only, OAuth only) |
| `nestr_set_capacity_state` | Set or clear your own state, only when you ask for it (OAuth only) |
| `nestr_get_availability` | A member's availability and time away (read-only, OAuth only) |
| `nestr_set_availability` | Replace a member's availability or time away (OAuth only) |
| `nestr_list_allocations` | Who is allocated how much on a project or to-do (read-only, OAuth only) |
| `nestr_save_allocation` | Add or change an allocation (OAuth only) |
| `nestr_remove_allocation` | Remove an allocation (OAuth only) |

### Personal (OAuth only)

| Tool | Description |
|------|-------------|
| `nestr_get_me` | Get current user identity and workspaces |
| `nestr_list_inbox` | List items in user's inbox |
| `nestr_create_inbox_item` | Quick capture to inbox |
| `nestr_get_inbox_item` | Get inbox item details |
| `nestr_update_inbox_item` | Update inbox item |
| `nestr_reorder_inbox` | Reorder inbox items |
| `nestr_list_personal_labels` | List user's personal labels |
| `nestr_create_personal_label` | Create a personal label |
| `nestr_update_personal_label` | Rename, recolor or mark a personal label snoozable |
| `nestr_get_daily_plan` | Get items marked for today |
| `nestr_add_to_daily_plan` | Add items to today's focus |
| `nestr_remove_from_daily_plan` | Remove items from today's focus for good (to mean "not today", snooze instead) |
| `nestr_reorder_daily_plan` | Reorder today's focus; listed items go to the top |
| `nestr_reorder_daily_plan_item` | Move one item before or after another on today's focus |
| `nestr_get_waiting_list` | Get items the user is waiting on others for |
| `nestr_get_due_list` | Get what is overdue, due or snoozed, by day |
| `nestr_schedule_change` | Snooze an item until a later day or time, or schedule any label change for one |
| `nestr_list_scheduled_changes` | Snoozed items and every other scheduled change |
| `nestr_update_scheduled_change` | Move a scheduled change (or a snooze) to another day or time |
| `nestr_apply_scheduled_change` | Snoozed item back now: apply a scheduled change ahead of time |
| `nestr_cancel_scheduled_change` | Snoozed item dropped for good: cancel a scheduled change |
| `nestr_list_my_tensions` | List tensions authored by or assigned to you |
| `nestr_list_tensions_awaiting_consent` | List governance proposals needing your vote |

## MCP Apps (Interactive UI)

MCP Apps are interactive UI components that can be embedded in MCP clients that support them (like Claude.ai). They provide rich, visual interfaces for working with Nestr data.

### Completable List

**Resource URI:** `ui://nestr/completable-list`

An interactive list for viewing and completing tasks and projects.

**Features:**
- Projects show a box icon, todos show a checkbox
- Check items to mark them complete (strikethrough)
- Inline editing of titles (auto-saves)
- Drag-and-drop reordering
- Shows parent path for context
- Quick link to open item in Nestr

**Usage:** When an AI assistant returns task or project results, supporting clients can render this interactive UI instead of plain text, allowing you to complete items, edit titles, and reorder directly in the chat.

## Authentication

### OAuth (Recommended)

The hosted service at [mcp.nestr.io](https://mcp.nestr.io) handles OAuth automatically. Just add the server and authenticate through your browser.

OAuth respects user-specific permissions - the AI assistant can only access what the authenticated user can access.

### API Key

API keys provide full workspace access and work with the local npm package. See [Quick Start](#using-the-npm-package-local) above.

**Note:** API keys have full workspace access regardless of user permissions.

## Environment Variables

### Authentication (Required)

| Variable | Description |
|----------|-------------|
| `NESTR_API_KEY` | Nestr API key (full workspace access) |
| `NESTR_OAUTH_TOKEN` | OAuth token (respects user permissions) |

\* Either `NESTR_API_KEY` or `NESTR_OAUTH_TOKEN` is required for local usage.

### Configuration (Optional)

| Variable | Description | Default |
|----------|-------------|---------|
| `NESTR_API_BASE` | API base URL | `https://app.nestr.io/api` |
| `NESTR_UPLOAD_DIRS` | Extra folders `nestr_upload_file` may read a `filePath` from, separated by `:` (`;` on Windows). `~` is your home folder. Hidden files and folders are always refused. | The working directory only, unless it is `/` or your home folder |

### Hosting/Server (HTTP transport only)

These are used when running the HTTP server for hosted deployments:

| Variable | Description | Default |
|----------|-------------|---------|
| `PORT` | HTTP server port | `3000` |
| `NESTR_OAUTH_CLIENT_ID` | OAuth client ID for hosted OAuth flow | - |
| `NESTR_OAUTH_CLIENT_SECRET` | OAuth client secret | - |
| `OAUTH_ENCRYPTION_KEY` | 32-byte base64 key for encrypting OAuth sessions at rest | - |
| `TRUST_PROXY_HOPS` | Number of reverse proxies in front of the server. Sets Express `trust proxy`, which decides the client IP used for rate limiting: the `X-Forwarded-For` entry this many places from the right (`1` = the rightmost). Must equal the real number of proxies, since a higher value lets clients choose their own IP. Non-negative integer only; anything else logs a warning and uses `1`. | `1` |
| `GTM_ID` | Google Tag Manager container ID for landing page | - |

**Nestr's consent page:** when a user signs in through your server, it tells Nestr which app is asking and where the user returns to, signed with `NESTR_OAUTH_CLIENT_SECRET`. This needs no new configuration. Nestr is going to show a warning on sign-ins without these signed details, which includes servers running version 0.2.19 or older and servers without a client secret. Users can still continue past it; upgrade to avoid it.

### Analytics (Optional)

Server-side analytics options:

**GA4 Measurement Protocol:**

| Variable | Description |
|----------|-------------|
| `GA4_MEASUREMENT_ID` | GA4 Measurement ID (e.g., `G-XXXXXXXXXX`) |
| `GA4_API_SECRET` | Measurement Protocol API secret |
| `GA4_DEBUG` | Set to `true` to validate events without recording |

**Note:** Both `GA4_MEASUREMENT_ID` and `GA4_API_SECRET` are required for GA4 tracking. If only the measurement ID is set, a warning is logged and tracking is disabled.

## Development

```bash
# Clone the repository
git clone https://github.com/nestr-dev/nestr-mcp.git
cd nestr-mcp

# Install dependencies
npm install

# Set your API key
export NESTR_API_KEY=your-api-key

# Run in development mode (stdio)
npm run dev

# Run HTTP server for local testing
npm run dev:http

# Build for production
npm run build

# Test with MCP Inspector
npm run inspect
```

## Security

[SECURITY.md](SECURITY.md) is the full policy: how to report a vulnerability, what
the three authorisation surfaces reach, and what this server does and does not
store. The essentials:

- Never commit your API key or OAuth token to version control
- OAuth tokens respect user permissions and are recommended
- API keys provide full workspace access - use OAuth for granular permissions
- Use `/mcp/readonly` for any integration that only needs to read

### Credential lifetime and rotation

**OAuth tokens** expire and are refreshed for you. The server holds the refresh
token with the session and renews the access token as it nears expiry, so a
long-lived client keeps working without re-authorising. Revoke a session from
Nestr and the next refresh fails - access stops there. Nothing to rotate by hand.

**API keys do not expire.** A workspace API key stays valid until a workspace
admin revokes it in Nestr under Settings > Integrations > Workspace API access.
That makes rotation your job rather than the server's:

- Rotate when anyone with access to a key leaves, and on a schedule you set
- Revoke dormant keys rather than leaving them in place - an unused key is still
  a live workspace-wide credential
- Rotate immediately if a key may have been exposed
- Issue a read-only key, and point it at `/mcp/readonly`, whenever the
  integration only reads

## Resources

- [Setup Guide](https://mcp.nestr.io) - Step-by-step setup instructions
- [Nestr Help Center](https://nestr.io/nestr-help)
- [Nestr API Documentation](https://app.nestr.io/api/docs)
- [Model Context Protocol](https://modelcontextprotocol.io)

## License

MIT - see [LICENSE](LICENSE)

## Support

- [GitHub Issues](https://github.com/nestr-dev/nestr-mcp/issues)
- [Nestr Support](https://nestr.io/nestr-help)
