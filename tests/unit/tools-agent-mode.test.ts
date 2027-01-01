import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleToolCall, schemas, toolDefinitions } from "../../src/tools/index.js";
import { HELP_TOPICS } from "../../src/help/topics.js";
import { NestrClient } from "../../src/api/client.js";

function mockResponse(status: number, body: unknown) {
  return {
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function parseResult(text: string): Record<string, unknown> {
  return JSON.parse(text);
}

describe("agent mode tools", () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let client: NestrClient;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    client = new NestrClient({ apiKey: "test-token", baseUrl: "https://api.test.io/api" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("nestr_get_agent_mode reads the mode of one agent on one nest", async () => {
    const mode = {
      agentUserId: "bot-1", nestId: "role-7", mode: "autonomous", recheck: "hourly", source: "own",
    };
    mockFetch.mockResolvedValue(mockResponse(200, { status: "success", data: mode }));

    const result = await handleToolCall(client, "nestr_get_agent_mode", {
      nestId: "role-7",
      agentUserId: "bot-1",
    });
    expect(result.isError).toBeFalsy();

    const [url] = mockFetch.mock.calls[0];
    // The nest is in the path: the mode is a setting of an agent on a nest.
    expect(url).toBe("https://api.test.io/api/nests/role-7/agents/bot-1/mode");
    expect(parseResult(result.content[0].text)).toEqual(mode);
  });

  it("nestr_set_agent_mode PUTs the cadence to the nest and keeps the server's hint", async () => {
    const hint = { type: "agent_prefer_scheduled_task", severity: "info", label: "Use a repeating task." };
    mockFetch.mockResolvedValue(mockResponse(200, {
      status: "success",
      data: { agentUserId: "bot-1", nestId: "proj-3", mode: "autonomous", recheck: "hourly" },
      hints: [hint],
    }));

    const result = await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3",
      agentUserId: "bot-1",
      mode: "autonomous",
      recheck: "hourly",
    });
    expect(result.isError).toBeFalsy();

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe("https://api.test.io/api/nests/proj-3/agents/bot-1/mode");
    expect(opts.method).toBe("PUT");
    expect(JSON.parse(opts.body)).toEqual({ mode: "autonomous", recheck: "hourly" });

    const parsed = parseResult(result.content[0].text);
    expect(parsed.recheck).toBe("hourly");
    expect(parsed.hints).toEqual([hint]);
  });

  it("nestr_set_agent_mode sends no cadence with reactive", async () => {
    mockFetch.mockResolvedValue(mockResponse(200, {
      status: "success",
      data: { agentUserId: "bot-1", nestId: "proj-3", mode: "reactive", recheck: null },
    }));

    await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3",
      agentUserId: "bot-1",
      mode: "reactive",
      recheck: "weekly",
    });
    const [, opts] = mockFetch.mock.calls[0];
    expect(JSON.parse(opts.body)).toEqual({ mode: "reactive" });
  });

  it("nestr_set_agent_mode passes null through to clear the nest's own setting", async () => {
    mockFetch.mockResolvedValue(mockResponse(200, {
      status: "success",
      data: { agentUserId: "bot-1", nestId: "proj-3", cleared: true },
    }));

    const result = await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3",
      agentUserId: "bot-1",
      mode: null,
    });
    expect(result.isError).toBeFalsy();
    const [, opts] = mockFetch.mock.calls[0];
    expect(JSON.parse(opts.body)).toEqual({ mode: null });
    expect(parseResult(result.content[0].text).cleared).toBe(true);
  });

  it("nestr_set_agent_mode refuses autonomous without a cadence before calling the server", async () => {
    const result = await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3",
      agentUserId: "bot-1",
      mode: "autonomous",
    });
    expect(result.isError).toBe(true);
    expect(parseResult(result.content[0].text).code).toBe("VALIDATION");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("nestr_set_agent_mode steers a repeating job to a repeating task in its description", () => {
    // The model reads this before it ever calls the tool, so this is where the
    // "weekly report on a weekly cadence" mistake has to be headed off.
    const def = toolDefinitions.find((t) => t.name === "nestr_set_agent_mode");
    expect(def?.description).toContain("nestr_set_recurrence");
    expect(def?.description).toMatch(/per nest|one nest/);
  });

  it("sends a check more often than daily to a cadence on its own task", () => {
    // The coach skill "Planning recurring work" says the same. When the two
    // disagree the model picks one, and a repeat rule every two hours leaves a
    // new task behind for every check. The description states which job fits
    // which; the instruction is in the agents topic, which it names.
    const description = toolDefinitions.find((t) => t.name === "nestr_set_agent_mode")?.description ?? "";
    expect(description).toMatch(/more often than daily, held by one standing task under the role/);
    expect(description).toMatch(/daily or less often[^.]*fits a recurring task instead \(nestr_set_recurrence\)/);
    expect(description).toContain("nestr_help('agents')");
    expect(HELP_TOPICS.agents).toMatch(/More often than daily[^.]*: create one standing task for it under the role, assign it to the agent, set the cadence on that task and never on the role/);
    expect(HELP_TOPICS.agents).toMatch(/not to be completed/);
    expect(HELP_TOPICS.agents).toMatch(/Daily or less often[^.]*do not use a cadence/);
  });

  it("nestr_set_agent_mode sends an RRULE with its start and time zone", async () => {
    mockFetch.mockResolvedValue(mockResponse(200, {
      status: "success",
      data: {
        agentUserId: "bot-1",
        nestId: "role-7",
        mode: "autonomous",
        recheck: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
        start: "2026-10-12T07:00:00.000Z",
        tzid: "Europe/Amsterdam",
        nextRunAt: "2026-10-13T07:00:00.000Z",
      },
    }));

    const result = await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "role-7",
      agentUserId: "bot-1",
      mode: "autonomous",
      recheck: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
      start: "2026-10-12T09:00:00+02:00",
      tzid: "Europe/Amsterdam",
    });
    expect(result.isError).toBeFalsy();

    const [, opts] = mockFetch.mock.calls[0];
    expect(JSON.parse(opts.body)).toEqual({
      mode: "autonomous",
      recheck: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
      start: "2026-10-12T09:00:00+02:00",
      tzid: "Europe/Amsterdam",
    });
    expect(parseResult(result.content[0].text).nextRunAt).toBe("2026-10-13T07:00:00.000Z");
  });

  it("nestr_set_agent_mode still accepts the shorthand words and sends no empty anchor", async () => {
    mockFetch.mockResolvedValue(mockResponse(200, {
      status: "success",
      data: { agentUserId: "bot-1", nestId: "proj-3", mode: "autonomous", recheck: "FREQ=DAILY;INTERVAL=1" },
    }));

    await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3", agentUserId: "bot-1", mode: "autonomous", recheck: "daily",
    });
    const [, opts] = mockFetch.mock.calls[0];
    expect(JSON.parse(opts.body)).toEqual({ mode: "autonomous", recheck: "daily" });
  });

  it("nestr_set_agent_mode drops start and tzid on reactive", async () => {
    mockFetch.mockResolvedValue(mockResponse(200, {
      status: "success",
      data: { agentUserId: "bot-1", nestId: "proj-3", mode: "reactive", recheck: null },
    }));

    await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3", agentUserId: "bot-1", mode: "reactive", start: "2026-10-12T09:00:00Z", tzid: "UTC",
    });
    const [, opts] = mockFetch.mock.calls[0];
    expect(JSON.parse(opts.body)).toEqual({ mode: "reactive" });
  });

  it("nestr_get_agent_mode passes the schedule fields through", async () => {
    const mode = {
      agentUserId: "bot-1",
      nestId: "role-7",
      mode: "autonomous",
      recheck: "FREQ=DAILY;INTERVAL=1",
      start: "2026-10-12T07:00:00.000Z",
      tzid: "Europe/Amsterdam",
      nextRunAt: "2026-10-13T07:00:00.000Z",
      source: "own",
    };
    mockFetch.mockResolvedValue(mockResponse(200, { status: "success", data: mode }));
    const result = await handleToolCall(client, "nestr_get_agent_mode", {
      nestId: "role-7", agentUserId: "bot-1",
    });
    expect(parseResult(result.content[0].text)).toEqual(mode);
  });

  it("nestr_set_agent_mode sends the model ceiling with autonomous", async () => {
    mockFetch.mockResolvedValue(mockResponse(200, {
      status: "success",
      data: { agentUserId: "bot-1", nestId: "proj-3", mode: "autonomous", recheck: "FREQ=DAILY;INTERVAL=1", complexity: "easy" },
    }));

    const result = await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3", agentUserId: "bot-1", mode: "autonomous", recheck: "daily", complexity: "easy",
    });
    expect(result.isError).toBeFalsy();
    const [, opts] = mockFetch.mock.calls[0];
    expect(JSON.parse(opts.body)).toEqual({ mode: "autonomous", recheck: "daily", complexity: "easy" });
    expect(parseResult(result.content[0].text).complexity).toBe("easy");
  });

  it("nestr_set_agent_mode sends the model ceiling with reactive", async () => {
    mockFetch.mockResolvedValue(mockResponse(200, {
      status: "success",
      data: { agentUserId: "bot-1", nestId: "proj-3", mode: "reactive", recheck: null, complexity: "hard" },
    }));

    await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3", agentUserId: "bot-1", mode: "reactive", complexity: "hard",
    });
    const [, opts] = mockFetch.mock.calls[0];
    expect(JSON.parse(opts.body)).toEqual({ mode: "reactive", complexity: "hard" });
  });

  it.each(["auto", "easy", "medium", "hard"])("nestr_set_agent_mode accepts the ceiling %s", async (complexity) => {
    mockFetch.mockResolvedValue(mockResponse(200, { status: "success", data: { complexity } }));

    const result = await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3", agentUserId: "bot-1", mode: "reactive", complexity,
    });
    expect(result.isError).toBeFalsy();
    const [, opts] = mockFetch.mock.calls[0];
    expect(JSON.parse(opts.body).complexity).toBe(complexity);
  });

  it("nestr_set_agent_mode leaves the model ceiling out of the body when none is given", async () => {
    mockFetch.mockResolvedValue(mockResponse(200, { status: "success", data: { complexity: "auto" } }));

    await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3", agentUserId: "bot-1", mode: "autonomous", recheck: "daily",
    });
    await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3", agentUserId: "bot-1", mode: "reactive",
    });
    for (const [, opts] of mockFetch.mock.calls) {
      expect("complexity" in JSON.parse(opts.body)).toBe(false);
    }
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("nestr_set_agent_mode refuses a model ceiling that is not one of the four before calling the server", async () => {
    const result = await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3", agentUserId: "bot-1", mode: "reactive", complexity: "extreme",
    });
    expect(result.isError).toBe(true);
    expect(parseResult(result.content[0].text).code).toBe("VALIDATION");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("nestr_set_agent_mode sends only the model ceiling when no mode is given", async () => {
    mockFetch.mockResolvedValue(mockResponse(200, {
      status: "success",
      data: { agentUserId: "bot-1", nestId: "proj-3", mode: "autonomous", recheck: "FREQ=DAILY;INTERVAL=1", complexity: "medium" },
    }));

    const result = await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3", agentUserId: "bot-1", complexity: "medium",
    });
    expect(result.isError).toBeFalsy();
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe("https://api.test.io/api/nests/proj-3/agents/bot-1/mode");
    expect(opts.method).toBe("PUT");
    // No mode key: repeating the mode and cadence would restart the schedule.
    expect(JSON.parse(opts.body)).toEqual({ complexity: "medium" });
  });

  it("nestr_set_agent_mode refuses a call with neither mode nor model ceiling before calling the server", async () => {
    const result = await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3", agentUserId: "bot-1",
    });
    expect(result.isError).toBe(true);
    expect(parseResult(result.content[0].text).code).toBe("VALIDATION");
    expect(result.content[0].text).toContain("Pass mode, complexity, or both");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("nestr_set_agent_mode refuses a schedule field with no mode before calling the server", async () => {
    const result = await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3", agentUserId: "bot-1", complexity: "easy", recheck: "daily",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("need mode autonomous");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("nestr_set_agent_mode refuses a model ceiling sent with a clear before calling the server", async () => {
    const result = await handleToolCall(client, "nestr_set_agent_mode", {
      nestId: "proj-3", agentUserId: "bot-1", mode: null, complexity: "easy",
    });
    expect(result.isError).toBe(true);
    expect(parseResult(result.content[0].text).code).toBe("VALIDATION");
    expect(result.content[0].text).toContain("clears this nest's own setting, ceiling included");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("nestr_get_agent_mode passes the model ceiling through", async () => {
    const mode = {
      agentUserId: "bot-1", nestId: "role-7", mode: "reactive", recheck: null, complexity: "auto", source: "default",
    };
    mockFetch.mockResolvedValue(mockResponse(200, { status: "success", data: mode }));
    const result = await handleToolCall(client, "nestr_get_agent_mode", {
      nestId: "role-7", agentUserId: "bot-1",
    });
    expect(parseResult(result.content[0].text).complexity).toBe("auto");
  });

  it("both descriptions and the input schema say what the model ceiling is", () => {
    const set = toolDefinitions.find((t) => t.name === "nestr_set_agent_mode");
    const get = toolDefinitions.find((t) => t.name === "nestr_get_agent_mode");
    expect(set?.description).toContain("`complexity` is a ceiling");
    expect(set?.description).toContain("never forces a more expensive model");
    expect(get?.description).toContain("`complexity`");
    const props = (set?.inputSchema as { properties: Record<string, { enum?: unknown }> }).properties;
    expect(props.complexity.enum).toEqual(["auto", "easy", "medium", "hard"]);
    expect(set?.description).toContain("`complexity` alone, with no mode, changes only the ceiling");
    expect(set?.description).toContain("restarts the schedule");
    expect((set?.inputSchema as { required: string[] }).required).toEqual(["nestId", "agentUserId"]);
    expect(`${set?.description}${get?.description}`).not.toContain("\u2014");
  });

  it("the set description tells the model where the time of day goes", () => {
    const def = toolDefinitions.find((t) => t.name === "nestr_set_agent_mode");
    expect(def?.description).toContain("RRULE");
    expect(def?.description).toContain("BYHOUR");
    const props = (def?.inputSchema as { properties: Record<string, unknown> }).properties;
    expect(props.start).toBeDefined();
    expect(props.tzid).toBeDefined();
    expect((props.start as { description: string }).description).toContain("no offset");
    expect((props.recheck as { enum?: unknown }).enum).toBeUndefined();
  });

  // The continuous cadence is retired, and the server refuses anything faster
  // than every 15 minutes. Wording that drifts back sends an assistant to a
  // rule the server turns down.
  it("the descriptions state the 15-minute floor and never offer continuous", () => {
    const set = toolDefinitions.find((t) => t.name === "nestr_set_agent_mode");
    const get = toolDefinitions.find((t) => t.name === "nestr_get_agent_mode");
    const props = (set?.inputSchema as { properties: Record<string, { description: string }> }).properties;
    const advertised = [set?.description, get?.description, props.recheck.description];
    advertised.forEach((text) => {
      expect(text).toBeTruthy();
      expect(text).not.toMatch(/continuous/i);
    });
    expect(set?.description).toContain("The fastest is every 15 minutes (FREQ=MINUTELY;INTERVAL=15)");
    expect(props.recheck.description).toContain("Nothing more often than every 15 minutes");
    expect(props.recheck.description).toContain("FREQ=MINUTELY;INTERVAL=15");

    // The validation schema may name the word only to say it is gone.
    const validated = schemas.setAgentMode.shape.recheck.description ?? "";
    expect(validated).toContain("Nothing more often than every 15 minutes");
    expect(validated.replace("there is no continuous cadence", "")).not.toMatch(/continuous/i);
  });
});
