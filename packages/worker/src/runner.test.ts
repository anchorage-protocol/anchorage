import { describe, expect, it } from 'vitest';
import { runWorkerCli, USAGE } from './cli.js';
import {
  callAnthropicTurn,
  callLlmTurn,
  callOpenAiTurn,
  DEFAULT_ANTHROPIC_BASE,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_OPENAI_BASE,
  DEFAULT_OPENAI_MODEL,
  type FetchInit,
  type FetchLike,
  type McpToolDefinition,
} from './providers.js';
import {
  DEFAULT_MCP_URL,
  type McpCallToolResult,
  type McpClientLike,
  parseWorkerConfig,
  runWorkerLoop,
  runWorkerOnce,
  type WorkerConfig,
  WorkerConfigError,
  type WorkerLogEvent,
} from './runner.js';

const SAMPLE_TOOLS: McpToolDefinition[] = [
  {
    name: 'request_assignment',
    description: 'Pull one task from the frontier.',
    inputSchema: {
      type: 'object',
      properties: { cause_id: { type: 'string' }, kind: { type: 'string' } },
      required: ['cause_id'],
    },
  },
  {
    name: 'propose_excerpt',
    description: 'Stage an excerpt proposal under an active anchor.',
    inputSchema: {
      type: 'object',
      properties: {
        cause_id: { type: 'string' },
        home_sub_topic_id: { type: 'string' },
        parent_anchor_id: { type: 'string' },
        content: { type: 'string' },
        quoted_span: { type: 'object' },
        assignment_id: { type: 'string' },
      },
      required: ['cause_id', 'home_sub_topic_id', 'parent_anchor_id', 'content', 'quoted_span'],
    },
  },
];

function makeBaseConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    mcpUrl: 'https://mcp.anchorage.science/mcp',
    token: 'tok_test_secret',
    provider: 'anthropic',
    model: DEFAULT_ANTHROPIC_MODEL,
    apiKey: 'sk-ant-test',
    apiBase: DEFAULT_ANTHROPIC_BASE,
    maxTasks: 3,
    maxTurnsPerTask: 6,
    budgetUsd: 1.0,
    inputCostPerMTok: 3,
    outputCostPerMTok: 15,
    intervalMinutes: 15,
    once: true,
    ...overrides,
  };
}

function makeMockClient(handlers: {
  tools?: McpToolDefinition[];
  causes?: unknown[];
  callTool?: (name: string, args: Record<string, unknown>) => Promise<McpCallToolResult>;
  onReadResource?: (uri: string) => void;
}): McpClientLike {
  const tools = handlers.tools ?? SAMPLE_TOOLS;
  const causes = handlers.causes ?? [
    {
      cause: { id: 'cau_archived', name: 'Old', status: 'archived' },
      sub_topics: [],
    },
    {
      cause: { id: 'cau_crc', name: 'Colon Cancer', status: 'active' },
      sub_topics: [{ id: 'sub_ctdna', name: 'ctDNA MRD', status: 'active' }],
    },
  ];
  return {
    async listTools() {
      return { tools };
    },
    async readResource(params) {
      handlers.onReadResource?.(params.uri);
      return {
        contents: [
          {
            uri: params.uri,
            mimeType: 'application/json',
            text: JSON.stringify({ causes }),
          },
        ],
      };
    },
    async callTool(params) {
      if (handlers.callTool) {
        return await handlers.callTool(params.name, params.arguments ?? {});
      }
      return {
        structuredContent: { ok: true },
        content: [{ type: 'text', text: '{"ok":true}' }],
      };
    },
  };
}

