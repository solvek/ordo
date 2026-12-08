import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AgyChild,
  type AgySpawn,
  agyArgs,
  agyLimit,
  agyModel,
  agyPool,
  agySettings,
  antigravityEnvProblems,
  antigravityHost,
  parseAgyUsage,
} from "../src/antigravity.ts";
import { descendants, signalAll } from "../src/child.ts";
import { parseOrder } from "../src/order.ts";
import { SessionLimitError, type SessionRequest, type UsageWindow } from "../src/session.ts";
import { cleanTemp, flush, orderText, started, task, tempOrder, until } from "./helpers.ts";

afterEach(cleanTemp);

const NOW = Date.parse("2030-01-01T12:00:00Z");

const SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};

/** `agy usage` as it prints on a machine with some Gemini use. */
const USAGE = [
  "Gemini Models\tWeekly Limit Remaining\t99%\t2030-01-07T13:12:45Z",
  "Gemini Models\tFive Hour Limit Remaining\t98%\t2030-01-01T17:12:45Z",
  "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
  "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
  "",
].join("\n");

const SPENT = [
  "Gemini Models\tWeekly Limit Remaining\t40%\t2030-01-07T13:00:00Z",
  "Gemini Models\tFive Hour Limit Remaining\t0%\t2030-01-01T15:00:00Z",
  "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
].join("\n");

const CONVERSATION = "00000000-0000-4000-8000-000000000001";

function line(value: unknown): string {
  return JSON.stringify(value);
}

const INIT = line({
  event: "init",
  conversation_id: CONVERSATION,
  init: {
    model: "gemini-4-neon-low",
    cwd: "/work",
    tools: ["run_command", "view_file", "write_to_file"],
    permission_mode: "request-review",
  },
});

function step(update: Record<string, unknown>): string {
  return line({ event: "step_update", step_update: { conversation_id: CONVERSATION, ...update } });
}

/** A run that lists a directory and answers, as agy streams it. */
const SUCCESS_RUN = [
  INIT,
  step({ step_index: 0, state: "DONE", step_type: "user_input" }),
  step({
    step_index: 1,
    state: "DONE",
    step_type: "agent_response",
    duration_seconds: 2.1,
    usage: { input_tokens: 9190, output_tokens: 275, thinking_tokens: 224, cache_read_tokens: 0 },
  }),
  step({
    step_index: 2,
    state: "ACTIVE",
    step_type: "tool",
    tool_name: "run_command",
    tool_info: { name: "run_command", parameters: { CommandLine: "ls" } },
  }),
  step({
    step_index: 2,
    state: "DONE",
    step_type: "tool",
    tool_name: "run_command",
    duration_seconds: 0.4,
    tool_info: {
      name: "run_command",
      parameters: { CommandLine: "ls" },
      output: "Command exited with code 0.\n\nCommand output:\nnotes.txt\n",
    },
  }),
  step({ step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: '{"answer"' }),
  step({
    step_index: 3,
    state: "DONE",
    step_type: "agent_response",
    text_delta: ':"notes.txt"}\n',
    usage: { input_tokens: 2170, output_tokens: 115, thinking_tokens: 67, cache_read_tokens: 7878 },
  }),
  step({ step_index: 4, state: "DONE", step_type: "finish" }),
  line({
    event: "result",
    result: {
      conversation_id: CONVERSATION,
      status: "SUCCESS",
      response: '{"answer":"notes.txt"}\n',
      duration_seconds: 12.5,
      num_turns: 1,
      structured_output: { answer: "notes.txt" },
      json_schema: SCHEMA,
      usage: {
        input_tokens: 11360,
        output_tokens: 390,
        thinking_tokens: 291,
        cache_read_tokens: 7878,
        total_tokens: 11750,
      },
    },
  }),
];

