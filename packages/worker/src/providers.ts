// Minimal, zero-extra-dependency LLM HTTP adapters for the Anchorage
// worker. Both providers use `globalThis.fetch` (injectable for tests)
// and translate MCP tool definitions (`name`, `description`,
// `inputSchema`) into each provider's native tool-calling wire format.

export type ProviderName = 'anthropic' | 'openai';

export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-4-6';
export const DEFAULT_ANTHROPIC_BASE = 'https://api.anthropic.com/v1/messages';
export const DEFAULT_OPENAI_MODEL = 'gpt-4.1-mini';
export const DEFAULT_OPENAI_BASE = 'https://api.openai.com/v1';
export const DEFAULT_MAX_TOKENS = 4096;

const ANTHROPIC_VERSION = '2023-06-01';

// Default token pricing (USD per 1M tokens) for the default models.
// Callers can override via WorkerConfig / CLI flags (for example 0/0
// for local Ollama models or custom pricing for other cloud models).
export const DEFAULT_MODEL_PRICING: Record<
  ProviderName,
  { inputPerMTok: number; outputPerMTok: number }
> = {
  anthropic: { inputPerMTok: 3, outputPerMTok: 15 },
  openai: { inputPerMTok: 0.4, outputPerMTok: 1.6 },
};

export interface FetchInit {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}

export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponseLike>;

export interface McpToolDefinition {
  name: string;
  description?: string | undefined;
  inputSchema?: Record<string, unknown> | undefined;
}

export interface LlmUsage {
  input_tokens: number;
  output_tokens: number;
}

export interface LlmToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface LlmToolResult {
  tool_call_id: string;
  name: string;
  content: string;
  is_error: boolean;
}

export type LlmMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; text: string; tool_calls: LlmToolCall[] }
  | { role: 'tool_results'; results: LlmToolResult[] };

export interface LlmTurnInput {
  provider: ProviderName;
  model: string;
  apiKey?: string | undefined;
  apiBase?: string | undefined;
  system: string;
  messages: LlmMessage[];
  tools: McpToolDefinition[];
  maxTokens?: number | undefined;
  fetch?: FetchLike | undefined;
  signal?: AbortSignal | undefined;
}

export interface LlmTurnOutput {
  stop_reason: string;
  text: string;
  tool_calls: LlmToolCall[];
  usage: LlmUsage;
}

function resolveFetch(fetchOverride: FetchLike | undefined): FetchLike {
  const impl = fetchOverride ?? (globalThis.fetch as unknown as FetchLike | undefined);
  if (!impl) {
    throw new Error('No fetch implementation available (pass fetch option or run on Node >= 24)');
  }
  return impl;
}

function buildFetchInit(
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal | undefined,
): FetchInit {
  const init: FetchInit = {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  };
  if (signal !== undefined) {
    init.signal = signal;
  }
  return init;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

// ── Anthropic Messages API ─────────────────────────────────────────

type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
}

interface AnthropicToolDef {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

function resolveAnthropicUrl(apiBase: string): string {
  const trimmed = apiBase.replace(/\/+$/, '');
  if (trimmed.endsWith('/v1/messages') || trimmed.endsWith('/messages')) {
    return trimmed;
  }
  if (trimmed.endsWith('/v1')) {
    return `${trimmed}/messages`;
  }
  return `${trimmed}/v1/messages`;
}

function toAnthropicTools(tools: McpToolDefinition[]): AnthropicToolDef[] {
  return tools.map((tool) => {
    const def: AnthropicToolDef = {
      name: tool.name,
      input_schema: tool.inputSchema ?? { type: 'object', properties: {} },
    };
    if (tool.description !== undefined) {
      def.description = tool.description;
    }
    return def;
  });
}

function toAnthropicMessages(messages: LlmMessage[]): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.content });
      continue;
    }
    if (msg.role === 'assistant') {
      const blocks: AnthropicContentBlock[] = [];
      if (msg.text.length > 0) {
        blocks.push({ type: 'text', text: msg.text });
      }
      for (const tc of msg.tool_calls) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input });
      }
      out.push({
        role: 'assistant',
        content: blocks.length > 0 ? blocks : [{ type: 'text', text: '' }],
      });
      continue;
    }
    const blocks: AnthropicContentBlock[] = msg.results.map((r) => {
      const block: AnthropicContentBlock = {
        type: 'tool_result',
        tool_use_id: r.tool_call_id,
        content: r.content,
      };
      if (r.is_error) {
        block.is_error = true;
      }
      return block;
    });
    out.push({ role: 'user', content: blocks });
  }
  return out;
}

