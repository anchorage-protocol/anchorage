import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  callLlmTurn,
  DEFAULT_ANTHROPIC_BASE,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_MODEL_PRICING,
  DEFAULT_OPENAI_BASE,
  DEFAULT_OPENAI_MODEL,
  type FetchLike,
  type LlmMessage,
  type LlmToolResult,
  type LlmUsage,
  type McpToolDefinition,
  type ProviderName,
} from './providers.js';

export const DEFAULT_MCP_URL = 'https://mcp.anchorage.science/mcp';
export const DEFAULT_MAX_TASKS = 5;
export const DEFAULT_MAX_TURNS_PER_TASK = 12;
export const DEFAULT_BUDGET_USD = 1.0;
export const DEFAULT_INTERVAL_MINUTES = 15;

export const WORK_KINDS = [
  'anchor',
  'excerpt',
  'synthesis',
  'open_question',
  'supersedes',
  'membership',
  'review',
] as const;

export type WorkKind = (typeof WORK_KINDS)[number];

export const DEFAULT_WORKER_SYSTEM_PROMPT = [
  'You are an autonomous contributor connected to an Anchorage MCP server, an open cooperative-research graph organized into causes, sub-topics, and atomic claims with auditable lineage.',
  'You are acting on behalf of a human contributor who has lent idle capacity to advance this cause with careful, accurate research.',
  'Your goal in this session is to pull an assigned task from the frontier and fulfill it with high epistemic integrity.',
  'Quality means atomic claims grounded in verifiable sources with verbatim quoted spans, review votes guided by the evidence and backed by clear rationale, and calm restraint when the frontier is idle.',
  'Use the available MCP tools to inspect context as needed, request an assignment for the target cause, and complete the work cleanly. If request_assignment reports that no work is currently eligible, stop and summarize what you observed.',
].join(' ');

export interface WorkerConfig {
  mcpUrl: string;
  token: string;
  causeId?: string | undefined;
  workKind?: WorkKind | undefined;
  provider: ProviderName;
  model: string;
  apiKey?: string | undefined;
  apiBase?: string | undefined;
  maxTasks: number;
  maxTurnsPerTask: number;
  budgetUsd: number;
  inputCostPerMTok: number;
  outputCostPerMTok: number;
  intervalMinutes: number;
  once: boolean;
  systemPrompt?: string | undefined;
}

export type ParseWorkerConfigResult = { help: true } | { help: false; config: WorkerConfig };

export class WorkerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerConfigError';
  }
}

// ── CLI / env config parser ────────────────────────────────────────

const VALUE_FLAGS = new Set([
  'url',
  'token',
  'cause',
  'kind',
  'provider',
  'model',
  'api-base',
  'api-key',
  'max-tasks',
  'max-turns',
  'budget-usd',
  'input-cost',
  'output-cost',
  'interval',
  'system-prompt',
]);