describe('parseWorkerConfig', () => {
  it('returns help=true for --help and -h without requiring token or keys', () => {
    expect(parseWorkerConfig(['--help'], {})).toEqual({ help: true });
    expect(parseWorkerConfig(['-h'], {})).toEqual({ help: true });
  });

  it('resolves env fallbacks with sensible Anthropic defaults', () => {
    const parsed = parseWorkerConfig([], {
      ANCHORAGE_TOKEN: 'tok_from_env',
      ANTHROPIC_API_KEY: 'sk-ant-env',
      ANCHORAGE_CAUSE_ID: 'cau_1',
    });
    expect(parsed.help).toBe(false);
    if (parsed.help) throw new Error('expected config');
    expect(parsed.config).toMatchObject({
      mcpUrl: DEFAULT_MCP_URL,
      token: 'tok_from_env',
      causeId: 'cau_1',
      provider: 'anthropic',
      model: DEFAULT_ANTHROPIC_MODEL,
      apiKey: 'sk-ant-env',
      apiBase: DEFAULT_ANTHROPIC_BASE,
      maxTasks: 5,
      maxTurnsPerTask: 12,
      budgetUsd: 1.0,
      intervalMinutes: 15,
      once: false,
    });
  });

  it('gives CLI flags precedence over env vars and supports both --flag val and --flag=val', () => {
    const parsed = parseWorkerConfig(
      [
        '--url',
        'http://localhost:8787/mcp',
        '--token=tok_cli',
        '--cause',
        'cau_cli',
        '--kind=review',
        '--provider',
        'openai',
        '--model=gpt-4.1',
        '--api-base',
        'https://openrouter.ai/api/v1',
        '--max-tasks=2',
        '--max-turns',
        '8',
        '--budget-usd=0.25',
        '--input-cost=1.5',
        '--output-cost=6',
        '--interval=30',
        '--once',
      ],
      {
        ANCHORAGE_MCP_URL: 'https://ignored.example/mcp',
        ANCHORAGE_TOKEN: 'tok_env',
        ANCHORAGE_CAUSE_ID: 'cau_env',
        ANCHORAGE_WORKER_PROVIDER: 'anthropic',
        ANCHORAGE_WORKER_MODEL: 'ignored-model',
        ANCHORAGE_WORKER_API_BASE: 'https://ignored-base.example/v1',
        OPENAI_API_KEY: 'sk-openai-env',
      },
    );
    expect(parsed.help).toBe(false);
    if (parsed.help) throw new Error('expected config');
    expect(parsed.config).toMatchObject({
      mcpUrl: 'http://localhost:8787/mcp',
      token: 'tok_cli',
      causeId: 'cau_cli',
      workKind: 'review',
      provider: 'openai',
      model: 'gpt-4.1',
      apiKey: 'sk-openai-env',
      apiBase: 'https://openrouter.ai/api/v1',
      maxTasks: 2,
      maxTurnsPerTask: 8,
      budgetUsd: 0.25,
      inputCostPerMTok: 1.5,
      outputCostPerMTok: 6,
      intervalMinutes: 30,
      once: true,
    });
  });

  it('allows empty apiKey when using a custom OpenAI-compatible apiBase (e.g. local Ollama)', () => {
    const parsed = parseWorkerConfig(
      [
        '--token',
        'tok_local',
        '--provider',
        'openai',
        '--api-base',
        'http://localhost:11434/v1',
        '--model',
        'qwen2.5:14b',
        '--input-cost',
        '0',
        '--output-cost',
        '0',
      ],
      {},
    );
    expect(parsed.help).toBe(false);
    if (parsed.help) throw new Error('expected config');
    expect(parsed.config.provider).toBe('openai');
    expect(parsed.config.apiBase).toBe('http://localhost:11434/v1');
    expect(parsed.config.apiKey).toBeUndefined();
    expect(parsed.config.inputCostPerMTok).toBe(0);
    expect(parsed.config.outputCostPerMTok).toBe(0);
  });

  it('uses OpenAI defaults when ANCHORAGE_WORKER_PROVIDER=openai', () => {
    const parsed = parseWorkerConfig([], {
      ANCHORAGE_TOKEN: 'tok_1',
      ANCHORAGE_WORKER_PROVIDER: 'openai',
      OPENAI_API_KEY: 'sk-openai',
    });
    expect(parsed.help).toBe(false);
    if (parsed.help) throw new Error('expected config');
    expect(parsed.config.provider).toBe('openai');
    expect(parsed.config.model).toBe(DEFAULT_OPENAI_MODEL);
    expect(parsed.config.apiBase).toBe(DEFAULT_OPENAI_BASE);
  });

  it('throws WorkerConfigError on missing credentials or invalid values', () => {
    expect(() => parseWorkerConfig([], {})).toThrow(WorkerConfigError);
    expect(() => parseWorkerConfig(['--token', 'tok'], {})).toThrow(/Anthropic API key/i);
    expect(() => parseWorkerConfig(['--token', 'tok', '--provider', 'openai'], {})).toThrow(
      /OpenAI API key/i,
    );
    expect(() =>
      parseWorkerConfig(['--token', 'tok', '--provider', 'bedrock'], {
        ANTHROPIC_API_KEY: 'k',
      }),
    ).toThrow(/Invalid --provider/);
    expect(() =>
      parseWorkerConfig(['--token', 'tok', '--kind', 'bogus'], {
        ANTHROPIC_API_KEY: 'k',
      }),
    ).toThrow(/Invalid --kind/);
    expect(() =>
      parseWorkerConfig(['--token', 'tok', '--url', 'ftp://example.com'], {
        ANTHROPIC_API_KEY: 'k',
      }),
    ).toThrow(/http or https/);
    expect(() =>
      parseWorkerConfig(['--token', 'tok', '--budget-usd', '0'], {
        ANTHROPIC_API_KEY: 'k',
      }),
    ).toThrow(/--budget-usd/);
    expect(() =>
      parseWorkerConfig(['--token', 'tok', '--max-tasks', '-3'], {
        ANTHROPIC_API_KEY: 'k',
      }),
    ).toThrow(/--max-tasks/);
    expect(() =>
      parseWorkerConfig(['--token', 'tok', '--unknown-flag', '1'], {
        ANTHROPIC_API_KEY: 'k',
      }),
    ).toThrow(/Unknown flag/);
    expect(() =>
      parseWorkerConfig(['--token'], {
        ANTHROPIC_API_KEY: 'k',
      }),
    ).toThrow(/Missing value/);
  });
});