/** A run whose command was denied: headless agy cannot ask, so it ends without output. */
const DENIED_RUN = [
  INIT,
  step({ step_index: 0, state: "DONE", step_type: "user_input" }),
  step({
    step_index: 2,
    state: "ACTIVE",
    step_type: "tool",
    tool_name: "run_command",
    tool_info: { name: "run_command", parameters: { CommandLine: "date" } },
  }),
  step({
    step_index: 2,
    state: "ERROR",
    step_type: "tool",
    tool_name: "run_command",
    tool_info: {
      name: "run_command",
      parameters: { CommandLine: "date" },
      error: {
        type: "TOOL_ERROR",
        message: 'permission check failed for unsandboxed "date": user denied permission',
      },
    },
  }),
  line({
    event: "result",
    result: {
      conversation_id: CONVERSATION,
      status: "SUCCESS",
      response: "",
      duration_seconds: 2.9,
      num_turns: 1,
      usage: { input_tokens: 9180, output_tokens: 76, thinking_tokens: 37, cache_read_tokens: 0 },
      denied_actions: [{ action: "command", display_name: "Bash" }],
    },
  }),
];
const DENIED_STDERR =
  'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.\n';

class FakeChild extends EventEmitter implements AgyChild {
  readonly pid = undefined;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: NodeJS.Signals[] = [];
  input = "";
  /** Exit by itself on SIGTERM. */
  obeys = true;

  constructor() {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.input += chunk;
    });
  }

  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (signal === "SIGKILL" || this.obeys) this.end(null, signal);
    return true;
  }

  emitLines(lines: readonly string[]): void {
    this.stdout.write(`${lines.join("\n")}\n`);
  }

  end(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit("exit", code, signal);
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.emit("close", code, signal));
  }
}

interface Run {
  child: FakeChild;
  command: string;
  args: readonly string[];
  cwd: string;
}

function hosted(
  options: { usage?: string | (() => Promise<string>); killGraceMs?: number } = {},
  overrides: Partial<SessionRequest> = {},
) {
  const runs: Run[] = [];
  const lines: string[] = [];
  const usage: UsageWindow[] = [];
  const fakeSpawn: AgySpawn = (command, args, spawnOptions) => {
    const child = new FakeChild();
    runs.push({ child, command, args, cwd: spawnOptions.cwd });
    return child;
  };
  const usageText = options.usage ?? USAGE;
  const host = antigravityHost({
    spawn: fakeSpawn,
    usage: typeof usageText === "string" ? () => Promise.resolve(usageText) : usageText,
    now: () => NOW,
    env: {},
    killGraceMs: options.killGraceMs ?? 5,
  });
  const request: SessionRequest = {
    role: "worker",
    model: "gemini-4-neon",
    effort: "low",
    cwd: "/work",
    prompt: "Do the task.",
    schema: SCHEMA,
    disallowedTools: ["AskUserQuestion"],
    niceness: 0,
    transcript: (text) => {
      lines.push(text);
    },
    onUsage: (window) => {
      usage.push(window);
    },
    ...overrides,
  };
  const session = host.open(request);
  const run = runs[0];
  if (run === undefined) throw new Error("agy was not started");
  return { session, run, child: run.child, lines, usage };
}

function argValue(args: readonly string[], flag: string): string {
  const value = args[args.indexOf(flag) + 1];
  if (value === undefined) throw new Error(`no ${flag}`);
  return value;
}

describe("antigravity: model names", () => {
  it("puts the effort into the model name the way agy lists its models", () => {
    expect(agyModel("gemini-4-neon", "high")).toBe("gemini-4-neon-high");
    expect(agyModel("claude-opus-5-5", "medium")).toBe("claude-opus-5-5-medium");
  });

  it("keeps a name that already ends with an effort, and a name with no effort given", () => {
    expect(agyModel("gemini-4-neon-high", "low")).toBe("gemini-4-neon-high");
    expect(agyModel("gemini-4-neon-xhigh", undefined)).toBe("gemini-4-neon-xhigh");
    expect(agyModel("gemini-pro-orchestrator", undefined)).toBe("gemini-pro-orchestrator");
  });

  it("tells the quota pool by the model name", () => {
    expect(agyPool("gemini-4-carbon-high")).toBe("gemini");
    expect(agyPool("claude-opus-5-5-medium")).toBe("claude-gpt");
  });
});