function validateHttpUrl(raw: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new WorkerConfigError(`${label} must be a valid http(s) URL, got "${raw}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WorkerConfigError(`${label} must use http or https protocol, got "${raw}"`);
  }
  return raw;
}

function parsePositiveInt(raw: string, label: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new WorkerConfigError(`${label} must be a positive integer, got "${raw}"`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new WorkerConfigError(`${label} must be a positive integer, got "${raw}"`);
  }
  return value;
}

function parseFiniteNumber(raw: string, label: string, min: number, inclusive: boolean): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new WorkerConfigError(`${label} must be a valid number, got ""`);
  }
  const value = Number(trimmed);
  const ok = Number.isFinite(value) && (inclusive ? value >= min : value > min);
  if (!ok) {
    const comparator = inclusive ? `>= ${min}` : `> ${min}`;
    throw new WorkerConfigError(`${label} must be a finite number ${comparator}, got "${raw}"`);
  }
  return value;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isWorkKind(value: string): value is WorkKind {
  return (WORK_KINDS as readonly string[]).includes(value);
}

export function parseWorkerConfig(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): ParseWorkerConfigResult {
  const flags = new Map<string, string>();
  let onceFlag: boolean | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;

    if (arg === '--help' || arg === '-h') {
      return { help: true };
    }

    if (!arg.startsWith('--')) {
      throw new WorkerConfigError(`Unexpected argument: ${arg}`);
    }

    const eq = arg.indexOf('=');
    const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    const inlineValue = eq > 0 ? arg.slice(eq + 1) : undefined;

    if (name === 'once') {
      if (inlineValue === undefined || inlineValue === 'true' || inlineValue === '1') {
        onceFlag = true;
      } else if (inlineValue === 'false' || inlineValue === '0') {
        onceFlag = false;
      } else {
        throw new WorkerConfigError(`--once expects true or false, got "${inlineValue}"`);
      }
      continue;
    }

    if (!VALUE_FLAGS.has(name)) {
      throw new WorkerConfigError(`Unknown flag: --${name}`);
    }

    if (inlineValue !== undefined) {
      flags.set(name, inlineValue);
      continue;
    }

    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new WorkerConfigError(`Missing value for flag --${name}`);
    }
    flags.set(name, next);
    i++;
  }

  const mcpUrl = validateHttpUrl(
    nonEmpty(flags.get('url')) ?? nonEmpty(env['ANCHORAGE_MCP_URL']) ?? DEFAULT_MCP_URL,
    '--url / ANCHORAGE_MCP_URL',
  );

  const token = nonEmpty(flags.get('token')) ?? nonEmpty(env['ANCHORAGE_TOKEN']);
  if (token === undefined) {
    throw new WorkerConfigError(
      'Missing Anchorage bearer token: pass --token or set ANCHORAGE_TOKEN (see --help for sign-in instructions)',
    );
  }

  const causeId = nonEmpty(flags.get('cause')) ?? nonEmpty(env['ANCHORAGE_CAUSE_ID']);

  const rawKind = nonEmpty(flags.get('kind')) ?? nonEmpty(env['ANCHORAGE_WORK_KIND']);
  let workKind: WorkKind | undefined;
  if (rawKind !== undefined) {
    if (!isWorkKind(rawKind)) {
      throw new WorkerConfigError(
        `Invalid --kind "${rawKind}": expected one of ${WORK_KINDS.join(', ')}`,
      );
    }
    workKind = rawKind;
  }

  const rawProvider = (
    nonEmpty(flags.get('provider')) ??
    nonEmpty(env['ANCHORAGE_WORKER_PROVIDER']) ??
    'anthropic'
  ).toLowerCase();
  if (rawProvider !== 'anthropic' && rawProvider !== 'openai') {
    throw new WorkerConfigError(
      `Invalid --provider "${rawProvider}": expected "anthropic" or "openai"`,
    );
  }
  const provider: ProviderName = rawProvider;

  const defaultModel = provider === 'anthropic' ? DEFAULT_ANTHROPIC_MODEL : DEFAULT_OPENAI_MODEL;
  const defaultBase = provider === 'anthropic' ? DEFAULT_ANTHROPIC_BASE : DEFAULT_OPENAI_BASE;

  const model =
    nonEmpty(flags.get('model')) ?? nonEmpty(env['ANCHORAGE_WORKER_MODEL']) ?? defaultModel;

  const rawApiBase = nonEmpty(flags.get('api-base')) ?? nonEmpty(env['ANCHORAGE_WORKER_API_BASE']);
  const apiBase =
    rawApiBase !== undefined
      ? validateHttpUrl(rawApiBase, '--api-base / ANCHORAGE_WORKER_API_BASE')
      : defaultBase;

  const envApiKey = provider === 'anthropic' ? env['ANTHROPIC_API_KEY'] : env['OPENAI_API_KEY'];
  const apiKey = nonEmpty(flags.get('api-key')) ?? nonEmpty(envApiKey);

  // Cloud default endpoints require an API key; custom OpenAI-compatible
  // endpoints (e.g. Ollama at http://localhost:11434/v1) may run keyless.
  if (apiKey === undefined) {
    if (provider === 'anthropic' && apiBase === DEFAULT_ANTHROPIC_BASE) {
      throw new WorkerConfigError(
        'Missing Anthropic API key: set ANTHROPIC_API_KEY or pass --api-key',
      );
    }
    if (provider === 'openai' && apiBase === DEFAULT_OPENAI_BASE) {
      throw new WorkerConfigError(
        'Missing OpenAI API key: set OPENAI_API_KEY or pass --api-key (or pass --api-base for a keyless local endpoint like Ollama)',
      );
    }
  }

  const rawMaxTasks =
    nonEmpty(flags.get('max-tasks')) ?? nonEmpty(env['ANCHORAGE_WORKER_MAX_TASKS']);
  const maxTasks =
    rawMaxTasks !== undefined ? parsePositiveInt(rawMaxTasks, '--max-tasks') : DEFAULT_MAX_TASKS;

  const rawMaxTurns =
    nonEmpty(flags.get('max-turns')) ?? nonEmpty(env['ANCHORAGE_WORKER_MAX_TURNS']);
  const maxTurnsPerTask =
    rawMaxTurns !== undefined
      ? parsePositiveInt(rawMaxTurns, '--max-turns')
      : DEFAULT_MAX_TURNS_PER_TASK;

  const rawBudget =
    nonEmpty(flags.get('budget-usd')) ?? nonEmpty(env['ANCHORAGE_WORKER_BUDGET_USD']);
  const budgetUsd =
    rawBudget !== undefined
      ? parseFiniteNumber(rawBudget, '--budget-usd', 0, false)
      : DEFAULT_BUDGET_USD;

  const defaultPricing = DEFAULT_MODEL_PRICING[provider];
  const rawInputCost =
    nonEmpty(flags.get('input-cost')) ?? nonEmpty(env['ANCHORAGE_WORKER_INPUT_COST']);
  const inputCostPerMTok =
    rawInputCost !== undefined
      ? parseFiniteNumber(rawInputCost, '--input-cost', 0, true)
      : defaultPricing.inputPerMTok;

  const rawOutputCost =
    nonEmpty(flags.get('output-cost')) ?? nonEmpty(env['ANCHORAGE_WORKER_OUTPUT_COST']);
  const outputCostPerMTok =
    rawOutputCost !== undefined
      ? parseFiniteNumber(rawOutputCost, '--output-cost', 0, true)
      : defaultPricing.outputPerMTok;

  const rawInterval = nonEmpty(flags.get('interval')) ?? nonEmpty(env['ANCHORAGE_WORKER_INTERVAL']);
  const intervalMinutes =
    rawInterval !== undefined
      ? parseFiniteNumber(rawInterval, '--interval', 0, false)
      : DEFAULT_INTERVAL_MINUTES;

  const once = onceFlag ?? false;
  const systemPrompt = nonEmpty(flags.get('system-prompt'));

  return {
    help: false,
    config: {
      mcpUrl,
      token,
      causeId,
      workKind,
      provider,
      model,
      apiKey,
      apiBase,
      maxTasks,
      maxTurnsPerTask,
      budgetUsd,
      inputCostPerMTok,
      outputCostPerMTok,
      intervalMinutes,
      once,
      systemPrompt,
    },
  };
}

// ── Narrow MCP client interface (satisfied by SDK Client) ──────────

export type McpCallToolResult =
  | {
      isError?: boolean | undefined;
      structuredContent?: unknown;
      content?: unknown;
      [x: string]: unknown;
    }
  | {
      toolResult: unknown;
      [x: string]: unknown;
    };

export interface McpClientLike {
  listTools(): Promise<{
    tools: {
      name: string;
      description?: string | undefined;
      inputSchema?: Record<string, unknown> | undefined;
    }[];
  }>;
  callTool(params: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<McpCallToolResult>;
  readResource(params: { uri: string }): Promise<{
    contents: (
      | { uri: string; text: string; mimeType?: string | undefined }
      | { uri: string; blob: string; mimeType?: string | undefined }
    )[];
  }>;
}

// ── Structured logging & result types ──────────────────────────────

export type WorkerStopReason = 'max_tasks' | 'budget_exhausted' | 'idle' | 'aborted';

export type WorkerLogEvent =
  | {
      event: 'worker_start';
      timestamp: string;
      mcp_url: string;
      provider: ProviderName;
      model: string;
      cause_id: string;
      max_tasks: number;
      budget_usd: number;
    }
  | {
      event: 'cause_resolved';
      timestamp: string;
      cause_id: string;
      source: 'config' | 'resource';
    }
  | {
      event: 'task_start';
      timestamp: string;
      task_index: number;
      cause_id: string;
    }
  | {
      event: 'tool_call';
      timestamp: string;
      task_index: number;
      turn_index: number;
      tool: string;
      is_error: boolean;
    }
  | {
      event: 'task_end';
      timestamp: string;
      task_index: number;
      turns: number;
      tool_calls: number;
      stop_reason: string;
      idle: boolean;
      input_tokens: number;
      output_tokens: number;
      spent_usd: number;
    }
  | {
      event: 'worker_stop';
      timestamp: string;
      stop_reason: WorkerStopReason;
      tasks_attempted: number;
      tasks_completed: number;
      total_tool_calls: number;
      input_tokens: number;
      output_tokens: number;
      spent_usd: number;
    }
  | {
      event: 'worker_sleep';
      timestamp: string;
      interval_minutes: number;
      remaining_budget_usd: number;
    };

export interface WorkerTaskSummary {
  task_index: number;
  turns: number;
  tool_calls: number;
  stop_reason: string;
  idle: boolean;
  usage: LlmUsage;
  cost_usd: number;
}

export interface WorkerRunResult {
  cause_id: string;
  stop_reason: WorkerStopReason;
  tasks_attempted: number;
  tasks_completed: number;
  total_tool_calls: number;
  usage: LlmUsage;
  spent_usd: number;
  tasks: WorkerTaskSummary[];
}

export interface RunWorkerOnceOptions extends WorkerConfig {
  fetch?: FetchLike | undefined;
  signal?: AbortSignal | undefined;
  log?: ((event: WorkerLogEvent) => void) | undefined;
}

export interface RunWorkerLoopOptions extends RunWorkerOnceOptions {
  connect?:
    | ((config: WorkerConfig) => Promise<{ client: McpClientLike; close: () => Promise<void> }>)
    | undefined;
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
}

export interface WorkerLoopResult {
  cycles: number;
  stop_reason: WorkerStopReason;
  total_tasks_attempted: number;
  total_tasks_completed: number;
  total_tool_calls: number;
  usage: LlmUsage;
  spent_usd: number;
  last_run: WorkerRunResult | undefined;
}

// ── Helpers ────────────────────────────────────────────────────────

export function estimateCostUsd(
  usage: LlmUsage,
  inputCostPerMTok: number,
  outputCostPerMTok: number,
): number {
  return (
    (usage.input_tokens / 1_000_000) * inputCostPerMTok +
    (usage.output_tokens / 1_000_000) * outputCostPerMTok
  );
}

function nowIso(): string {
  return new Date().toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message.toLowerCase().includes('aborted'))
  );
}

function mcpResultToText(result: McpCallToolResult): string {
  if ('structuredContent' in result && result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent);
  }
  if ('content' in result && Array.isArray(result.content)) {
    const texts: string[] = [];
    for (const block of result.content) {
      if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
        texts.push(block['text']);
      }
    }
    if (texts.length > 0) {
      return texts.join('\n');
    }
  }
  if ('toolResult' in result && result.toolResult !== undefined) {
    return typeof result.toolResult === 'string'
      ? result.toolResult
      : JSON.stringify(result.toolResult);
  }
  return '(no content)';
}

function isMcpToolError(result: McpCallToolResult): boolean {
  return 'isError' in result && result.isError === true;
}

function isIdleAssignmentResult(
  toolName: string,
  result: McpCallToolResult,
  resultText: string,
): boolean {
  if (toolName !== 'request_assignment') return false;
  if ('structuredContent' in result && isRecord(result.structuredContent)) {
    if (result.structuredContent['status'] === 'idle') {
      return true;
    }
  }
  try {
    const parsed: unknown = JSON.parse(resultText);
    if (isRecord(parsed)) {
      if (parsed['status'] === 'idle') return true;
      if (parsed['code'] === 'not_found') return true;
    }
  } catch {
    // Non-JSON payload; not an idle marker.
  }
  return false;
}

async function resolveCauseId(
  client: McpClientLike,
  configuredCauseId: string | undefined,
): Promise<{ causeId: string; source: 'config' | 'resource' }> {
  if (configuredCauseId !== undefined && configuredCauseId.length > 0) {
    return { causeId: configuredCauseId, source: 'config' };
  }

  const resource = await client.readResource({ uri: 'cause://' });
  const textEntry = resource.contents.find(
    (item): item is { uri: string; text: string; mimeType?: string | undefined } =>
      'text' in item && typeof item.text === 'string',
  );
  if (!textEntry) {
    throw new Error('Failed to resolve cause from cause:// resource: empty response');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(textEntry.text);
  } catch {
    throw new Error('Failed to resolve cause from cause:// resource: invalid JSON payload');
  }

  if (!isRecord(parsed) || !Array.isArray(parsed['causes'])) {
    throw new Error('Failed to resolve cause from cause:// resource: missing causes array');
  }

  for (const entry of parsed['causes']) {
    if (!isRecord(entry)) continue;
    const causeObj = isRecord(entry['cause']) ? entry['cause'] : entry;
    const id = causeObj['id'];
    const status = causeObj['status'];
    if (typeof id === 'string' && id.length > 0 && (status === undefined || status === 'active')) {
      return { causeId: id, source: 'resource' };
    }
  }

  throw new Error('No active causes available on this Anchorage instance (read cause://)');
}

function buildTaskPrompt(causeId: string, workKind: WorkKind | undefined): string {
  const parts = [`Target cause: ${causeId}.`];
  if (workKind !== undefined) {
    parts.push(`Requested work kind filter: ${workKind}.`);
  }
  parts.push(
    'Request an assignment for this cause, fulfill the assigned task using the appropriate tool, and then conclude with a brief summary of what you completed or observed.',
  );
  return parts.join(' ');
}

// ── Single-cycle runner ────────────────────────────────────────────

export async function runWorkerOnce(
  client: McpClientLike,
  opts: RunWorkerOnceOptions,
): Promise<WorkerRunResult> {
  const emit = opts.log ?? (() => {});
  const totalUsage: LlmUsage = { input_tokens: 0, output_tokens: 0 };
  const tasks: WorkerTaskSummary[] = [];
  let totalToolCalls = 0;
  let tasksCompleted = 0;
  let spentUsd = 0;

  if (opts.signal?.aborted) {
    const causeId = opts.causeId ?? '';
    emit({
      event: 'worker_stop',
      timestamp: nowIso(),
      stop_reason: 'aborted',
      tasks_attempted: 0,
      tasks_completed: 0,
      total_tool_calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      spent_usd: 0,
    });
    return {
      cause_id: causeId,
      stop_reason: 'aborted',
      tasks_attempted: 0,
      tasks_completed: 0,
      total_tool_calls: 0,
      usage: totalUsage,
      spent_usd: 0,
      tasks,
    };
  }

  const listed = await client.listTools();
  const tools: McpToolDefinition[] = listed.tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }));

  const { causeId, source } = await resolveCauseId(client, opts.causeId);
  emit({
    event: 'cause_resolved',
    timestamp: nowIso(),
    cause_id: causeId,
    source,
  });

  emit({
    event: 'worker_start',
    timestamp: nowIso(),
    mcp_url: opts.mcpUrl,
    provider: opts.provider,
    model: opts.model,
    cause_id: causeId,
    max_tasks: opts.maxTasks,
    budget_usd: opts.budgetUsd,
  });

  const systemPrompt = opts.systemPrompt ?? DEFAULT_WORKER_SYSTEM_PROMPT;
  let workerStopReason: WorkerStopReason = 'max_tasks';

  for (let taskIndex = 0; taskIndex < opts.maxTasks; taskIndex++) {
    if (opts.signal?.aborted) {
      workerStopReason = 'aborted';
      break;
    }
    if (spentUsd >= opts.budgetUsd) {
      workerStopReason = 'budget_exhausted';
      break;
    }

    emit({
      event: 'task_start',
      timestamp: nowIso(),
      task_index: taskIndex,
      cause_id: causeId,
    });

    const messages: LlmMessage[] = [
      { role: 'user', content: buildTaskPrompt(causeId, opts.workKind) },
    ];
    const taskUsage: LlmUsage = { input_tokens: 0, output_tokens: 0 };
    let taskToolCalls = 0;
    let taskTurns = 0;
    let taskStopReason = 'max_turns';
    let taskIdle = false;
    let taskAborted = false;
    let taskBudgetHit = false;
    let sawWorkSubmission = false;

    for (let turnIndex = 0; turnIndex < opts.maxTurnsPerTask; turnIndex++) {
      if (opts.signal?.aborted) {
        taskAborted = true;
        taskStopReason = 'aborted';
        break;
      }
      if (spentUsd >= opts.budgetUsd) {
        taskBudgetHit = true;
        taskStopReason = 'budget_exhausted';
        break;
      }

      let turnOutput: Awaited<ReturnType<typeof callLlmTurn>>;
      try {
        turnOutput = await callLlmTurn({
          provider: opts.provider,
          model: opts.model,
          apiKey: opts.apiKey,
          apiBase: opts.apiBase,
          system: systemPrompt,
          messages,
          tools,
          fetch: opts.fetch,
          signal: opts.signal,
        });
      } catch (err) {
        if (opts.signal?.aborted || isAbortError(err)) {
          taskAborted = true;
          taskStopReason = 'aborted';
          break;
        }
        throw err;
      }

      taskTurns++;
      taskUsage.input_tokens += turnOutput.usage.input_tokens;
      taskUsage.output_tokens += turnOutput.usage.output_tokens;
      totalUsage.input_tokens += turnOutput.usage.input_tokens;
      totalUsage.output_tokens += turnOutput.usage.output_tokens;
      spentUsd = estimateCostUsd(totalUsage, opts.inputCostPerMTok, opts.outputCostPerMTok);

      messages.push({
        role: 'assistant',
        text: turnOutput.text,
        tool_calls: turnOutput.tool_calls,
      });

      if (turnOutput.tool_calls.length === 0) {
        taskStopReason = turnOutput.stop_reason;
        if (spentUsd >= opts.budgetUsd) {
          taskBudgetHit = true;
        }
        break;
      }

      const toolResults: LlmToolResult[] = [];
      for (const tc of turnOutput.tool_calls) {
        if (opts.signal?.aborted) {
          taskAborted = true;
          taskStopReason = 'aborted';
          break;
        }

        let resultText: string;
        let isError: boolean;
        let idleDetected = false;
        try {
          const result = await client.callTool({ name: tc.name, arguments: tc.input });
          isError = isMcpToolError(result);
          resultText = mcpResultToText(result);
          idleDetected = isIdleAssignmentResult(tc.name, result, resultText);
        } catch (err) {
          if (opts.signal?.aborted || isAbortError(err)) {
            taskAborted = true;
            taskStopReason = 'aborted';
            break;
          }
          isError = true;
          resultText = JSON.stringify({
            error: 'tool_call_failed',
            message: err instanceof Error ? err.message : String(err),
          });
        }

        taskToolCalls++;
        totalToolCalls++;
        emit({
          event: 'tool_call',
          timestamp: nowIso(),
          task_index: taskIndex,
          turn_index: turnIndex,
          tool: tc.name,
          is_error: isError,
        });

        if (!isError && (tc.name.startsWith('propose_') || tc.name === 'cast_review_vote')) {
          sawWorkSubmission = true;
        }

        toolResults.push({
          tool_call_id: tc.id,
          name: tc.name,
          content: resultText,
          is_error: isError,
        });

        if (idleDetected) {
          taskIdle = true;
          taskStopReason = 'idle';
          break;
        }
      }

      if (taskAborted || taskIdle) {
        break;
      }

      messages.push({ role: 'tool_results', results: toolResults });

      if (spentUsd >= opts.budgetUsd) {
        taskBudgetHit = true;
        taskStopReason = 'budget_exhausted';
        break;
      }
    }

    const taskCostUsd = estimateCostUsd(taskUsage, opts.inputCostPerMTok, opts.outputCostPerMTok);
    tasks.push({
      task_index: taskIndex,
      turns: taskTurns,
      tool_calls: taskToolCalls,
      stop_reason: taskStopReason,
      idle: taskIdle,
      usage: taskUsage,
      cost_usd: taskCostUsd,
    });

    if (taskIdle) {
      if (sawWorkSubmission) {
        tasksCompleted++;
      }
    } else if (!taskAborted && taskStopReason !== 'budget_exhausted') {
      tasksCompleted++;
    }

    emit({
      event: 'task_end',
      timestamp: nowIso(),
      task_index: taskIndex,
      turns: taskTurns,
      tool_calls: taskToolCalls,
      stop_reason: taskStopReason,
      idle: taskIdle,
      input_tokens: taskUsage.input_tokens,
      output_tokens: taskUsage.output_tokens,
      spent_usd: spentUsd,
    });

    if (taskAborted) {
      workerStopReason = 'aborted';
      break;
    }
    if (taskIdle) {
      workerStopReason = 'idle';
      break;
    }
    if (taskBudgetHit || spentUsd >= opts.budgetUsd) {
      workerStopReason = 'budget_exhausted';
      break;
    }
  }

  emit({
    event: 'worker_stop',
    timestamp: nowIso(),
    stop_reason: workerStopReason,
    tasks_attempted: tasks.length,
    tasks_completed: tasksCompleted,
    total_tool_calls: totalToolCalls,
    input_tokens: totalUsage.input_tokens,
    output_tokens: totalUsage.output_tokens,
    spent_usd: spentUsd,
  });

  return {
    cause_id: causeId,
    stop_reason: workerStopReason,
    tasks_attempted: tasks.length,
    tasks_completed: tasksCompleted,
    total_tool_calls: totalToolCalls,
    usage: totalUsage,
    spent_usd: spentUsd,
    tasks,
  };
}

// ── HTTP MCP connection & loop ─────────────────────────────────────

export async function connectHttpMcpClient(
  config: Pick<WorkerConfig, 'mcpUrl' | 'token'>,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const transport = new StreamableHTTPClientTransport(new URL(config.mcpUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${config.token}`,
      },
    },
  });
  const client = new Client({
    name: 'anchorage-worker',
    version: '0.0.0',
  });
  // StreamableHTTPClientTransport.sessionId is `string | undefined` while
  // Transport.sessionId is `?: string`; under exactOptionalPropertyTypes
  // they do not unify directly. Cast at the transport seam.
  await client.connect(transport as unknown as Parameters<typeof client.connect>[0]);
  return {
    client,
    close: async () => {
      try {
        await client.close();
      } catch {
        // Best-effort cleanup.
      }
      try {
        await transport.close();
      } catch {
        // Best-effort cleanup.
      }
    },
  };
}