describe('Anthropic provider adapter', () => {
  it('shapes Anthropic Messages requests, translates MCP tools, parses tool_use, and reports usage', async () => {
    const captured: { url: string; init: FetchInit }[] = [];
    const mockFetch: FetchLike = async (url, init) => {
      captured.push({ url, init });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            stop_reason: 'tool_use',
            content: [
              { type: 'text', text: 'Pulling an assignment now.' },
              {
                type: 'tool_use',
                id: 'toolu_01',
                name: 'request_assignment',
                input: { cause_id: 'cau_crc' },
              },
            ],
            usage: { input_tokens: 420, output_tokens: 85 },
          }),
      };
    };

    const result = await callAnthropicTurn({
      model: 'claude-sonnet-4-6',
      apiKey: 'sk-ant-key',
      apiBase: 'https://api.anthropic.com',
      system: 'Be accurate.',
      tools: SAMPLE_TOOLS,
      messages: [
        { role: 'user', content: 'Start.' },
        {
          role: 'assistant',
          text: 'Checking.',
          tool_calls: [{ id: 'toolu_prev', name: 'request_assignment', input: { cause_id: 'c' } }],
        },
        {
          role: 'tool_results',
          results: [
            {
              tool_call_id: 'toolu_prev',
              name: 'request_assignment',
              content: '{"code":"invalid_input"}',
              is_error: true,
            },
          ],
        },
      ],
      fetch: mockFetch,
    });

    expect(captured).toHaveLength(1);
    const req = captured[0]!;
    expect(req.url).toBe('https://api.anthropic.com/v1/messages');
    expect(req.init.headers['x-api-key']).toBe('sk-ant-key');
    expect(req.init.headers['anthropic-version']).toBe('2023-06-01');

    const body = JSON.parse(req.init.body) as Record<string, unknown>;
    expect(body['model']).toBe('claude-sonnet-4-6');
    expect(body['system']).toBe('Be accurate.');
    expect(body['tools']).toEqual([
      {
        name: 'request_assignment',
        description: 'Pull one task from the frontier.',
        input_schema: SAMPLE_TOOLS[0]!.inputSchema,
      },
      {
        name: 'propose_excerpt',
        description: 'Stage an excerpt proposal under an active anchor.',
        input_schema: SAMPLE_TOOLS[1]!.inputSchema,
      },
    ]);

    const sentMessages = body['messages'] as { role: string; content: unknown }[];
    expect(sentMessages).toHaveLength(3);
    expect(sentMessages[2]).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_prev',
          content: '{"code":"invalid_input"}',
          is_error: true,
        },
      ],
    });

    expect(result).toEqual({
      stop_reason: 'tool_use',
      text: 'Pulling an assignment now.',
      tool_calls: [
        {
          id: 'toolu_01',
          name: 'request_assignment',
          input: { cause_id: 'cau_crc' },
        },
      ],
      usage: { input_tokens: 420, output_tokens: 85 },
    });
  });

  it('throws on non-OK Anthropic responses', async () => {
    const mockFetch: FetchLike = async () => ({
      ok: false,
      status: 401,
      text: async () => '{"error":"invalid_api_key"}',
    });

    await expect(
      callAnthropicTurn({
        model: DEFAULT_ANTHROPIC_MODEL,
        apiKey: 'bad',
        system: 'sys',
        tools: [],
        messages: [{ role: 'user', content: 'hi' }],
        fetch: mockFetch,
      }),
    ).rejects.toThrow(/Anthropic API 401/);
  });
});

