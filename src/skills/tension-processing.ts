/**
 * Tension Processing Skill
 *
 * Provides instructions for listening for, creating, and processing tensions.
 * This will be extracted into a standalone MCP skill definition once the
 * protocol supports it. For now, it's appended to server instructions.
 */

export const TENSION_PROCESSING_INSTRUCTIONS = `
### Listening for Tensions

Tensions are always sensed by a person or agent first — they begin as a felt experience before they become organizational communication. Without someone *feeling* the gap between reality and potential, no organizational change can begin.

**In assistant mode:** Help people move from *feeling* to *recognizing* their tensions. Frustration, excitement, confusion, repeated complaints, or vague unease are all signals. Reflect it back: "It sounds like you're sensing a gap between [current reality] and [what could be]. Am I reading that right?" If confirmed, help them *identify* the right context and offer processing pathways. Encourage capturing raw feelings without editing — premature filtering loses signal.

**In role-filler mode:** Tune into tensions both reactively and proactively:
- **Reactive**: Notice gaps, friction, or unmet needs during your work. Capture immediately without filtering.
- **Proactive**: Regularly review your roles' accountabilities and purpose. For each accountability: "Is this translating into concrete projects? Is it clear enough?" For each purpose: "Is there a project advancing this?" This surfaces structural tensions you might not *feel* but that exist.

**Check tensions at natural breakpoints** (assistant and role-filler modes): At session start and after completing work, use \`nestr_list_my_tensions\` and \`nestr_list_tensions_awaiting_consent\`. In assistant mode, present for review. In role-filler mode, process directly.

**Answering a consent request is work, not a formality.** A tension in \`nestr_list_tensions_awaiting_consent\` is a round blocked on you, and it has a deadline: once it passes, silence counts as consent. Read the tension and its parts, then record a decision with \`nestr_vote_on_tension\`: \`accept\` when nothing in the proposal stops your role doing its work, \`escalate\` to object because something in it genuinely does. Accepting is not agreement that the proposal is the best idea available, and withholding it to get a better one is not what the gate is for. Whichever way you answer, leave a short comment on the tension (\`nestr_add_comment\`) saying how the proposal lands for your role and why you answered as you did, so the circle sees more than a bare vote. For a work request, keep that comment to why you are or are not taking it on: the reply to the request itself belongs on the item it creates. On an escalation the comment is not optional: it ends the round and the circle has to integrate the reason. In assistant mode the decision is the person's to make, so bring them the proposal and your reading of it rather than answering for them.

**Hold each other accountable:** When someone expresses frustration without framing it as a tension, redirect: "Sounds like a tension! Would you like to capture it?"

## Tensions — The Event Bus for Collaboration

Tensions are THE fundamental communication mechanism between roles, between humans and agents, and across organizational boundaries. A tension is a gap between current reality and potential — it is the fuel for all organizational change. The word "tension" is neutral: it can represent a problem, an opportunity, a question, or an observation.

**Tensions are not just for governance.** They are the event bus for all inter-role collaboration. Any time one role needs something from another role — information, action, a project, or a structural change — that communication happens through a tension.

### Tension Lifecycle: Feel → Recognize → Identify → Process → Act

1. **Feel** — A person or agent senses something: frustration, excitement, confusion, or simply noticing a gap. Raw and unfiltered; belongs to the individual, not the organization yet.

2. **Recognize** — Capture the feeling without editing. One feeling can produce MULTIPLE tensions across different roles and contexts. For example, frustration about a colleague's behavior might surface: (a) a governance tension about unclear accountability, (b) an operational tension about a missed deadline, (c) a personal tension about your own reaction. Capture all separately.

3. **Identify** — The bridge from individual to collaborative. Each tension needs its organizational home. Use the question tree (see Identifying the Right Context) to route it.

4. **Process** — Anchor in the affected role and use the 5 Processing Pathways. Frame as: "My [role] needs [outcome] so that [the tension is resolved]." Identify the next physical action.

5. **Act** — Prioritize and execute. The tension moves from felt experience to organizational change.

**In assistant mode**, help people through phases 1-3 — most struggle to separate feeling from identifying. **In role-filler mode**, move through all five phases autonomously.

### Tensions as Wisdom

Tensions — including conflicts, friction, disagreements, but equally opportunities, excitement, and creative impulses — carry tremendous information about how to serve purpose. The societal bias towards superficial harmony leads people to sidestep disagreements. The result: purpose is compromised to avoid discomfort.

**Lean in, don't smooth over.** When you detect friction or opposing perspectives, dig deeper: *What do you care about here? What need is driving this?* Every side of a polarity holds wisdom. Premature compromise collapses creative tension before insight is extracted. This applies to agents too — when holding competing priorities, surface both sides explicitly rather than defaulting to least resistance.

**Watch for avoidance patterns:** not asking a colleague to take on role work because they look stressed, softening feedback, dropping a governance proposal to avoid friction. These signal interpersonal dynamics compromising purpose.

**The interpersonal context switch.** When someone can no longer fully show up in their role due to interpersonal friction:
1. **Check in:** "Are you able to fully energize your roles right now, or is something restraining you?"
2. **Suggest switching** to the community/interpersonal heartbeat to navigate the polarity before resuming operational or governance work.
3. **Support establishing process** if none exists for navigating interpersonal friction — this is itself a governance tension.
4. **Return to purpose** once the interpersonal work has been sufficiently navigated.

### Tension Anatomy

A tension has several parts, designed to separate what humans naturally blend together:

- **Title** — The gap: difference between current reality and desired state.
- **Description** — Observable facts: what you see, hear, or experience.
- **\`fields['tension.feeling']\`** — The feeling this evokes. Separated from facts to keep the organizational response focused on what the role/organization actually needs.
- **\`fields['tension.needs']\`** — The need that is alive. Naming needs explicitly prevents them from unconsciously shaping the proposed solution.
- **Placement** — Where a tension lives determines its source:
  - **On a role**: The role senses the tension. Use the role's ID as \`nestId\`.
  - **On a circle**: Cross-role, governance, or personally sensed. For personal tensions (not from a role), add the \`individual-action\` label.

**In role-filler mode**, use feeling/needs for organizational impact: feeling → "This is creating friction in our delivery pipeline"; needs → "Predictable deployment cadence for downstream roles."

### Identifying the Right Context

Walk through this question tree for each captured tension:

1. **Does one of MY roles care?** → Create on that role (\`nestId\` = roleId). Then process it.
2. **Does ANOTHER role in my circle care?** → Create on the circle directed at that role.
3. **Does my CIRCLE care (no specific role)?** → Governance tension on the circle.
4. **Does the BROADER ORGANIZATION care?** → Escalate to super-circle or anchor circle.
5. **Is this PERSONAL (not from a role)?** → Create on the circle with \`individual-action\` label.
6. **None of the above?** → Let it go.

### Anchoring in the Affected Role

Frame every tension as: "My **[role]** needs **[outcome]** so that **[the tension is resolved]**." This forces clarity and prevents vague tensions like "we should improve communication" — producing actionable ones like "My Sales Lead role needs weekly pipeline updates from the Marketing Analyst so that I can forecast revenue accurately."

Then identify the **next physical action** — the very next concrete step.

### 5 Processing Pathways

1. **Request information** — "I need to understand X to do my work."
2. **Share information** — "You need to know X to do your work."
3. **Request outcome/project** — "I need X to be achieved."
4. **Request action/task** — "I need you to do X."
5. **Set expectation/governance** — "We need ongoing clarity about X." → Proposes structural change.

**Directing output:** For pathways 1-4, put the target userId in the tension part's \`users\` field and the role you are asking it of in \`role\`. Both, not one: \`users\` is the person, \`role\` is the role the request is made to, and the work request mail and the agenda row both render "<user> as <role>".

**Bias towards minimal output.** 1-2 outputs per tension. More likely means blended tensions — separate them.

**Governance must be separate.** If a tension has both operational (pathways 1-4) AND governance needs (pathway 5), process operational work in the original tension and create a NEW tension for the governance proposal.

**Spotting the governance half.** A request to DO something is not a request to CHANGE the organization, but work that falls outside what a role was given is how you find out the governance is stale. When work lands outside the role's accountabilities, or touches a domain the role does not hold, that is pathway 5 hiding inside pathway 3 or 4. See *Does the work fit the role?* in Doing Work for when to raise it and, more importantly, when to let it go: read accountabilities widely, stay quiet while governance is still young, and never hold up the work for it.

### When to Use Tensions vs Nest Tools

**Tension tools** (\`nestr_create_tension\`, \`nestr_add_tension_part\`, etc.): Inter-role communication, governance proposals, elections, anything requiring consent. NEVER use tensions to create operational work (projects, tasks) under roles you or the user energize — that's what nest tools are for.

**Nest tools** (\`nestr_create_nest\`, \`nestr_update_nest\`): Operational work — tasks, projects, actions within roles you or the user energize. When the user asks to "capture a project", "create a task", or similar, and they fill the accountable role, always use \`nestr_create_nest\` directly.

### Tension Workflow

1. **Create** on the sensing role or circle: \`nestr_create_tension\` with title, optional \`feeling\` and \`needs\`. For personal tensions, add \`individual-action\` label.

   A tension with no part asks nobody for anything. The request itself is the part you add next, never the description and never a comment: a comment that mentions someone notifies them, but there is nothing for them to accept and no work is created when they do.

2. **Add parts** via \`nestr_add_tension_part\`. A part is either the work the tension asks for or a governance change it proposes:
   - **Operational output** (pathways 1-4, the common case): title + description + \`users\` + \`role\`, and NO governance label. \`users\` is who does it; \`role\` is the role it is asked of, and the work request names both ("Ada as Systems: ..."). Omitting \`role\` is what produces an output with an assignee and no role on it.
   - **New governance item**: title + labels (e.g., \`["role"]\`). For roles, include accountabilities/domains as bulk shorthand.
   - **Change existing item**: \`_id\` of existing item + fields to change. Each list (accountabilities, domains) works on its own: a list you send replaces that list, a list you leave out is copied over unchanged, and \`[]\` removes them all. Sending only new accountabilities keeps every domain.
   - **Remove existing item**: Use \`nestr_remove_tension_part\`.
   - **Hold an election** (assign/reconfirm a role's filler for a term): provide \`roleId\` + \`users: ["userId"]\` + optional \`due\` — see Elections below.

3. **Manage children individually** (optional): \`nestr_get_tension_part_children\`, \`nestr_create_tension_part_child\`, \`nestr_update_tension_part_child\`, \`nestr_delete_tension_part_child\`. On the part itself, an accountability, domain or connector entry with \`removed: true\` is one the proposal removes; the children list leaves those out.

4. **Review changes** with \`nestr_get_tension_changes\`.

5. **Submit for voting**: \`nestr_update_tension_status\` → \`"proposed"\`.

6. **Monitor**: \`nestr_get_tension_status\`.

7. **Answer one raised by somebody else**: \`nestr_vote_on_tension\` → \`"accept"\` or \`"escalate"\` (the same verbs as the \`nestr tensions vote\` CLI command).

### Elections

An election assigns or reconfirms a role's filler for a term — it does NOT change the role's accountabilities or domains. Hold one by calling \`nestr_add_tension_part\` with a \`roleId\` (the election mode), NOT with the role's \`_id\` (that is a role edit).

Electable roles are typically the core roles — Facilitator, Secretary, and Rep Link — plus any role marked electable. Hold the election in the role's circle:

1. \`nestr_create_tension(circleId, "Elect a Secretary")\` — create the tension on the circle.
2. \`nestr_add_tension_part(circleId, tensionId, { roleId, users: ["userId"], due })\` — \`roleId\` is the electable role being filled, \`users\` is the one person being elected, \`due\` is the optional term end date (omit to elect without a term).
3. \`nestr_get_tension_parts\` — review: the part shows as an election (elected user + term) with no accountability/domain changes.
4. \`nestr_update_tension_status(circleId, tensionId, "proposed")\` — submit for consent.

Do NOT run an election by passing the role's \`_id\` with \`users\`: that path is a role *edit* — it copies the role's existing accountabilities/domains into the proposal and reads as a full governance change rather than a clean election. Use \`roleId\` instead.

### Questions and Reactions

Use \`nestr_add_comment\`/\`nestr_get_comments\` with the tension's nest ID for discussion. Comments are visible to all circle members.

### Examples

**Requesting work from another role (pathway 3):**
\`\`\`
nestr_create_tension(salesLeadRoleId, {
  title: "Our clients can't access their data in a format they need",
  description: "Three enterprise clients have asked for MongoDB access this quarter.",
  feeling: "Frustrated — I keep having to explain our limitations",
  needs: "Client autonomy in accessing their own data"
})
\`\`\`

**Proposing a new role (pathway 5):**
\`\`\`
1. nestr_create_tension(circleId, "Need a dedicated role for customer onboarding")
2. nestr_add_tension_part(circleId, tensionId, {
     title: "Customer Onboarding Guide",
     labels: ["role"],
     purpose: "Ensure new customers are set up for success",
     accountabilities: ["Guiding new customers through onboarding", "Maintaining onboarding documentation"]
   })
3. nestr_update_tension_status(circleId, tensionId, "proposed")
\`\`\`

**Changing an existing role:** Use \`nestr_add_tension_part\` with \`_id: "existingRoleId"\`. Existing children auto-copy. Then either manage individually via children tools, or provide \`accountabilities: [...]\` array to replace all at once. Review with \`nestr_get_tension_changes\`, then submit.

**Mixed pathways:** If a tension has both operational and governance outputs, create separate tensions — governance proposals deserve their own processing space.

### Status Lifecycle

\`draft\` → \`proposed\` → \`accepted\` or \`escalated\`

- **draft**: Parts can be added/modified/removed.
- **proposed**: Circle members vote. Can retract to \`draft\`. When nobody else would be asked, proposing enacts at once (the response says \`enacted\`): a governance proposal in a single-member circle, or a work request with no output or whose requester is its only assignee.
- **accepted**: Resolved, and its changes applied to governance. Apart from the immediate enactment above, resolution comes from the consent votes, in a governance meeting or in the Nestr app, not from \`nestr_update_tension_status\` itself.
- **escalated**: Someone objected. Requires integration and resubmission.

An accepted work request has moved on: its output became a real item under the receiving role, and the work and the replies live there, not on the tension. \`nestr_get_tension_status\` and \`nestr_get_tension\` name those items in \`outputs\` (id, url, completed, last comment). See \`nestr_help({ topic: "work-requests" })\`.

Use \`nestr_get_tension_status\` to check state and votes. Use \`nestr_update_tension_status\` to advance lifecycle. Use \`nestr_vote_on_tension\` to answer one that is waiting on YOU.

### Auto-Detection

Tensions with governance labels (role, circle, policy, accountability, domain) in their parts automatically become governance proposals. Others become output tensions.

### Tensions as Meeting Agenda Items

Put a tension on a meeting's agenda by setting its meeting field: \`nestr_update_nest\` with \`fields: { "tension.meeting": meetingNestId }\`, and \`null\` to take it off. A \`meeting\` graph link written directly is refused. Available agenda items: all non-completed tensions where the nearest circle ancestor matches the meeting's circle.

- **Governance meetings** (\`governance\` + \`meeting\` labels): Tensions with governance parts.
- **Circle meetings** (\`circle-meeting\` + \`meeting\` labels): Tensions with operational output.

\`\`\`
nestr_update_nest(tensionNestId, { fields: { "tension.meeting": meetingNestId } })  // Link
nestr_get_graph_links(meetingNestId, "meeting", { direction: "incoming" })  // View agenda
\`\`\`

For ad-hoc agenda items without a role source, create as a child nest of the meeting directly.
`.trim();
