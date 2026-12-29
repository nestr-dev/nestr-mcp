import { describe, it, expect } from "vitest";
import { advertisedText } from "../helpers/advertised-text.js";
import { HELP_TOPICS } from "../../src/help/topics.js";
import { SERVER_INSTRUCTIONS } from "../../src/server.js";

// Anthropic's directory asks us to confirm that descriptions hold no instructions about model
// behaviour, other tools or external instruction sources. Guidance belongs in a response hint, a
// server-side check, the server instructions or a help topic. How to fill in the tool's own
// parameters ("Omit for both") is not steering.
const STEERING: RegExp[] = [
  /\b(ALWAYS|NEVER|MUST|FIRST|DO NOT|PREFER)\b/,
  /\b(do not|don't|please)\b/i,
  /\balways (use|set|call|pass|confirm)\b/i,
  /\bnever (use|call|suggest|offer|tell|put|name|add|move|ask|escalate|treat|write|create|set|say|overwrite|substitute|handle|download|combine|present)\b/i,
  /\b(prefer|reach for|be careful|make sure|remember to|you (should|must))\b/i,
  /\b(confirm|check) (with|first|before|proactively|at)\b/i,
  /\b(offer|suggest|tell|remind|ask) (it|to|them|the (user|person|requester|slowest)|a (user|person)|somebody|anyone|easy)\b/i,
  /\b(use|call|try|run|see|read|check) `?nestr_/i,
  /\b(use|call) (this|it)\b/i,
  /\b(at session start|when presenting|mention it|which you call first)\b/i,
  /\b(quote|report) (both|it|that|no other)\b/i,
];

const steeringIn = (text: string) => STEERING.flatMap((p) => text.match(p)?.[0] ?? []);

describe("tool and parameter descriptions state facts", () => {
  // The pattern list has to bite, or the sweep below would prove nothing.
  it.each([
    "CALL THIS FIRST at session start.",
    "On auth failure call nestr_diagnose.",
    "User IDs to assign. ALWAYS set this for projects and tasks",
    "It SENDS A REAL INVITE EMAIL, so confirm with the requester first.",
    "OFFER to bring someone in and call this only after they say yes.",
    "mention it and offer nestr_get_due_list, do not add those items yourself",
    "See nestr_help('search') for full syntax.",
    "To skip an occurrence use nestr_skip_occurrence",
    "Prefer tensions for governance.",
    "Check proactively.",
    "quote both whenever you report a value or a change",
    "each run costs credit, so suggest the slowest rhythm that does the job",
  ])("recognises steering: %s", (text) => {
    expect(steeringIn(text)).not.toEqual([]);
  });

  it("reaches tool, parameter, nested and local-only descriptions", () => {
    const places = advertisedText().map(([where]) => where);
    expect(places).toContain("nestr_get_me");
    expect(places).toContain("nestr_create_nest.users");
    expect(places).toContain("nestr_send_email.forward.messageId");
    expect(places).toContain("nestr_upload_file.filePath");
  });

  it("names only help topics that exist, here and in the server instructions", () => {
    const named = [
      ...advertisedText().flatMap(([, text]) => [...text.matchAll(/nestr_help\('([\w-]+)'\)/g)]),
      ...SERVER_INSTRUCTIONS.matchAll(/[Tt]opics?:? "([\w-]+)"/g),
    ].map((m) => m[1]).concat("agents", "connectors");
    expect(named).toContain("search");
    expect(named.filter((topic) => !(topic in HELP_TOPICS))).toEqual([]);
  });

  it("has no steering anywhere", () => {
    const steering = advertisedText()
      .map(([where, text]) => ({ where, found: steeringIn(text) }))
      .filter(({ found }) => found.length > 0);
    expect(steering).toEqual([]);
  });
});