describe("antigravity: permissions", () => {
  it("lets a session write only in its directory by default", () => {
    expect(agySettings("/work", undefined)).toEqual({
      permissions: { allow: ["write_file(/work)"] },
    });
  });

  it("adds the order's rules and takes a relative directory from the session's", () => {
    expect(
      agySettings("/work", {
        allow: [
          "command(magick)",
          "command(pnpm tsx)",
          "write_file(out)",
          "write_file(/var/tmp/x)",
          "read_file(docs)",
          "read_file(/opt/recipes)",
        ],
      }),
    ).toEqual({
      permissions: {
        allow: [
          "write_file(/work)",
          "command(magick)",
          "command(pnpm tsx)",
          "write_file(/work/out)",
          "write_file(/var/tmp/x)",
          "read_file(/work/docs)",
          "read_file(/opt/recipes)",
        ],
      },
    });
  });

  it("never skips permissions and sends the schema, the model and the settings", () => {
    const request: SessionRequest = {
      role: "worker",
      model: "gemini-4-neon",
      effort: "high",
      cwd: "/work",
      prompt: "Do the task.",
      schema: SCHEMA,
      disallowedTools: [],
      niceness: 0,
      transcript: () => undefined,
      antigravity: { allow: ["command(node)"] },
    };
    const args = agyArgs(request);
    expect(args.join(" ")).not.toContain("dangerously");
    expect(args).not.toContain("Do the task.");
    expect(argValue(args, "--model")).toBe("gemini-4-neon-high");
    expect(argValue(args, "--output-format")).toBe("stream-json");
    expect(argValue(args, "--input-format")).toBe("stream-json");
    expect(JSON.parse(argValue(args, "--json-schema"))).toEqual(SCHEMA);
    expect(JSON.parse(argValue(args, "--settings"))).toEqual({
      permissions: { allow: ["write_file(/work)", "command(node)"] },
    });
  });

  it("accepts command, write_file and read_file rules in the order", () => {
    const order = parseOrder(
      orderText(
        task("ch1"),
        "settings:\n  antigravity: { allow: ['command(magick)', 'command(git commit)', 'write_file(/var/tmp/out)', 'read_file(/opt/recipes)'] }\n",
      ),
    );
    expect(order.settings?.antigravity?.allow).toEqual([
      "command(magick)",
      "command(git commit)",
      "write_file(/var/tmp/out)",
      "read_file(/opt/recipes)",
    ]);
  });

  it.each([
    "command(*)",
    "write_file(*)",
    "write_file(/)",
    "command(git *)",
    "read_file(*)",
    "read_file(/)",
    "mcp(*)",
    "allow(*)",
    "command()",
    "magick",
  ])("refuses the rule %s", (rule) => {
    expect(() =>
      parseOrder(orderText(task("ch1"), `settings:\n  antigravity: { allow: ['${rule}'] }\n`)),
    ).toThrow(/settings\.antigravity\.allow/);
  });

  it("finds agy on PATH, or says it is missing", () => {
    expect(antigravityEnvProblems({ PATH: "/nowhere" })).toEqual([
      "antigravity: agy is not found on PATH",
    ]);
    expect(antigravityEnvProblems({ PATH: "/bin:/usr/bin" }, "sh")).toEqual([]);
  });
});

describe("antigravity: quota", () => {
  it("reads agy usage, with an epoch reset as unknown", () => {
    expect(parseAgyUsage(USAGE)).toEqual([
      {
        pool: "gemini",
        window: "seven_day",
        remaining: 0.99,
        resetsAt: new Date("2030-01-07T13:12:45Z"),
      },
      {
        pool: "gemini",
        window: "five_hour",
        remaining: 0.98,
        resetsAt: new Date("2030-01-01T17:12:45Z"),
      },
      { pool: "claude-gpt", window: "seven_day", remaining: 1, resetsAt: undefined },
      { pool: "claude-gpt", window: "five_hour", remaining: 1, resetsAt: undefined },
    ]);
    expect(parseAgyUsage("Fetching usage...\nnothing here\n")).toEqual([]);
  });

  it("calls a spent window of the model's pool the limit, until it resets", () => {
    const limit = agyLimit("the run ended ERROR", parseAgyUsage(SPENT), "gemini", NOW);
    expect(limit).toBeInstanceOf(SessionLimitError);
    expect(limit?.resetsAt).toEqual(new Date("2030-01-01T15:00:00Z"));
    expect(agyLimit("the run ended ERROR", parseAgyUsage(SPENT), "claude-gpt", NOW)).toBeNull();
  });

  it("takes quota words as the limit with no known reset", () => {
    for (const text of ["RESOURCE_EXHAUSTED", "HTTP 429", "quota exceeded", "rate limit"]) {
      const limit = agyLimit(text, parseAgyUsage(USAGE), "gemini", NOW);
      expect(limit).toBeInstanceOf(SessionLimitError);
      expect(limit?.resetsAt).toBeUndefined();
    }
    expect(agyLimit("schema mismatch", parseAgyUsage(USAGE), "gemini", NOW)).toBeNull();
  });
});

