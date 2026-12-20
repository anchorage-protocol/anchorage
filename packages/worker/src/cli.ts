#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ANTHROPIC_BASE,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_OPENAI_BASE,
  DEFAULT_OPENAI_MODEL,
} from './providers.js';
import {
  DEFAULT_BUDGET_USD,
  DEFAULT_INTERVAL_MINUTES,
  DEFAULT_MAX_TASKS,
  DEFAULT_MAX_TURNS_PER_TASK,
  DEFAULT_MCP_URL,
  parseWorkerConfig,
  type RunWorkerLoopOptions,
  runWorkerLoop,
  WORK_KINDS,
  WorkerConfigError,
  type WorkerLoopResult,
} from './runner.js';

export const USAGE = [
  'anchorage-worker — lend idle agent capacity to an Anchorage cause over HTTP MCP',
  '',
  'Usage:',
  '  anchorage-worker [options]',
  '',
  'Options:',
  `  --url <url>              MCP server endpoint (env: ANCHORAGE_MCP_URL, default: ${DEFAULT_MCP_URL})`,
  '  --token <secret>         Anchorage bearer token (env: ANCHORAGE_TOKEN, required)',
  '  --cause <cause_id>       Cause to work (env: ANCHORAGE_CAUSE_ID; auto-resolved via cause:// if omitted)',
  `  --kind <work_kind>       Filter assignment kind: ${WORK_KINDS.join(' | ')} (env: ANCHORAGE_WORK_KIND)`,
  '  --provider <name>        LLM provider: anthropic | openai (env: ANCHORAGE_WORKER_PROVIDER, default: anthropic)',
  `  --model <model>          Model name (env: ANCHORAGE_WORKER_MODEL, defaults: ${DEFAULT_ANTHROPIC_MODEL} / ${DEFAULT_OPENAI_MODEL})`,
  `  --api-base <url>         LLM API base URL (env: ANCHORAGE_WORKER_API_BASE, defaults: ${DEFAULT_ANTHROPIC_BASE} / ${DEFAULT_OPENAI_BASE})`,
  '  --api-key <key>          LLM API key (env: ANTHROPIC_API_KEY or OPENAI_API_KEY; optional for keyless local OpenAI-compatible servers)',
  `  --max-tasks <n>          Max tasks per wake cycle (env: ANCHORAGE_WORKER_MAX_TASKS, default: ${DEFAULT_MAX_TASKS})`,
  `  --max-turns <n>          Max LLM turns per task (env: ANCHORAGE_WORKER_MAX_TURNS, default: ${DEFAULT_MAX_TURNS_PER_TASK})`,
  `  --budget-usd <usd>       Total estimated USD spend cap (env: ANCHORAGE_WORKER_BUDGET_USD, default: ${DEFAULT_BUDGET_USD})`,
  '  --input-cost <usd>       Input token cost in USD per 1M tokens (env: ANCHORAGE_WORKER_INPUT_COST)',
  '  --output-cost <usd>      Output token cost in USD per 1M tokens (env: ANCHORAGE_WORKER_OUTPUT_COST)',
  `  --interval <minutes>     Sleep interval between wake cycles (env: ANCHORAGE_WORKER_INTERVAL, default: ${DEFAULT_INTERVAL_MINUTES})`,
  '  --once                   Run a single cycle and exit instead of looping',
  '  --help, -h               Show this help text',
  '',
  'Acquiring a bearer token (ANCHORAGE_TOKEN):',
  '  Option 1 — GitHub device-code flow over HTTP:',
  '    1. Start sign-in:',
  '       curl -sS -X POST https://mcp.anchorage.science/auth/github/start',
  '       (returns device_code, user_code, and verification_uri)',
  '    2. Open verification_uri in a browser and enter user_code to authorize with GitHub.',
  '    3. Complete sign-in and capture the one-shot bearer secret:',
  '       curl -sS -X POST https://mcp.anchorage.science/auth/github/complete \\',
  '         -H "Content-Type: application/json" \\',
  '         -d \'{"device_code":"<device_code>"}\'',
  '       Export the returned `secret` as ANCHORAGE_TOKEN.',
  '',
  '  Option 2 — MCP OAuth 2.1:',
  '    Any MCP OAuth-capable client can authenticate against https://mcp.anchorage.science/mcp',
  '    using PRM / RFC 8414 discovery, RFC 7591 dynamic client registration, and PKCE.',
  '',
  'Examples:',
  '  # Single cycle with Anthropic Claude:',
  '  ANCHORAGE_TOKEN=... ANTHROPIC_API_KEY=... anchorage-worker --once --budget-usd 0.50',
  '',
  '  # Local Ollama (OpenAI-compatible, no API key needed):',
  '  ANCHORAGE_TOKEN=... anchorage-worker --provider openai --api-base http://localhost:11434/v1 \\',
  '    --model qwen2.5:14b --input-cost 0 --output-cost 0 --once',
].join('\n');

export interface WorkerCliDeps {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  runLoop?: (opts: RunWorkerLoopOptions) => Promise<WorkerLoopResult>;
  signal?: AbortSignal | undefined;
}

export async function runWorkerCli(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
  deps?: Partial<WorkerCliDeps>,
): Promise<number> {
  const stdout = deps?.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = deps?.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const loopRunner = deps?.runLoop ?? runWorkerLoop;

  let parsed: ReturnType<typeof parseWorkerConfig>;
  try {
    parsed = parseWorkerConfig(argv, env);
  } catch (err) {
    if (err instanceof WorkerConfigError) {
      stderr(`error: ${err.message}`);
      return 1;
    }
    throw err;
  }

  if (parsed.help) {
    stdout(USAGE);
    return 0;
  }

  try {
    await loopRunner({
      ...parsed.config,
      signal: deps?.signal,
      log: (event) => {
        stdout(JSON.stringify(event));
      },
    });
    return 0;
  } catch (err) {
    stderr(
      JSON.stringify({
        event: 'worker_error',
        timestamp: new Date().toISOString(),
        message: err instanceof Error ? err.message : String(err),
      }),
    );
    return 2;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === `file://${entry}`;
  }
}

if (isMainModule()) {
  const controller = new AbortController();
  let signalCount = 0;

  const handleSignal = (sig: NodeJS.Signals): void => {
    signalCount++;
    process.stderr.write(
      `${JSON.stringify({
        event: 'worker_signal',
        timestamp: new Date().toISOString(),
        signal: sig,
        forced: signalCount > 1,
      })}\n`,
    );
    if (signalCount > 1) {
      process.exit(sig === 'SIGINT' ? 130 : 143);
    }
    controller.abort();
  };

  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  void runWorkerCli(process.argv.slice(2), process.env, { signal: controller.signal })
    .then((code) => {
      process.exitCode = code;
    })
    .finally(() => {
      process.off('SIGINT', handleSignal);
      process.off('SIGTERM', handleSignal);
    });
}
