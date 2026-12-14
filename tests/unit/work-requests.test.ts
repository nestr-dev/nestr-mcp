import { describe, it, expect } from "vitest";
import { toolDefinitions } from "../../src/tools/index.js";
import { HELP_TOPICS } from "../../src/help/topics.js";
import { SERVER_INSTRUCTIONS } from "../../src/server.js";
import { TENSION_PROCESSING_INSTRUCTIONS } from "../../src/skills/tension-processing.js";

// An agent handed a link to a work request read the tension, found no reply on
// it, and reported the request as still waiting. It had been accepted, answered
// and closed: the work and the replies live on the item acceptance creates.

const description = (name: string) => {
  const def = toolDefinitions.find((t) => { return t.name === name; });
  if (!def) throw new Error(`no tool ${name}`);
  return def.description;
};

describe("work request lifecycle", () => {
  it("the server instructions say where the work lives and name the topic", () => {
    expect(SERVER_INSTRUCTIONS).toContain("A work request is a tension with an operational output addressed to a role");
    expect(SERVER_INSTRUCTIONS).toContain("not on the tension");
    expect(SERVER_INSTRUCTIONS).toContain("is a pointer");
    expect(SERVER_INSTRUCTIONS).toContain('nestr_help({ topic: "work-requests" })');
  });

  it("has a work-requests topic, listed in the index", () => {
    expect(HELP_TOPICS["topics"]).toMatch(/^- work-requests:/m);
    const topic = HELP_TOPICS["work-requests"];
    expect(topic).toBeDefined();
    // The recipe for "is this waiting on me?".
    expect(topic).toContain("nestr_get_tension_status");
    expect(topic).toContain("outputs");
    expect(topic).toContain("lastComment");
    expect(topic).toContain("nestr_get_comments");
    // The pointer rule, and the case with nothing to follow.
    expect(topic).toMatch(/pointer/);
    expect(topic).toMatch(/empty `outputs`/);
  });

  it("the tension-processing topic sends an accepted request to its output", () => {
    expect(TENSION_PROCESSING_INSTRUCTIONS).toContain('nestr_help({ topic: "work-requests" })');
    expect(TENSION_PROCESSING_INSTRUCTIONS).toContain("`outputs`");
  });

  it("the read tools name the fields that lead to the work", () => {
    expect(description("nestr_get_tension")).toContain("`outputs`");
    expect(description("nestr_get_tension_status")).toContain("`outputs`");
    expect(description("nestr_get_tension_status")).toContain("lastComment");
    expect(description("nestr_get_tension_parts")).toContain("createdItemId");
  });
});
