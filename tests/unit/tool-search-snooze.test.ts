import { describe, it, expect } from "vitest";
import { toolDefinitions } from "../../src/tools/index.js";
import { topicsForQuery } from "../../src/help/topic-keywords.js";
import { HELP_TOPICS } from "../../src/help/topics.js";

/**
 * Snoozing is a scheduled change, so there is no snooze tool. An assistant
 * asked whether an item could be snoozed searched its tool list for "snooze"
 * and for "daily plan", found neither, and said the capability did not exist.
 * Many MCP clients load tools lazily and find them by keyword search over tool
 * NAMES and DESCRIPTIONS, so a tool whose text never leads with the word is
 * invisible to that search.
 *
 * These cases are that search, run over the shipped tool definitions.
 */

// The family that answers a snooze request. nestr_schedule_change is the one
// that does the snoozing; the rest list, end and drop one.
const SCHEDULED_CHANGE_TOOLS = [
  "nestr_schedule_change",
  "nestr_list_scheduled_changes",
  "nestr_update_scheduled_change",
  "nestr_apply_scheduled_change",
  "nestr_cancel_scheduled_change",
];

// Words that carry no topic, dropped before scoring.
const STOP_TOKENS = new Set(["me", "my", "the", "an", "to", "for", "it", "this", "that"]);

// How far into a description counts as the lead. A client that ranks or
// truncates on the opening of the text it indexes sees this much; a word
// further in is what "snooze" was before this, present but unfindable.
const LEAD_CHARS = 60;

function queryTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(token => { return token.length >= 2 && !STOP_TOKENS.has(token); });
}

/**
 * Lexical relevance of one tool to one query: a name hit outweighs the
 * description, every occurrence in the description counts, and an occurrence
 * inside the lead counts for more.
 */
function relevance(name: string, description: string, query: string): number {
  const haystackName = name.replace(/_/g, " ").toLowerCase();
  const haystackDescription = description.toLowerCase();
  let score = 0;
  for (const token of queryTokens(query)) {
    if (haystackName.includes(token)) score += 5;
    let at = haystackDescription.indexOf(token);
    let first = -1;
    while (at !== -1) {
      if (first === -1) first = at;
      score += 1;
      at = haystackDescription.indexOf(token, at + token.length);
    }
    if (first !== -1 && first < LEAD_CHARS) score += 3;
  }
  return score;
}

/** The tools a keyword search returns, best first, ties broken by name. */
function searchTools(query: string): string[] {
  return toolDefinitions
    .map(tool => { return { name: tool.name, score: relevance(tool.name, tool.description, query) }; })
    .filter(hit => { return hit.score > 0; })
    .sort((a, b) => { return b.score - a.score || a.name.localeCompare(b.name); })
    .map(hit => { return hit.name; });
}

describe("a keyword search for snoozing finds the scheduled-change tools", () => {
  // The three phrasings the incident and the help topic name. Each must put the
  // tool that actually snoozes within reach, not somewhere down the list.
  for (const query of ["snooze", "postpone", "remind me later"]) {
    it(`ranks nestr_schedule_change in the top three for "${query}"`, () => {
      const top = searchTools(query).slice(0, 3);
      expect(top, `top hits for "${query}": ${top.join(", ") || "(none)"}`)
        .toContain("nestr_schedule_change");
    });
  }

  // "snooze" and "postpone" are unambiguous: nothing else in the toolset is
  // about putting an item aside until a later day, so nothing else belongs in
  // the top three. Before the descriptions led with the word, nestr_get_due_list
  // outranked every scheduled-change tool on "snooze", and "postpone" matched
  // no tool at all.
  for (const query of ["snooze", "postpone"]) {
    it(`keeps the top three for "${query}" to scheduled-change tools`, () => {
      const top = searchTools(query).slice(0, 3);
      expect(top.length, `top hits for "${query}": ${top.join(", ") || "(none)"}`).toBeGreaterThanOrEqual(2);
      for (const name of top) {
        expect(SCHEDULED_CHANGE_TOOLS, `"${query}" returned ${name} in the top three`).toContain(name);
      }
    });
  }

  it("leads the scheduled-change descriptions with the word a searcher uses", () => {
    for (const name of ["nestr_schedule_change", "nestr_list_scheduled_changes", "nestr_apply_scheduled_change", "nestr_cancel_scheduled_change"]) {
      const tool = toolDefinitions.find(t => { return t.name === name; });
      expect(tool, `no tool ${name}`).toBeDefined();
      expect(tool!.description, `${name} must open with Snooze/Snoozed`).toMatch(/^Snoozed? /);
    }
  });

  it("points at snoozing from each list a snooze takes an item off", () => {
    const listTools = ["nestr_get_daily_plan", "nestr_get_waiting_list", "nestr_get_due_list"];
    for (const name of listTools) {
      const tool = toolDefinitions.find(t => { return t.name === name; });
      expect(tool, `no tool ${name}`).toBeDefined();
      expect(tool!.description, `${name} must name nestr_schedule_change as the way to snooze`)
        .toMatch(/snooze an item off .*until a later day, use nestr_schedule_change/i);
    }
  });

  // The mistake this is meant to prevent: taking an item off Today for good
  // when the person only meant "not today".
  it("offers snoozing as the alternative to dropping an item off Today", () => {
    const tool = toolDefinitions.find(t => { return t.name === "nestr_remove_from_daily_plan"; });
    expect(tool).toBeDefined();
    expect(tool!.description).toMatch(/not today/i);
    expect(tool!.description).toContain("nestr_schedule_change");
  });
});

describe("nestr_help knows the word snooze", () => {
  it("resolves the snooze vocabulary to the scheduled-changes and daily-plan topics", () => {
    for (const query of ["snooze", "snoozing", "postpone", "not now", "remind me later"]) {
      const topics = topicsForQuery(query);
      expect(topics[0], `"${query}" resolved to ${topics.join(", ") || "(nothing)"}`).toBe("scheduled-changes");
    }
    expect(topicsForQuery("snooze")).toContain("daily-plan");
  });

  it("only names topics that exist", () => {
    for (const key of topicsForQuery("snooze")) {
      expect(HELP_TOPICS[key], `topic '${key}' is suggested but missing from HELP_TOPICS`).toBeDefined();
    }
  });

  it("stays quiet on a query that is about something else", () => {
    expect(topicsForQuery("how do I add a custom field")).toEqual([]);
    expect(topicsForQuery("governance proposal")).toEqual([]);
    // A word matches a token, never a substring of a keyword. "post" inside
    // "postpone" would otherwise hand every comment question to snoozing.
    expect(topicsForQuery("post a comment")).toEqual([]);
    expect(topicsForQuery("posts endpoint")).toEqual([]);
  });
});
