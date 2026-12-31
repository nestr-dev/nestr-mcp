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
  // An order that ends in another tool: "read those with nestr_x", "get ids from nestr_x". A bare
  // verb after the first sentence only: "Get data points for a metric from nestr_x" is a tool's summary.
  /([.;:,(] |\b(?:then|and|or|so|to) )(read|get|fetch|find|bind|open|list|look|pass|send|add|set|connect|register|take|search|change|remove)\b[^.;:]*\b(with|from|via|through|using|in|to) `?nestr_/i,
  /\b(put|paste|insert|place) the (returned|result|reference|link|id)\b/i,
  /\bto give (it to )?(the|a) (user|person)\b/i,
  /\bgo by\b/i,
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
    "Rows leave out text tab bodies; read those with nestr_get_nest.",
    "register a connector, then bind it to a role with nestr_bind_connector",
    "pass inline: true and put the returned markdown reference in the description",
    "Returns each file's id. Use nestr_read_file with a returned id to read one",
    "Read an attachment. Get file ids from nestr_get_nest_files",
    "its hint carries the link to give the user",
    "meta counts all comments, so go by hasMore rather than meta.total_pages",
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

  // Said only of projects and tasks, 3 of 15 meetings came out with nobody on them.
  it("says who a meeting's users are, and that nobody is added without them", () => {
    const users = advertisedText().find(([where]) => where === "nestr_create_nest.users")?.[1];
    expect(users).toMatch(/for a meeting everyone who takes part/);
    expect(users).toMatch(/without users .*a meeting has no participants/);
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