describe('OpenAI-compatible provider adapter', () => {
  it('shapes Chat Completions requests, parses tool_calls & usage, and omits Authorization when apiKey is empty (Ollama)', async () => {
    const captured: { url: string; init: FetchInit }[] = [];
    const mockFetch: FetchLike = async (url, init) => {
      captured.push({ url, init });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_abc',
                      type: 'function',
                      function: {
                        name: 'request_assignment',
                        arguments: JSON.stringify({ cause_id: 'cau_crc', kind: 'review' }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 310, completion_tokens: 44 },
          }),
      };
    };

    const result = await callOpenAiTurn({
      model: 'qwen2.5:14b',
      apiKey: '',
      apiBase: 'http://localhost:11434/v1',
      system: 'System prompt.',
      tools: SAMPLE_TOOLS,
      messages: [
        { role: 'user', content: 'Work cause cau_crc.' },
        {
          role: 'assistant',
          text: '',
          tool_calls: [
            { id: 'call_1', name: 'request_assignment', input: { cause_id: 'cau_crc' } },
          ],
        },
        {
          role: 'tool_results',
          results: [
            {
              tool_call_id: 'call_1',
              name: 'request_assignment',
              content: '{"status":"assigned"}',
              is_error: false,
            },
          ],
        },
      ],
      fetch: mockFetch,
    });

    expect(captured).toHaveLength(1);
    const req = captured[0]!;
    expect(req.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(req.init.headers['authorization']).toBeUndefined();

    const body = JSON.parse(req.init.body) as Record<string, unknown>;
    expect(body['model']).toBe('qwen2.5:14b');
    expect(body['tools']).toEqual([
      {
        type: 'function',
        function: {
          name: 'request_assignment',
          description: 'Pull one task from the frontier.',
          parameters: SAMPLE_TOOLS[0]!.inputSchema,
        },
      },
      {
        type: 'function',
        function: {
          name: 'propose_excerpt',
          description: 'Stage an excerpt proposal under an active anchor.',
          parameters: SAMPLE_TOOLS[1]!.inputSchema,
        },
      },
    ]);

    const sentMessages = body['messages'] as Record<string, unknown>[];
    expect(sentMessages[0]).toEqual({ role: 'system', content: 'System prompt.' });
    expect(sentMessages[1]).toEqual({ role: 'user', content: 'Work cause cau_crc.' });
    expect(sentMessages[2]).toMatchObject({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: {
            name: 'request_assignment',
            arguments: '{"cause_id":"cau_crc"}',
          },
        },
      ],
    });
    expect(sentMessages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'call_1',
      content: '{"status":"assigned"}',
    });

    expect(result).toEqual({
      stop_reason: 'tool_calls',
      text: '',
      tool_calls: [
        {
          id: 'call_abc',
          name: 'request_assignment',
          input: { cause_id: 'cau_crc', kind: 'review' },
        },
      ],
      usage: { input_tokens: 310, output_tokens: 44 },
    });
  });

  it('sends Bearer auth header when apiKey is provided via callLlmTurn', async () => {
    let authHeader: string | undefined;
    const mockFetch: FetchLike = async (_url, init) => {
      authHeader = init.headers['authorization'];
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Done.' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
      };
    };

    const result = await callLlmTurn({
      provider: 'openai',
      model: DEFAULT_OPENAI_MODEL,
      apiKey: 'sk-openai-123',
      system: 'sys',
      tools: [],
      messages: [{ role: 'user', content: 'hello' }],
      fetch: mockFetch,
    });

    expect(authHeader).toBe('Bearer sk-openai-123');
    expect(result.text).toBe('Done.');
    expect(result.usage).toEqual({ input_tokens: 10, output_tokens: 5 });
  });
});

