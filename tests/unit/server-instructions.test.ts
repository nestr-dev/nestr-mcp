import { describe, it, expect } from "vitest";
import { SERVER_INSTRUCTIONS } from "../../src/server.js";
import { HELP_TOPICS } from "../../src/help/topics.js";

// Claude Code cuts server instructions at 4,096 characters, and Claude chat dropped the end of ours too.
const RECEIVED = 4096;

describe("server instructions", () => {
  it("fit in what a client passes on, so nothing is cut", () => {
    expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(RECEIVED);
  });

  it("open with the five behaviour rules, before any other section", () => {
    const sections = SERVER_INSTRUCTIONS.split(/^## /m);
    const rules = sections[1];
    expect(rules).toMatch(/^Rules/);
    expect(rules).toMatch(/human from Nestr support[^\n]*only after[^\n]*yes/);
    expect(rules).toMatch(/invit[^\n]*[Cc]onfirm/);
    expect(rules).toMatch(/overdue[^\n]*[Dd]o not add[^\n]*Today/);
    expect(rules).toMatch(/autoComplete[^\n]*false[^\n]*cannot see/);
    expect(rules).toMatch(/[Aa]gents cannot DM each other[^\n]*do not ask for wider rights/);
  });

  it("show people by name unless ids are asked for, as the best practices topic does", () => {
    expect(SERVER_INSTRUCTIONS).toMatch(/never bare user ids unless asked for/);
    expect(HELP_TOPICS["best-practices"]).toMatch(/never by bare id, unless asked for ids/);
  });

  // `reach` says a shared login is allowed, not that this one will be shared.
  it("leave the connectors topic saying a login is shared only when connected as shared", () => {
    const step = HELP_TOPICS["connectors"].split("\n").find((line) => line.startsWith("4. "));
    expect(step).toMatch(/`reach`[^.]*allows a shared account/);
    expect(step).not.toMatch(/will be shared/);
    expect(step).toMatch(/personal account[^.]*just for themselves/);
  });

  it("keep the sign-in help", () => {
    expect(SERVER_INSTRUCTIONS).toContain("nestr_diagnose");
    expect(SERVER_INSTRUCTIONS).toContain('nestr_help({ topic: "authentication" })');
  });

  it("say where a session starts", () => {
    expect(SERVER_INSTRUCTIONS).toContain("nestr_get_me");
    expect(SERVER_INSTRUCTIONS).toContain("completed:false");
  });
});