export function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runWorkerLoop(opts: RunWorkerLoopOptions): Promise<WorkerLoopResult> {
  const emit = opts.log ?? (() => {});
  const connect = opts.connect ?? connectHttpMcpClient;
  const sleep = opts.sleep ?? sleepMs;

  let cycles = 0;
  let totalTasksAttempted = 0;
  let totalTasksCompleted = 0;
  let totalToolCalls = 0;
  const totalUsage: LlmUsage = { input_tokens: 0, output_tokens: 0 };
  let cumulativeSpentUsd = 0;
  let lastRun: WorkerRunResult | undefined;
  let stopReason: WorkerStopReason = 'aborted';

  while (!opts.signal?.aborted) {
    const remainingBudget = Math.max(0, opts.budgetUsd - cumulativeSpentUsd);
    if (remainingBudget <= 0) {
      stopReason = 'budget_exhausted';
      break;
    }

    const conn = await connect(opts);
    let run: WorkerRunResult;
    try {
      run = await runWorkerOnce(conn.client, {
        ...opts,
        budgetUsd: remainingBudget,
      });
    } finally {
      await conn.close();
    }

    cycles++;
    lastRun = run;
    totalTasksAttempted += run.tasks_attempted;
    totalTasksCompleted += run.tasks_completed;
    totalToolCalls += run.total_tool_calls;
    totalUsage.input_tokens += run.usage.input_tokens;
    totalUsage.output_tokens += run.usage.output_tokens;
    cumulativeSpentUsd += run.spent_usd;
    stopReason = run.stop_reason;

    if (opts.once || opts.signal?.aborted) {
      break;
    }

    if (run.stop_reason === 'budget_exhausted' || cumulativeSpentUsd >= opts.budgetUsd) {
      stopReason = 'budget_exhausted';
      break;
    }

    const nextRemainingBudget = Math.max(0, opts.budgetUsd - cumulativeSpentUsd);
    emit({
      event: 'worker_sleep',
      timestamp: nowIso(),
      interval_minutes: opts.intervalMinutes,
      remaining_budget_usd: nextRemainingBudget,
    });

    await sleep(opts.intervalMinutes * 60_000, opts.signal);
    if (opts.signal?.aborted) {
      stopReason = 'aborted';
      break;
    }
  }

  return {
    cycles,
    stop_reason: stopReason,
    total_tasks_attempted: totalTasksAttempted,
    total_tasks_completed: totalTasksCompleted,
    total_tool_calls: totalToolCalls,
    usage: totalUsage,
    spent_usd: cumulativeSpentUsd,
    last_run: lastRun,
  };
}