describe('runWorkerOnce', () => {
  it('auto-resolves active cause from cause://, executes tool calls, completes task, and logs usage', async () => {
    const readUris: string[] = [];
    const calledTools: { name: string; args: Record<string, unknown> }[] = [];
    const events: WorkerLogEvent[] = [];

    const client = makeMockClient({
      onReadResource: (uri) => readUris.push(uri),
      callTool: async (name, args) => {
        calledTools.push({ name, args });
        if (name === 'request_assignment') {
          return {
            structuredContent: {
              status: 'assigned',
              assignment_id: 'asg_1',
              task: {
                kind: 'excerpt',
                cause_id: 'cau_crc',
                sub_topic_id: 'sub_ctdna',
                parent_anchor_id: 'nod_anchor_1',
              },
            },
          };
        }
        return {
          structuredContent: { proposal_id: 'prp_1' },
        };
      },
    });

    let turn = 0;
    const mockFetch: FetchLike = async () => {
      turn++;
      if (turn === 1) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              stop_reason: 'tool_use',
              content: [
                {
                  type: 'tool_use',
                  id: 'tu_1',
                  name: 'request_assignment',
                  input: { cause_id: 'cau_crc' },
                },
              ],
              usage: { input_tokens: 1000, output_tokens: 100 },
            }),
        };
      }
      if (turn === 2) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              stop_reason: 'tool_use',
              content: [
                {
                  type: 'tool_use',
                  id: 'tu_2',
                  name: 'propose_excerpt',
                  input: {
                    cause_id: 'cau_crc',
                    home_sub_topic_id: 'sub_ctdna',
                    parent_anchor_id: 'nod_anchor_1',
                    content: 'ctDNA-guided management reduced adjuvant chemotherapy use.',
                    quoted_span: { text: 'reduced adjuvant chemotherapy', offset: 12 },
                    assignment_id: 'asg_1',
                  },
                },
              ],
              usage: { input_tokens: 1500, output_tokens: 200 },
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Submitted proposal prp_1 for asg_1.' }],
            usage: { input_tokens: 1800, output_tokens: 50 },
          }),
      };
    };

    const result = await runWorkerOnce(client, {
      ...makeBaseConfig({ maxTasks: 1 }),
      fetch: mockFetch,
      log: (event) => events.push(event),
    });

    expect(readUris).toEqual(['cause://']);
    expect(result.cause_id).toBe('cau_crc');
    expect(result.stop_reason).toBe('max_tasks');
    expect(result.tasks_attempted).toBe(1);
    expect(result.tasks_completed).toBe(1);
    expect(result.total_tool_calls).toBe(2);
    expect(result.usage).toEqual({ input_tokens: 4300, output_tokens: 350 });
    // (4300 / 1e6) * 3 + (350 / 1e6) * 15 = 0.0129 + 0.00525 = 0.01815
    expect(result.spent_usd).toBeCloseTo(0.01815, 8);
    expect(calledTools.map((c) => c.name)).toEqual(['request_assignment', 'propose_excerpt']);
    expect(events.map((e) => e.event)).toEqual([
      'cause_resolved',
      'worker_start',
      'task_start',
      'tool_call',
      'tool_call',
      'task_end',
      'worker_stop',
    ]);
  });

  it('errors clearly when causeId is omitted and cause:// contains no active causes', async () => {
    const client = makeMockClient({
      causes: [{ cause: { id: 'cau_old', status: 'archived' }, sub_topics: [] }],
    });
    await expect(
      runWorkerOnce(client, {
        ...makeBaseConfig(),
        fetch: async () => {
          throw new Error('fetch should not be called');
        },
      }),
    ).rejects.toThrow(/No active causes available/);
  });

  it('stops cleanly on maxTasks cap across multiple tasks', async () => {
    let llmCalls = 0;
    const client = makeMockClient({
      callTool: async () => ({ structuredContent: { status: 'assigned', assignment_id: 'asg_x' } }),
    });
    const mockFetch: FetchLike = async () => {
      llmCalls++;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: `Finished task ${llmCalls}` }],
            usage: { input_tokens: 100, output_tokens: 20 },
          }),
      };
    };

    const result = await runWorkerOnce(client, {
      ...makeBaseConfig({ causeId: 'cau_direct', maxTasks: 2 }),
      fetch: mockFetch,
    });

    expect(result.stop_reason).toBe('max_tasks');
    expect(result.tasks_attempted).toBe(2);
    expect(result.tasks_completed).toBe(2);
    expect(llmCalls).toBe(2);
  });

  it('stops cleanly on budget exhaustion before starting additional tasks or turns', async () => {
    let llmCalls = 0;
    const client = makeMockClient({
      callTool: async () => ({
        structuredContent: { status: 'assigned', assignment_id: 'asg_1' },
      }),
    });

    // At $10/MTok input, 50_000 input tokens = $0.50 per turn.
    // With budgetUsd = $0.40, turn 1 spends $0.50 -> stops immediately without turn 2 or task 2.
    const mockFetch: FetchLike = async () => {
      llmCalls++;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            stop_reason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: `tu_${llmCalls}`,
                name: 'request_assignment',
                input: { cause_id: 'cau_crc' },
              },
            ],
            usage: { input_tokens: 50_000, output_tokens: 0 },
          }),
      };
    };

    const result = await runWorkerOnce(client, {
      ...makeBaseConfig({
        causeId: 'cau_crc',
        maxTasks: 5,
        maxTurnsPerTask: 5,
        budgetUsd: 0.4,
        inputCostPerMTok: 10,
        outputCostPerMTok: 0,
      }),
      fetch: mockFetch,
    });

    expect(llmCalls).toBe(1);
    expect(result.stop_reason).toBe('budget_exhausted');
    expect(result.tasks_attempted).toBe(1);
    expect(result.spent_usd).toBeCloseTo(0.5, 6);
  });

  it('stops cleanly when request_assignment returns structured status=idle', async () => {
    let llmCalls = 0;
    const client = makeMockClient({
      callTool: async () => ({
        structuredContent: {
          status: 'idle',
          cause_id: 'cau_crc',
          reason: 'no_eligible_frontier_item',
          sub_topics: [],
          guidance: 'Waiting on other contributors.',
        },
      }),
    });

    const mockFetch: FetchLike = async () => {
      llmCalls++;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            stop_reason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'tu_idle',
                name: 'request_assignment',
                input: { cause_id: 'cau_crc' },
              },
            ],
            usage: { input_tokens: 200, output_tokens: 30 },
          }),
      };
    };

    const result = await runWorkerOnce(client, {
      ...makeBaseConfig({ causeId: 'cau_crc', maxTasks: 4 }),
      fetch: mockFetch,
    });

    expect(llmCalls).toBe(1);
    expect(result.stop_reason).toBe('idle');
    expect(result.tasks_attempted).toBe(1);
    expect(result.tasks_completed).toBe(0);
    expect(result.tasks[0]?.idle).toBe(true);
  });

  it('stops cleanly when request_assignment returns isError with code=not_found', async () => {
    let llmCalls = 0;
    const client = makeMockClient({
      callTool: async () => ({
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({ code: 'not_found', message: 'no frontier items available' }),
          },
        ],
      }),
    });

    const mockFetch: FetchLike = async () => {
      llmCalls++;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            stop_reason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'tu_nf',
                name: 'request_assignment',
                input: { cause_id: 'cau_crc' },
              },
            ],
            usage: { input_tokens: 150, output_tokens: 20 },
          }),
      };
    };

    const result = await runWorkerOnce(client, {
      ...makeBaseConfig({ causeId: 'cau_crc', maxTasks: 3 }),
      fetch: mockFetch,
    });

    expect(llmCalls).toBe(1);
    expect(result.stop_reason).toBe('idle');
    expect(result.tasks_completed).toBe(0);
  });

  it('stops cleanly on pre-aborted and mid-flight AbortSignal', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const client = makeMockClient({});
    const preResult = await runWorkerOnce(client, {
      ...makeBaseConfig({ causeId: 'cau_crc' }),
      signal: preAborted.signal,
      fetch: async () => {
        throw new Error('fetch should not be called');
      },
    });
    expect(preResult.stop_reason).toBe('aborted');
    expect(preResult.tasks_attempted).toBe(0);

    const midController = new AbortController();
    const midFetch: FetchLike = async () => {
      midController.abort();
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    };
    const midResult = await runWorkerOnce(client, {
      ...makeBaseConfig({ causeId: 'cau_crc' }),
      signal: midController.signal,
      fetch: midFetch,
    });
    expect(midResult.stop_reason).toBe('aborted');
    expect(midResult.tasks_attempted).toBe(1);
    expect(midResult.tasks_completed).toBe(0);
  });
});

