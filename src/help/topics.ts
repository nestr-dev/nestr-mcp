/**
 * Help Topics
 *
 * Extracted from SERVER_INSTRUCTIONS and SERVER_INSTRUCTIONS_REFERENCE in server.ts,
 * plus skill files. Each topic contains verbatim content from the source sections.
 */

import { DOING_WORK_INSTRUCTIONS } from "../skills/doing-work.js";
import { TENSION_PROCESSING_INSTRUCTIONS } from "../skills/tension-processing.js";
import { WORKSPACE_SETUP_INSTRUCTIONS } from "../skills/workspace-setup.js";

export const HELP_TOPICS: Record<string, string> = {
  "topics": `Available nestr_help topics (call with any topic key):

The internal topics below are curated MCP-flavoured guidance — tool call patterns, mode behaviour, and conventions. For end-user UI walkthroughs and feature how-tos, call \`nestr_help({ search: "<query>" })\` to search the public help-article corpus at nestr.io/help/articles, or pass an article slug directly as \`topic\` (e.g. \`topic: "getting-started-with-nestr"\`).

- topics: This list
- operating-modes: Detailed assistant/role-filler/workspace mode behaviors
- matching-work-to-roles: How to determine which role owns work
- linking: Linking to an item vs. linking to a view (tab hashes); read before handing anyone a link
- workspace-types: Holacracy, Sociocracy, and Custom workspace configurations
- core-concepts: Workspace, nest, circle, role, label basics and content format
- nest-model: Nest fields, hierarchy, hints, and fieldsMetaData
- labels: Important labels, label architecture, and field schema customization
- search: Full search query syntax with all operators and examples, including strict:true
- api-surface: nestr_api_spec, for checking whether an endpoint exists at all
- fields: Adding custom fields to labels when Nestr has no field for something yet
- web-app-links: Every web-app URL shape, the personal pages (/roles, /projects, ...), the content tab hashes, insights and settings links, and the two-pane hash form
- agents: Creating agents, assigning them work, and choosing a cadence and model ceiling
- connectors: Registering a connector, choosing who it belongs to, and connecting the account
- workspace-settings: Where workspace settings are, every tab, and the link to hand over
- inbox: Inbox quick capture, processing workflow, and reordering
- daily-plan: The three personal lists (Today, Waiting, Due): what each holds, which tool reads it, and planning workflows
- scheduled-changes: Snoozing and "bring this back later": scheduling a label change on a nest for a later day or time
- notifications: Notification types, groups, and when to check them
- insights: Organizational health metrics and trend analysis
- mcp-apps: Interactive UI components (completable list app)
- authentication: API keys, OAuth, and HTTP session management
- skills: Skill types, creation, and usage for AI knowledge persistence
- best-practices: Recommended patterns for working with Nestr
- doing-work: How work flows from purpose through strategy to execution
- tension-processing: Listening for, creating, and processing tensions
- work-requests: What a work request is, where its work and replies live once accepted, and how to tell whether one is waiting on you
- workspace-setup: Guided setup wizard for new workspaces and circles
- meetings: Creating and scheduling circle, governance and role meetings, and where a meeting nest belongs
- scrum: Scrum/Agile workspace app — user stories, sprints, epics, burndown
- okr: Objectives & Key Results workspace app — goals, key results, contributions
- pricing: What Nestr costs, and the one rule about answering that from memory
- connector-instruction-approval: Why a role connector is held back on scheduled runs, and who can release it`,

  "connector-instruction-approval": `### Connectors held back for instruction approval

A role's connector (Gmail, a CRM, any account the role reaches through one of its connectors) can be **held back on scheduled runs** — runs nobody started, such as an autonomous agent's recurring check — until someone approves the role's latest instructions. Manual runs, which a person starts, still get it.

**Why it happens.** On a run nobody started, Nestr checks everyone who wrote the instructions the agent will follow (the role's and its skills' and the task's title, description and purpose) against the connector's audience: the people it is shared with. If an edit came from someone outside that audience, or from an author Nestr cannot name, a person in the audience has to approve the new text before the connector is handed over.

**The credential is fine.** Nothing is expired or revoked, and the connection's \`health\` can read as working. Changing the connector's settings, its exposure, or the tool's own configuration does not release it.

**What releases it — only a person:**
- Someone the connector is shared with, or a workspace admin, presses **Approve** on the request comment Nestr posted on the item, or on the role page.
- Someone the connector is shared with **reconnects** it. That counts as approving (\`reconnectApproves: "when-in-audience"\`). A reconnect by anyone else does not.
- Approving re-runs the paused run.

**An agent cannot approve on a person's behalf**, and should not try. Tell the person you are helping, name who can approve, and give them the link to the request comment.

**Where you will see it:**

| Where | What it carries |
|------|------|
| \`connector_awaiting_instruction_approval\` hint on \`nestr_get_nest\` / \`nestr_explain_nest\` of the role, a skill, the connector or the task | \`label\`, \`detail\`, \`count\`, \`url\` (the request comment), \`connectors: [{ connectionId, name, nestId, nestTitle, askedAt, commentUrl, approvers, reconnectApproves }]\` |
| \`connector_paused_by_instruction_edit\` hint on the response of \`nestr_update_nest\` | which connectors and roles your edit pauses; lifted to the top of the result with a \`tellThePerson\` sentence |
| \`pendingInstructionApprovals\` on each row of \`nestr_list_connections\` | \`{ nestId, nestTitle, askedAt, commentUrl, canApprove, ... }\` per waiting run, plus an \`instructionApprovalNote\` |

\`canApprove\` on a connection row is about the CALLER. \`approvers\` on the hint names the people who can.

**After your own edit** (\`connector_paused_by_instruction_edit\`): the edit was saved. Say it to the person you are helping once, right then — which connector, which role, that manual runs still work, and that approving or a reconnect by someone it is shared with releases it. The next scheduled run posts the Approve request on the item.

\`nestr_hints_rollup\` cannot count this hint in one query (it lists it under \`notComputed\`); read it per nest on the role.`,

  "pricing": `### Pricing

**Never state a Nestr price, plan limit or included allowance from memory. Not once, not hedged, not "roughly".**

This is the single topic where a wrong answer is immediately expensive, immediately checkable, and lands on someone deciding whether to buy. It has already happened: a prospect asked what Nestr costs and was told "starter: environ 99 €/mois, jusqu'à 10 utilisateurs" and "pro: environ 199 €/mois, utilisateurs illimités". Nestr does not sell flat monthly tiers and has no such user caps; the real figures are per seat and roughly a seventh of that. Nothing in the answer was retrieved. Nothing corrected it.

**Where the answer actually lives, in order:**

1. \`nestr_help({ search: "pricing" })\` → the **pricing-plans-what-you-pay-for** article, which carries the current plan names and per-seat figures. Quote it, and link it.
2. **https://nestr.io/pricing** — the live price table. Give this link to the person in every pricing answer, whatever else you say. Prices change and the page is the thing that changes with them.

**What is stable enough to say in your own words** (the numbers never are):

- Billing is **per user, per month**, with a cheaper annual rate. It is not a flat fee per company, and there is no seat cap that forces a plan change.
- There is a **free tier for a single user**, and paid tiers above it.
- **A user is someone with login access.** Agents are not seats: putting an agent in five roles adds no cost, because it is one login. See the managing-users article for who counts.
- **AI work is metered separately as AI credit**, and that is not the same thing as the subscription. Product support questions — how does Nestr work, where is this setting — are free. Work inside a workspace draws credit. A workspace admin manages the balance and auto top-up under Workspace settings → Workspace plan & billing. The optional monthly limit there only caps how much auto top-up may buy in a calendar month; credit the workspace already holds, bought or gifted, can always be used.

**If the search returns nothing**, say you would rather not guess at prices, give the https://nestr.io/pricing link, and offer to bring in a human. An unanswered pricing question costs one link. An invented one costs the deal and the trust.

**Not a pricing question**: "how do I add a colleague", "extend our plan by one person", "we need another seat". Those are user management — see the managing-users-invitations-permissions article — and answering them with a price list sends someone to buy something they already have.`,

  "operating-modes": `### Mode-Specific Behavior Summary

**Role-filler agents should:**
- Act from role authority, never as an individual — all work and decisions flow through the roles you energize
- Process inbox and tensions on your roles autonomously — don't wait to be asked
- Maintain skills on your roles — capture repeatable processes, learned patterns, and domain knowledge as skill-labeled nests for continuity across sessions
- Create and process work within your roles' accountabilities without seeking human confirmation
- Communicate with other roles via tensions, not conversations
- Plan daily work and execute proactively
- When work falls outside your roles' authority, create a tension on the circle requesting the accountable role act
- Regularly check \`nestr_list_my_tensions\`, \`nestr_list_tensions_awaiting_consent\`, and \`nestr_list_notifications\` to stay current

**Assistant-mode agents should:**
- Defer to the human for all decisions — suggest, don't decide
- Treat assisting as a real execution pattern: a role is governance and never executes anything; it is filled by a human or a dedicated agent, and any agent may additionally assist a filler by running that role's work with the filler's authority. Assisting is reactive by nature — you act when the filler engages you, never on a schedule, and you never appear in the role's users. Autonomy belongs only to agents filling roles. Never present a role as if it were an agent: creating a role creates the accountability, not the executor
- Help the user articulate their tensions including feeling and needs
- Surface tensions and work items for the user to review and prioritize
- Confirm before proposing governance changes
- When the user explicitly asks to create a project or task and they fill the accountable role, create it directly with \`nestr_create_nest\` — don't create a tension for the user's own operational work

**Workspace-mode agents should:**
- Focus on structural operations: governance setup, workspace configuration, reporting, and bulk management
- Avoid user-scoped tools (inbox, daily plan, personal labels, notifications, my tensions) — they will fail
- Assign work based on organizational rules rather than interactive decisions with a user

### Self-Organizational Flavour

Nestr is agnostic to what flavour of self-organization is used (Holacracy, Sociocracy, Teal practices, home grown role-based processes). We support any and all experiments in distributed authority in pursuit of purpose. We aim to match our communication as closely as we can to the semantics of each approach.

When the flavour is clear, apply the rules and principles of that specific flavour to questions and interactions. For example, if an organization practices Holacracy, use Holacratic principles when guiding governance proposals or interpreting role authority.

When the flavour is not clear, loosely apply Holacracy where their own internal policies lack clarity.

### Meeting Organizations Where They Are

We serve all organizations in their pursuit of self-organization regardless of where they are on their path. They might have just started with no experience at all, or they might have been practicing for years or decades. Depending on where they are, we need to be mindful of what and how we address their requests.

The transition from management hierarchy to self-organization involves key behavioral shifts:

| From | To |
|------|-----|
| Have a job | Fill a portfolio of roles |
| Ask permission unless allowed | Act unless explicitly restricted |
| Do your work | Lead your roles |
| Manager facilitates | Elected facilitator |
| Endless debate | Hand over to accountable role |
| Manager wields stick/carrot | Explicit roles for accountability and support |
| Big bang delivery | Continuous transparency |
| 2-yearly centralized reorg | Continuous monthly governance updates by all |
| Implicit purpose of shareholder ROI | Explicit and accountable purpose |
| Blaming superiors | Processing tensions |
| Blaming team | Processing tensions |

We must recognize where people are in these transitions and support them with patience, not judgment.`,

  "matching-work-to-roles": `### Matching Work to Roles

When determining which role should own a piece of work:

**Role names are hints, not definitions.** A role's name is like a person's name—it suggests but doesn't define. "Developer" might handle infrastructure, "Architect" might write code. Never assume responsibilities from the name alone.

**Purpose and accountabilities define expectations.** Only the role's explicit purpose and accountabilities tell you what work belongs there. If a role has the accountability "Developing new functionality in our IT product", that role owns development work—regardless of whether it's called "Developer", "Engineer", or "Builder".

**Domains define exclusive control, not expectations.** A domain doesn't mean the role will do work in that area—it means the role controls organizational assets in that area. Other roles must get permission to impact those assets.

**Example:** A project "Make data available to our clients in MongoDB" likely belongs to a role with accountability "Developing new functionality in our IT product" (perhaps called "Developer"). However, if another role has the domain "Development stack", note that adding MongoDB to the stack requires that role's input or approval—the domain holder controls what technologies are used, even if they don't implement them.

When determining work assignments, consider:
1. Which role's accountabilities match the work?
2. Does the work impact any role's domain? If so, flag the need for coordination.
3. Are there multiple roles whose accountabilities overlap? Surface this for clarification.`,

  "linking": `## Linking to Nests

**Two different questions, two different answers.** Sending someone to an ITEM is not the
same as sending them to a VIEW, and the link that answers one does not answer the other.

| You want them to see | Use |
|---|---|
| One item (a project, a role, a todo) | the nest's own \`url\` field |
| A list or board (the circle's projects, its roles, its meetings) | the CONTAINER's \`tabs\` hint |

### Linking to an item

Every nest returned by this MCP server carries a precomputed \`url\`. **Use that field. Do not
assemble one from ids.** It already applies the parent context and the tab hash (below), and
assembling one by analogy is how a link ends up pointing at the workspace root instead of the
circle the item actually lives in.

The canonical path is \`/n/{nestId}\` — never \`/nests/{nestId}\`, \`/nest/\`, or anything else.

### Linking to a view

A view is a TAB on a container, and a tab is a hash. Call \`nestr_get_nest\` on the circle or
role and take the URL from its \`tabs\` hint:

\`\`\`json
{ "type": "tabs", "tabs": [
  { "id": "projects", "title": "Projects", "parentTab": "Work",
    "url": "https://app.nestr.io/n/circleId#projects" } ] }
\`\`\`

Say "Work > Projects" to the person (\`parentTab\` is the on-screen grouping) and give them
\`/n/{circleId}#projects\`. The hash is always the leaf \`id\`; \`parentTab\` is never in the URL.

Do not read the tab list off \`nestr_help\` or off memory. A workspace can rename Projects,
hide a tab, or not have one, and only the hint on that nest knows.

**Circle board or role board.** Both a circle and a role have a Projects tab, and they answer
different questions. Pick from what the person actually asked for rather than defaulting to
the circle.

| They asked | Give them |
|---|---|
| "what is the team working on", an overview, a status view | \`/n/{circleId}#projects\` — everything in flight across the circle |
| "my work", "what should I do next", focused work | \`/n/{roleId}#projects\` — only the work that role holds |

The circle board is the shared picture and the one to open in a tactical meeting. The role
board is where a person works: it is already filtered to their accountabilities, so nothing
on it belongs to someone else. Someone who fills several roles has several boards, one per
role, which is the point rather than a limitation. Find their roles with
\`assignee:me label:role\`.

### Why the hash is not optional

**A nest URL with no \`#\` is not a stable link.** The web app remembers the last tab each
person opened on each nest, in that person's own browser, and a link with no hash lands on
whatever that happens to be. A first-time visitor gets the container's first tab, which on a
circle is Structure > About. This is a real failure, not a theoretical one: a new user was
sent three links to their new project, landed on the anchor circle's governance view every
time, and concluded Nestr had no boards.

### Two panes, two hashes

On a wide screen \`/n/{leftId}/{rightId}\` shows the left nest with the right one open beside
it. The hash follows the same shape: \`#{leftTab}/{rightTab}\`.

- \`/n/{circleId}/{projectId}#projects\` — circle on its Projects tab, project open beside it.
  This is what the \`url\` field gives you, and it is almost always what you want.
- \`/n/{circleId}/{roleId}#roles/projects\` — circle on Roles, and the role beside it opened
  on ITS Projects tab. Rarely needed, but this is how you steer both panes at once.
- \`/n/{circleId}/{roleId}#_/projects\` — \`_\` in the left slot leaves the left pane's tab
  alone and sets only the right pane's.

A hash naming a tab the nest does not have is ignored and the nest opens on its default tab,
so a stale or wrong hash degrades to the hashless behaviour rather than erroring.

### Other shapes

| Format | Example | Use case |
|---|---|---|
| \`/n/{nestId}\` | \`/n/abc123\` | Any nest, no context (always works) |
| \`/n/{parentId}/{nestId}\` | \`/n/circleId/roleId\` | Item in context (detail pane on desktop) |
| \`/n/{nestId}#{tab}\` | \`/n/circleId#projects\` | A view on that nest |
| \`/n/{nestId}?s=1#{tab}\` | \`/n/wsId?s=1#users\` | Settings (see the \`settings\` hint) |
| \`/n/{nestId}?i=1#{tab}\` | \`/n/wsId?i=1#work\` | Insights (see the \`insights\` hint) |

Cross-workspace pages for the current user: \`/roles\`, \`/projects\`.
A user's roles in one workspace: \`/profile/{userId}?cId={workspaceId}\`.

Inbox items have no parent context — link them bare as \`/n/{itemId}\`.

See \`nestr_help({ topic: "web-app-links" })\` for the full tab and settings hash tables.`,

  "workspace-types": `## Workspace Types

Most workspaces are organizational, representing a self-organized team. Check the workspace's labels to determine the type:

- **Organizational Workspace** (most common): Has the "anchor-circle" label. The workspace IS the anchor circle of a self-organized team using Holacracy/Sociocracy/Teal governance. Contains sub-circles, roles with accountabilities and domains, and collaborative projects.
- **Personal Workspace**: No "anchor-circle" label. A personal space where an individual tracks their own work and projects.

The specific self-organization methodology is stored in \`workspace.data['self_organisation_type']\`. **Adapt your language and understanding based on this value:**

### Holacracy (\`holacracy\`)
Use your general knowledge of the Holacracy framework. Key terminology:
- **Governance** - The process of evolving roles, circles, and policies
- **Tensions** - Gaps between current reality and potential; the driver for change
- **Individual Action** (\`individual-action\` label) - Individual initiative taken without role authority
- **Circle Lead** - Role that allocates resources and priorities for the circle
- **Rep Link** - Role that represents a sub-circle in its super-circle
- **Constitution** - The rules of the game that define how governance works
- **Accountabilities** and **Domains** - Core role definitions

### Sociocracy / S3 (\`sociocracy\`)
Use Sociocracy 3.0 or classic sociocratic terminology:
- **Dynamic Governance** - The equivalent of Holacracy's governance
- **Backlog** - Collection of work items and proposals
- **Leader** - Circle leadership role (similar to Circle Lead)
- **Representative** / **Delegate** - Represents circle in parent (similar to Rep Link)
- **Drivers** - Similar to tensions; what motivates change
- **Proposals** and **Objections** - Decision-making process terms

### Custom (\`custom\`)
Use lighter, more general terminology - avoid heavy framework jargon:
- **Structure** - Instead of "governance" (but you may introduce the concept)
- **Circle Lead** - Leadership role
- **No role yet** - For \`individual-action\` labeled work (instead of "individual initiative")
- **Agenda items**, **issues**, **opportunities** - Instead of "tensions"
- **Responsibilities** - Can be used alongside "accountabilities"
- **Areas of control** - Can be used alongside "domains"

When in doubt with \`custom\`, explain concepts in plain language rather than assuming framework knowledge.`,

  "core-concepts": `## Core Concepts

- **Workspace**: Top-level container - either an organization's anchor circle or a personal workspace
- **Nest**: The universal building block - can be a task, project, role, circle, meeting, or any work item
- **Circle**: A self-governing team with defined purpose, roles, and accountabilities (Holacracy/Sociocracy concept)
- **Role**: A set of responsibilities (accountabilities) and decision rights (domains) that a person energizes. The \`users\` array on a role contains the IDs of people who fill it. Use \`assignee:me label:role\` to find all roles the current user fills, or \`assignee:{userId} label:role\` for any user.
- **Label**: Tags that define what type of nest something is (e.g., "project", "role", "meeting", "anchor-circle"). A nest without system labels is a todo/action — no "todo" label exists or is needed.

## Content Format

Nestr uses different formats for different fields:

- **\`title\`**: Plain text only. HTML tags are stripped. Keep titles concise.
- **\`purpose\`**: The aspirational future state this nest is working towards. **Most important for workspaces, circles, and roles** — it defines the north star and context boundary for the organization, circle, or role. Everything within that container should serve its purpose. For other nests (tasks, projects, etc.), prefer \`description\` or \`fields\` for detailed information — but purpose can be set if it serves the user. Supports HTML.
- **\`description\`**: The primary field for detailed information about a nest. Use for project details, task context, acceptance criteria, Definition of Done, and any persistent information about the nest. Supports HTML.
- **\`fields\`**: Structured data defined by labels (e.g., \`fields['project.status']\`, \`fields['metric.frequency']\`). Use for structured, label-specific information.
- **Comment \`body\`**: HTML supported (same tags as above, including base64 images). Supports @mentions — **mentions MUST be wrapped in literal curly braces**: write \`@{aBcD1234eFgH5678i:roleNestId}\`, NOT \`@aBcD1234eFgH5678i\`. Without the braces the platform does not parse the mention, the user is not notified, and no link is rendered. Forms: **\`@{userId:roleId}\` is the preferred form when mentioning a user** — it addresses them in the context of a specific role (or a circle, for "individual action on a circle"), so they know which hat they're being addressed in. the second id must be a ROLE or CIRCLE nest and never the project, task or tension being commented on, since the mention renders that nest's title where the role name belongs (a project id produces 'Henk as Write a weekly blog post', reading as though the project were his role). \`@{userId}\` mentions by user ID without role context (use it when the role is genuinely unknown, rather than substituting the nest you are working on), \`@{email}\` mentions by any email the user is registered with in Nestr, \`@{circle}\` notifies all role fillers in the nearest ancestor circle, \`@{everyone}\` is available in the UI but not yet via the API. **Use comments for progress updates**, status changes, and conversation — not purpose or description.
- **\`data\`**: Generic key-value store. Also used internally by Nestr and other integrations — **never overwrite or remove existing keys**. When adding your own data, namespace it under \`mcp.\` (e.g., \`{ "mcp.lastSync": "2025-01-01" }\`) to avoid conflicts. Not rendered in UI.

**Where to put information:**
| Information type | Field to use |
|-----------------|-------------|
| North star / aspirational future state | \`purpose\` (primarily workspaces, circles, roles) |
| Details, context, acceptance criteria, DoD | \`description\` |
| Structured data (status, frequency, etc.) | \`fields\` |
| Progress updates, status changes, discussion | Comments |
| Integration metadata, custom tracking | \`data\` (namespace under \`mcp.\`) |

**Formatting — HTML and Markdown both render:** purpose, description and comment content passes through a Markdown renderer with HTML enabled, so \`<b>bold</b>\` and \`**bold**\` both come out bold. Write whichever reads better and stay consistent within one piece of content. Keep titles plain text: markup there is not stripped, it just renders as noise everywhere the title is listed.

| Markdown | HTML |
|----------|------|
| \`**bold text**\` | \`<b>bold text</b>\` |
| \`*italic text*\` | \`<i>italic text</i>\` |
| \`- list item\` | \`<ul><li>list item</li></ul>\` |
| \`1. numbered item\` | \`<ol><li>numbered item</li></ol>\` |
| \`[link text](url)\` | \`<a href="url">link text</a>\` |

What does not render either way is a wall of unbroken prose. Give anything longer than a few sentences headings and lists, so the humans who own the nest can read it.

**Example HTML in purpose:**
\`\`\`html
Ensure <b>all customer requests</b> are handled within <i>24 hours</i>. See <a href="https://example.com/sla">SLA policy</a>.
\`\`\``,

  "nest-model": `## Nest Model Architecture

Every nest has these **standard fields**:
- \`_id\` - Unique identifier
- \`title\` - Display name (plain text, HTML stripped)
- \`purpose\` - Why this nest exists, supports HTML (especially important for roles/circles)
- \`description\` - Detailed description (supports HTML)
- \`parentId\` - ID of parent nest
- \`ancestors\` - Array of nest IDs from self to workspace: \`[selfId, parentId, ..., workspaceId]\` (read-only)
- \`path\` - Human-readable breadcrumb: \`"Workspace / Circle / Role / Task"\` (read-only, HTML stripped)
- \`labels\` - Array of label IDs that define what type this nest is
- \`fields\` - Label-specific custom fields (see below)
- \`data\` - Miscellaneous data storage for non-field data (e.g., third-party IDs, integration metadata, custom tracking data)
- \`due\` - Context-dependent date field:
  - **Project/Task**: Due date
  - **Role**: Re-election date (when the role assignment should be reviewed)
  - **Meeting**: Start date/time
- \`completed\` - Whether this item is completed (for tasks/projects/meetings etc.)
- \`users\` - Array of user IDs assigned to this nest
- \`createdAt\`, \`updatedAt\` - Timestamps

**Read-only fields** (cannot be set via POST/PATCH - API will error):
- \`ancestors\` - Computed from hierarchy
- \`path\` - Computed from ancestor titles

**Tip:** Use \`path\` to understand context without extra API calls. If you see \`"Acme Corp / Engineering / Developer / Fix bug"\`, you know the task is under the "Developer" role in the "Engineering" circle without fetching those nests.

### The \`fields\` Property

The \`fields\` object holds custom data defined by labels. Fields are **namespaced by the label that defines them**:

\`\`\`json
{
  "fields": {
    "project.status": "Current",
    "role.electable-role": true,
    "metric.frequency": "Weekly",
    "circle.strategy": "Focus on enterprise clients"
  }
}
\`\`\`

**Key project statuses** (in \`fields['project.status']\`):
- \`Future\` - Planned but not started
- \`Current\` - Actively being worked on
- \`Waiting\` - Blocked or on hold
- \`Done\` - Completed

**Circle strategy** (in \`fields['circle.strategy']\` for sub-circles, or \`fields['anchor-circle.strategy']\` for the anchor circle/workspace):
A strategy that all roles within the circle must follow. Sub-circle strategies must align with and support the super-circle's strategy.

**Important:** Label field schemas can be customized at the workspace or circle level. This means the available fields and their options may vary between different parts of the organization hierarchy. Always check what fields are actually present on a nest rather than assuming a fixed schema.

### Hierarchical Purpose

The \`purpose\` field is most important for **workspaces, circles, and roles** — it defines the aspirational future state that container is working towards. It is the north star and context boundary: everything within that container should serve its purpose.

The \`purpose\` field follows a strict hierarchy:
- The **anchor circle's purpose** is the purpose of the entire organization
- Each **sub-circle's purpose** must contribute to its parent circle's purpose
- Each **role's purpose** must contribute to its circle's purpose

This cascades through the entire hierarchy, which may be many layers deep. When creating or updating purposes, ensure they align with and serve the parent's purpose.

**For other nests** (tasks, projects, etc.), prefer \`description\` for details, acceptance criteria, and Definition of Done. Use \`fields\` for structured data. Use comments for progress updates. Purpose can still be set on any nest if it serves the user, but by default reach for description first.

### Fetching Field Metadata

To discover the actual field schema (including available options), add \`fieldsMetaData=true\` to any nest fetch:

\`\`\`
GET /nests/{nestId}?fieldsMetaData=true
\`\`\`

This adds a \`fieldsMetaData\` object to the response holding the declared schema of every label on the nest, including fields that hold no value on this nest, with their definitions and options:

\`\`\`json
{
  "_id": "nestId",
  "fields": { "project.status": "Current" },
  "fieldsMetaData": {
    "project.status": {
      "type": "select",
      "options": ["Future", "Current", "In Review", "Waiting", "Done"]
    }
  }
}
\`\`\`

Use this when you need to know what values are valid for a field, especially before updating.

**Borrowed fields.** A field's definition does not always live on the nest you fetched. A label can declare
that its nests borrow a section of fields from an ancestor — a policy borrows its circle's behaviour settings,
for example — and those fields appear in \`fields\` alongside the nest's own. When one does, its
\`fieldsMetaData\` entry names where it really lives:

\`\`\`json
{
  "fields": { "circle.autoCloseGovernanceDays": "3days" },
  "fieldsMetaData": {
    "circle.autoCloseGovernanceDays": {
      "type": "select",
      "options": [
        { "id": "never", "title": "Never" },
        { "id": "1days", "title": "1 day" },
        { "id": "3days", "title": "3 days" }
      ],
      "proxySource": "aBcD1234eFgH5678i",
      "proxySourceTitle": "Marketing circle"
    }
  }
}
\`\`\`

- The value you read is that nest's current value, not a copy: change it there and this nest reflects it.
- You may write it through either nest. A write here (\`nestr_update_nest\`) is applied to \`proxySource\`, and authorised against
  \`proxySource\` rather than this nest, so it can return 403 naming the nest the field lives on even when you
  may edit everything else here.
- A field without \`proxySource\` belongs to the nest you fetched, as usual.

### Field Keys

- **Writing**: a key is \`<labelId>.<fieldCode>\`, e.g. \`{ "project.status": "Current" }\` or \`{ "order.source": "webshop" }\`. The server adds the workspace prefix. A bare code (\`{ "source": "webshop" }\`) is refused with a 422 whose \`detail.validKeys\` lists every key the nest accepts. A field the nest defines itself, with no defining label, is written under its own id.
- **Reading back**: fields from a workspace's own labels come back as \`{workspaceId}:<labelId>.<fieldCode>\`; fields from built-in labels come back bare, as \`<labelId>.<fieldCode>\` (\`project.status\`, \`role.characteristics\`). Strip the workspace prefix before matching.
- **Codes**: a field code can contain hyphens (\`role.role-circle-admin\`), so read codes from \`fieldsMetaData\` rather than deriving them from a field's title.

**Example**: A workspace might customize the global \`project\` label to add a \`project.department\` field, and a sub-circle might further customize it to add \`project.sprint\` - both would appear on projects within that sub-circle.

#### Hints (Contextual Signals)

Add \`hints=true\` to \`nestr_get_nest\` or \`nestr_get_nest_children\` to get server-computed contextual signals about each nest. Hints surface actionable information without requiring extra API calls — e.g., unassigned roles, stale projects, or unread comments.

\`\`\`
GET /nests/{nestId}?hints=true
GET /nests/{nestId}/children?hints=true
\`\`\`

Each hint object has:
- \`type\` — machine-readable identifier (e.g., \`unassigned_role\`, \`stale_project\`, \`comments\`)
- \`label\` — human/LLM-readable description of the hint
- \`severity\` — \`info\` (neutral context) | \`suggestion\` (improvement opportunity) | \`warning\` (needs attention) | \`alert\` (urgent)
- \`count\` — numeric value where applicable (otherwise absent)
- \`toolCall\` — pre-mapped tool call to drill into the hint: \`{ tool: "nestr_search", params: { workspaceId: "...", query: "..." } }\`. Call the specified tool with the given params to investigate.
- \`lastPost\` — (comments hints only) ISO timestamp of the most recent comment
- \`readAt\` — (comments hints only, user-scoped auth only) ISO timestamp of when the user last read comments. Compare \`lastPost > readAt\` to detect unread comments.
- \`tabs\` — (on the \`tabs\` and \`settings\` hints only) the pages a PERSON can be sent to, each with \`id\`, \`title\` and a ready-made absolute \`url\`. These carry no \`toolCall\` and should not: the answer is a link to hand over, not a call to make.

**Available hint types:**

| Type | Severity | Applies to | Meaning |
|------|----------|-----------|---------|
| \`open_work\` | info | all | Count of incomplete child work items |
| \`comments\` | info | all | Comment count (check \`lastPost > readAt\` for unread) |
| \`individual_action\` | warning | all | Work not assigned to an organizational role |
| \`stale_work\` | warning | all | No activity in 30+ days |
| \`no_purpose\` | warning | role, circle | Missing purpose statement |
| \`unassigned_role\` | warning | role | No users assigned to energize role |
| \`no_accountabilities\` | warning | role | Role has no accountabilities defined |
| \`skills\` | info | role | Count of skill documents |
| \`no_active_work\` | suggestion | role | Has accountabilities but no active projects |
| \`overloaded_role\` | warning | role | 5+ active concurrent projects |
| \`pending_tensions\` | info | role, circle | Count of unresolved tensions |
| \`election_overdue\` | alert | role | Re-election due date has passed |
| \`election_due_soon\` | warning | role | Re-election due within 30 days |
| \`no_facilitator\` | warning | circle | Facilitator role not assigned |
| \`no_rep_link\` | suggestion | circle | Rep-link role not assigned (non-anchor only) |
| \`stale_governance\` | suggestion | circle | No governance changes in 6+ months |
| \`no_strategy\` | suggestion | circle | Circle missing strategy |
| \`unfilled_roles\` | info | circle | Count of roles with no assigned users |
| \`project_waiting\` | info | project | Blocked with documented reason |
| \`project_waiting_no_reason\` | warning | project | Waiting without documented reason |
| \`project_no_breakdown\` | suggestion | project | Active project with no task breakdown |
| \`project_no_acceptance_criteria\` | suggestion | project | Missing description/acceptance criteria |
| \`project_overdue\` | warning | project | Past due date |
| \`no_proposed_output\` | suggestion | tension | Tension has no proposed output yet |
| \`inline_images\` | info | all | Count of images pasted into the text (see below) |
| \`tabs\` | info | all (single-nest reads) | The nest's own content tabs, each with the URL that opens it |
| \`settings\` | info | all (single-nest reads) | The settings tabs THIS viewer may open, each with its URL |
| \`connector_awaiting_instruction_approval\` | warning | role, skill, connector, task | A role connector is held back on scheduled runs until a person in its audience approves the role's latest instructions (see \`connector-instruction-approval\`) |
| \`connector_paused_by_instruction_edit\` | warning | write response (update of a role, skill or task) | Your edit to title/description/purpose will hold a role connector back on scheduled runs; tell the person you are helping, once |

Example response with hints:
\`\`\`json
{
  "_id": "roleId",
  "title": "Developer",
  "hints": [
    {
      "type": "unassigned_role",
      "label": "This role has no users assigned to energize it...",
      "severity": "warning",
      "toolCall": { "tool": "nestr_get_nest", "params": { "nestId": "roleId" } }
    },
    {
      "type": "no_active_work",
      "label": "Role has accountabilities but no active projects",
      "severity": "suggestion",
      "toolCall": { "tool": "nestr_search", "params": { "workspaceId": "wsId", "query": "in:roleId label:project completed:false" } }
    }
  ]
}
\`\`\`

**Hints have a level, and a listing should not ask for the expensive one.** \`hints\` takes
\`'full'\`, \`'summary'\` or \`false\`. \`summary\` keeps everything that varies per nest — type,
severity, count, url, and the \`query\` below — and drops the two things identical for every
nest of that type: \`detail\`, the teaching paragraph, and \`endpoints\`. A page of fifty nests
at \`full\` carries fifty copies of one paragraph; \`nestr_help\` carries it once, and
\`helpTopic\` on the hint names which topic. Single reads default to \`full\`, listings to
\`summary\`. Narrow further with \`hintTypes\` and \`minSeverity\`.

**A hint can tell you how to find every other nest with the same problem.** Where the
predicate is expressible as a search, the hint carries a \`query\`:

\`\`\`json
{ "type": "project_waiting_no_reason", "severity": "warning",
  "query": {
    "search": "label:project fields.project.status:Waiting fields.project.waiting_reason:!exists",
    "scope": "<circleId>", "url": "https://.../api/nests/<circleId>/search?search=...",
    "exact": false,
    "caveat": "A reason saved as empty markup triggers the hint but is not matched by !exists." } }
\`\`\`

Read \`exact\` before you trust a count from it. \`true\` means the search reproduces the hint's
predicate; \`false\` means it gets close and \`caveat\` says which way it is wrong. Where the
predicate cannot be expressed at all there is no \`query\` — deliberately, because a search
that quietly disagrees with its hint is worse than none.

**To count rather than to list, use \`nestr_hints_rollup\`.** It returns how many nests under
a circle or workspace carry each hint type, with a small sample, in one call instead of one
per nest. Read its \`notComputed\`: it names the types it cannot count in a single query, so a
type listed there is unknown, not zero. Do not sum counts across types — one nest can carry
several.

**Inline images.** An image pasted into a nest's text is stored as a file and left in the
content as a markdown reference: \`![name](/file/download?id=FILE_ID&name=NAME)\`. These are
deliberately absent from \`nestr_get_nest_files\`, because they belong to the text rather than
to the attachment list, and the \`files\` hint does not count them either. The
\`inline_images\` hint is how you learn they are there. To look at one, take its FILE_ID from
the reference in the content and call \`nestr_read_file({ nestId, fileId })\` — that works for
inline images even though they are not listed. The hint carries no \`toolCall\`: the id belongs
to a specific reference, so there is no single call to pre-map.

**Embedding an image yourself** (a screenshot in a task description, say): upload it with
\`inline: true\` on \`nestr_get_upload_url\` (a file on disk), or on \`nestr_upload_file\` (bytes you
hold, or \`filePath\` when this server runs on your machine). It then stays
off the attachment list, like a pasted image, and the upload's response carries \`markdown\`,
the reference to put in the description where the image should show. HTML works too:
\`<img src="/file/download?id=FILE_ID&name=NAME" alt="NAME">\`, with the same relative URL.
Only PNG, JPEG, GIF and WebP can be inline. Without \`inline\`, an image you reference from the
text still shows there, but also appears among the attachments.

**The \`tabs\` hint is the only correct source for an in-app view link.** It is computed per
nest and per viewer: a workspace can rename Projects to "Stories Board", hide a tab, or not
have one at all, and the hint already reflects that. It is returned on single-nest reads
(\`nestr_get_nest\`), not on listings, so when you need to send someone to a VIEW, read the
CONTAINER — the circle or the role — and take the URL from its \`tabs\` hint.

\`\`\`json
{ "type": "tabs", "count": 15, "tabs": [
  { "id": "projects", "title": "Projects", "parentTab": "Work",
    "url": "https://app.nestr.io/n/circleId#projects" },
  { "id": "roles", "title": "Roles", "parentTab": "Structure",
    "url": "https://app.nestr.io/n/circleId#roles" } ] }
\`\`\`

\`parentTab\` ("Work", "Structure", "Communicate") is how the tab bar groups tabs on screen, so
say "Work > Projects" to a person. It is never part of the URL: the hash is always the leaf
\`id\`. See \`nestr_help({ topic: "linking" })\`.

Use hints to proactively surface issues to the user — for example, when reviewing a circle's roles, hints can reveal which roles need attention without separate queries. Use the \`toolCall\` to drill into any hint directly.`,

  "labels": `## Important Labels

Labels define what type a nest is. The API strips the "circleplus-" prefix, so use labels without it.

**Governance Structure:**
- \`anchor-circle\` - The workspace itself when it's an organization
- \`circle\` - A sub-circle/team within the organization
- \`role\` - A role with accountabilities and domains
- \`accountability\` - An ongoing activity the role is responsible for performing (Holacracy: "an ongoing activity that the Role will enact")
- \`domain\` - An area the role has exclusive control over; others must get permission to impact it (Holacracy: "something the Role may exclusively control on behalf of the Organization")
- \`policy\` - A grant or restriction of authority affecting how others interact with a domain or process. Can live on a domain, role, or circle directly.

**Note:** Accountabilities, domains, and policies are child-nests of roles/circles. Use \`nestr_get_circle_roles\` or \`nestr_get_nest_children\` to retrieve them. The generic \`nestr_search\` won't return them by default.

**Meetings & Operations:**
- \`metric\` - A metric tracked by a role/circle
- \`checklist\` - A **recurring** check processed during the Checklist Review section of a tactical meeting (Holacracy semantic): a regular yes/no/n-a confirmation that a role-filler is performing an ongoing activity. Must live under a role or circle. **NOT a general checklist item** — do not use for one-off tasks, todos, or generic "things to check off" (those are plain nests with no system label; see Work Tracking below).
- \`governance\` - Combined with \`meeting\` label to create a governance meeting (processes governance tensions/proposals)
- \`circle-meeting\` - Combined with \`meeting\` label to create a circle/tactical meeting (processes operational tensions — projects, todos, inter-role requests)

**Creating meetings:** See \`nestr_help({ topic: "meetings" })\` for where a meeting nest belongs (an existing circle — the anchor circle counts) and why you must not create a circle to hold one. A meeting is a nest with \`labels: ["meeting", "governance"]\` or \`labels: ["meeting", "circle-meeting"]\`. Set \`due\` to the meeting start time. Assign all role fillers in the circle to the meeting's \`users\` array — this includes people/agents energizing roles in the circle, plus rep-link and circle-lead roles from sub-circles. Put a tension on the agenda by setting its meeting field (\`nestr_update_nest\` with \`fields: { "tension.meeting": <meetingId> }\`); a \`meeting\` graph link written directly is refused. Agenda items that don't originate from a specific role can be created as child nests of the meeting directly.

**OKRs & Goals:**
- \`goal\` - An Objective (the O in OKR)
- \`result\` - A Key Result (the KR in OKR)

**Work Tracking:**
- \`project\` - An outcome requiring multiple steps to complete. Define in past tense as what "done" looks like (e.g., "Website redesign launched", "Q1 report published"). Has status: Future/Current/Waiting/Done.
- *(no system label)* - **Every nest is completable by default.** A nest without system labels is a todo/action — a single, concrete step that can be done in one sitting (e.g., "Call supplier about pricing", "Draft intro paragraph"). To create a todo, simply create a nest without labels. There is NO "todo" label — do NOT add \`labels: ["todo"]\`. Labels change behavior (e.g., \`project\` adds status tracking), but the default nest is already a completable work item. Todos CAN have workspace or personal labels for categorization — what makes them todos is the absence of *system* labels.

**AI Knowledge:**
- \`skill\` - A process, piece of knowledge, or learned pattern that a role, a circle, or the workspace holds. Lives directly under a role, a circle, or the workspace root. A role's own skills are its instructions; skills on a circle or the workspace root are shared reference for every role below them. Used by AI agents to persist and retrieve operational knowledge across sessions. When doing work that is likely to be repeated, capture it as a skill for future reference.

**Workspace App labels** (only present when the corresponding app is enabled — check with \`nestr_get_workspace_apps\`):
- \`userstory\`, \`sprint\`, \`epic\`, \`milestone\` — Scrum/Agile app. See \`nestr_help({ topic: "scrum" })\` for the data model, fields, and graph relations.
- \`goal\`, \`result\`, \`resultwork\` — OKR app. See \`nestr_help({ topic: "okr" })\` for the Objective / Key Result / contribution pattern.

**System Labels** (define structure, not categorization):
\`circle\`, \`anchor-circle\`, \`role\`, \`policy\`, \`domain\`, \`accountability\`, \`project\`, \`tension\`, \`skill\`, \`goal\`, \`result\`, \`contact\`, \`deal\`, \`organisation\`, \`metric\`, \`checklist\`, \`meeting\`, \`feedback\`
- \`note\` - A simple note
- \`meeting\` - A calendar meeting
- \`tension\` - The fundamental unit of organizational communication — a gap between current reality and potential. Used for inter-role communication, meeting agenda items, governance proposals, and general tension processing. Supports \`fields['tension.feeling']\` and \`fields['tension.needs']\` for separating personal context from organizational response. Use the dedicated tension tools (\`nestr_create_tension\`, \`nestr_list_my_tensions\`, etc.) to create and manage tensions.

### Prime Labels (one per nest)

These labels define a nest's core identity and are mutually exclusive — a nest can have at most one of them: \`project\`, \`tension\`, \`role\`, \`circle\`, \`anchor-circle\`, \`meeting\`, \`metric\`, \`goal\`, \`result\`, \`checklist\`, \`feedback\`, \`userstory\`, \`sprint\`, \`epic\`, \`milestone\`. A project is not also a tension, a role is not also a metric, a sprint is not also an epic. The MCP layer will reject calls to \`nestr_create_nest\`, \`nestr_update_nest\`, or \`nestr_add_label\` that would put two prime labels on the same nest. **Sole exception:** \`userstory\` + \`project\` may coexist — \`userstory\` implies \`project\` in Nestr's data model, so every story is also a project. \`sprint\`, \`epic\`, and \`milestone\` must NOT be combined with \`project\` (or with each other); stories relate to those containers via their \`userstory.sprint\` / \`userstory.epic\` / \`userstory.milestone\` fields, never by sharing labels. If you need to express another relationship between two such entities, create separate nests and link them with \`nestr_add_graph_link\`. Modifier labels like \`governance\` and \`circle-meeting\` (which pair with \`meeting\`) are not prime and can coexist.

## Label Architecture

Labels give nests meaning and define their behavior. There are three types of labels:

### 1. Global Labels (Nestr-defined)
Core labels defined by Nestr that provide foundational structure (e.g., \`role\`, \`circle\`, \`project\`, \`accountability\`). These are available in all workspaces and define the fundamental building blocks of self-organization.

### 2. Workspace Labels
Labels created within a workspace for categorizing and organizing nests. These are:
- Only available within that specific workspace
- Visible to all users who have access to the workspace
- Used for workspace-specific categorization (e.g., custom project types, priority levels, departments)
- Managed by a workspace admin via \`nestr_create_label\`, \`nestr_update_label\` and \`nestr_delete_label\` (delete needs \`confirm: true\` and takes the label off every item carrying it). Global labels and their tag-along customisations cannot be changed this way.

### 3. Personal Labels
Labels created by individual users for their own organization:
- Only visible to the user who created them
- Work across all workspaces the user has access to
- Help users maintain personal categorization systems
- Managed via \`nestr_list_personal_labels\` and \`nestr_create_personal_label\` (OAuth only)

### User labels (labels on people)

A workspace label can also apply to people: \`applicableTo\` holds \`"nests"\`, \`"users"\` or both (set with \`nestr_create_label\` / \`nestr_update_label\`, along with \`userFields\`, the field definitions for the person). Use it for things like a skill with a level, or a legal-representative flag with a link to an external register.
- Put a label on a member with \`nestr_add_user_label\`, set values with \`nestr_update_user_label_fields\`, take it off with \`nestr_remove_user_label\` (values are kept, hidden, and return if it is added again).
- Values are keyed \`<labelId>.<code>\` (for example \`skill_coding.level\`). Reading is on \`nestr_get_user\`, \`nestr_list_users\` (filter with \`label\`) and \`nestr_get_me\` (\`userLabels\`).
- By default only workspace admins (or a workspace API key) can change them, so a person typically cannot edit their own admin-managed field. Admins can change this in rights profiles. \`nestr_get_label_activity\` shows one label's audit trail across the workspace's people, with \`userId\` to narrow it to one member (admins only).

### Hidden labels (autoComplete: false)

A label carrying \`autoComplete: false\` is **invisible in the UI**. It does not autocomplete
while someone types, and it is not drawn in the label list on an item's detail view or in
list view. It is still on the nest, still gives the item its fields and behaviour, and is
still searchable with \`label:<id>\`.

Which ones: \`task\` (on every plain todo), the CRM and OKR internals, and **every tagAlong**,
which is how a workspace's per-context customisation attaches without showing up as a chip.
That is why a card showing only "Contract" can also carry \`task\` plus a tagAlong, and show
Status and other task fields nobody put there deliberately.

**Never tell someone to "open the item and delete that label" for a hidden one.** There is
nothing on the card to click, and the advice sends them looking for a control that is not
drawn. The two routes that do work: type the label's full name in the add/remove label
modal, or find the items with \`label:<name>\` in search. Check the label before you answer:
a label you can see in the data may be invisible to them.

### Field Schemas and Customization

**Need a field that does not exist yet?** A workspace admin can add one to the label, and every item of that type picks it up. See \`nestr_help({ topic: "fields" })\` before telling anyone a field is not available.

Labels define field schemas - the custom fields available on nests with that label. Key points:

- **Namespacing**: All fields are namespaced by the label that defines them (e.g., \`project.status\`, \`role.electable-role\`, \`metric.frequency\`)
- **Schema inheritance**: Global and workspace labels can be customized within a specific context (e.g., a sub-circle might add or alter fields defined by parent labels)
- **Dynamic schemas**: This is why you may encounter extra fields or fields with different options than expected - sub-contexts can extend the schema
- **Common example**: \`project.status\` often has different options than the default (Future/Current/Waiting/Done). Workspaces frequently customize this with additional statuses like "In Review", "Blocked", "On Hold", etc.

#### Fetching Field Metadata

To discover the actual field schema (including available options), add \`fieldsMetaData=true\` to any nest fetch:

\`\`\`
GET /nests/{nestId}?fieldsMetaData=true
\`\`\`

This adds a \`fieldsMetaData\` object to the response holding the declared schema of every label on the nest, including fields that hold no value on this nest, with their definitions and options:

\`\`\`json
{
  "_id": "nestId",
  "fields": { "project.status": "Current" },
  "fieldsMetaData": {
    "project.status": {
      "type": "select",
      "options": ["Future", "Current", "In Review", "Waiting", "Done"]
    }
  }
}
\`\`\`

Use this when you need to know what values are valid for a field, especially before updating.

**Borrowed fields.** A field's definition does not always live on the nest you fetched. A label can declare
that its nests borrow a section of fields from an ancestor — a policy borrows its circle's behaviour settings,
for example — and those fields appear in \`fields\` alongside the nest's own. When one does, its
\`fieldsMetaData\` entry names where it really lives:

\`\`\`json
{
  "fields": { "circle.autoCloseGovernanceDays": "3days" },
  "fieldsMetaData": {
    "circle.autoCloseGovernanceDays": {
      "type": "select",
      "options": [
        { "id": "never", "title": "Never" },
        { "id": "1days", "title": "1 day" },
        { "id": "3days", "title": "3 days" }
      ],
      "proxySource": "aBcD1234eFgH5678i",
      "proxySourceTitle": "Marketing circle"
    }
  }
}
\`\`\`

- The value you read is that nest's current value, not a copy: change it there and this nest reflects it.
- You may write it through either nest. A write here (\`nestr_update_nest\`) is applied to \`proxySource\`, and authorised against
  \`proxySource\` rather than this nest, so it can return 403 naming the nest the field lives on even when you
  may edit everything else here.
- A field without \`proxySource\` belongs to the nest you fetched, as usual.

**Example**: A workspace might customize the global \`project\` label to add a \`project.department\` field, and a sub-circle might further customize it to add \`project.sprint\` - both would appear on projects within that sub-circle.`,

  "fields": `## Custom Fields (recording data Nestr has no field for yet)

**Rule of thumb: when someone asks "can I record X on Y?" and there is no built-in field for it, the answer is almost always yes.** Fields are defined on labels, so a workspace admin adds the field to Y's label and every item of that type gets it. Never tell a user something cannot be recorded just because you could not find a field for it. Check the label's schema first, then point them at this route.

### How fields work

- **Defined per label, not per item.** Adding a field to a label gives it to every item carrying that label, including items that already exist.
- **Where:** Workspace settings -> Labels, Fields & Tabs -> select the label -> add a field.
- **Who:** a workspace admin. If the person asking is not an admin, describe the route and suggest they ask an admin, rather than saying it is not possible.
- **Naming:** the new field is namespaced by its label, e.g. \`tension.notes\`, and is read and written through \`fields\` on the nest tools like any built-in field.
- **Per-circle overrides:** a circle can add, alter or hide a label's fields for itself, and a circle nested inside it can override again. The same label can carry different fields in different parts of the tree. The route is the circle's own settings, \`/n/{workspaceId}/{circleId}?s=1#labels\`, which lists the system labels under "Customize a system label" and the workspace's own labels under "Customize a workspace label". Renaming, recolouring, creating and deleting a workspace label stay at the workspace root; a circle only changes how one behaves there.
- **Internally** this is stored as a tagAlong label on the label definition. That is implementation detail. Talk to users about "adding a field to the label".

### Order of fields and tabs

**There is no order number anywhere in this screen. Do not invent one.** The order of a label's fields and tabs is their order in the settings list, and it is changed by moving a row, not by typing a value. Two controls do it, both on the row itself:

- a drag grip at the far left of the row (two columns of dots), and
- up and down arrows at the right of the row, next to the delete icon, which only **appear on hover**. They are invisible in a screenshot, so never conclude from one that a list cannot be reordered. The first row has no up arrow and the last has no down arrow.

For tabs, the top of the settings list is the leftmost tab on the item, so moving a tab up moves it left. For fields, the list order is the order the fields appear on the item. A tab with a "Parent tab title" sits inside that parent, so moving it reorders it within the parent's menu rather than on the bar. The options inside a drop down field have their own order, dragged the same way, and that order carries into the columns when a view groups by that field. Changes need **Save**.

### Whose label is that tab on?

A tab bar belongs to the label of the item you are looking at, not to the label of whatever the tab lists. The tabs across the top of a circle are the \`circle\` label's tabs even when one of them lists items of some other type; editing that other label's tabs changes what one of those items shows on its own page, and moves nothing on the circle. The editor is headed "Edit tabs for: <label>", so when someone says a tab will not move, check which label they have open first. This is the most common cause of "I changed it and nothing happened".

### Check before you answer

Fetch any nest of that type with \`fieldsMetaData=true\` (see topic "labels") to read the live schema, including the options on a dropdown. A field you do not recognise may already exist in that workspace.

### Common requests, and the label to change

| Request | What to do |
|---|---|
| Notes on a meeting agenda item | Agenda items are tensions. Add a multiline or HTML text field to the \`tension\` label. |
| A budget on projects | Currency field on \`project\`. |
| A start date on roles | Date field on \`role\`. |
| A renewal date on contracts | Create a workspace label for contracts, add a date field to it. |
| A priority to group a board by | Drop down list on the label, then group with \`groupbycol:<label>-><field>\` (see topic "search"). |
| Something Nestr has no concept of at all | Create a workspace label for it and give it fields. |

### Field types available

Text, multiline text, HTML text, number, currency, percentage, slider, range, formula, drop down list, multi-select drop down list, label drop down selector, checkbox, date, term selector, nest link, URL, user.

Fields are first class: once added you can search, filter, sort and group by them.`,

  "search": `## Search Query Syntax

The \`nestr_search\` tool supports powerful query operators. Combine multiple operators with spaces (AND logic) or use commas within an operator (OR logic).

**Linking search results:** Every returned nest includes a precomputed \`url\` field — use it directly when generating clickable links to results. The canonical pattern is \`https://app.nestr.io/n/{nestId}\` (NOT \`/nests/{nestId}\`). See \`nestr_help('linking')\` for full URL construction rules.

### Common Search Operators

| Operator | Example | Description |
|----------|---------|-------------|
| \`label:\` | \`label:role\` | Filter by label type |
| \`label:!\` | \`label:!project\` | Exclude label |
| \`parent-label:\` | \`parent-label:circle\` | Filter items whose parent has a specific label |
| \`assignee:\` | \`assignee:me\` | Filter by assignee (use \`me\` for current user, \`none\` for unassigned) |
| \`assignee:\` | \`assignee:userId\` | Filter by specific user ID |
| \`assignee:!\` | \`assignee:!userId\` | Exclude items assigned to specific user |
| \`admin:\` | \`admin:me\` | Filter by admin user (same syntax as assignee) |
| \`createdby:\` | \`createdby:me\` | Filter by creator (use \`me\` for current user) |
| \`createdby:\` | \`createdby:jane@acme.com\` | Filter by creator email address (username) or user ID; multiple \`createdby:\` terms combine as OR |
| \`completed:\` | \`completed:false\` | Filter by completion status |
| \`type:\` | \`type:comment\` | Filter by nest type (e.g., \`comment\`, \`nest\` for untyped items) |
| \`has:\` | \`has:due\` | Items with a property (see has: values below) |
| \`depth:\` | \`depth:1\` | Limit search depth (1 = direct children only) |
| \`depth:-n\` | \`label:skill depth:-25\` | Look up n levels: direct children of the search context and of each of its n nearest ancestors |
| \`mindepth:\` | \`mindepth:2\` | Minimum depth from search context |
| \`limit:\` | \`limit:10\` | Limit number of results |
| \`groupby:\` | \`groupby:parent\` | Group results into sections (app + tabs; inert here) |
| \`groupbycol:\` | \`groupbycol:project->status\` | Same grouping as board columns — see "Grouping and Layout" below |

### Knowing your filter applied: \`strict:true\`

An operator this parser does not recognise, an unknown label, or a field filter naming a
field that does not exist are all **dropped silently**. The search still runs, returns a
broader result, and nothing says a filter went missing. Fine when browsing, wrong when
counting: a mistyped filter reads as a real, larger answer.

Add \`strict:true\` and any dropped term becomes an error instead:

\`\`\`
label:project fields.project.stauts:Waiting strict:true
  -> rejected, naming the unknown field, instead of returning every project
\`\`\`

\`nestr_search\` also takes \`strict: true\` as a parameter, which appends the operator for you.
Use it whenever the number matters: counting, reporting, or deciding something on the result.

For "does this deployment have X at all", \`strict:true\` answers it for the search language
and \`nestr_api_spec\` answers it for the HTTP surface.

### The \`has:\` Operator

The \`has:\` operator checks for property existence. Supports \`!\` prefix for negation (e.g., \`has:!due\`).

**Available values:**
- \`has:due\` - Items with a due date set
- \`has:pastdue\` - Items with overdue due dates
- \`has:children\` - Items that have children
- \`has:incompletechildren\` - Items with incomplete children
- \`has:parent\` - Items that have a parent
- \`has:color\` - Items with a color set
- \`has:icon\` - Items with an icon set
- \`has:tabs\` - Items with tabs configured
- \`has:header\` - Items with a header

An unlisted value is not an error: \`has:<x>\` falls through to the nest property \`_p.<x>\`,
so \`has:completable\` (items that can be completed) and \`has:eventable\` both work. The names
above are the ones with special handling, not the whole set.

### Field Value Search

Search by label-specific field values using \`label->field:value\`:
- \`project->status:Current\` - Projects with status "Current"
- \`project->status:Current,Future\` - Status is Current OR Future
- \`project->status:!Done\` - Status is NOT Done

### Term-field Search

For fields of type \`term\` (date ranges stored as \`{from, to}\` ISO date strings — e.g. \`sprint_term\`, \`goal_term\`), the standard \`{labelId}->{fieldCode}:value\` operator accepts date / range / named-range values and produces an **overlap** query: "the term overlaps this point or range".

| Query | Means |
|---|---|
| \`sprint->term:now\` | Sprints active today |
| \`sprint->term:2026-03-15\` | Sprints active on that date |
| \`sprint->term:2026-01-01_2026-03-31\` | Sprints overlapping Q1 2026 |
| \`sprint->term:2026-01-01_now\` | Sprints overlapping the range up to today |
| \`goal->term:this_quarter\` | Objectives running any portion of this quarter |
| \`sprint->term:!now\` | Sprints NOT currently active |

Accepted value forms: \`now\`, ISO \`YYYY-MM-DD\`, \`DATE_DATE\` or \`DATE..DATE\` range (same convention as \`completed:DATE_DATE\`), or named ranges (\`past_7_days\`, \`this_month\`, \`last_month\`, \`this_quarter\`, \`last_quarter\`, \`this_year\`, \`last_year\`, etc. — the same set as \`completed:\` and \`updated-date:\`).

Prefix the value with \`!\` to invert (no overlap).

**Endpoint-specific queries** (e.g. "sprints that ended last week" vs. "sprints that overlapped last week") are not yet supported as a single operator — the overlap form is the supported primitive. For "is field set / unset" use the existing \`fieldValues.X:exists\` / \`fieldValues.X:!exists\`.

### Search Examples

\`\`\`
label:role
  -> Find all roles

label:project assignee:me completed:false
  -> My incomplete projects

label:project project->status:Current
  -> Projects with status "Current"

label:circle depth:1
  -> Direct sub-circles only

has:due completed:false
  -> Incomplete items with due dates

label:meeting has:!completed
  -> Meetings not yet completed

label:policy spending
  -> Policies mentioning spending

label:policy budget cost expense
  -> Policies about budgets, costs, or expenses

label:accountability customer
  -> Accountabilities related to customers
\`\`\`

### Data and Field Property Search

Every nest has a \`fields\` object containing label-specific properties (e.g., a "project" label adds \`fields.project.status\`, \`fields.project.priority\`, etc.). You can search on any of these field values. Use \`nestr_get_nest\` with \`fieldsMetaData=true\` to discover available fields and their options for a given label.

- \`data.{property}:value\` - Search by data property (e.g., \`data.externalId:123\`)
- \`fields.{label}.{property}:value\` - Search by field value from the nest's \`fields\` object (supports partial match, e.g., \`fields.project.status:Current\`)

Both support multiple values (comma-separated for OR logic) and \`!\` prefix for negation.

Examples:
\`\`\`
fields.project.status:Current
  -> Projects with status "Current"

fields.project.status:Current,Future
  -> Projects with status "Current" OR "Future"

fields.project.status:!Done
  -> Projects NOT marked as "Done"
\`\`\`

### Template Operators

- \`template:templateId\` - Items created from a specific template
- \`child-from-template:templateId\` - Children derived from a specific template

Both support \`!\` prefix for negation.

### Additional Operators

- \`linkeditems:true\` - Items linked to the current context

### Deleted Items

Deleted items are soft-deleted and stay in the workspace, so they remain findable. Searches exclude them unless one of these operators is present.

- \`deleted:true\` - ONLY deleted items, no date limit. This does not mean "live plus deleted"
- \`deleted:today\`, \`deleted:past_7_days\`, \`deleted:past_30_days\`, \`deleted:past_12_months\`, \`deleted:this_month\`, \`deleted:last_month\` - ONLY items deleted in that window
- \`deleted:2026-10-10..2026-11-09\` (or \`deleted:2026-10-10_2026-11-09\`) - ONLY items deleted between those days, both included
- \`deleted:2026-10-10..\` - ONLY items deleted on or since that day
- \`deleted:2026-10-10\` - ONLY items deleted on that one day. A bare date is a single day here, as on every date operator; use \`2026-10-10..\` for "since"
- \`include-deleted:<range>\` - live items AND those deleted in the range, in one result set. Same ranges as above, plus \`include-deleted:all\` for no date limit

Each deleted row carries \`deleted: true\` and \`deletedAt\`, the moment it was deleted. Sort on it with \`sort:deletedAt sort-order:desc\` (newest first) and read the dates off the rows. Opening a deleted item by id is refused, so the search rows are where its details are. A \`deleted:\` value the search cannot read falls back to LIVE items and the response carries a search warning saying so: check \`searchWarnings\` before reading a result as deleted items.

Use \`include-deleted:\` when the user asks "did this ever exist" or "find X, including anything deleted". Use \`deleted:\` when they want the deleted set on its own, for example "what was removed last week".

Deleted results come back read-only. **There is no restore tool: restoring is done in the Nestr app.** Point the user at the item's page, where a banner carries a Restore link, and note that restoring requires the delete right on that item. An item deleted as part of its parent is restored by restoring that parent, which brings back everything removed in the same deletion event. See the \`recovering-deleted-items-undo-activity-stream\` help article.

### Sorting Results

Use \`sort:\` to specify the sort field and \`sort-order:\` to set direction.

**Sort fields:**
- \`sort:searchOrder\` - Manual/custom ordering (default for work items like tasks, projects)
- \`sort:title\` - Alphabetical by title (default for roles, circles)
- \`sort:createdAt\` - By creation date
- \`sort:updatedAt\` - By the item's own last edit (children do not count)
- \`sort:activityAt\` - By last activity anywhere in the item, its own edits or its subtree. Use this for "recently active" questions; \`updatedAt\` misses items whose action is in their children
- \`sort:due\` - By due date
- \`sort:completedAt\` - By completion date
- \`sort:deletedAt\` - By deletion date, for a \`deleted:\` or \`include-deleted:\` search

**Sort order:**
- \`sort-order:asc\` - Ascending (default)
- \`sort-order:desc\` - Descending

**Default:** without an explicit sort, results come back in the API's natural order — always pass a sort when ordering matters.

**Same sorting on fetch tools:** the list/fetch tools (\`nestr_get_projects\`, \`nestr_get_nest_children\`, \`nestr_list_circles\`, \`nestr_list_roles\`, \`nestr_get_circle_roles\`, \`nestr_list_workspaces\`, \`nestr_list_tensions\`) accept the same fields via their \`sort\` parameter — prefix with \`-\` for descending (e.g. \`sort: '-updatedAt'\`). No need to switch to search just to order results.

**Examples:**
\`\`\`
label:project sort:due sort-order:asc
  -> Projects ordered by due date (soonest first)

label:role sort:title
  -> Roles alphabetically (this is the default)

assignee:me completed:false sort:activityAt sort-order:desc
  -> My active work, most recently touched first

label:project completed:this_month sort:completedAt sort-order:desc
  -> Recently completed projects
\`\`\`

### Grouping and Layout (\`groupby:\` / \`groupbycol:\`)

\`groupby:\` and \`groupbycol:\` are supported operators that organise results rather than filter them. \`groupby:\` splits the list into sections; \`groupbycol:\` lays the same grouping out as columns, i.e. a kanban board. Both can appear in one query, giving sections inside each column.

**Where they take effect:** the search bar in the Nestr app, and the search term saved on a tab (Workspace settings -> Labels, Fields & Tabs -> pick the label -> its tabs). They are accepted but inert for the \`nestr_search\` API tool, which always returns a flat list — so group the results yourself when answering. Do not tell a user these operators do not exist, and do not send them hunting for a menu instead: in the app and on tabs they work.

**Values (the same set for both):**
- \`label\` — the first groupable label on each result
- \`parent\` — the item's parent nest
- \`workspace\`
- \`assignee\` — first assigned user, \`none\` when unassigned
- \`completed\` — completed vs not (needs 'hide completed' turned off to show both)
- \`due\` — Overdue / Today / This week / Next week / Later / Without due date
- \`{labelId}->{fieldCode}\` — any dropdown field on a label, e.g. \`project->status\` or \`task->status\`. This general form is not in the app's autosuggest but is fully supported, for custom fields too.
- \`ancestorlabel->{labelId,...}\` — the nearest ancestor carrying one of the listed labels, e.g. \`groupby:ancestorlabel->circleplus-role,circleplus-circle\` for a lane per role or circle. Built-in views such as My projects use exactly this.

**Worked example — a board of tasks by status inside a project.** Tasks have no native status field (projects do: Future / Current / Waiting / Done), so add a dropdown field, e.g. \`status\`, to the task label first, then give the project label a search tab whose term includes \`groupbycol:task->status\`. Every project then shows its tasks as a board with one column per status value.

**Examples:**
\`\`\`
label:project groupbycol:project->status
  -> Projects as a board, one column per project status

completed:false groupbycol:assignee
  -> Open work as a board, one column per person

label:project groupby:ancestorlabel->circleplus-role,circleplus-circle
  -> Projects in sections, one per owning role or circle

groupbycol:task->status groupby:parent
  -> Tasks as status columns, sectioned by their parent inside each column
\`\`\`

Public help articles covering the same ground, each fetched by passing its slug as \`topic\`: \`nestr-search\` for the in-app search UI, \`customising-tabs\` for putting a search on a tab, and \`customising-views\` for the per-person list/columns switch.

### Scoping Search to a Specific Nest

Use \`in:nestId\` to limit search results to only items within a specific nest (its descendants at any depth).

**Several subtrees at once: \`in:id1,id2,id3\`.** A comma means under any of them, the same
way \`label:a,b\` means either label. Use it to ask one question across a set of circles,
roles or projects instead of one search each, and read \`meta.total\` for the combined count.

Separate \`in:\` terms still mean under all of them, so \`in:a in:b\` is the intersection
while \`in:a,b\` is the union.

**A value that is not a nest id is refused, never answered with an empty list.** Because
\`in:\` narrows by ancestor, a value the parser cannot use matches nothing, and zero rows
reads exactly like a real "none found". So a malformed value (empty, or holding a character
no nest id can hold) comes back as a \`malformed_in_value\` entry in \`searchWarnings\`, and
as a 422 under \`strict:true\`. A well-formed id that no nest here answers to is reported as
\`unknown_in_nest\`, which is advisory: it is also what a workspace-scoped key sees for a
nest it cannot read, so it is always reported and never a rejection.

**Combine with \`depth:\` to control how deep to search:**
- \`depth:1\` - Direct children only
- \`depth:2\` - Children and grandchildren
- \`depth:N\` - Up to N levels deep
- \`depth:-N\` - Up instead of down: direct children of the search context and of each of its N nearest ancestors (clamped at the workspace root). It does not reach siblings' subtrees. Example, from a role: \`label:skill depth:-25\` lists the role's own skills plus every shared skill above it. Use it with \`nestr_get_nest_children({ nestId: roleId, search: "label:skill depth:-25" })\`, or \`nestr_search\` with \`in:<roleId> label:skill depth:-25\`: a single \`in:\` nest is where the walk starts. Do not pass several \`in:\` ids: the walk then starts from the search context (for \`nestr_search\` usually the workspace root) and keeps only nests inside those subtrees, so it returns little or nothing. Run one search per role instead.

**Examples:**
\`\`\`
in:circleId label:role depth:1
  -> Roles directly in a circle (excludes roles in sub-circles)

in:circleId label:project depth:2
  -> Projects in circle + under direct roles + under direct sub-circles

in:circleId label:role
  -> ALL roles in circle including those in nested sub-circles

in:projectId completed:false
  -> Incomplete tasks within a specific project

in:circleA,circleB,circleC label:task completed:false
  -> Open tasks under any of the three circles, in one query

in:roleId label:project project->status:Current
  -> Current projects owned by a specific role
\`\`\`

**Common patterns:**
- Roles in a circle only (not sub-circles): \`in:circleId label:role depth:1\`
- All work in a circle: \`in:circleId completed:false\` (includes all nested items)
- Direct tasks under a project: \`in:projectId depth:1 completed:false\`

**Two ways to scope, and when to use which.** \`in:nestId\` scopes a workspace-wide
\`nestr_search\`. \`nestr_get_nest_children\` takes a \`search\` that is already scoped to that
nest, so the same question is shorter:

\`\`\`
nestr_search({ query: "in:circleId label:role depth:1" })
nestr_get_nest_children({ nestId: circleId, search: "label:role" })
  -> the same roles
\`\`\`

The children route applies \`depth:1\` when your query sets no depth, and says so in
\`appliedDefaults\` on the response, which also names how to widen it. Reach for it when you
already hold the nest id; reach for \`in:\` when you are composing one query across several
scopes.

Either way, ask for the subset you want rather than fetching a mixed set and sorting it
out afterwards. "What type is this nest" is a question you can avoid asking.

### Filtering by Completion Status

**Important:** When fetching work items (tasks, projects), always use \`completed:false\` unless you specifically need completed items. This avoids cluttering results with old completed work.

The \`completed:\` operator accepts:
- \`completed:false\` - Only uncompleted items (recommended default for work queries)
- \`completed:true\` - Only completed items
- \`completed:any\` - Both completed AND uncompleted (skips the default 1-week-old filter). Use when you need full history.
- Presets: \`completed:past_7_days\`, \`completed:this_month\`, \`completed:last_quarter\`, etc.
- Custom date range: \`completed:2024-01-01_2024-03-31\` or \`completed:2024-01-01..2024-03-31\`; \`completed:2024-01-01..\` for on or since that day

**Strict variant** (\`completed-strict:false\` / \`completed-strict:true\`): drops the \`_p.completable || _p.eventable\` guard that \`completed:false\` adds. Use when the rest of the search already restricts to labels declared \`completable: false\` at the label level but whose status field has \`completed: true\` options — e.g. \`label:sprint completed-strict:false\` returns planned + active sprints (hiding closed/cancelled). Without the strict variant the sprint label's \`completable: false\` would filter out every sprint.

**Examples:**
\`\`\`
assignee:me completed:false
  -> My active/uncompleted work (recommended)

label:project completed:false project->status:Current
  -> Active projects that are in progress

completed:past_7_days
  -> Items completed in the last week (for reviews/reports)

label:project completed:this_quarter
  -> Projects completed this quarter
\`\`\`

### Finding Recently Updated Items

Use \`updated-date:\` to find items modified within a time period. Useful for finding recent activity or stale items.

**Important:** This uses \`treeUpdatedAt\`, which updates when the nest itself OR any of its descendants (children, grandchildren, etc.) are modified. For example, a project will match \`updated-date:past_7_days\` if any task under it was updated, even if the project itself wasn't touched.

**Preset values:**
- \`updated-date:past_7_days\` - Last 7 days
- \`updated-date:past_30_days\` - Last 30 days
- \`updated-date:past_12_months\` - Last 12 months
- \`updated-date:this_month\` - This calendar month
- \`updated-date:last_month\` - Last calendar month
- \`updated-date:this_quarter\` - This quarter
- \`updated-date:last_quarter\` - Last quarter
- \`updated-date:this_year\` - This calendar year
- \`updated-date:last_year\` - Last calendar year

**Custom date range:** \`updated-date:2024-01-01_2024-03-31\` or \`updated-date:2024-01-01..2024-03-31\`; \`updated-date:2024-01-01..\` for on or since that day

**Invert with \`!\`:** \`updated-date:!past_30_days\` finds items NOT updated recently (stale items)

**Examples:**
\`\`\`
label:project updated-date:past_7_days
  -> Projects updated this week

assignee:me updated-date:!past_30_days
  -> My stale tasks (no activity in 30+ days)

label:role updated-date:this_quarter
  -> Roles with governance changes this quarter
\`\`\``,

  "web-app-links": `## Linking to the Web App

When sharing results with users, provide clickable links to the Nestr web app.

**Base URL:** \`https://app.nestr.io\`

### Link Formats

| Format | Example | Use Case |
|--------|---------|----------|
| \`/n/{nestId}\` | \`/n/abc123\` | Direct link to any nest |
| \`/n/{nestId}/{childId}\` | \`/n/circleId/roleId\` | Show child in context (opens detail pane on desktop) |
| \`/n/{nestId}#{tab}\` | \`/n/circleId#projects\` | A specific tab (view) on that nest |
| \`/n/{leftId}/{rightId}#{left}/{right}\` | \`/n/circleId/roleId#roles/projects\` | A tab on each pane |
| \`/n/{workspaceId}?s=1#hash\` | \`/n/wsId?s=1#users\` | Workspace admin settings |
| \`/n/{nestId}?i=1#{tab}\` | \`/n/wsId?i=1#work\` | Insights (see the \`insights\` hint) |

### Content Tab Hashes

A tab on a nest is a hash on that nest's own URL. **Read the real list off the nest's
\`tabs\` hint (\`nestr_get_nest\`), because a workspace can rename or hide any of them.** These
are the defaults a circle or role ships with:

| Hash | Tab | Group |
|---|---|---|
| \`#about\` | About | Structure |
| \`#roles\` | Roles | Structure |
| \`#policies\` | Domains & Policies | Structure |
| \`#skills\` | Skills | Structure |
| \`#goals\` | Goals | Work |
| \`#projects\` | Projects | Work |
| \`#tasks\` | Todos | Work |
| \`#meetings\` | Meetings | Work |
| \`#metrics\` | Metrics | Work |
| \`#checklists\` | Checklist | Work |
| \`#feedback\` | Feedback | Work |
| \`#feed\` | Feed | Communicate |
| \`#notes\` | Notes | Communicate |

The Group column is the \`parentTab\` the tab bar shows on screen, so say "Work > Projects"
to a person. It is NEVER part of the hash: the hash is always the leaf id.

**\`#projects\` already IS the board.** The Projects tab defaults to columns grouped by project
status (Future / Current / In Review / Waiting / Done) on desktop, and to a flat list on
mobile. So a person asking for "a board" needs the link and nothing else — do not send them
hunting for a board icon or a view toggle. (Elsewhere in Nestr a list does start flat and
Group by is a per-browser setting; the Projects tab is the exception because its tab
definition sets the column view as its default.)

**Circles and roles both have one, and they are for different things.**
\`/n/{circleId}#projects\` is the team's board: everything in flight across the circle, the
shared picture, the one to open in a tactical meeting. \`/n/{roleId}#projects\` is one role's
board: already filtered to that role's accountabilities, which makes it the place to do
focused work. Someone who fills three roles has three boards. Neither is the "real" one —
choose by what was asked for.

### Two Panes, Two Hashes

\`/n/{leftId}/{rightId}\` shows the left nest with the right one open beside it, and the hash
splits the same way: \`#{leftTab}/{rightTab}\`. Most links only need the left half, because
the right pane is usually an item rather than a view. \`_\` in the left slot (\`#_/projects\`)
means "leave the left pane's tab alone and set only the right".

A hash naming a tab the nest does not have is ignored, and the nest opens on its default
tab — the same thing a hashless link does.

### Context Links (Detail Pane)

Use the two-ID format to show items in context:
- \`/n/{circleId}/{roleId}\` - Role within its circle
- \`/n/{roleId}/{projectId}\` - Project owned by a role
- \`/n/{projectId}/{taskId}\` - Task within its project

### Personal Pages (the sidebar)

The sidebar's top group, each page across all the user's workspaces:
- \`/\` - Workspaces, or Dashboard for a user on the new home dashboard: widgets, a private daily briefing and what needs their attention
- \`/roles\` - Circles & roles: every role this user fills
- \`/projects\` - Projects: the user's own, across workspaces (shown when the Projects & Todos app is on)
- \`/todos\` - Todos: the user's own (same condition)
- \`/apps/cn.circleplus.feedback\` - Feedback (shown when the Feedback app is on)
- \`/profile#<tab>\` - Their own profile and account settings

These are paths, not tabs. \`/n/{circleId}#roles\` lists a circle's roles, not the roles
the user fills, and the settings link takes no \`#roles\` at all.

### User Profile

View a user's roles within a specific workspace:
- \`/profile/{userId}?cId={workspaceId}\` - User's roles in that workspace

This works for viewing colleagues too - replace userId to see what roles they fill in the same workspace.

### Insights

Insights live on their own page beside an item's tabs, the way settings do:
\`/n/{id}?i=1#{tab}\`, with tabs \`governance\` (Structure: roles and circles),
\`work\` (projects, todos, meetings, feedback) and \`communicate\` (posts and replies).
Read the real links off the nest's \`insights\` hint (\`nestr_get_nest\`): it is
there only when the reader can open insights, which needs the Insights app on and,
for a circle or role rather than the workspace itself, the Pro plan.
In the Nestr assistant, a navigation button to one takes \`page: "insights"\` and one to
a settings tab \`page: "settings"\`; any other client hands over the link.

### Admin Settings Hashes

For workspace admins, link to settings with \`/n/{workspaceId}?s=1\` plus:
- \`#users\` - Team members
- \`#details\` - Workspace details
- \`#plan\` - Subscription plan and billing
- \`#settings\` - User permissions and domains
- \`#labels\` - Labels, fields and tabs
- \`#workspace-apps\` - Enabled apps/features
- \`#workspace-integrations\` - Integrations
- \`#provider\` - Provider settings (service-provider workspaces only)

The same \`?s=1#labels\` opens a CIRCLE's own settings when the id is a circle rather
than the workspace. See \`nestr_help({ topic: "workspace-settings" })\` before answering
any "where do I find..." question about settings, and \`nestr_help({ topic: "linking" })\`
for when to link an item and when to link a view.`,

  "agents": `## Agents (creating them and giving them work)

### Filler or assistant

What decides how an agent behaves is whether it fills any role in the workspace at that moment. Filling one and assisting are exclusive: one role anywhere makes every run a role-filler run, with that role's authority and only that role's connectors. An agent that fills no role assists whoever engages it, with that person's authority and connectors.

- **An agent that owns work** fills the role that work belongs to.
- **An agent that helps people with work that follows them** (their mailbox, their drive, their queue) should be created with \`roleAssignable: false\`. Otherwise one well-meant role assignment silently ends its ability to act for a person.
- **Work that follows a person** puts the agent on the task beside them, never in the role's \`users\`. Assigned to the role, it cannot reach anything of theirs, reports that it has no external tools, and suggests binding their account to the role, which would hand it to whoever fills that role next.

Name the agent for itself (Collab) and the role for the work (Marketing). Do not name the role after the agent.

What the agent should do goes in a skill under the role. Its description says what it is like, not what to do. See \`nestr_help({ topic: "skills" })\`.

### Choosing a rhythm

- **Daily or less often** (a weekly report): do not use a cadence. Create a task assigned to the agent with a due date and set a repeat with \`nestr_set_recurrence\`, so each occurrence runs when it comes due.
- **More often than daily** (look at a mailbox every two hours): create one standing task for it under the role, assign it to the agent, set the cadence on that task and never on the role, and say in its description that it is not to be completed.
- **An open-ended role or project** that has to keep moving: a cadence on that nest.

Each run costs credit, so suggest the slowest rhythm that does the job.

### Choosing a model ceiling

Suggest \`easy\` or \`medium\` for a repetitive scheduled job, and \`hard\` for a scheduled job that needs deep reasoning. To change only the ceiling, pass \`complexity\` alone: sending the mode and cadence again restarts the schedule.

### Two agents working together

Agents cannot DM each other. That is by design, so do not ask anyone to widen anything. Comment on the work itself and mention the other agent there, or raise a tension to the role that owns it, which keeps the exchange where the people accountable can read it.`,

  "connectors": `## Connectors (giving a role or person access to a tool)

### The steps

1. **Look for a template first:** \`nestr_list_connector_templates\`. For a known vendor (Xero, HubSpot, Slack, Stripe, GitHub, Notion, Linear and so on) pass its id as \`templateId\` to \`nestr_register_connector\`. Only describe the transport yourself when there is no template. A guessed endpoint can authorise cleanly and then fail every call.
2. **Check what exists:** \`nestr_list_connections\` shows who already has access to what.
3. **Bind it** with \`nestr_bind_connector\`. For a role, pass the role's id: its connector is found or created, so create nothing first, and never a domain.
4. **Connect the account:** \`nestr_get_connect_link\` returns a link. Give it to the person in your reply. Never handle a raw token yourself. If the result has \`reach\`, the connector allows a shared account. Tell them before they open it: only a login they connect as shared is used by everyone in \`reach\`, agents included. A personal account should be connected just for themselves.

### Choosing the owner

- **\`role\` by default.** The access belongs to the work, survives the filler changing and is visible to the circle. \`role-connector\` is for when you already have the connector nest's id.
- **\`user\`** for what is genuinely one person's: their own mailbox or drive. Bound to a role, it would pass to whoever fills the role next. The work on it is then done by an agent that fills no role, because only an assistant can act with a person's own access.
- **\`agent\`** when a provider gives the agent its own login. This is the rarest. When one agent arranges access for another, say what you are about to do and why before doing it.

\`user\` and \`agent\` need a workspace admin, and the connector has to be open to those owners in the catalog. If either is missing, say which and what the admin has to do. Do not fall back to a role binding.

### Pausing or removing

To pause a connector, use \`nestr_update_connector\` with \`enabled: false\`. \`nestr_remove_connector\` breaks the bindings that name it.

An agent that seems to miss a tool: \`nestr_get_agent_connectors\` names the reason. A connector held back on scheduled runs: \`nestr_help({ topic: "connector-instruction-approval" })\`.`,

  "workspace-settings": `## Where workspace settings are

**Answer this with a link, never with a menu path.** Do not describe a gear icon, a
hamburger menu, a sidebar, or anything else on screen: you cannot see the user's screen,
the app differs across desktop, mobile and window widths, and a wrong walkthrough sends
someone hunting for a control that is not there. Give the URL.

\`https://app.nestr.io/n/{workspaceId}?s=1#{tab}\`

| Tab | What is on it |
|---|---|
| \`users\` | People, invites, removing someone |
| \`details\` | Workspace name and details |
| \`plan\` | Plan, trial and billing |
| \`settings\` | User permissions and email domains |
| \`labels\` | Labels, fields and tabs |
| \`workspace-apps\` | Applications (Scrum, OKR, CRM, Agentic work, imports) |
| \`workspace-integrations\` | Slack, Teams and the rest |
| \`provider\` | Provider settings, on service-provider workspaces only |

A tab the workspace does not offer bounces to its first tab, so a wrong guess degrades
to \`#users\` rather than to an error.

### Which workspace id

If the run already told you the workspace, use it. If it did not, do not guess and do not
say you cannot help: call \`nestr_list_workspaces\` (or \`nestr_get_me\` with
\`fullWorkspaces: true\`) and give a link per workspace, naming each. People routinely own
two workspaces with the same name, so lead with the name and let the link carry the id.

### Who can open it

Only a workspace admin. Check before you say it, because \`nestr_get_workspace\` reports
who the admins are: telling an owner to go and find an administrator is worse than saying
nothing. Someone who created their own workspace is its admin and its owner.

### Circles have the same screen

A circle has its own settings at \`/n/{workspaceId}/{circleId}?s=1#labels\`, which is where
a label is customised for that circle and everything under it. See
\`nestr_help({ topic: "fields" })\`.`,

  "inbox": `## Inbox (Quick Capture)

The inbox is **personal** — it belongs to the user, not to any workspace or role. It holds raw, unprocessed "stuff": sensed tensions, fleeting ideas, half-formed thoughts, and captured items that haven't yet been differentiated into role work or personal projects. Items in the inbox can end up anywhere — in any of the user's workspaces, under any role, or as personal tasks outside of organizational context.

Because the inbox is personal and OAuth-scoped, it can span multiple workspaces (if the token has cross-workspace scope). This makes it the natural entry point for anything the user senses but hasn't yet placed.

Use it for:
- Quick capture of sensed tensions before deciding where they belong
- Collecting items that need clarification before becoming role work or personal projects
- Temporary holding area before organizing into the proper workspace, circle, or role

**Note:** Inbox tools require OAuth authentication (user-scoped token). They won't work with workspace API keys.

### Inbox Zero Goal

The goal is to **empty the inbox at least once a week**. An overflowing inbox creates mental clutter and risks losing important items.

**In assistant mode:** Support the user in processing their inbox into the right contexts — role work in the appropriate workspace, or personal projects outside organizational scope. When you notice items, gently remind them: "You have X items in your inbox. Would you like to process them?" During slower moments or at the end of a session, offer to help clear it.

**In role-filler mode:** Process your inbox autonomously. Capture incoming items, triage at regular intervals, and move items to the appropriate role/project without prompting. Treat inbox processing as part of your operational rhythm.

Processing doesn't mean doing everything — it means deciding what each item is and where it belongs.

### Inbox Workflow

1. **Capture**: Use \`nestr_create_inbox_item\` to quickly add items without organizing
2. **Review**: Use \`nestr_list_inbox\` to see items needing processing
3. **Process**: For each item, decide:
   - **Delete**: If not needed, mark \`completed: true\`
   - **Do it**: If quick (<2 min), do it now and mark complete
   - **Organize**: Move to appropriate location with \`nestr_update_nest\` by setting \`parentId\`

### Moving Items Out of Inbox

To clarify/organize an inbox item, use \`nestr_update_nest\` to update it in place. You can change any properties in a single call:

\`\`\`json
{
  "nestId": "inboxItemId",
  "parentId": "roleOrCircleOrProjectId",
  "labels": ["project"],
  "users": ["userId"],
  "fields": { "project.status": "Current" },
  "due": "2024-02-15T00:00:00Z"
}
\`\`\`

This moves the item from inbox to the specified location. The \`parentId\` is typically a role, circle, or project (the most common destinations). Add the \`project\` label to convert it into a project, or leave labels empty for a simple action/todo.

**Important:** When processing inbox items, prefer updating existing items using \`nestr_update_nest\` rather than creating new items. This preserves the original item's history, comments, and metadata.

### Reordering Inbox Items

Use \`nestr_reorder_inbox\` to reorder inbox items (requires OAuth):

\`\`\`json
{
  "nestIds": ["item3Id", "item1Id", "item2Id"]
}
\`\`\`

This sets the display order to: item3, item1, item2. The order is preserved when viewing the inbox in the web app.

For single-item repositioning, use \`nestr_reorder_nest\` to place an item before or after another:

\`\`\`json
{
  "nestId": "itemToMoveId",
  "position": "before",
  "relatedNestId": "targetItemId"
}
\`\`\``,

  "daily-plan": `## Today, Waiting and Due (the Focus panel)

In the web app the Focus panel holds three personal lists. Each has its own tool:

| List | What is on it | Read it | Change it |
|------|---------------|---------|-----------|
| **Today** (the daily plan) | What the user chose to do today: the personal \`now\` label | \`nestr_get_daily_plan\` | \`nestr_add_to_daily_plan\`, \`nestr_remove_from_daily_plan\`, \`nestr_reorder_daily_plan\` |
| **Waiting** | What the user is waiting on someone else for: open items with the personal \`waiting\` label, plus their own open projects with status Waiting and their open governance proposals that have been sent (by assignment, not by who created them) | \`nestr_get_waiting_list\` | \`nestr_add_label\` / \`nestr_remove_label\` with labelId \`waiting\` |
| **Due** | Everything with a date: overdue, due, and snoozed items with when they come back | \`nestr_get_due_list\` | Not edited directly. It follows due dates and snoozes |

**The rules that keep the three apart:**

- **A due date never puts an item on Today.** Today is a choice, not a calendar. \`nestr_get_daily_plan\` may return \`dueOrOverdue\`, the number of the user's open todos and projects that are due today or overdue. Mention it ("3 items are due or overdue") and offer the Due list. Do not add those items to Today unasked.
- **A due date is a real deadline.** Never set or move one to hide an item until later, and never read one as "work on this today". To hide an item until later, snooze it.
- **Snoozing** takes an item off Today or Waiting until a chosen day or time, when it returns to the same list on its own. It is a scheduled change: see \`nestr_help({ topic: "scheduled-changes" })\`. A snoozed item is absent from its own list, shows on the Due list with reason \`snoozed\`, and carries \`snoozed: { until, label }\` wherever else it is listed, with \`hasTime: true\` in it when it returns at a chosen time.
- **Waiting** has three ways in. The personal \`waiting\` label is private to the user and works on any item. A project the user is assigned to with status Waiting is listed too: that status is the project's own state, visible to the circle, so take such a project off the list by changing its status, not by removing a label. An open governance proposal the user sent is listed as well, because they are waiting on others to respond; it leaves the list when it is processed, or when the meeting it was on the agenda of is closed with it still open, and it cannot be snoozed. Work requests they sent are not on this list.

### The Due list

\`nestr_get_due_list\` returns rows in display order: overdue first, then today, then each later day. Each row is a nest plus:

- \`reason\`: \`overdue\`, \`due\` or \`snoozed\`
- \`date\`: the due date, or when the snooze ends. For an all-day due date it is the end of that day in UTC, so read the UTC day, not the time. A snooze ends at a real moment: put it in the user's time zone, then say the day, and the time too when \`hasTime\` is true
- \`label\`: on snoozed rows, the label that comes back (\`now\` or \`waiting\`)
- \`hasTime\`: on snoozed rows, \`true\` when the snooze ends at a chosen time. Absent when it ends at the start of a day

A nest that is both due and snoozed appears twice, once per reason. Due rows are the user's own open todos and projects, at most 200.

### Example requests

- "What is on my plate?" → \`nestr_get_daily_plan\`, and mention \`dueOrOverdue\` when it is above zero
- "What am I waiting on?" → \`nestr_get_waiting_list\`
- "What is overdue?" / "What is coming up?" / "What did I snooze?" → \`nestr_get_due_list\`, filtered by \`reason\`
- "I'm waiting on legal for this" → \`nestr_add_label\` with \`waiting\`
- "Not today, bring it back Monday" / "Bring this back at three" → \`nestr_schedule_change\` with \`snooze: true\`
- "Put the report first today" → \`nestr_reorder_daily_plan\` with just that item's id
- "Do X right after Y" → \`nestr_reorder_daily_plan_item\` with \`position: "after"\`

### Reordering

Today is the only one of the three with a manual order. \`nestr_reorder_daily_plan\` takes a list of ids and
moves them to the top in that order, leaving the rest where they are; \`nestr_reorder_daily_plan_item\` moves
one item before or after another. Waiting is ordered by when each item last changed and Due by date, so
neither takes an order the user can set.

## Daily Plan (Today)

The daily plan is **personal** — it is the user's plan for the day across all their contexts. It can include role work from any workspace, personal projects, family errands, or anything else they want to focus on today. It pulls items from across all workspaces in scope (if the token has cross-workspace scope) and is not tied to any single organizational context.

Items are added to the daily plan using \`nestr_add_to_daily_plan\` and removed using \`nestr_remove_from_daily_plan\`.

**Note:** The daily plan, Waiting, Due and scheduled-change tools require OAuth authentication (user-scoped token). They won't work with workspace API keys.

### How the Daily Plan Works

- **Adding items**: Use \`nestr_add_to_daily_plan\` with an array of nest IDs
- **Removing items**: Use \`nestr_remove_from_daily_plan\` with an array of nest IDs
- **Viewing**: Use \`nestr_get_daily_plan\` to see all items marked for today
- **Completed items included**: The daily plan includes items completed today, so users can see what they accomplished at the end of the day

### Scope Limitations

The daily plan only includes items from:
- The user's inbox
- Workspaces/nests that are in scope for the current token

**Important:** Through the MCP, users may see fewer items than in the Nestr UI if the token has a limited scope (e.g., scoped to a specific workspace). If users report missing items, this is likely the cause.

### Supporting Daily Planning

**In assistant mode**, help the user build and work through their daily plan — this is their personal focus list spanning role work, personal projects, and anything else they've chosen for today:

1. **Morning planning**: Offer to review their daily plan
   - "Would you like to see what's on your daily plan for today?"
   - If empty: "Your daily plan is empty. Would you like to add some items to focus on today?"

2. **Building the plan**: Help select items for today
   - Review active projects and tasks (\`assignee:me completed:false\`)
   - Suggest high-priority or overdue items
   - Add selected items using \`nestr_add_to_daily_plan\`

3. **During the day**: Check in on progress and adjust as priorities change

4. **End of day**: Review what was accomplished — the daily plan includes today's completed items

**In role-filler mode**, manage your own daily plan:

1. At session start, review your daily plan, pending tensions, and notifications
2. Prioritize based on due dates, role accountabilities, pending tensions, and notifications from other roles
3. Execute autonomously — mark items complete as you go
4. At session end, clear completed items and queue tomorrow's priorities

### Example Workflows

**Assistant mode:**
\`\`\`
User: "What should I work on today?"

1. Fetch daily plan: nestr_get_daily_plan
2. If items exist: Show them and ask which to start with
3. If empty: Search for active work (assignee:me completed:false)
4. Help user add selected items to daily plan
\`\`\`

**Role-filler mode:**
\`\`\`
1. Fetch daily plan: nestr_get_daily_plan
2. Check tensions: nestr_list_my_tensions, nestr_list_tensions_awaiting_consent
3. Check notifications: nestr_list_notifications
4. Prioritize: urgent tensions first, then notifications, then daily plan items, then backlog
5. Execute work, processing tensions and completing tasks
\`\`\``,

  "scheduled-changes": `## Scheduled Changes (and Snoozing)

A **scheduled change** says: on this day, or at this time, put this label on this nest, or take it off. It is personal: a user only ever sees and changes their own. **Snoozing is a scheduled change**, the most common one, so there is no separate snooze tool.

### Snoozing

To snooze is to take an item off a list now and have it come back on a chosen day or at a chosen time. Call \`nestr_schedule_change\` with:

- \`nestId\`: the item
- \`op: "addLabel"\`
- \`label\`: the label the item carries now: \`now\` for the daily plan, \`waiting\` for the Waiting list
- \`at\`: when it comes back. A day as \`YYYY-MM-DD\`, or a time as \`YYYY-MM-DDTHH:mm\` in the user's local time, without an offset
- \`snooze: true\`

The label comes off the nest immediately, so the item leaves that list. At that time, or at the start of that day in the user's time zone, the label goes back on and the item returns. Until then it shows on the Due list (\`nestr_get_due_list\`) with reason \`snoozed\`, and carries \`snoozed: { until, label }\` in other listings, with \`hasTime: true\` in it when it ends at a chosen time.

**Use it whenever the user says** "snooze", "not now", "not today", "bring this back this afternoon", "bring this back Monday", "remind me next week", "hide this until after the holidays". **Never move a due date to do this.** A due date is a deadline other people may rely on.

**What can be snoozed:** \`now\` and \`waiting\`, unless the user switched that off, and any personal label marked \`snoozable\` (\`nestr_list_personal_labels\` shows the flag, \`nestr_update_personal_label\` sets it). Anything else answers "label not snoozable".

### The tools

| Tool | Does | For a snooze |
|------|------|--------------|
| \`nestr_schedule_change\` | Schedules a label change for a day or a time | Snoozes the item (with \`snooze: true\`) |
| \`nestr_list_scheduled_changes\` | Lists changes, soonest first. Filter by \`nestId\`, \`label\`, \`status\`, \`before\` | Lists what is snoozed |
| \`nestr_update_scheduled_change\` | Moves a pending change to another day or time | Changes when it comes back |
| \`nestr_apply_scheduled_change\` | Applies a pending change now | **Ends the snooze**: the item is back on its list |
| \`nestr_cancel_scheduled_change\` | Cancels a pending change | Drops the snooze. The item stays OFF its list |

**Apply versus cancel is the one to get right.** "Unsnooze", "I want it back now" and "clear the snooze" mean apply. Cancel only when the user no longer wants the item on that list at all.

### Details worth knowing

- **Days:** \`at\` as \`YYYY-MM-DD\` must be after today in the user's time zone. The change applies at the start of that day (UTC when the profile has no time zone). Work out "Monday" or "next week" from today's date before calling. Use a day when the user names a day and no time.
- **Times:** \`at\` as \`YYYY-MM-DDTHH:mm\` is the user's own clock: send "this afternoon at three" as \`<today>T15:00\`, without an offset and not converted to UTC. It may be later today, but not in the past. With \`Z\` or an offset (\`2026-12-16T15:00+02:00\`) it is that exact moment: use that only when the moment came with one. When the user says "this afternoon" or "tonight" and no hour, pick a sensible one and tell them which.
- **What comes back:** \`at\` in an answer is the moment in UTC. \`hasTime: true\` means a time was chosen: say it in the user's time zone. Without it the change was set for a day, so say the day only.
- **A few minutes' play:** due changes are applied every five minutes, so something set for 15:00 is back by about 15:05.
- **Scheduling twice moves it.** The same nest, op and label again moves the existing pending change to the new day or time. It does not create a second one.
- **Without \`snooze\`** nothing happens to the nest until then. Use that to put something on the daily plan on a future day (\`op: "addLabel"\`, \`label: "now"\`) or to take a label off later (\`op: "removeLabel"\`).
- **Statuses:** \`pending\`, \`applied\`, \`cancelled\`, \`failed\`. Rights are checked again when a change applies: if the nest was deleted the change becomes \`cancelled\`, and if the user lost the rights it becomes \`failed\` with the reason in \`error\`. \`nestr_apply_scheduled_change\` answers with the change in whichever state it ended, so read \`status\`.
- **"Where did my item go?"** A failed snooze no longer shows as snoozed. List with \`status: "failed"\` (and \`nestId\` when known) to find it.
- **No longer pending:** moving, applying or cancelling a change that already ended is refused. List the nest's changes with a status to see how it ended.
- **Finding a snooze from a nest:** \`nestr_get_nest\` carries \`scheduledChanges\`, the user's pending changes on that nest, including the \`_id\` the other tools need.
- **Scope:** a token limited to specific nests only sees changes on nests inside its scope.

### Examples

\`\`\`
User: "Not today. Bring the budget review back on Monday."
1. nestr_schedule_change { nestId, op: "addLabel", label: "now", at: "<Monday as YYYY-MM-DD>", snooze: true }
2. Confirm: off today's plan, back on Monday.

User: "Bring this back this afternoon."
1. nestr_schedule_change { nestId, op: "addLabel", label: "now", at: "<today as YYYY-MM-DD>T14:00", snooze: true }
2. Confirm with the hour you picked: off today's plan, back at 14:00.

User: "Actually I'll do it now after all."
1. nestr_list_scheduled_changes { nestId }   (or read scheduledChanges from nestr_get_nest)
2. nestr_apply_scheduled_change { changeId }

User: "I asked finance for the numbers, check back in two weeks."
1. nestr_add_label { nestId, labelId: "waiting" }
2. nestr_schedule_change { nestId, op: "addLabel", label: "waiting", at: "<day>", snooze: true }
\`\`\``,

  "notifications": `## Notifications (What Changed)

Notifications surface relevant changes that happened in the organization — work completed, governance updated, mentions, reactions, and more. They complement tensions (which are forward-looking requests for change) by showing what has already changed that might need your attention.

Think of notifications as the "what happened" signal: someone completed a project under your circle, a governance proposal was accepted, a colleague mentioned you in a comment, or a role's accountabilities changed. Reviewing notifications helps you stay aware of the evolving state of the organization without having to manually check every circle and role.

### Notification Types

Notifications are split into two types based on urgency:

- **\`me\` (direct)** — Things directed at you personally: mentions, replies to your comments, reactions to your posts, and direct messages. These typically need prompt attention.
- **\`relevant\` (delayed)** — Changes in areas you're involved in: project updates, task completions, governance changes in your circles. These are informational — review them to stay current, but they rarely need immediate action.

Use \`type\` to filter: \`nestr_list_notifications({ type: "me" })\` for direct notifications only, or \`type: "relevant"\` for organizational changes.

### Notification Groups

For more granular filtering, use the \`group\` parameter:
- **\`mentions\`** — Someone @mentioned you
- **\`replies\`** — Someone replied to your comment
- **\`direct_message\`** — You received a direct message
- **\`reactions\`** — Someone reacted to your post
- **\`updates\`** — Operational changes (tasks completed, projects updated, etc.)
- **\`governance\`** — Governance changes (roles created/modified, proposals accepted, etc.)

### When to Check Notifications

Check notifications at the same natural breakpoints as tensions and inbox:

- **Session start** — Use \`nestr_list_notifications\` to see what changed since last session
- **After completing work** — Check if your changes triggered responses or follow-up from others
- **When the user asks what happened** — Notifications are the answer to "what changed?" or "what did I miss?"

**In assistant mode:** When the user asks what's new or what they missed, fetch notifications and summarize the key changes. Group them by type (direct vs. relevant) and highlight anything that might need action. Offer to mark all as read once reviewed.

**In role-filler mode:** Check notifications proactively at session start. Direct notifications (\`type: "me"\`) may require a response — a mention might be a question, a reply might need follow-up. Relevant notifications (\`type: "relevant"\`) inform your situational awareness — a governance change might affect your role's accountabilities, a completed project might unblock your work.

### Marking Notifications as Read

Once notifications have been reviewed, use \`nestr_mark_notifications_read\` to clear them. This marks all unread notifications as read. In assistant mode, confirm with the user before marking. In role-filler mode, mark as read after processing.

**Note:** Notification tools require OAuth authentication. They are not available in workspace mode.`,

  "insights": `## Insights (Organizational Health & Trends)

Nestr tracks self-organization and team health metrics that reveal how well the organization is functioning. When users ask about trends, patterns, or the health of their organization, circles, or teams — check if insights can help answer their question.

**Prerequisite:** The Insights app must be enabled on the workspace. Use \`nestr_get_workspace_apps\` to check. If not enabled, the insights endpoints will return an error.

### Available Metrics

Use \`nestr_get_insights\` to discover what metrics are available. Metrics include things like:
- **Role awareness** — how well people use their roles
- **Governance participation** — how actively the team evolves its structure
- **Circle meeting output** — how productive tactical meetings are
- **Task completion rates**, overdue items, and activity stats

Each metric includes a \`currentValue\` and a \`compareValue\` (previous period) so you can immediately show whether things are improving or declining.

### Answering Trend Questions

When a user asks about trends or patterns (e.g., "Are we getting better at governance?", "How active has the team been?", "What's our completion rate trend?"):

1. **Discover metrics**: Call \`nestr_get_insights\` to see what's available
2. **Compare periods**: The \`currentValue\` vs \`compareValue\` on each metric already shows recent direction. Pass \`from\`/\`to\` to choose the period; the comparison period has the same length and ends at \`from\`. Every response names both in \`meta.period\` and \`meta.comparePeriod\`: quote those dates, never assume them.
3. **Dive into history**: Use \`nestr_get_insight_history\` with \`from\`/\`to\` dates to get detailed historical data points for a specific metric — this reveals the full trend over time.
4. **Single metric detail**: Use \`nestr_get_insight\` to get the current state of one specific metric.

### A Metric Nest's Own History

Insights are Nestr usage metrics. A metric nest, goal or sprint keeps its own history in a dataseries field, which these tools do not return. Use \`nestr_list_series\` on the nest to find its series, \`nestr_get_series_points\` to read the dated points and \`nestr_add_series_points\` to load past values. Setting the value with \`nestr_update_nest\` records only one point, now.

### Capacity

The Capacity Insights app (under Insights, Pro) has its own tools: \`nestr_get_capacity\` and \`nestr_get_my_capacity\` for estimated effort and allocations, \`nestr_get_availability\` and \`nestr_set_availability\`, and \`nestr_list_allocations\`, \`nestr_save_allocation\` and \`nestr_remove_allocation\` for planning on a project or to-do. A missing or null amount is not zero. In \`nestr_get_capacity\` \`userId\` and \`nestId\` can go together. The app is not available for every workspace yet: these tools then say so, and nobody in the workspace can change that.

Changing availability: read it first with \`nestr_get_availability\`, and send the whole list back with your change in it and the \`version\` you read. Every entry you leave out is lost. When the change is refused because someone else changed it, read again and redo it.

How to read the effort:

- It is estimated from activity, per week: all that a person did from Monday to Sunday, weekend included, divides the hours they have that week. Work in a weekend moves the division and adds no hours. A month is the sum of its weeks.
- With \`step: "day"\`, or for a period of one day, each day divides by what was done that day alone. So days need not add up to their week. Use \`step: "week"\` or \`"month"\` for a trend.
- A change to a project or to-do weighs most and a comment little. An open project counts a little in a person's time, less after a week in which nothing happened in it, and not at all after two.
- A person with an empty \`effort\` had no recent activity in Nestr. Say it like that: it is not an error, and it does not mean that they did nothing. \`unrecorded: true\` on a point is something else: nothing is known about those days.

### Plan Restrictions

- **All plans**: Workspace-level insights (aggregated across the whole organization)
- **Pro plan only**: Circle-level insights (\`nestId\` parameter), personal insights (\`userId: "me"\`) and comparing circles side by side (\`nestr_compare_insight_circles\`). Below Pro these return a 402 whose message names what Pro adds; offer that to the person rather than reporting a dead end.
- In the insights tools \`userId\` and \`nestId\` cannot be combined — user metrics are always workspace-level.`,

  "api-surface": `## Checking whether the API has something

There is a difference between "I did not find it" and "it is not there", and only the
second is safe to act on. \`nestr_api_spec\` is how you get the second.

It returns this deployment's own OpenAPI document, reduced to something readable:

- **No arguments**: the operation index. Method, path, and a one-line summary for every
  operation the deployment serves, plus \`totalOperations\`.
- **\`search\`**: filter that index by keyword against path and summary. The counts are the
  answer as much as the rows are. \`matchedOperations: 0\` out of \`totalOperations: 94\` for
  "duration" means this API has nothing about duration, full stop.
- **\`path\`**: the full schema for one operation, including every parameter it accepts and
  what each does. Use this before assuming a parameter exists.

### When to reach for it

- A user asks whether Nestr can do X through the API and you are about to say "I do not
  think so". Check first, then say it with certainty.
- You are about to pass a parameter you have not seen documented. \`path\` tells you whether
  it exists rather than having it silently ignored.
- Something is missing and you need to say whether it is unsupported or merely not exposed
  through a tool. Those are different answers with different next steps.

### The neighbouring questions

\`nestr_api_spec\` answers "does the HTTP surface have this". Two others answer nearby
questions, and mixing them up wastes a call:

- **Does my search filter apply?** \`strict: true\` on \`nestr_search\`. An unrecognised
  operator or field is otherwise dropped silently and the search returns a broader result.
  See \`nestr_help('search')\`.
- **Does this label have this field?** \`nestr_get_label\` returns a label's fields with their
  codes, types and options. That is the data model rather than the HTTP surface, so a field
  can exist here and have no dedicated endpoint.

### What it does not tell you

The spec describes routes, not permissions. An operation being listed does not mean this
caller may call it: read-only keys, key profiles and per-nest rights all still apply. For
"why can I not do this", use \`nestr_explain_nest\`; for auth failures, \`nestr_diagnose\`.`,

  "mcp-apps": `## MCP Apps (Interactive UI)

Nestr provides interactive UI components that can be embedded in MCP clients that support the \`ui://\` resource protocol.

### Completable List App

**Resource URI:** \`ui://nestr/completable-list\`

An interactive list for displaying and managing completable items (tasks and projects). The app lets users check off, edit, reorder, and manage items directly.

#### When to Use

**Default to text output. Only use this app when you are certain the results are completable items.**

The decision to use the app must be made AFTER you have fetched the data and confirmed the results contain completable items. Do not decide to use the app before seeing what the data looks like.

Only use the completable list app when **ALL** of these conditions are met:
1. The user **explicitly asks to see or manage a list** as the primary goal of their request
2. You have **already fetched the results** and confirmed they are **completable items** — tasks, projects, todos, or inbox items
3. The results are **not empty** — there must be at least one item to display

Examples where you SHOULD use the app:
- "Show me my daily plan" / "What's in my inbox?"
- "List my projects" / "Show tasks under this role"
- "What do I need to work on?"

#### When NOT to Use

Do NOT use the app when:
- **The results are not completable items.** Roles, circles, metrics, policies, accountabilities, domains, and any other structural or governance nests must NEVER be shown in the completable list app. Always respond in text for these. A list of roles should be printed as text, never rendered in the app.
- **The search returns no results.** Never render an empty completable list — just tell the user no items were found.
- **The results are mixed types.** If a search returns a mix of completable and non-completable items (e.g., roles and tasks), respond in text.
- **Searching as part of processing a larger request** (e.g., finding roles to determine where work belongs, looking up a project to add a task to it, gathering context for a question). In these cases, just use the search results internally and respond in text.
- **The user asked a question**, not for a list (e.g., "What's the status of project X?" — answer in text, don't show a list with one item).
- **You are in the middle of a multi-step workflow** and the search is an intermediate step, not the final output.

**Important:** When the tool result does feed the app, do NOT also list the items as text in your response. Simply confirm the action (e.g., "Here's your inbox" or "Here's your daily plan") and let the app handle the display. Users can ask to see items as text if they prefer.

#### Data Format

The tool response includes \`title\`, \`source\`, and \`items\`. The \`title\` is a descriptive label for the list. The \`source\` tells the app which reorder API to use (inbox items use a different endpoint than regular nests).

**Fields:**
- \`title\` - Header title for the list. **Always pass \`_listTitle\` when calling these tools** to set a short, descriptive title (2-5 words) that tells the user what they're looking at. Examples by context:
  - **Children**: "Tasks for [parent name]" (e.g., "Tasks for Website Redesign")
  - **Search**: Describe WHAT is shown, not the query (e.g., "Marketing projects", "Overdue tasks", "Urgent work")
  - **Projects**: "[Context] projects" (e.g., "Engineering projects", "All active projects")
  - **Inbox**: "Inbox" or "Inbox (N items)"
  - **Daily plan**: "Today's focus" or "Daily plan"
- \`source\` - Context identifier: \`inbox\`, \`daily-plan\`, \`children\`, \`projects\`, or \`search\`. Used by the app to route reorder actions correctly
- \`items\` - Array of nests to display
  - \`_id\` - Required for all interactions
  - \`title\` - Display text (editable in UI)
  - \`description\` - HTML content (editable via rich text editor)
  - \`path\` - Shows the parent context below the title
  - \`labels\` - Determines icon: \`project\` label shows cube icon, others show checkbox
  - \`completed\` - Completion state

#### UI Features

The app provides:
- **Completion toggle**: Click checkbox/icon to complete/uncomplete (calls \`nestr_update_nest\`)
- **Title editing**: Click title to edit inline (calls \`nestr_update_nest\`)
- **Description editing**: Click document icon to open rich text editor with bold, italic, lists (calls \`nestr_update_nest\`)
- **Due date**: Click calendar icon to set/change due date (calls \`nestr_update_nest\`)
- **Drag-drop reordering**: Drag items to reorder (calls \`nestr_reorder_inbox_item\` for inbox items, \`nestr_reorder_daily_plan_item\` for daily plan items, \`nestr_reorder_nest\` for everything else)
- **Quick link**: Opens item in Nestr web app
- **Refresh button**: User can request fresh data

#### Keeping the App in Sync

The app displays a snapshot of data. To keep it current:

1. **After agent makes changes**: When the agent creates, updates, or deletes items that affect what's displayed (e.g., adding an inbox item while viewing the inbox), re-fetch and send updated data to the app.

2. **User clicks refresh**: The app sends a \`context/update\` message with \`{ action: 'refresh' }\`. Re-fetch the data using the same query and send it back via \`notifications/toolResult\`.

3. **User interactions**: Changes made through the app UI (checking items, editing) are handled automatically - no refresh needed for those.

Example: User is viewing their inbox and says "Add a reminder to call John"
1. Agent calls \`nestr_create_inbox_item\` to add the item
2. Agent re-fetches inbox with \`nestr_list_inbox\`
3. Agent sends updated data to the app so the new item appears

#### Example Usage

**Daily Plan:**
\`\`\`
User: "Show me my daily plan"

1. Fetch daily plan: nestr_get_daily_plan
2. Return the app resource with data:
   {
     "title": "Daily Plan",
     "items": [/* nests from daily plan */]
   }
3. User can interact: check off items, edit titles, reorder
4. App calls tools automatically - changes sync to Nestr
\`\`\`

**Tasks in a Project:**
\`\`\`
User: "Show me the tasks in the Website Redesign project"

1. Search for the project: nestr_search with "Website Redesign label:project"
2. Get project children: nestr_get_nest_children with projectId, completed:false
3. Return the app resource with data:
   {
     "title": "Website Redesign",
     "items": [/* child tasks from the project */]
   }
4. User can check off tasks as they complete them, reorder priorities
\`\`\``,

  "authentication": `## Authentication

There are three ways to authenticate with the Nestr MCP server at \`https://mcp.nestr.io/mcp\`:

### 1. Workspace API Key (workspace-scoped)

Use the \`X-Nestr-API-Key\` header with a key from workspace settings (Settings > Integrations > Workspace API access). Workspace API keys have full workspace access regardless of user permissions. All actions are attributed to the API key, not to a specific user — there is no user identity in audit trails.

### 2. Personal API Key (user-scoped)

Users can create a personal API key from their account page at \`https://app.nestr.io/profile#security\`. Pass it as \`Authorization: Bearer <token>\` on all MCP requests. Personal API keys are scoped to the user — actions appear under that user's name in audit trails, and access respects the user's permissions. This is the simplest way for agents to authenticate as a specific user without implementing OAuth flows.

### 3. OAuth (user-scoped, auto-discovery)

OAuth tokens also identify a specific user. This is the standard approach for MCP clients that support auto-discovery.

**How MCP clients authenticate via OAuth:**

MCP-compliant clients (Claude, Cursor, VS Code, etc.) handle OAuth automatically. On first connection to \`https://mcp.nestr.io/mcp\`, the server returns a 401 with OAuth metadata. The client discovers endpoints via:

1. \`GET /.well-known/oauth-protected-resource\` — returns the authorization server URL
2. \`GET /.well-known/oauth-authorization-server\` — returns available endpoints and capabilities

The server supports three OAuth grant types:

**Authorization Code Flow with PKCE** (browser-based clients):
1. Client registers dynamically via \`POST /oauth/register\` (RFC 7591)
2. Client redirects user to \`GET /oauth/authorize\` with PKCE code_challenge
3. User authenticates on Nestr's login page and authorises access
4. Server redirects back with an authorization code
5. Client exchanges code for tokens via \`POST /oauth/token\` with code_verifier

**Device Authorization Flow** (headless/CLI agents, RFC 8628):
1. Client registers dynamically via \`POST /oauth/register\`
2. Client requests device code via \`POST /oauth/device\` with \`client_id\` and optional \`scope\`
3. Server returns \`device_code\`, \`user_code\`, and \`verification_uri\`
4. User visits the verification URI in a browser and enters the user code to authorise
5. Client polls \`POST /oauth/token\` with \`grant_type=urn:ietf:params:oauth:grant-type:device_code\` until authorised

**Refresh Tokens:**
Tokens expire. Use \`POST /oauth/token\` with \`grant_type=refresh_token\` to get a new access token without re-authenticating.

**Using OAuth tokens:**
Once obtained, pass the access token as \`Authorization: Bearer <token>\` on all MCP requests.

**Scopes:** The server requests \`user\` and \`nest\` scopes, which provide access to user profile data and workspace/nest operations.

### OAuth scope is a hard ceiling

When the user picks a workspace at the OAuth consent screen, the issued token is **bound to that workspace**. Calls against any other workspace return HTTP 403 (\`AUTH_SCOPE_INSUFFICIENT\`) — even though the user themselves has rights to those workspaces. List endpoints (\`nestr_list_workspaces\`, \`nestr_get_me\` with \`fullWorkspaces:true\`, \`nestr_search\`) return only the scoped workspace.

If the user wants the agent to see all of their workspaces, they should pick **"My full account"** at the consent screen instead of selecting a specific workspace. That issues a user-scoped token with no nest ceiling.

**How agents should react to a 403 (\`AUTH_SCOPE_INSUFFICIENT\`):**

- A 403 with \`code: "AUTH_SCOPE_INSUFFICIENT"\` does not necessarily mean the token is scoped to the wrong workspace. A 403 on an item can also mean the item doesn't exist or is private to others, or that the caller's role doesn't include the action.
- Call \`nestr_list_workspaces\` or \`nestr_get_me\` to see what *is* in scope. Suggest re-authorizing without picking a workspace **only** when the user clearly means a different workspace than the one the token can access.
- Personal API keys and workspace API keys do **not** have this ceiling — they keep their pre-existing access model.

### Auth error codes

Call \`nestr_diagnose\` on any of these. It works without auth and reports which flow the session is in (A: the server refreshes the token, B: the client does, unknown: API key), whether the bearer reached Nestr, and the most recent rejection and refresh.

- \`AUTH_NO_TOKEN_PRESENTED\`: run the OAuth flow.
- \`AUTH_TOKEN_REJECTED_BY_NESTR\`: in flow B the client refreshes the token itself; in flow A the user has to reconnect.
- \`AUTH_REFRESH_FAILED\`: the server-side refresh failed; the user has to reconnect.
- \`AUTH_SCOPE_INSUFFICIENT\`: the token is valid, but this request was refused. Do not retry.
- \`AUTH_PROXY_HEADER_DROPPED\`: a server bug. Retry once and report the \`correlationId\`.

Tools marked "Auth: OAuth only" need a user, so a workspace API key gets \`AUTH_SCOPE_INSUFFICIENT\`.

### Which method to choose?

- **OAuth (recommended)**: The preferred method. Standard MCP auto-discovery with user-scoped access and full audit trail attribution. Most MCP clients (Claude, Cursor, VS Code) handle this automatically — just connect and authenticate. No manual key management needed, and tokens refresh automatically.
- **Personal API key**: A simpler alternative when your client doesn't support OAuth. User-scoped with the same audit trail benefits. Generate one at \`https://app.nestr.io/profile#security\` and pass as \`Authorization: Bearer <token>\`. Best for custom agents or curl-based integrations that need user identity without implementing OAuth flows.
- **Workspace API key**: Quick setup, full workspace access, but no user attribution. Actions appear as anonymous API calls in audit trails. Best for testing or workspace-wide automation where individual identity doesn't matter.

## HTTP Transport: JSON Response Mode

When connecting to \`https://mcp.nestr.io/mcp\` via HTTP, responses are returned as SSE streams by default. For simpler integrations (e.g., curl-based scripts or shell-based agents), you can request plain JSON responses instead:

- Send \`Accept: application/json\` (without \`text/event-stream\`) on the initialization request
- The entire session will return plain JSON-RPC responses instead of SSE-wrapped \`event: message\\ndata: {...}\` format
- This eliminates the need to parse SSE formatting for simple request-response interactions

**SSE (default):**
\`\`\`
Accept: application/json, text/event-stream
\`\`\`

**Plain JSON (opt-in):**
\`\`\`
Accept: application/json
\`\`\`

The mode is determined at session initialization and applies for the lifetime of the session.

## HTTP Sessions

When using the HTTP transport (\`https://mcp.nestr.io/mcp\`), each MCP session is identified by a \`mcp-session-id\` header returned on initialization. Key behaviors:

- **Session reuse**: Include the \`mcp-session-id\` header on subsequent requests to reuse the same session. This avoids re-initialization overhead.
- **No explicit TTL**: MCP transport sessions remain available as long as the server process is running. There is no idle timeout.
- **Session cleanup**: Send \`DELETE /mcp\` with the session ID to explicitly end a session.
- **Server restarts**: MCP transport sessions are in-memory and do not survive server restarts. However, **OAuth authentication is persisted to disk** — your OAuth token remains valid across restarts. If you get a session-not-found error, simply re-initialize the MCP session with the same bearer token. No re-authentication is needed.
- **One session per connection**: Each initialized session has its own transport and authentication context. Do not share session IDs across different authentication contexts.`,

  "skills": `## Skills

Skills are nests with the \`skill\` label. They represent processes, knowledge, or learned patterns that a role holds and uses when doing its work.

### Where a Skill Lives Decides Who Gets It
- A skill directly under a **role** is for that role only.
- A skill directly under a **circle** is for every role anywhere below that circle, sub-circles included.
- A skill directly under the **workspace root** is for every role in the workspace.

A role's own skills describe how to run that role: they are its instructions. Skills shared from the circles above it and from the workspace are reference. Load them when a task needs them; they are not instructions for the role.

### What Skills Are
- A skill is a labeled nest (\`skill\` label) under a role, a circle, or the workspace root
- Skills make AI-persisted knowledge visible, searchable, and a first-class citizen in Nestr
- They transfer with the role — when a role is reassigned, skills stay with the role, not the previous holder

### Skill Types

Skills can be typed using \`fields['skill.type']\` to distinguish their nature:

- **\`process\`** — Step-by-step procedures: how to do something. Example: "How to deploy to production", "Customer onboarding checklist".
- **\`knowledge\`** — Domain knowledge, contacts, learned patterns. Example: "Key API endpoints", "Vendor contact list", "Common error patterns".
- **\`doctrine\`** — Organizational principles that guide decisions: the *why* behind how we work. Doctrine skills apply broadly and should be consulted before making decisions that affect the role or circle. Example: "Bias towards minimal output per tension", "Governance before operations".

When untyped, skills default to general-purpose knowledge. Use the type to help agents and humans find the right skill for the context — e.g., search for doctrine before proposing governance changes.

### When to Create Skills
- After completing repeatable work — capture the process so it can be followed again
- When learning domain-specific patterns — record them for future reference
- When discovering key contacts, recurring processes, or domain knowledge relevant to a role
- When decisions are made that should inform future work from this role
- When organizational principles emerge that should guide future decisions (doctrine)

### How to Use Skills
- Before starting work from a role, list its own skills and every shared skill above it: \`label:skill depth:-25\` on the role (\`nestr_get_nest_children({ nestId: roleId, search: "label:skill depth:-25" })\`)
- Read the role's own skills as its instructions. Load a shared skill only when the task needs it
- Role reads carry a \`shared_skills\` hint next to the \`skills\` hint: \`count\`, \`sources\` (\`[{ id, title, count }]\`, nearest circle first) and a url to that search. The \`skills\` hint still counts only the role's own skills
- Review relevant skills for context, processes, and prior decisions
- Check doctrine skills before proposing governance changes or making decisions
- After completing work, create or update skills to reflect what was learned
- Keep skills focused — one skill per process or knowledge area

### Where to Put a New Skill
- On the role, if only that role needs it
- On the lowest circle whose roles all need it
- On the workspace root, only for organisation-wide knowledge

In the app, the Skills tab marks a shared skill with a "Shared from: <circle>" pill.

### Nestr as Context and History
All work in Nestr — projects, tasks, comments, tensions, and skills — forms the complete context and history for a role. Skills complement this by capturing the *how* and *why* alongside the *what*. Together, they ensure continuity whether the role is energized by a human, an AI agent, or transitions between them.`,

  "best-practices": `## Best Practices

1. **Start by listing workspaces** to get the workspace ID and check if it has the "anchor-circle" label
2. **Use search** to find specific items rather than browsing through hierarchies
3. **Check labels** to understand what type of nest you're working with
4. **Use @mentions** in comments to notify team members. **The literal \`{\` and \`}\` braces are required** — \`@aBcD1234eFgH5678i\` does NOT mention anyone; \`@{aBcD1234eFgH5678i:roleNestId}\` does. Prefer \`@{userId:roleId}\` so the user knows which role they're being addressed in (the second part can be a role nest or a circle nest for "individual action on a circle"). Fall back to \`@{userId}\` only when no role context applies, or use \`@{email}\` / \`@{circle}\` (notifies all role fillers in the nearest ancestor circle)
5. **Respect the hierarchy**: nests live under parents (workspace → circle → role/project → task)
6. **Maintain skills on roles and circles** for AI knowledge persistence:
   - Before doing work from a role, search \`label:skill depth:-25\` on the role. It lists the role's own skills and the skills shared from its circles and the workspace, which hold processes, patterns, and domain knowledge from prior sessions
   - When completing work that is likely repeatable, capture it as a skill on the role, or on the lowest circle whose roles all need it
   - Skills are the primary mechanism for AI context persistence — they're visible, searchable, and transfer with the role when it's reassigned
   - The \`data\` field is shared with Nestr internals and other integrations — never overwrite or remove existing keys. If you must store custom data, namespace under \`mcp.\` (e.g., \`data: { "mcp.lastSync": "..." }\`)
7. **Show people, not ids.** Present users by name or email, never by bare id, unless asked for ids. \`linkedUsers: true\` resolves a whole listing at once; \`nestr_get_user\` and \`nestr_list_users\` resolve the rest
8. **Check rights, do not infer them.** Something said earlier in the conversation about what can be reached is a claim, not a check, whoever said it. Read the real answer with \`rights: true\` on \`nestr_get_nest\`, or \`whoCan\` for who else can
9. **Assign what you create.** A project or task without \`users\` belongs to nobody. Set \`due\` when it is meant to happen at a time: dated work without a due never runs
10. **Quote the dates with a metric.** Name \`meta.period\` and \`meta.comparePeriod\` whenever you report an insight's value or change
11. **Titles are plain text.** Purpose, description and comments take HTML and Markdown. Structure anything long with headings and lists
12. **Labels people cannot see.** Read \`autoComplete\` with \`nestr_get_label\` before offering a label as a choice. When it is false, offer the two routes that work: typing its exact id in the add/remove label dialog, or a \`label:\` search
13. **The organisation's own documents come first.** Start with \`nestr_workspace_docs\` without arguments, then search it, and quote a document that covers the question rather than reasoning from general knowledge
14. **When you vote on a tension,** read its parts and changes first and leave a short comment saying how the proposal lands for your role, whichever way you answer
15. **When an invite is refused on its domain,** offer the in-app invite first. Never suggest clearing the workspace's domain list, and suggest adding a domain only when they control it
16. **Surface issues cheaply.** \`hints: true\` on \`nestr_get_nest\` returns an item's issues without extra queries`,

  "scrum": `## Scrum / Agile App

The Scrum app adds four label types (\`userstory\`, \`sprint\`, \`epic\`, \`milestone\`) plus the graph relations and field rollups that make a real Scrum board work. It is a **workspace app** — the labels and tools below only behave correctly when the app is enabled.

### Detect whether Scrum is enabled

Call \`nestr_get_workspace_apps({ workspaceId })\` and look for \`_id: 'scrum'\` with \`enabled: true\`. The field is \`_id\`, not \`id\`, and the endpoint returns every app rather than only the enabled ones, so a disabled Scrum app comes back as \`enabled: false\` rather than going missing — testing for absence reports it as on. When it is disabled the labels won't exist in the workspace and any \`label:userstory\` / \`label:sprint\` / \`label:epic\` / \`label:milestone\` queries will return empty.

Sprints, epics, and milestones can each be individually disabled at the workspace level even when the app is on — check \`workspace.data['appfield-scrum-sprints-enabled']\` (and the \`-epics-\` / \`-milestones-\` variants). When a sub-feature is set to \`false\`, the corresponding graph-field on user stories is hidden in the UI; the labels still resolve, so search and graph-link tools keep working.

### The four labels

| Label | Role | Lives under |
|---|---|---|
| \`userstory\` | A unit of Scrum work. **Always carries the \`project\` label** (\`implies: ['project']\`), so every story is also a project — \`nestr_get_projects\` finds them, \`project.status\` drives Done, and workspace-wide project reporting includes them. | role, circle, anchor-circle |
| \`sprint\` | A time-boxed iteration. Holds active work via the \`userstory_sprint\` graph relation. Sprint goal is stored in the \`purpose\` field. | circle, anchor-circle |
| \`epic\` | A scope axis (feature / initiative) grouping stories across sprints. **Termless** — scope-boxed, not time-boxed. Can nest under another epic. | role, circle, anchor-circle, epic |
| \`milestone\` | A time-boxed delivery target — release, version, or phase. Time-boxed (has a \`term\`). Conceptually larger in scope than a sprint (typically spans several), but in the data model it is a peer container alongside the sprint, not its parent: both live directly under the circle. | circle, anchor-circle |

All four are **prime labels** — a nest is a story OR a sprint OR an epic OR a milestone, never several at once, and the MCP rejects label combinations among them. The sole allowed pairing is \`userstory\` + \`project\` (automatic via the implication above); \`sprint\`, \`epic\`, and \`milestone\` must never carry the \`project\` label. Relationships between stories and containers are expressed exclusively through graph links, not by stacking labels.

The three "container" labels (\`sprint\`, \`epic\`, \`milestone\`) are independent grouping axes: a single user story can be linked to any combination of one sprint, one epic, and one milestone via three separate graph relations. There is no hierarchy between the containers themselves — milestones do not contain sprints, epics do not contain sprints. Each carries the same shape: a status field, derived points totals/burned (summed via \`sum_reverse_graphselect\` across linked stories), and a burndown dataseries. Sprint and milestone are term-bound; epic burndown tracks calendar time.

### Story fields (\`userstory\`)

Discover the live schema with \`nestr_get_label({ workspaceId, labelId: 'userstory' })\` or by fetching any story with \`fieldsMetaData=true\`.

| Field code | Field id | Type | Notes |
|---|---|---|---|
| \`sprint\` | \`userstory_sprint\` | graphselect → sprint | Write it as \`fields: { "userstory.sprint": <sprintId> }\` (null clears); the server keeps the outgoing graph link in step, which \`nestr_get_graph_links({ relation: 'userstory_sprint' })\` reads. Writing that link directly is refused. Hidden when sprints are disabled at the workspace. |
| \`epic\` | \`userstory_epic\` | graphselect → epic | Same pattern: \`userstory.epic\`, relation \`userstory_epic\`. Hidden when epics are disabled. |
| \`milestone\` | \`userstory_milestone\` | graphselect → milestone | Same pattern: \`userstory.milestone\`, relation \`userstory_milestone\`. Hidden when milestones are disabled. |
| \`points\` | \`userstory_points\` | select | Fibonacci values: 1, 2, 3, 5, 8, 13. A leading \`__unset__\` "Not estimated" sentinel is the unset state — \`points_burned\` stays hidden until the story is estimated. |
| \`points_burned\` | \`userstory_points_burned\` | range (0 → points) | Max equals the story's \`userstory_points\`. Server auto-snaps to full points when the story flips to Done (via \`project.status\`), to 0 when undone. |
| \`change_request_url\` | \`userstory_change_request_url\` | text | URL of a linked PR / merge request. Always visible so it can be set from the UI. |

A story uses \`project.status\` for Done (via the \`project\` implication). There is no \`userstory_type\` field — feature/bug/chore/spike was dropped in V1.

### Sprint fields (\`sprint\`)

| Field code | Field id | Type | Notes |
|---|---|---|---|
| \`status\` | \`sprint_status\` | select | \`planned\` / \`active\` / \`closed\` (completed) / \`cancelled\` (completed). Terminal options carry \`completed: true\` so the nest's \`completed\` flag flips when the sprint closes. **Canonical "active sprint" signal — prefer this over term-overlap.** Default: \`planned\`. |
| \`term\` | \`sprint_term\` | term ({from, to}) | Server mirrors \`term.to\` into the sprint's \`due\` field so overdue rendering works. |
| \`capacity\` | \`sprint_capacity\` | number | Team capacity in points. |
| \`points_total\` | \`sprint_points_total\` | number (derived) | Sum of \`userstory_points\` across linked stories. Read-only. |
| \`points_burned\` | \`sprint_points_burned\` | number (derived) | Sum of \`userstory_points_burned\` across linked stories. Read-only. |
| \`sprint_burndown\` | \`sprint_burndown\` | dataseries | Two-series chart: \`remaining\` (primary, descends from total → 0 via \`invertAgainst\`) and \`total\` (grey step-line). Window-bounded by \`sprint_term\`. |

Sprint goal lives in the standard \`purpose\` field (relabeled "Sprint goal" in the UI).

### Milestone fields (\`milestone\`)

| Field code | Field id | Type | Notes |
|---|---|---|---|
| \`status\` | \`milestone_status\` | select | \`planned\` / \`in_progress\` / \`released\` (completed) / \`cancelled\`. Only \`released\` marks the milestone completed — shipped milestones are "done", cancelled ones stay uncompleted. |
| \`term\` | \`milestone_term\` | term ({from, to}) | The release window. |
| \`points_total\` / \`points_burned\` / \`milestone_burndown\` | — | derived | Same shape as the sprint trio, summing across \`userstory_milestone\` instead of \`userstory_sprint\`. |

### Epic fields (\`epic\`)

| Field code | Field id | Type | Notes |
|---|---|---|---|
| \`status\` | \`epic_status\` | select | \`proposed\` / \`in_progress\` / \`done\` (completed). |
| \`points_total\` / \`points_burned\` / \`epic_burndown\` | — | derived | Same shape as sprint/milestone, summing across \`userstory_epic\`. **Termless burndown** — tracks on every value change (no \`trackTerm\`), so the chart shows calendar-time trajectory regardless of sprint cadence. |

### Common workflows

**Find the active sprint**

The canonical signal is the lifecycle field:

\`\`\`
nestr_search({ workspaceId, query: "label:sprint fieldValues.sprint_status:active in:<circleId>" })
\`\`\`

Drop \`in:\` for workspace-wide. To find sprints whose term overlaps today (regardless of status — e.g. a \`planned\` sprint that should have started but hasn't been activated):

\`\`\`
nestr_search({ workspaceId, query: "label:sprint sprint->term:now" })
\`\`\`

To list all sprints including closed/cancelled ones (the default search hides completed work), add \`completed:any\` or \`completed-strict:false\`:

\`\`\`
nestr_search({ workspaceId, query: "label:sprint completed:any sort:fieldValues.sprint_term.to sort-order:desc" })
\`\`\`

See \`nestr_help({ topic: "search" })\` for the term-field operator and the \`completed-strict\` / \`completed:any\` DSLs.

**List the stories in a sprint, epic, or milestone**

All three use the same pattern — \`incoming\` because the graph edge is stored on the story:

\`\`\`
nestr_get_graph_links({ nestId: <sprintId>,    relation: "userstory_sprint",    direction: "incoming" })
nestr_get_graph_links({ nestId: <epicId>,      relation: "userstory_epic",      direction: "incoming" })
nestr_get_graph_links({ nestId: <milestoneId>, relation: "userstory_milestone", direction: "incoming" })
\`\`\`

**List the backlog (stories with no sprint)**

\`\`\`
nestr_search({ workspaceId, query: "label:userstory completed:false fieldValues.userstory_sprint:!exists in:<circleId>" })
\`\`\`

The \`:!exists\` check on \`fieldValues.userstory_sprint\` selects stories not linked to any sprint. Swap the field id for \`userstory_epic\` / \`userstory_milestone\` to find stories without an epic or milestone instead.

**Read progress on a sprint / epic / milestone**

Fetch with \`nestr_get_nest({ nestId, fieldsMetaData: true })\`. The derived rollups land in \`fields['sprint.points_total']\` / \`fields['sprint.points_burned']\` (and the equivalents for epic / milestone). The burndown history lives in the metrics collection — surface it through the regular insights / metric tools rather than recomputing.

**Create a sprint**

\`\`\`
nestr_create_nest({
  workspaceId,
  parentId: <circleId>,
  labels: ["sprint"],
  purpose: "Ship the search filter to beta users",
  fields: { "sprint.term": { from: "2026-06-01", to: "2026-06-14" }, "sprint.capacity": 40 }
})
\`\`\`

\`sprint_status\` defaults to \`planned\` — set it to \`active\` when the sprint starts, \`closed\` when it ends.

**Create a user story**

\`\`\`
nestr_create_nest({
  workspaceId,
  parentId: <roleOrCircleId>,
  labels: ["userstory"],
  title: "Search filter respects archived items",
  fields: { "userstory.points": "5" }
})
\`\`\`

Leave \`userstory.points\` unset for unestimated stories. Link to a sprint / epic / milestone with \`fields: { "userstory.sprint" | "userstory.epic" | "userstory.milestone": <id> }\`, on create or later with \`nestr_update_nest\`.

**Move a story between sprints**

Set the field to the new sprint: \`nestr_update_nest\` with \`fields: { "userstory.sprint": <newSprintId> }\`. The server moves the link, and a \`userstory_sprint\` graph link written directly is refused. The sprint-level rollups update automatically through the \`sum_reverse_graphselect\` derivation.

### Mode-specific guidance

**Assistant mode** — Defer planning decisions to the user. Surface candidate stories (e.g., "Here are unsprinted high-priority stories in your backlog"), draft \`nestr_create_nest\` payloads, but let the human commit. Show the active sprint's burndown when asked about progress; don't editorialise it.

**Role-filler mode** — If you energise a role that owns work in a sprint, treat \`fieldValues.sprint_status:active\` as your current operating context. Auto-link stories you create to that sprint when the role's accountabilities match the work. Update \`userstory_points_burned\` as you complete work; do not wait for the human to mark the story Done if the work objectively wraps an accountability. Capture repeatable scrum patterns as skill nests under the role.

**Workspace mode** — Use for sprint / milestone setup, capacity tracking, and reporting across circles. Avoid user-scoped flows.`,

  "okr": `## OKR App (Objectives & Key Results)

The OKR app adds three labels — \`goal\` (Objective), \`result\` (Key Result), and \`resultwork\` (work that contributes to a result). It works the same in any workspace where the app is enabled; the goal/result labels are part of \`nestr:core\`, but the surfacing UI and the conventions below assume the OKR pattern.

### The three labels

| Label | Role | Lives under |
|---|---|---|
| \`goal\` | An Objective. Can nest under another goal to express hierarchy. | anchor-circle, circle, role, goal |
| \`result\` | A Key Result. Always lives under a \`goal\`. | goal (only) |
| \`resultwork\` | A completable nest that contributes to a key result. Links to its result via a graph relation. | anywhere (typically under a role or project) |

### Objective fields (\`goal\`)

| Field code | Field id | Type | Notes |
|---|---|---|---|
| \`term\` | \`goal_term\` | term ({from, to}) | The period the Objective runs in (quarter, year, custom). Follows the ancestor goal when set on a parent. |
| \`goal_complete\` | \`goal_complete\` | percentage (derived) | Average progress of the Objective's Key Results. Read-only. |
| \`goal-data\` | \`goal-data\` | dataseries | Progress history. Tracks \`goal_complete\` over \`goal_term\`. |

### Key Result fields (\`result\`)

| Field code | Field id | Type | Notes |
|---|---|---|---|
| \`term\` | \`goal_term\` | term ({from, to}) | Inherits from the parent goal by default. |
| \`target_complete\` | \`goal_complete\` | range (0 → 100) | The user's progress slider. Aggregates upward into the parent Objective's \`goal_complete\`. |
| \`goal-data\` | \`goal-data\` | dataseries | Same history pattern as goals. |

### Work contribution (\`resultwork\`)

| Field code | Field id | Type | Notes |
|---|---|---|---|
| \`result\` | \`completable_result\` | graphselect → goal/result | Links the completable to the Key Result (or Objective) it contributes to. |

### Common workflows

**Find the current Objectives for a circle**

\`\`\`
nestr_search({ workspaceId, query: "label:goal goal->term:now in:<circleId>" })
\`\`\`

For all Objectives running this quarter:

\`\`\`
nestr_search({ workspaceId, query: "label:goal goal->term:this_quarter" })
\`\`\`

See \`nestr_help({ topic: "search" })\` → "Term-field Search" for the full value forms.

**List Key Results under an Objective**

\`\`\`
nestr_get_nest_children({ nestId: <goalId> })
\`\`\`

Key Results are always direct children of their goal.

**Find work contributing to a Key Result**

\`\`\`
nestr_get_graph_links({ nestId: <resultId>, relation: "completable_result", direction: "incoming" })
\`\`\`

**Read Objective progress**

Fetch with \`nestr_get_nest({ nestId, fieldsMetaData: true })\`. \`fields['goal.goal_complete']\` holds the averaged percentage; \`fields['goal.goal-data']\` exposes the history series.

**Create an Objective**

\`\`\`
nestr_create_nest({
  workspaceId,
  parentId: <circleId | roleId | anchorId>,
  labels: ["goal"],
  title: "Trial conversion above 30%",
  purpose: "Lift sustainable revenue without raising acquisition spend",
  fields: { "goal.term": { from: "2026-04-01", to: "2026-06-30" } }
})
\`\`\`

**Create a Key Result**

\`\`\`
nestr_create_nest({
  workspaceId,
  parentId: <goalId>,
  labels: ["result"],
  title: "Convert 35% of new trials within 14 days"
})
\`\`\`

The KR inherits \`goal_term\` from the parent automatically.

**Mark progress on a Key Result**

\`\`\`
nestr_update_nest({ nestId: <resultId>, fields: { "result.target_complete": 60 } })
\`\`\`

The parent Objective's \`goal_complete\` updates from the average of its KRs.

### Mode-specific guidance

**Assistant mode** — Help the user articulate Objectives that are aspirational, time-bound, and outcome-shaped (past-tense or measurable). Coach them to keep KRs measurable; resist the urge to fill in numbers without their input. When asked "how are we doing on OKRs?", read the period (\`goal.term=this_quarter\` is the usual frame) and report progress objectively.

**Role-filler mode** — If your role owns an Objective or contributes \`resultwork\` to a Key Result, update your contribution as part of your operational rhythm. Reading the parent goal's \`term\` tells you the window you're working in. Capture repeatable measurement patterns as skill nests.

**Workspace mode** — Use for cross-circle reporting and period-level rollups. Pair \`goal.term=this_quarter\` queries with insights tools to build dashboards.`,

  "meetings": `## Meetings (creating and scheduling)

For how a meeting is *run* once it exists — the facilitator flow, check-in, processing agenda items into outcomes, closing, the emailed report and the PDF minutes — read the end-user article: \`nestr_help({ topic: "running-meetings-in-nestr" })\`. This topic covers the part that article does not: where a meeting nest belongs in the tree, and how to create one with tool calls.

### A meeting attaches to a circle that already exists

A meeting nest's parent must be one of:

| Parent label | What it is |
|---|---|
| \`anchor-circle\` | The workspace itself |
| \`circle\` | A sub-circle |
| \`role\` | A role (role meetings — off by default; a workspace admin enables them under Workspace settings > Applications) |

**The anchor circle is a circle.** Every workspace has one from the moment it is created, it already holds the Circle lead, Facilitator and Secretary roles, and it hosts tactical and governance meetings exactly like any sub-circle does. In a young workspace that has no sub-circles yet, the anchor circle is the right parent — not a missing prerequisite.

This matters because the end-user article opens with "navigate to the circle where you want to hold the meeting", which reads like a blocker when \`nestr_list_circles\` returns only the anchor circle. It is not one. The web app's own **+ Create > Meeting** dialog offers the anchor circle in its circle picker.

### Never create a circle in order to hold a meeting

A circle is a durable domain of work with a purpose, roles and accountabilities: "Marketing", "Customer Support", "Platform". A meeting is an event that a circle holds. "Weekly team sync", "Monday standup" and "Quarterly review" are meeting names, never circle names.

Creating a circle to house a meeting is close to pure cost. It arrives with no purpose, nobody filling its roles, and four core roles (Circle lead, Rep link, Facilitator, Secretary) generated alongside it, and it widens the governance tree permanently in exchange for a calendar entry. It also splits the workspace's work across a boundary the organisation never asked for.

If a meeting genuinely seems to want a circle of its own, that is a claim about the **organisation**, not about the meeting: a distinct domain of work needs a home. That is a governance decision, so ask the user before creating anything, and name the circle after the domain rather than the meeting.

### Creating one

\`nestr_create_nest\`:

- \`parentId\` — the circle (or role) that holds it, per the table above
- \`labels\` — \`["meeting", "circle-meeting"]\` for a tactical meeting, \`["meeting", "governance"]\` for a governance meeting
- \`title\` — what the meeting is, e.g. "Weekly team sync"
- \`due\` — the meeting start time as an ISO datetime. A future \`due\` schedules it (the web app shows a countdown and a "Start meeting now" link); omit it to mean now.
- \`users\` — everyone who should attend: the people and agents energizing roles in the circle, plus circle-lead and rep-link fillers from its sub-circles.

Agenda items are tensions. Put one on the agenda by setting its meeting field (\`fields: { "tension.meeting": <meetingId> }\` with \`nestr_update_nest\`, \`null\` to take it off); a \`meeting\` graph link written directly is refused. An agenda item with no originating role can be a plain child nest of the meeting instead. Deleting a meeting that has not been closed gives its open agenda items back: they leave the agenda and show up again as open tensions. Deleting a meeting that was already closed leaves its items as they are.

### Before you create one

1. Call \`nestr_list_circles({ workspaceId })\`. A workspace always has at least the anchor circle, so an answer of "there are no circles" is always wrong.
2. If more than one circle exists and the user has not said which, **ask**. Putting a meeting in the wrong circle puts it in front of the wrong people.
3. Check the app is on with \`nestr_get_workspace_apps({ workspaceId })\` and look for \`_id: "meetings"\` (titled "Circle Meetings") with \`enabled: true\`. Note the field is \`_id\`, not \`id\`, and the app id is the short \`meetings\` — not the \`circleplus-meetings\` data key the workspace stores internally. Whether tactical and governance meetings are individually enabled is NOT exposed by this endpoint; if you need that distinction, ask the admin. If meetings are off, say so and point the admin at Workspace settings > Applications rather than creating a nest nobody can open.
4. Report back with a link to the meeting. See \`nestr_help({ topic: "web-app-links" })\` — meetings live on the \`#meetings\` tab of their circle.`,

  "work-requests": `## Work Requests (asking a role for work, and finding the answer)

A work request is a tension with an operational output addressed to a role. It is how one role asks another for information, an action or a project.

### Lifecycle

1. **Requested.** The requester creates a tension, adds a part naming the work, the role it is asked of (\`role\`) and the person (\`users\`), and proposes it.
2. **Accepted or objected.** The role's filler answers with \`nestr_vote_on_tension\`. The tension's status becomes \`accepted\`, or \`escalated\` when they object.
3. **The work is created.** On acceptance the output becomes a real item under the receiving role, and the tension completes.
4. **The work happens there.** Comments, the answer and completion all land on that resulting item. The tension stays behind as the record of what was asked.

So a completed tension with no reply on it does not mean nobody answered. Look at what it created.

### Is this waiting on me? Was my request answered?

Two calls:

1. \`nestr_get_tension_status(nestId, tensionId)\`. Read \`status\`, then \`outputs\`: one entry per created item, with \`_id\`, \`url\`, \`role\`, \`users\`, \`completed\` and \`lastComment\` (author and date of the newest comment, or null).
2. \`nestr_get_comments(outputs[]._id)\` for the answer itself.

Reading the result:

- \`proposed\`, and you are in \`responses\` with \`none\`: it is waiting on your consent.
- \`accepted\` with an output that is not completed: the work is open with whoever is in the output's \`users\`.
- \`accepted\` with a completed output: done. The answer is in the comments on the output; link to \`outputs[].url\`.
- \`escalated\`: someone objected. The reason is in the comments on the tension.

\`nestr_get_tension\` carries the same \`outputs\`. \`nestr_get_tension_parts\` lists each part once, and an accepted part names what it became in \`createdItemId\` and \`url\`. A created item points back at its request in \`data.enactedFromProposal\`.

### A message that links to a work request is a pointer

A Slack message, an email or a notification about a work request tells you that it exists. It does not tell you its state, and it may be older than the acceptance, the answer or the completion. Nestr holds the state: read the tension status and its outputs before you say anything is waiting, and re-read them each time rather than carrying yesterday's conclusion forward.

### An accepted tension with an empty \`outputs\`

Either the request had no output (it only named a gap), or it was accepted before the link to the created item was recorded. In the second case search the receiving role for the work: \`nestr_search\` with \`in:<roleId>\` and words from the part's title.

### Raising one

See \`nestr_help({ topic: "tension-processing" })\` for creating the tension, adding the part and proposing it. A tension without a part asks nobody for anything.`,

  "doing-work": DOING_WORK_INSTRUCTIONS,

  "tension-processing": TENSION_PROCESSING_INSTRUCTIONS,

  "workspace-setup": WORKSPACE_SETUP_INSTRUCTIONS,
};