export async function callAnthropicTurn(
  input: Omit<LlmTurnInput, 'provider'>,
): Promise<LlmTurnOutput> {
  const fetchImpl = resolveFetch(input.fetch);
  const url = resolveAnthropicUrl(input.apiBase ?? DEFAULT_ANTHROPIC_BASE);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
  };
  if (input.apiKey !== undefined && input.apiKey.length > 0) {
    headers['x-api-key'] = input.apiKey;
  }

  const payload: Record<string, unknown> = {
    model: input.model,
    max_tokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
    messages: toAnthropicMessages(input.messages),
  };
  if (input.system.length > 0) {
    payload['system'] = input.system;
  }
  if (input.tools.length > 0) {
    payload['tools'] = toAnthropicTools(input.tools);
  }

  const res = await fetchImpl(url, buildFetchInit(headers, payload, input.signal));
  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`Anthropic API ${res.status}: ${bodyText.slice(0, 500)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new Error(`Anthropic API returned non-JSON body: ${bodyText.slice(0, 500)}`);
  }

  if (!isRecord(parsed) || !Array.isArray(parsed['content'])) {
    throw new Error(`Anthropic API response missing content array: ${bodyText.slice(0, 500)}`);
  }

  const textParts: string[] = [];
  const toolCalls: LlmToolCall[] = [];
  for (const rawBlock of parsed['content']) {
    if (!isRecord(rawBlock)) continue;
    if (rawBlock['type'] === 'text' && typeof rawBlock['text'] === 'string') {
      textParts.push(rawBlock['text']);
    } else if (
      rawBlock['type'] === 'tool_use' &&
      typeof rawBlock['id'] === 'string' &&
      typeof rawBlock['name'] === 'string'
    ) {
      toolCalls.push({
        id: rawBlock['id'],
        name: rawBlock['name'],
        input: isRecord(rawBlock['input']) ? rawBlock['input'] : {},
      });
    }
  }

  const rawUsage = isRecord(parsed['usage']) ? parsed['usage'] : {};
  const stopReason = typeof parsed['stop_reason'] === 'string' ? parsed['stop_reason'] : 'end_turn';

  return {
    stop_reason: stopReason,
    text: textParts.join('\n'),
    tool_calls: toolCalls,
    usage: {
      input_tokens: nonNegativeInt(rawUsage['input_tokens']),
      output_tokens: nonNegativeInt(rawUsage['output_tokens']),
    },
  };
}

// ── OpenAI Chat Completions / OpenAI-compatible API ────────────────

interface OpenAiToolDef {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
}

interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: {
    id: string;
    type: 'function';
    function: {
      name: string;
      arguments: string;
    };
  }[];
  tool_call_id?: string;
}

function resolveOpenAiUrl(apiBase: string): string {
  const trimmed = apiBase.replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

function toOpenAiTools(tools: McpToolDefinition[]): OpenAiToolDef[] {
  return tools.map((tool) => {
    const fn: OpenAiToolDef['function'] = {
      name: tool.name,
      parameters: tool.inputSchema ?? { type: 'object', properties: {} },
    };
    if (tool.description !== undefined) {
      fn.description = tool.description;
    }
    return { type: 'function', function: fn };
  });
}

function toOpenAiMessages(system: string, messages: LlmMessage[]): OpenAiMessage[] {
  const out: OpenAiMessage[] = [];
  if (system.length > 0) {
    out.push({ role: 'system', content: system });
  }
  for (const msg of messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.content });
      continue;
    }
    if (msg.role === 'assistant') {
      if (msg.tool_calls.length > 0) {
        out.push({
          role: 'assistant',
          content: msg.text.length > 0 ? msg.text : null,
          tool_calls: msg.tool_calls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.input),
            },
          })),
        });
      } else {
        out.push({ role: 'assistant', content: msg.text });
      }
      continue;
    }
    for (const r of msg.results) {
      out.push({
        role: 'tool',
        tool_call_id: r.tool_call_id,
        content: r.content,
      });
    }
  }
  return out;
}

function parseOpenAiToolArguments(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) {
    return raw;
  }
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : { _value: parsed };
  } catch {
    return { _invalid_json_arguments: raw };
  }
}

export async function callOpenAiTurn(
  input: Omit<LlmTurnInput, 'provider'>,
): Promise<LlmTurnOutput> {
  const fetchImpl = resolveFetch(input.fetch);
  const url = resolveOpenAiUrl(input.apiBase ?? DEFAULT_OPENAI_BASE);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (input.apiKey !== undefined && input.apiKey.length > 0) {
    headers['authorization'] = `Bearer ${input.apiKey}`;
  }

  const payload: Record<string, unknown> = {
    model: input.model,
    max_tokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
    messages: toOpenAiMessages(input.system, input.messages),
  };
  if (input.tools.length > 0) {
    payload['tools'] = toOpenAiTools(input.tools);
  }

  const res = await fetchImpl(url, buildFetchInit(headers, payload, input.signal));
  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`OpenAI-compatible API ${res.status}: ${bodyText.slice(0, 500)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new Error(`OpenAI-compatible API returned non-JSON body: ${bodyText.slice(0, 500)}`);
  }

  if (!isRecord(parsed) || !Array.isArray(parsed['choices']) || parsed['choices'].length === 0) {
    throw new Error(
      `OpenAI-compatible API response missing choices array: ${bodyText.slice(0, 500)}`,
    );
  }

  const firstChoice = parsed['choices'][0];
  if (!isRecord(firstChoice) || !isRecord(firstChoice['message'])) {
    throw new Error(
      `OpenAI-compatible API response missing choice message: ${bodyText.slice(0, 500)}`,
    );
  }

  const message = firstChoice['message'];
  const text = typeof message['content'] === 'string' ? message['content'] : '';
  const toolCalls: LlmToolCall[] = [];

  if (Array.isArray(message['tool_calls'])) {
    for (let i = 0; i < message['tool_calls'].length; i++) {
      const rawTc = message['tool_calls'][i];
      if (!isRecord(rawTc)) continue;
      const fn = rawTc['function'];
      if (!isRecord(fn) || typeof fn['name'] !== 'string') continue;
      const id =
        typeof rawTc['id'] === 'string' && rawTc['id'].length > 0 ? rawTc['id'] : `call_${i + 1}`;
      toolCalls.push({
        id,
        name: fn['name'],
        input: parseOpenAiToolArguments(fn['arguments']),
      });
    }
  }

  const rawUsage = isRecord(parsed['usage']) ? parsed['usage'] : {};
  const stopReason =
    typeof firstChoice['finish_reason'] === 'string' ? firstChoice['finish_reason'] : 'stop';

  return {
    stop_reason: stopReason,
    text,
    tool_calls: toolCalls,
    usage: {
      input_tokens: nonNegativeInt(rawUsage['prompt_tokens'] ?? rawUsage['input_tokens']),
      output_tokens: nonNegativeInt(rawUsage['completion_tokens'] ?? rawUsage['output_tokens']),
    },
  };
}

// ── Unified dispatcher ─────────────────────────────────────────────

export async function callLlmTurn(input: LlmTurnInput): Promise<LlmTurnOutput> {
  const { provider, ...rest } = input;
  switch (provider) {
    case 'anthropic':
      return await callAnthropicTurn(rest);
    case 'openai':
      return await callOpenAiTurn(rest);
  }
}
