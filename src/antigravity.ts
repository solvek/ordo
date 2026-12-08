// The `antigravity` model plugin: one run of the Google Antigravity CLI (`agy`) per session, in
// print mode with stream-json in and out. The prompt goes in on stdin as the one input message
// and stdin is closed, so the run ends after its turn. A message written to stdin while a turn
// runs is not seen by that turn: agy runs it as a further turn after the result. So `send`
// cannot reach a running session; the reminder is only written to the transcript.
//
// agy runs headless: a tool that needs a permission the settings do not grant is denied, and a
// run that ends with no output because of that is a failed session that names what was denied.
// Permissions come from `settings.antigravity.allow`; `--dangerously-skip-permissions` is never
// passed.
import { execFile, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { adjustSessionProcess, descendants, signalAll } from "./child.ts";
import { type AntigravitySettings, type EffortName } from "./order.ts";
import {
  type RunningSession,
  type SessionAnswer,
  type SessionHost,
  SessionLimitError,
  type SessionRequest,
  type SessionUsage,
} from "./session.ts";
import { prefixed, redact } from "./transcript.ts";

/** The plugin name in an order's model spec. */
export const ANTIGRAVITY_PLUGIN = "antigravity";
/** Efforts agy model names end with, as `agy models` lists them. */
const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;
/** After SIGTERM, how long a closed session may take before SIGKILL. */
const KILL_GRACE_MS = 5000;
/** The command line carries the schema and the settings; a larger one is refused. */
const MAX_ARGS_BYTES = 1_000_000;
const TOOL_OUTPUT_CAP = 4000;
/** Words in a failed run that point at the account's quota rather than the task. */
const LIMIT_WORDS =
  /quota|rate[ _-]?limit|resource[ _-]?exhausted|\b429\b|usage limit|limit (?:reached|exceeded)|too many requests/i;

/** The part of a child process the host uses; tests pass a fake. */
export interface AgyChild {
  readonly pid?: number | undefined;
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  kill(signal: NodeJS.Signals): boolean;
  /** `close`: the process ended and its output streams are read to the end. */
  on(
    event: "exit" | "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  on(event: "error", listener: (error: Error) => void): this;
}

export type AgySpawn = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => AgyChild;

export interface AntigravityHostOptions {
  /** The agy executable. Defaults to `agy` on PATH. */
  command?: string;
  /** Environment of the runs. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Starts agy. Tests pass a fake. */
  spawn?: AgySpawn;
  /** The text `agy usage` prints. Tests pass a fixture. */
  usage?: () => Promise<string>;
  /** Milliseconds since the epoch, for reset times. */
  now?: () => number;
  /** After SIGTERM, how long a closed run may take before SIGKILL. */
  killGraceMs?: number;
}

/** One line of `agy usage`: how much of a quota window of one model pool is left. */
export interface AgyQuota {
  /** `gemini` or `claude-gpt` (agy's "Claude and GPT models"). */
  pool: string;
  /** `seven_day` (the weekly limit) or `five_hour`. */
  window: string;
  /** 0..1. */
  remaining: number;
  resetsAt: Date | undefined;
}

/**
 * The agy model name for ordo's `{name, effort}`. agy puts the effort into the model name
 * (`gemini-4-neon-high`), so a name without an effort suffix gets `-<effort>` when the order
 * gives one; a name that already ends with an effort is used as it is.
 */
export function agyModel(name: string, effort: EffortName | undefined): string {
  if (effort === undefined || EFFORT_SUFFIX.test(name)) return name;
  return `${name}-${effort}`;
}

/** Which quota pool of `agy usage` a model draws on. */
export function agyPool(model: string): string {
  return /^gemini/i.test(model) ? "gemini" : "claude-gpt";
}

/**
 * The `--settings` of a run: permission to write inside the session's directory, and the
 * order's own rules. A relative `write_file` directory is taken from the session's directory.
 */
export function agySettings(
  cwd: string,
  settings: AntigravitySettings | undefined,
): { permissions: { allow: string[] } } {
  const rules = [`write_file(${cwd})`];
  for (const rule of settings?.allow ?? []) {
    const match = /^(write_file|read_file)\((.+)\)$/.exec(rule);
    const kind = match?.[1];
    const dir = match?.[2]?.trim();
    rules.push(
      kind === undefined || dir === undefined || isAbsolute(dir)
        ? rule
        : `${kind}(${resolve(cwd, dir)})`,
    );
  }
  return { permissions: { allow: [...new Set(rules)] } };
}

/** The command line of one run. The prompt is not on it: it goes in on stdin. */
export function agyArgs(request: SessionRequest): string[] {
  return [
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--model",
    agyModel(request.model, request.effort),
    "--json-schema",
    JSON.stringify(request.schema),
    "--settings",
    JSON.stringify(agySettings(request.cwd, request.antigravity)),
    // The prompt is the dispatcher's text, never a slash command.
    "--disable-slash-commands",
  ];
}

/** The input message that carries the prompt. */
export function agyInput(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`;
}

/** Lines of `agy usage`: `<pool>\t<window> Limit Remaining\t<percent>%\t<reset time>`. */
export function parseAgyUsage(text: string): AgyQuota[] {
  const quotas: AgyQuota[] = [];
  for (const raw of text.split(/\r?\n|\r/)) {
    const fields = stripAnsi(raw)
      .split("\t")
      .map((field) => field.trim());
    if (fields.length !== 4) continue;
    const [poolLabel = "", windowLabel = "", percent = "", reset = ""] = fields;
    const share = /^(\d+(?:\.\d+)?)%$/.exec(percent)?.[1];
    if (share === undefined) continue;
    const resetMs = Date.parse(reset);
    quotas.push({
      pool: poolName(poolLabel),
      window: windowName(windowLabel),
      remaining: Math.min(1, Math.max(0, Number(share) / 100)),
      // A window nobody used yet resets at the epoch: unknown.
      resetsAt: Number.isNaN(resetMs) || resetMs <= 0 ? undefined : new Date(resetMs),
    });
  }
  return quotas;
}

/**
 * Whether a failed run was cut by the account's quota. A window of the model's pool with
 * nothing left is the limit, and resets when the last such window does. Without one, words
 * like "quota" or "429" in what the run said still mean the limit, with no known reset.
 */
export function agyLimit(
  evidence: string,
  quotas: readonly AgyQuota[],
  pool: string,
  now: number,
): SessionLimitError | null {
  const spent = quotas.filter((quota) => quota.pool === pool && quota.remaining <= 0);
  if (spent.length > 0) {
    const resets = spent
      .map((quota) => quota.resetsAt?.getTime())
      .filter((time): time is number => time !== undefined && time > now);
    const latest = resets.reduce<number | undefined>(
      (max, time) => (max === undefined || time > max ? time : max),
      undefined,
    );
    return new SessionLimitError(latest === undefined ? undefined : new Date(latest));
  }
  return LIMIT_WORDS.test(evidence) ? new SessionLimitError() : null;
}

const TokenUsage = z.looseObject({
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
  thinking_tokens: z.number().optional(),
  cache_read_tokens: z.number().optional(),
});
type TokenUsage = z.infer<typeof TokenUsage>;

const Init = z.looseObject({
  model: z.string().optional(),
  cwd: z.string().optional(),
  tools: z.array(z.string()).optional(),
  permission_mode: z.string().optional(),
});

const StepUpdate = z.looseObject({
  step_index: z.number(),
  state: z.string(),
  step_type: z.string(),
  tool_name: z.string().optional(),
  text_delta: z.string().optional(),
  duration_seconds: z.number().optional(),
  usage: TokenUsage.optional(),
  tool_info: z
    .looseObject({
      name: z.string().optional(),
      parameters: z.unknown().optional(),
      output: z.string().optional(),
      error: z
        .looseObject({ type: z.string().optional(), message: z.string().optional() })
        .optional(),
    })
    .optional(),
});
type StepUpdate = z.infer<typeof StepUpdate>;

const Result = z.looseObject({
  status: z.string(),
  response: z.string().optional(),
  error: z.string().optional(),
  duration_seconds: z.number().optional(),
  num_turns: z.number().optional(),
  structured_output: z.unknown().optional(),
  usage: TokenUsage.optional(),
  denied_actions: z
    .array(z.looseObject({ action: z.string(), display_name: z.string().optional() }))
    .optional(),
});
export type AgyResult = z.infer<typeof Result>;

const StreamEvent = z.looseObject({
  event: z.string(),
  conversation_id: z.string().optional(),
  init: Init.optional(),
  step_update: StepUpdate.optional(),
  result: Result.optional(),
});
type StreamEvent = z.infer<typeof StreamEvent>;

/** What the result of a run means for the session. */
export type AgyVerdict =
  | { kind: "answer"; answer: SessionAnswer }
  /** A failure the run's quota may explain: the host looks at `agy usage` before it decides. */
  | { kind: "error"; message: string; evidence: string }
  /** A tool needed a permission the settings do not give. */
  | { kind: "denied"; message: string };

export function judgeResult(result: AgyResult): AgyVerdict {
  const response = result.response ?? "";
  const denied = result.denied_actions ?? [];
  if (result.status === "SUCCESS" && result.structured_output !== undefined) {
    return {
      kind: "answer",
      answer: { text: response, structured: result.structured_output, usage: usageOf(result) },
    };
  }
  if (denied.length > 0) {
    const names = denied
      .map((item) =>
        item.display_name === undefined ? item.action : `${item.action} (${item.display_name})`,
      )
      .join(", ");
    return {
      kind: "denied",
      message: `antigravity: the session ended without an answer because agy denied ${names}: headless agy cannot ask for a permission. Add rules to settings.antigravity.allow, such as command(<command prefix>) or write_file(<directory>).`,
    };
  }
  if (result.status === "SUCCESS" && response.trim() !== "") {
    // Text without structured output: the dispatcher reports the reply as not readable.
    return {
      kind: "answer",
      answer: { text: response, structured: undefined, usage: usageOf(result) },
    };
  }
  const detail = result.error ?? (response.trim() === "" ? "no output" : response);
  return {
    kind: "error",
    message: `antigravity: the run ended ${result.status}: ${clip(detail)}`,
    evidence: `${result.error ?? ""}\n${response}`,
  };
}

function usageOf(result: AgyResult): SessionUsage {
  const usage: SessionUsage = {
    turns: result.num_turns ?? 0,
    durationMs: Math.round((result.duration_seconds ?? 0) * 1000),
  };
  const tokens = result.usage;
  if (tokens !== undefined) {
    usage.tokens = {
      input: tokens.input_tokens ?? 0,
      output: (tokens.output_tokens ?? 0) + (tokens.thinking_tokens ?? 0),
      cacheRead: tokens.cache_read_tokens ?? 0,
      cacheWrite: 0,
    };
  }
  return usage;
}

/** What stops a session before it starts: agy cannot be found. Empty when it can start. */
export function antigravityEnvProblems(env: NodeJS.ProcessEnv, command = "agy"): string[] {
  const candidates = command.includes("/")
    ? [command]
    : (env.PATH ?? "")
        .split(delimiter)
        .filter((dir) => dir !== "")
        .map((dir) => join(dir, command));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return [];
    } catch {
      // Not here; look further.
    }
  }
  return [`antigravity: ${command} is not found${command.includes("/") ? "" : " on PATH"}`];
}

export function antigravityHost(options: AntigravityHostOptions = {}): SessionHost {
  const command = options.command ?? "agy";
  const env = options.env ?? process.env;
  const start = options.spawn ?? defaultSpawn;
  const readUsage = options.usage ?? (() => defaultUsage(command, env));
  const now = options.now ?? Date.now;
  const graceMs = options.killGraceMs ?? KILL_GRACE_MS;
  return {
    open(request) {
      const log = (line: string): void => {
        request.transcript(redact(line));
      };
      const model = agyModel(request.model, request.effort);
      const pool = agyPool(model);
      let closed = false;
      let settled = false;
      let judged = false;
      let exited = false;
      let child: AgyChild | undefined;
      const stderrTail: string[] = [];
      let resolveAnswer: (answer: SessionAnswer) => void = () => undefined;
      let rejectAnswer: (error: Error) => void = () => undefined;
      const finished = new Promise<SessionAnswer>((resolveIt, rejectIt) => {
        resolveAnswer = resolveIt;
        rejectAnswer = rejectIt;
      });
      finished.catch(() => undefined);

      const settle = (answer: SessionAnswer): void => {
        if (settled) return;
        settled = true;
        resolveAnswer(answer);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        rejectAnswer(error);
      };
      const quotas = async (): Promise<AgyQuota[]> => {
        try {
          return parseAgyUsage(await readUsage());
        } catch (error: unknown) {
          log(`usage unavailable: ${error instanceof Error ? error.message : "unknown error"}`);
          return [];
        }
      };
      const report = (list: readonly AgyQuota[]): void => {
        for (const quota of list) {
          if (quota.pool !== pool) continue;
          const type = `${quota.window}_${quota.pool.replaceAll("-", "_")}`;
          log(
            `usage ${type} remaining=${String(Math.round(quota.remaining * 100))}% resetsAt=${quota.resetsAt?.toISOString() ?? "?"}`,
          );
          request.onUsage?.({
            type,
            utilization: Math.round((1 - quota.remaining) * 10_000) / 10_000,
          });
        }
      };
      /** A failure that may be the quota: `agy usage` decides. */
      const failure = (message: string, evidence: string): void => {
        if (settled) return;
        void quotas().then((list) => {
          report(list);
          const limit = agyLimit(`${evidence}\n${stderrTail.join("\n")}`, list, pool, now());
          if (limit !== null) {
            log(`limit reached resetsAt=${limit.resetsAt?.toISOString() ?? "?"}`);
            fail(limit);
            return;
          }
          log(`session error: ${message}`);
          fail(new Error(message));
        });
      };
      const kill = (): void => {
        if (child === undefined || exited) return;
        const target = child;
        // agy leaves the commands it runs behind when it is stopped; they go with it.
        const tree = target.pid === undefined ? [] : descendants(target.pid);
        target.kill("SIGTERM");
        signalAll(tree, "SIGTERM");
        const timer = setTimeout(() => {
          signalAll(tree, "SIGKILL");
          if (!exited) target.kill("SIGKILL");
        }, graceMs);
        timer.unref();
      };
      const onResult = (result: AgyResult): void => {
        if (judged) return;
        judged = true;
        const verdict = judgeResult(result);
        switch (verdict.kind) {
          case "answer":
            settle(verdict.answer);
            return;
          case "denied":
            log(`session error: ${verdict.message}`);
            fail(new Error(verdict.message));
            return;
          case "error":
            failure(verdict.message, verdict.evidence);
            return;
        }
      };

      log(
        `session open role=${request.role} model=${model} effort=${request.effort ?? "default"} cwd=${request.cwd}`,
      );
      const args = agyArgs(request);
      const settingsArg = args[args.indexOf("--settings") + 1] ?? "";
      log(`settings ${settingsArg}`);
      if (request.disallowedTools.length > 0) {
        log(
          `disallowedTools ignored: agy has no such option (${request.disallowedTools.join(", ")})`,
        );
      }
      const argBytes = args.reduce((sum, arg) => sum + Buffer.byteLength(arg), 0);
      if (argBytes > MAX_ARGS_BYTES) {
        const message = `antigravity: the schema and settings take ${String(argBytes)} bytes on the command line; at most ${String(MAX_ARGS_BYTES)}`;
        log(`session error: ${message}`);
        fail(new Error(message));
        return sessionOf(
          finished,
          () => undefined,
          log,
          () => true,
        );
      }
      void quotas().then(report);

      try {
        child = start(command, args, { cwd: request.cwd, env });
      } catch (error: unknown) {
        const message = `antigravity: cannot start ${command}: ${error instanceof Error ? error.message : "unknown error"}`;
        log(`session error: ${message}`);
        fail(new Error(message));
        return sessionOf(
          finished,
          () => undefined,
          log,
          () => true,
        );
      }
      const running = child;
      adjustSessionProcess(running.pid, request.niceness, log);

      const steps = new Map<number, string>();
      let rest = "";
      running.stdout.setEncoding("utf8");
      running.stdout.on("data", (chunk: string) => {
        const lines = (rest + chunk).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) handleLine(line);
      });
      running.stdout.on("end", () => {
        if (rest !== "") handleLine(rest);
        rest = "";
      });
      running.stderr.setEncoding("utf8");
      running.stderr.on("data", (chunk: string) => {
        for (const line of chunk.trimEnd().split("\n")) {
          stderrTail.push(line);
          if (stderrTail.length > 20) stderrTail.shift();
        }
        for (const line of prefixed("stderr", chunk.trimEnd())) log(line);
      });
      running.stdin.on("error", (error: Error) => {
        log(`stdin error: ${error.message}`);
      });
      running.on("error", (error: Error) => {
        const message = `antigravity: ${command} failed: ${error.message}`;
        log(`session error: ${message}`);
        fail(new Error(message));
      });
      running.on("exit", (code, signal) => {
        exited = true;
        log(`process exit code=${code === null ? "?" : String(code)} signal=${signal ?? "-"}`);
      });
      running.on("close", (code) => {
        if (rest !== "") handleLine(rest);
        rest = "";
        if (judged || settled) return;
        judged = true;
        const tail = stderrTail.join("\n");
        failure(
          `antigravity: ${command} exited without a result (code ${code === null ? "?" : String(code)})${tail === "" ? "" : `: ${clip(tail)}`}`,
          tail,
        );
      });
      running.stdin.write(agyInput(request.prompt));
      running.stdin.end();

      function handleLine(line: string): void {
        if (line.trim() === "") return;
        const event = readEvent(line);
        if (event === undefined) {
          for (const text of prefixed("stdout", line)) log(text);
          return;
        }
        for (const text of eventLines(event, steps)) log(text);
        if (event.result !== undefined) onResult(event.result);
      }

      return sessionOf(
        finished,
        () => {
          if (closed) return;
          closed = true;
          log("session close");
          fail(new Error("the session was closed"));
          kill();
        },
        log,
        () => settled || closed,
      );
    },
  };
}

function sessionOf(
  finished: Promise<SessionAnswer>,
  close: () => void,
  log: (line: string) => void,
  over: () => boolean,
): RunningSession {
  return {
    send(text, priority) {
      if (over()) return;
      log(
        `send priority=${priority} dropped: a running agy turn takes no message (it would run as a new turn after the answer)`,
      );
      for (const line of prefixed("send", text)) log(line);
    },
    finished,
    close,
  };
}

function readEvent(line: string): StreamEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = StreamEvent.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Transcript lines of one stream event. `steps` collects the text of a response by step. */
export function eventLines(event: StreamEvent, steps: Map<number, string>): string[] {
  if (event.init !== undefined) {
    const init = event.init;
    return [
      `system init model=${init.model ?? "?"} cwd=${init.cwd ?? "?"} permission=${init.permission_mode ?? "?"} conversation=${event.conversation_id ?? "?"}`,
      `system tools: ${(init.tools ?? []).join(", ")}`,
    ];
  }
  if (event.step_update !== undefined) return stepLines(event.step_update, steps);
  if (event.result !== undefined) return resultLines(event.result);
  return [`event ${event.event}`];
}

function stepLines(step: StepUpdate, steps: Map<number, string>): string[] {
  const ended = step.state !== "ACTIVE";
  switch (step.step_type) {
    case "user_input":
      return ended ? ["user input"] : [];
    case "agent_response": {
      const text = (steps.get(step.step_index) ?? "") + (step.text_delta ?? "");
      if (!ended) {
        steps.set(step.step_index, text);
        return [];
      }
      steps.delete(step.step_index);
      const lines = text.trim() === "" ? [] : prefixed("assistant text", text.trimEnd());
      if (step.state === "ERROR") lines.unshift("assistant error");
      if (step.usage !== undefined) lines.push(`assistant usage ${tokenText(step.usage)}`);
      return lines;
    }
    case "tool": {
      const info = step.tool_info;
      const name = step.tool_name ?? info?.name ?? "?";
      if (step.state === "ACTIVE") return prefixed(`tool ${name}`, clip(json(info?.parameters)));
      if (step.state === "ERROR") {
        const error = info?.error;
        return prefixed(
          `result error ${name}`,
          `${error?.type ?? "error"}: ${error?.message ?? "(no message)"}`,
        );
      }
      return prefixed(`result ${name}`, clip((info?.output ?? "").trimEnd(), TOOL_OUTPUT_CAP));
    }
    case "finish":
      return ended ? ["finish"] : [];
    default:
      return ended ? [`step ${step.step_type} ${step.state}`] : [];
  }
}

function resultLines(result: AgyResult): string[] {
  const lines = [
    `result status=${result.status} turns=${result.num_turns === undefined ? "?" : String(result.num_turns)} duration=${result.duration_seconds === undefined ? "?" : result.duration_seconds.toFixed(1)}s`,
  ];
  if (result.usage !== undefined) lines.push(`result usage ${tokenText(result.usage)}`);
  if (result.error !== undefined) lines.push(...prefixed("result error", result.error));
  lines.push(...prefixed("result text", (result.response ?? "").trimEnd()));
  if (result.structured_output !== undefined) {
    lines.push(...prefixed("result structured", json(result.structured_output)));
  }
  for (const denied of result.denied_actions ?? []) {
    lines.push(`result denied ${denied.action} ${denied.display_name ?? ""}`.trimEnd());
  }
  return lines;
}

function tokenText(usage: TokenUsage): string {
  const count = (value: number | undefined): string => (value === undefined ? "?" : String(value));
  return `input=${count(usage.input_tokens)} output=${count(usage.output_tokens)} thinking=${count(usage.thinking_tokens)} cacheRead=${count(usage.cache_read_tokens)}`;
}

function poolName(label: string): string {
  if (/^gemini/i.test(label)) return "gemini";
  if (/claude/i.test(label)) return "claude-gpt";
  return slug(label);
}

function windowName(label: string): string {
  if (/week/i.test(label)) return "seven_day";
  if (/five hour|5 hour/i.test(label)) return "five_hour";
  return slug(label.replace(/limit remaining/i, ""));
}

function slug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function stripAnsi(text: string): string {
  return text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g"), "");
}

function json(value: unknown): string {
  try {
    return value === undefined ? "(none)" : JSON.stringify(value);
  } catch {
    return "(not serializable)";
  }
}

function clip(text: string, cap = 300): string {
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)} …(${String(text.length - cap)} more characters)`;
}

const defaultSpawn: AgySpawn = (command, args, options) =>
  spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });

function defaultUsage(command: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolveText, rejectText) => {
    execFile(command, ["usage"], { env, timeout: 60_000 }, (error, stdout) => {
      if (error !== null) {
        rejectText(new Error(`${command} usage failed: ${error.message}`));
        return;
      }
      resolveText(stdout);
    });
  });
}