describe("antigravity host", () => {
  it("sends the prompt on stdin and returns the structured answer with its usage", async () => {
    const { session, child, run, lines, usage } = hosted();
    await flush();
    expect(run.command).toBe("agy");
    expect(run.cwd).toBe("/work");
    expect(child.input).toBe(
      `${JSON.stringify({ event: "user", message: { role: "user", content: "Do the task." } })}\n`,
    );
    expect(child.stdin.writableEnded).toBe(true);
    child.emitLines(SUCCESS_RUN);
    const answer = await session.finished;
    expect(answer).toEqual({
      text: '{"answer":"notes.txt"}\n',
      structured: { answer: "notes.txt" },
      usage: {
        turns: 1,
        durationMs: 12_500,
        tokens: { input: 11360, output: 681, cacheRead: 7878, cacheWrite: 0 },
      },
    });
    expect(answer.usage?.costUsd).toBeUndefined();
    expect(lines).toContain(
      "session open role=worker model=gemini-4-neon-low effort=low cwd=/work",
    );
    expect(lines).toContain("disallowedTools ignored: agy has no such option (AskUserQuestion)");
    expect(lines).toContain('tool run_command: {"CommandLine":"ls"}');
    expect(lines).toContain("result run_command: notes.txt");
    expect(lines).toContain('assistant text: {"answer":"notes.txt"}');
    expect(lines).toContain("assistant usage input=2170 output=115 thinking=67 cacheRead=7878");
    expect(lines).toContain("result status=SUCCESS turns=1 duration=12.5s");
    expect(usage).toEqual([
      { type: "seven_day_gemini", utilization: 0.01 },
      { type: "five_hour_gemini", utilization: 0.02 },
    ]);
  });

  it("fails a run that ended without output because a tool was denied, naming it", async () => {
    const { session, child, lines } = hosted();
    child.stderr.write(DENIED_STDERR);
    child.emitLines(DENIED_RUN);
    await expect(session.finished).rejects.toThrow(
      /agy denied command \(Bash\).*settings\.antigravity\.allow/,
    );
    await expect(session.finished).rejects.not.toBeInstanceOf(SessionLimitError);
    expect(lines).toContain("result denied command Bash");
    expect(lines.some((text) => text.startsWith("result error run_command: TOOL_ERROR"))).toBe(
      true,
    );
    expect(lines.some((text) => text.startsWith("stderr: jetski: no output produced"))).toBe(true);
  });

  it("takes an answer that came in spite of a denied tool", async () => {
    const { session, child } = hosted();
    const result = {
      event: "result",
      result: {
        status: "SUCCESS",
        response: '{"answer":"without the command"}',
        num_turns: 1,
        structured_output: { answer: "without the command" },
        denied_actions: [{ action: "command", display_name: "Bash" }],
      },
    };
    child.emitLines([INIT, line(result)]);
    const answer = await session.finished;
    expect(answer.structured).toEqual({ answer: "without the command" });
  });

  it("calls a failed run with a spent quota window the usage limit", async () => {
    let calls = 0;
    const { session, child, lines } = hosted({
      usage: () => {
        calls += 1;
        return Promise.resolve(calls === 1 ? USAGE : SPENT);
      },
    });
    child.emitLines([
      INIT,
      line({
        event: "result",
        result: { status: "ERROR", response: "", error: "the model call failed", num_turns: 0 },
      }),
    ]);
    const error = await session.finished.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(SessionLimitError);
    if (!(error instanceof SessionLimitError)) throw new Error("not a limit");
    expect(error.resetsAt).toEqual(new Date("2030-01-01T15:00:00Z"));
    expect(lines).toContain("limit reached resetsAt=2030-01-01T15:00:00.000Z");
  });

  it("calls a failed run that speaks of RESOURCE_EXHAUSTED the usage limit", async () => {
    const { session, child } = hosted();
    child.stderr.write("error: 429 RESOURCE_EXHAUSTED: quota of the model is used up\n");
    child.end(1);
    await expect(session.finished).rejects.toBeInstanceOf(SessionLimitError);
  });

  it("fails an ordinary error as an ordinary error", async () => {
    const { session, child, lines } = hosted();
    child.emitLines([
      INIT,
      line({
        event: "result",
        result: { status: "ERROR", response: "", error: "invalid json schema", num_turns: 0 },
      }),
    ]);
    await expect(session.finished).rejects.toThrow(
      "antigravity: the run ended ERROR: invalid json schema",
    );
    await expect(session.finished).rejects.not.toBeInstanceOf(SessionLimitError);
    expect(lines).toContain("result error: invalid json schema");
  });

  it("fails a run that exits without a result, with its stderr", async () => {
    const { session, child } = hosted();
    child.stderr.write("fatal: not signed in\n");
    await flush();
    child.end(2);
    await expect(session.finished).rejects.toThrow(
      /agy exited without a result \(code 2\): fatal: not signed in/,
    );
  });

  it("keeps a reminder out of a running turn and says so in the transcript", async () => {
    const { session, child, lines } = hosted();
    session.send("Minute 45: wrap up.", "now");
    expect(lines).toContain(
      "send priority=now dropped: a running agy turn takes no message (it would run as a new turn after the answer)",
    );
    expect(lines).toContain("send: Minute 45: wrap up.");
    await flush();
    expect(child.input).not.toContain("wrap up");
    child.emitLines(SUCCESS_RUN);
    await expect(session.finished).resolves.toMatchObject({ structured: { answer: "notes.txt" } });
  });

  it("closes with SIGTERM, then SIGKILL when the run does not end", async () => {
    const { session, child, lines } = hosted({ killGraceMs: 5 });
    child.obeys = false;
    session.close();
    await expect(session.finished).rejects.toThrow("the session was closed");
    expect(child.signals).toEqual(["SIGTERM"]);
    await until(() => child.signals.length === 2, "SIGKILL");
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(lines).toContain("session close");
    session.close();
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("does not kill a run that already ended", async () => {
    const { session, child } = hosted();
    child.emitLines(SUCCESS_RUN);
    await session.finished;
    child.end(0);
    await flush();
    session.close();
    expect(child.signals).toEqual([]);
  });
});

describe("process tree", () => {
  it.runIf(process.platform === "linux")(
    "finds a command a process started, so a close can stop it too",
    async () => {
      const parent = spawn("sh", ["-c", "sleep 30 & wait"], { stdio: "ignore" });
      const pid = parent.pid;
      if (pid === undefined) throw new Error("sh did not start");
      await until(() => descendants(pid).length > 0, "the sleep");
      const tree = descendants(pid);
      const ended = new Promise((resolve) => parent.on("exit", resolve));
      signalAll([...tree, pid], "SIGKILL");
      await ended;
      await until(() => tree.every((child) => !alive(child)), "the sleep to end");
    },
  );
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("antigravity: the dispatcher", () => {
  it("passes settings.antigravity to the session", async () => {
    const file = tempOrder(
      orderText(task("ch1"), "settings:\n  antigravity: { allow: ['command(magick)'] }\n"),
    );
    const h = await started(file);
    await until(() => h.host.sessions.length === 1, "a session");
    expect(h.host.last().request.antigravity).toEqual({ allow: ["command(magick)"] });
    h.dispatcher.stop();
    await h.dispatcher.result;
  });
});
