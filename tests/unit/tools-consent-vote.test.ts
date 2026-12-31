import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  handleToolCall,
  toolDefinitions,
  schemas,
  READONLY_TOOL_NAMES,
} from '../../src/tools/index.js';
import { NestrClient } from '../../src/api/client.js';
import { TENSION_PROCESSING_INSTRUCTIONS } from '../../src/skills/tension-processing.js';

// An agent that fills a role is a voter on every tension proposed in its circle,
// and until this tool it had no way to answer: nestr_update_tension_status moves
// a tension through its lifecycle on behalf of whoever raised it, and its enum
// stops at `proposed` and `draft`.

function mockResponse(status: number, body: unknown) {
  return {
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const parseResult = (text: string): Record<string, unknown> => JSON.parse(text);

const voteBody = (decision: string) => ({
  status: 'success',
  data: { status: decision, message: `Vote recorded: ${decision}` },
});

describe('nestr_vote_on_tension', () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let client: NestrClient;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
    client = new NestrClient({ apiKey: 'test-token', baseUrl: 'https://api.test.io/api' });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // The verbs match the CLI's `nestr tensions vote <nest> <tension>
  // accept|escalate`, so one vocabulary covers both surfaces. The REST status
  // route is the only write path for a decision and spells the same two answers
  // in the past tense, which is the only difference this mapping covers.
  it('accept PATCHes the status route with accepted', async () => {
    mockFetch.mockResolvedValue(mockResponse(200, voteBody('accepted')));
    const result = await handleToolCall(client, 'nestr_vote_on_tension', {
      nestId: 'circle-1',
      tensionId: 'ten-1',
      decision: 'accept',
    });
    expect(result.isError).toBeFalsy();

    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('https://api.test.io/api/nests/circle-1/tensions/ten-1/status');
    expect(opts.method).toBe('PATCH');
    expect(JSON.parse(opts.body)).toEqual({ status: 'accepted' });
  });

  it('escalate PATCHes the status route with escalated', async () => {
    mockFetch.mockResolvedValue(mockResponse(200, voteBody('escalated')));
    const result = await handleToolCall(client, 'nestr_vote_on_tension', {
      nestId: 'circle-1',
      tensionId: 'ten-1',
      decision: 'escalate',
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ status: 'escalated' });
  });

  it('reports back what was recorded', async () => {
    mockFetch.mockResolvedValue(mockResponse(200, voteBody('accepted')));
    const result = await handleToolCall(client, 'nestr_vote_on_tension', {
      nestId: 'circle-1',
      tensionId: 'ten-1',
      decision: 'accept',
    });
    const parsed = parseResult(result.content[0].text);
    expect(parsed.message).toMatch(/consent/i);
    expect(parsed.decision).toBe('accept');
  });

  // An escalation ends the round and has to carry its reason, so the tool says
  // so rather than leaving the run to discover it from the proposer later.
  it('tells the caller an escalation needs its reason stated', async () => {
    mockFetch.mockResolvedValue(mockResponse(200, voteBody('escalated')));
    const result = await handleToolCall(client, 'nestr_vote_on_tension', {
      nestId: 'circle-1',
      tensionId: 'ten-1',
      decision: 'escalate',
    });
    const parsed = parseResult(result.content[0].text);
    expect(String(parsed.message)).toMatch(/reason|why|comment/i);
  });

  // A silent accept tells the circle nothing about how the proposal lands for the
  // role, so the reaction is asked for on an accept as well as on an objection.
  it('asks for a reaction comment after an accept too', async () => {
    mockFetch.mockResolvedValue(mockResponse(200, voteBody('accepted')));
    const result = await handleToolCall(client, 'nestr_vote_on_tension', {
      nestId: 'circle-1',
      tensionId: 'ten-1',
      decision: 'accept',
    });
    const parsed = parseResult(result.content[0].text);
    expect(String(parsed.message)).toMatch(/comment/i);
    expect(String(parsed.message)).toMatch(/how the proposal lands for your role/i);
  });

  // The same tool answers a work request, whose real reply belongs on the item
  // the request creates. The reminder must not pull that reply onto the tension.
  it('keeps the reply to a work request on the item it creates', async () => {
    mockFetch.mockResolvedValue(mockResponse(200, voteBody('accepted')));
    const result = await handleToolCall(client, 'nestr_vote_on_tension', {
      nestId: 'circle-1',
      tensionId: 'ten-1',
      decision: 'accept',
    });
    const message = String(parseResult(result.content[0].text).message);
    expect(message).toMatch(/work request/i);
    expect(message).toMatch(/item (it|the request) creates/i);
    const def = toolDefinitions.find((t) => t.name === 'nestr_vote_on_tension');
    expect(def!.description).toMatch(/work request[^.]*item (it|the request) creates/i);
    expect(TENSION_PROCESSING_INSTRUCTIONS).toMatch(/work request[^.]*item (it|the request) creates/i);
  });

  it('describes the comment as part of either answer, not only an objection', () => {
    const def = toolDefinitions.find((t) => t.name === 'nestr_vote_on_tension');
    expect(def!.description).toMatch(/whichever way it goes, the reason goes in a comment/i);
  });

  it('refuses a decision that is neither answer, without calling the API', async () => {
    const result = await handleToolCall(client, 'nestr_vote_on_tension', {
      nestId: 'circle-1',
      tensionId: 'ten-1',
      decision: 'abstain',
    });
    expect(result.isError).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // The decision cannot be recorded for anyone but the caller: there is no
  // parameter for a user, deliberately, because the server derives the consenter
  // from the bearer token and an `onBehalfOf` here would invite one.
  // The verbs are shared with the CLI on purpose. Pinned so a drift back to a
  // tool-only vocabulary has to be a deliberate edit to this expectation.
  it('advertises the same accept/escalate verbs the CLI uses', () => {
    const def = toolDefinitions.find((t) => t.name === 'nestr_vote_on_tension');
    const props = def!.inputSchema.properties as Record<string, { enum?: unknown[] }>;
    expect(props.decision.enum).toEqual(['accept', 'escalate']);
    expect(schemas.voteOnTension.shape.decision.options).toEqual(['accept', 'escalate']);
  });

  it('takes no user parameter, so it can only ever answer as the caller', () => {
    const def = toolDefinitions.find((t) => t.name === 'nestr_vote_on_tension');
    expect(def).toBeDefined();
    const props = Object.keys(def!.inputSchema.properties ?? {});
    expect(props.sort()).toEqual(['decision', 'nestId', 'tensionId']);
    expect(Object.keys(schemas.voteOnTension.shape).sort()).toEqual([
      'decision',
      'nestId',
      'tensionId',
    ]);
  });

  // The description must not predict server behaviour whose truth depends on
  // which web release is deployed. It once said a workspace API key "is refused",
  // which only becomes true with nestr-web#2547; merged first, it would have told
  // a model its key was safe while the route still recorded the key creator's
  // consent. It states the rule the caller controls instead.
  it("tells the caller to use a person's token without predicting the server's refusal", () => {
    const def = toolDefinitions.find((t) => t.name === 'nestr_vote_on_tension');
    expect(def!.description).toMatch(/token that identifies one person/i);
    expect(def!.description).not.toMatch(/is refused/i);
  });

  // Recording a decision changes the world, so the read-only surface must not
  // advertise it. READONLY_TOOL_NAMES is derived from the annotation.
  it('is a write, and absent from the read-only surface', () => {
    expect(READONLY_TOOL_NAMES.has('nestr_vote_on_tension')).toBe(false);
  });

  // A 403 is how the server refuses a caller who is not a voter, or a token with
  // nobody's consent to record. It must surface, not be swallowed.
  it("surfaces the server's refusal rather than reporting success", async () => {
    mockFetch.mockResolvedValue(
      mockResponse(403, { message: 'You are not a voter on this tension' }),
    );
    const result = await handleToolCall(client, 'nestr_vote_on_tension', {
      nestId: 'circle-1',
      tensionId: 'ten-1',
      decision: 'accept',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/not a voter/i);
  });
});

describe('the lifecycle tool points at the new one', () => {
  // Its description said resolution does not happen through a tool at all. It
  // does now, and leaving that sentence standing would send a voter to the app.
  it('names nestr_vote_on_tension as how a decision is recorded', () => {
    const def = toolDefinitions.find((t) => t.name === 'nestr_update_tension_status');
    expect(def!.description).toContain('nestr_vote_on_tension');
    // Still not something THIS tool does, and its enum is unchanged.
    expect(
      (def!.inputSchema.properties as Record<string, { enum?: unknown[] }>).status.enum,
    ).toEqual(['proposed', 'draft']);
  });

  it('the tension-processing skill says how to answer a consent request', () => {
    expect(TENSION_PROCESSING_INSTRUCTIONS).toContain('nestr_vote_on_tension');
  });

  // It asked for a comment only on an escalation, which read as permission to
  // accept in silence.
  it('the skill asks for a comment on either answer', () => {
    expect(TENSION_PROCESSING_INSTRUCTIONS).toMatch(/whichever way you answer, leave a short comment/i);
    expect(TENSION_PROCESSING_INSTRUCTIONS).not.toContain('When you escalate, say why in a comment');
  });
});