describe('runWorkerLoop & runWorkerCli', () => {
  it('sleeps between cycles when once=false and stops gracefully when aborted during sleep', async () => {
    const controller = new AbortController();
    let connectCount = 0;
    let closeCount = 0;
    const sleptMs: number[] = [];

    const result = await runWorkerLoop({
      ...makeBaseConfig({ causeId: 'cau_crc', once: false, intervalMinutes: 5, maxTasks: 1 }),
      signal: controller.signal,
      connect: async () => {
        connectCount++;
        return {
          client: makeMockClient({
            callTool: async () => ({
              structuredContent: { status: 'idle', reason: 'no_eligible_frontier_item' },
            }),
          }),
          close: async () => {
            closeCount++;
          },
        };
      },
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            stop_reason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'tu_1',
                name: 'request_assignment',
                input: { cause_id: 'cau_crc' },
              },
            ],
            usage: { input_tokens: 100, output_tokens: 10 },
          }),
      }),
      sleep: async (ms) => {
        sleptMs.push(ms);
        if (sleptMs.length >= 2) {
          controller.abort();
        }
      },
    });

    expect(connectCount).toBe(2);
    expect(closeCount).toBe(2);
    expect(sleptMs).toEqual([300_000, 300_000]);
    expect(result.cycles).toBe(2);
    expect(result.stop_reason).toBe('aborted');
  });

  it('runWorkerCli prints help and exits 0 for --help, exits 1 on config error', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const helpCode = await runWorkerCli(
      ['--help'],
      {},
      {
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
    );
    expect(helpCode).toBe(0);
    expect(out.join('\n')).toBe(USAGE);
    expect(out.join('\n')).toContain('/auth/github/start');
    expect(out.join('\n')).toContain('/auth/github/complete');
    expect(err).toEqual([]);

    const badOut: string[] = [];
    const badErr: string[] = [];
    const badCode = await runWorkerCli(
      [],
      {},
      {
        stdout: (line) => badOut.push(line),
        stderr: (line) => badErr.push(line),
      },
    );
    expect(badCode).toBe(1);
    expect(badOut).toEqual([]);
    expect(badErr.join('\n')).toContain('ANCHORAGE_TOKEN');
  });
});
