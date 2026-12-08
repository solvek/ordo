// The dispatcher: one process, one order. It spends no model tokens itself. It starts worker
// sessions for runnable tasks, writes the time into them, records what they hand in, and calls
// the planner when the backlog needs a decision. The order's files are its memory: a dispatcher
// started again continues from them. The owner may edit the order file while it runs; the
// dispatcher reads it again before it starts a session.
import { appendFileSync, mkdirSync, readdirSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  BATCH_DEFAULTS,
  type BatchApi,
  type BatchCounts,
  type BatchJob,
  type BatchOutcome,
  batchReport,
  countsText,
  runBatchJob,
} from "./batch.ts";
import { type ControlRequest, type ControlResponse } from "./control.ts";
import { type OrderPaths, acquireLock, orderPaths, readOrderText } from "./files.ts";
import { type Log, silentLog } from "./logger.ts";
import { type Notice, type NoticeKind, type Notifier } from "./notify.ts";
import {
  type BatchSettings,
  CLAUDE_BATCH_PLUGIN,
  DeciderReply,
  DEFAULT_MIN_FREE_MB,
  DEFAULT_NICENESS,
  DEFAULT_MINUTES,
  type Minutes,
  type ModelSpec,
  type Order,
  OrderError,
  PlannerReply,
  type Task,
  type TaskReport,
  WorkerReply,
  addQuestions,
  afterInterrupt,
  answerQuestion,
  applyPlan,
  backlogBlockers,
  claimsFit,
  formatOrder,
  heldClaims,
  isBatchTask,
  minutesOf,
  modelText,
  openQuestions,
  orderPlugins,
  orderProblems,
  parseOrderFile,
  patchState,
  plannerFallbackOf,
  pendingTasks,
  recoverOrder,
  replySchema,
  runnableTasks,
  type SubmittedBatch,
  taskClaims,
  textHash,
  tickMinutes,
  updateTask,
  withHead,
  withReplan,
} from "./order.ts";
import {
  type OrderFilesShown,
  PAUSE_TEXT,
  STOP_SUMMARY,
  deciderPrompt,
  finishText,
  plannerPrompt,
  remindText,
  tickText,
  timeoutSummary,
  workerPrompt,
  wrapText,
} from "./prompts.ts";
import {
  type Clock,
  type RunningSession,
  type SessionAnswer,
  type SessionHost,
  SessionLimitError,
  type SessionRequest,
  type SessionRole,
  type SessionUsage,
  type Timer,
  type UsageWindow,
  systemClock,
} from "./session.ts";
import { type Mode, type StatusReport, totals } from "./status.ts";
import { liveHashNow, readStored, splitOrder, writeStored } from "./store.ts";
import { redact } from "./transcript.ts";

/**
 * Tools a worker cannot use well: nobody answers a question or approves a plan, and scheduled
 * or background work outlives the session.
 */
export const DEFAULT_DISALLOWED_TOOLS: readonly string[] = [
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "RemoteTrigger",
  "PushNotification",
  "Monitor",
  "EnterWorktree",
  "ExitWorktree",
];

/** The limit is tried again this long after the time it is said to reset. */
const LIMIT_GRACE_MS = 60_000;
/** A limit wait longer than this is worth a notification. */
const LONG_LIMIT_MS = 60 * 60_000;
/** A usage window this full is worth a notification. */
const USAGE_WARNING = 0.9;
/** A replan that fails this many times in a row stops the dispatcher. */
const REPLAN_ATTEMPTS = 2;
/** While free space is short, it is looked at again this often. */
const DISK_RECHECK_MS = 5 * 60_000;
const MB = 1024 * 1024;

/**
 * `done`: no task left and no open question. `stopped`: the owner stopped it. `replan-failed`:
 * the planner failed twice in a row. `stuck`: pending tasks wait for tasks that will not be done.
 * `conflict`: someone else changed the order file. `error`: an internal error.
 */
export type StopReason = "done" | "stopped" | "replan-failed" | "stuck" | "conflict" | "error";

export interface RunResult {
  reason: StopReason;
  detail?: string;
}

export interface DispatcherOptions {
  /** The order file. */
  file: string;
  /** Working directory of the sessions. */
  cwd: string;
  /** Model plugins by name, such as `claude-code`. */
  hosts: Readonly<Record<string, SessionHost>>;
  clock?: Clock;
  log?: Log;
  /** Built from the order once it is read. */
  notifiers?: (order: Order) => Notifier[];
  /** Pool size over the order's `settings.pool`. */
  pool?: number;
  paths?: OrderPaths;
  /** Free bytes on the file system of a directory. Defaults to `statfs`. */
  freeBytes?: (dir: string) => number;
  /**
   * The Message Batches API for `claude-batch` tasks, built from `settings.batch`. Throws
   * {@link OrderError} when it cannot be had, such as when the key is not set. Without it the
   * order may not use `claude-batch`.
   */
  batchApi?: (settings: BatchSettings | undefined) => BatchApi;
}

function statfsFree(dir: string): number {
  const stats = statfsSync(dir);
  return stats.bavail * stats.bsize;
}

class ConflictError extends Error {
  constructor() {
    super("the live file was changed by someone else while the dispatcher ran");
    this.name = "ConflictError";
  }
}

interface WorkerRun {
  task: Task;
  session: RunningSession;
  startedAt: number;
  timers: Timer[];
  settled: boolean;
  pauseAsked: boolean;
}

interface MetaRun {
  kind: "planner" | "decider";
  /** The model it runs as. */
  spec: ModelSpec;
  session: RunningSession;
  startedAt: number;
  timer: Timer;
  settled: boolean;
  /** Planner: how many replan items it was shown. */
  consumed: number;
  /** Decider: the questions it was shown. */
  questionIds: string[];
}

interface BatchRun {
  task: Task;
  job: BatchJob;
  /** When its first batch was sent, or when it started sending. */
  startedAt: number;
  warnTimer: Timer;
  settled: boolean;
  /** The last counts, for the status. */
  counts: BatchCounts | null;
}

type BatchEnd = { kind: "answer"; outcome: BatchOutcome } | { kind: "error"; error: unknown };

type WorkerEnd =
  | { kind: "answer"; answer: SessionAnswer }
  | { kind: "error"; error: unknown }
  | { kind: "timeout" };

type MetaEnd =
  | { kind: "answer"; answer: SessionAnswer }
  | { kind: "error"; error: unknown }
  | { kind: "timeout" };

export class Dispatcher {
  readonly result: Promise<RunResult>;
  private resolveResult: (result: RunResult) => void = () => undefined;

  private readonly paths: OrderPaths;
  private readonly clock: Clock;
  private readonly log: Log;
  private order: Order = {
    title: "",
    context: "",
    planner: { plugin: "", name: "" },
    state: {},
    tasks: [],
  };
  /** Hash of the order file the dispatcher runs by, and of a changed one it refused. */
  private headHash = "";
  private refusedHeadHash = "";
  private liveHash: string | null = null;
  private archived = new Map<string, number>();
  private pool = 1;
  private minutes: Minutes = DEFAULT_MINUTES;
  private disallowedTools: readonly string[] = DEFAULT_DISALLOWED_TOOLS;
  private niceness = DEFAULT_NICENESS;
  private notifiers: Notifier[] = [];
  private readonly notices: Promise<void>[] = [];

  private readonly workers = new Map<string, WorkerRun>();
  /** Batch tasks being sent or waited for; they hold no session. */
  private readonly batches = new Map<string, BatchRun>();
  private meta: MetaRun | null = null;
  private mode: "running" | "pausing" | "paused" | "stopping" = "running";
  private modeSince = 0;
  private waitingOwnerSince: number | null = null;
  private limitUntil: number | null = null;
  private limitSince: number | null = null;
  private limitTimer: Timer | null = null;
  private limitNotified = false;
  private diskLowSince: number | null = null;
  private diskTimer: Timer | null = null;
  /** Until when the planner runs as its fallback, because its own plugin is limited. */
  private fallbackUntil: number | null = null;
  private readonly usageNotified = new Set<string>();
  private readonly deciderTried = new Set<string>();
  private readonly questionsNotified = new Set<string>();
  private replanFailures = 0;
  private haltWhenIdle: RunResult | null = null;
  private halted = false;
  private release: () => void = () => undefined;
  private sessionSeq = 0;

  private readonly options: DispatcherOptions;

  constructor(options: DispatcherOptions) {
    this.options = options;
    this.paths = options.paths ?? orderPaths(options.file);
    this.clock = options.clock ?? systemClock();
    this.log = options.log ?? silentLog;
    this.result = new Promise((resolve) => {
      this.resolveResult = resolve;
    });
  }

  /** Take the lock, read the order, recover what a vanished dispatcher left, and begin. */
  start(): void {
    this.release = acquireLock(this.paths);
    try {
      let stored = readStored(this.paths);
      this.order = stored.order;
      const missing = this.missingPlugins();
      if (missing.length > 0) {
        throw new OrderError(
          `no model plugin ${missing.join(", ")} (known: ${Object.keys(this.options.hosts).join(", ")})`,
        );
      }
      if (stored.layout === "single") {
        stored = splitOrder(this.paths, stored);
        this.log.warn("the order is split: the dispatcher keeps the live part and the archive", {
          live: this.paths.live,
          archive: this.paths.archive,
        });
      }
      this.headHash = stored.headHash;
      this.liveHash = stored.liveHash;
      this.archived = stored.archived;
      this.applySettings();
      mkdirSync(this.paths.sessions, { recursive: true });
      this.sessionSeq = readdirSync(this.paths.sessions).length;
      const recovered = recoverOrder(this.order);
      if (recovered !== null) {
        this.log.warn("tasks left running by a dispatcher that is gone are interrupted", {
          tasks: this.order.tasks
            .filter((task) => task.status === "running")
            .map((task) => task.id),
        });
        this.order = recovered;
        this.save();
      }
      // Batches sent by an earlier dispatcher are waited for; without the API they cannot be.
      if (this.order.tasks.some((task) => task.status === "running" && isBatchTask(task))) {
        this.batchApi();
      }
    } catch (error: unknown) {
      this.release();
      throw error;
    }
    this.modeSince = this.clock.now();
    this.log.info("dispatcher started", { order: this.paths.order, pool: this.pool });
    this.guard(() => {
      for (const task of this.order.tasks) {
        if (task.status === "running" && isBatchTask(task)) void this.startBatch(task, true);
      }
      this.pump();
    });
  }

  /** Resolves when every notification sent so far has gone out or failed. */
  async drained(): Promise<void> {
    await Promise.allSettled(this.notices);
  }

  handle(request: ControlRequest): ControlResponse {
    try {
      switch (request.cmd) {
        case "status":
          break;
        case "pause":
          this.pause(request.drain);
          break;
        case "resume":
          this.resume();
          break;
        case "stop":
          this.stop();
          break;
        case "answer":
          this.answer(request.id, request.text);
          break;
      }
      return { ok: true, status: this.status() };
    } catch (error: unknown) {
      return { ok: false, error: error instanceof Error ? error.message : "failed" };
    }
  }

  /**
   * No new task starts. Without `drain`, every worker is asked to hand in now; a replan that
   * runs or is owed finishes. The process stays and waits for resume or stop.
   */
  pause(drain: boolean): void {
    if (this.halted || this.mode === "stopping") return;
    if (this.mode === "running") {
      this.mode = "pausing";
      this.modeSince = this.clock.now();
      this.log.warn(
        drain ? "pausing after the running tasks" : "pausing: workers asked to hand in",
      );
    }
    if (!drain) {
      for (const run of this.workers.values()) {
        if (run.pauseAsked) continue;
        run.pauseAsked = true;
        run.session.send(PAUSE_TEXT, "now");
      }
    }
    this.guard(() => {
      this.pump();
    });
  }

  resume(): void {
    if (this.halted || (this.mode !== "pausing" && this.mode !== "paused")) return;
    this.mode = "running";
    this.modeSince = this.clock.now();
    this.log.warn("resumed");
    this.guard(() => {
      this.pump();
    });
  }

  /**
   * Close every session now. Running tasks become interrupted and a replan is owed, so the next
   * start begins with the planner.
   */
  stop(): void {
    if (this.halted) return;
    this.mode = "stopping";
    this.log.warn("stopping now");
    this.guard(() => {
      const now = this.clock.now();
      for (const run of [...this.workers.values()]) {
        this.settleWorker(run);
        this.order = updateTask(this.order, run.task.id, (task) => ({
          ...task,
          status: "interrupted",
          report: {
            summary: STOP_SUMMARY,
            proposal: "",
            reason: "stop",
            minutes: minutesSince(run.startedAt, now),
          },
        }));
        this.order = afterInterrupt(this.order, run.task.id);
      }
      if (this.meta !== null) this.settleMeta(this.meta);
      this.leaveBatches();
      this.save();
      this.finish({ reason: "stopped" });
    });
  }

  answer(id: string, text: string): void {
    if (this.halted) throw new OrderError("the dispatcher has stopped");
    this.order = answerQuestion(this.order, id, text, "owner", new Date(this.clock.now()));
    this.log.warn("question answered", { question: id });
    this.guard(() => {
      this.save();
      this.pump();
    });
  }

  status(): StatusReport {
    const now = this.clock.now();
    const idle = this.workers.size === 0 && this.meta === null && this.batches.size === 0;
    let mode: Mode = "running";
    let since: number | null = this.modeSince;
    if (this.mode === "stopping" || this.halted) mode = "stopping";
    else if (this.mode === "pausing" || this.mode === "paused") mode = this.mode;
    else if (this.diskLowSince !== null) {
      mode = "waiting-disk";
      since = this.diskLowSince;
    } else if (this.limitUntil !== null) {
      mode = "waiting-limit";
      since = this.limitSince;
    } else if (this.meta?.kind === "planner") {
      mode = "replanning";
      since = this.meta.startedAt;
    } else if (idle && this.waitingOwnerSince !== null) {
      mode = "waiting-owner";
      since = this.waitingOwnerSince;
    }
    const counts = { pending: 0, running: 0, done: 0, failed: 0, blocked: 0, interrupted: 0 };
    for (const task of this.order.tasks) counts[task.status] += 1;
    return {
      title: this.order.title,
      file: this.paths.order,
      pid: process.pid,
      mode,
      since: since === null ? null : new Date(since).toISOString(),
      pool: this.pool,
      counts,
      running: [
        ...[...this.workers.values()].map((run) => ({
          id: run.task.id,
          title: run.task.title,
          minutes: minutesSince(run.startedAt, now),
        })),
        ...[...this.batches.values()].map((run) => ({
          id: run.task.id,
          title: run.task.title,
          minutes: minutesSince(run.startedAt, now),
          note:
            run.counts === null
              ? "message batch: sending"
              : `message batch: ${countsText(run.counts)}`,
        })),
      ],
      replan: {
        queued: this.order.replan?.length ?? 0,
        runningMinutes:
          this.meta?.kind === "planner" ? minutesSince(this.meta.startedAt, now) : null,
      },
      questions: openQuestions(this.order).map(({ id, task, text }) => ({ id, task, text })),
      limitUntil: this.limitUntil === null ? null : new Date(this.limitUntil).toISOString(),
      totals: totals(this.order),
    };
  }

  private applySettings(): void {
    this.pool = this.options.pool ?? this.order.settings?.pool ?? 1;
    this.minutes = minutesOf(this.order.settings);
    this.disallowedTools = this.order.settings?.disallowedTools ?? DEFAULT_DISALLOWED_TOOLS;
    this.niceness = this.order.settings?.niceness ?? DEFAULT_NICENESS;
    this.notifiers = this.options.notifiers?.(this.order) ?? [];
  }

  /**
   * Take in an order file the owner changed: title, context, models and settings apply to the
   * sessions that start from now on. A change that is not valid is refused once, with a notice,
   * and the dispatcher goes on by the version it has.
   */
  private refreshHead(): void {
    let text: string;
    try {
      text = readOrderText(this.paths.order);
    } catch (error: unknown) {
      // A file being replaced by an editor may be missing for a moment.
      if (error instanceof OrderError) return;
      throw error;
    }
    const hash = textHash(text);
    if (hash === this.headHash || hash === this.refusedHeadHash) return;
    const before = this.order;
    try {
      const { head, live } = parseOrderFile(text);
      if (live !== null) {
        throw new OrderError(
          `state, replan, questions and tasks are kept in ${this.paths.live}; take them out of the order file`,
        );
      }
      this.order = withHead(this.order, head);
      const problems = orderProblems(this.order);
      const missing = this.missingPlugins();
      if (missing.length > 0) problems.push(`no model plugin ${missing.join(", ")}`);
      if (problems.length > 0) throw new OrderError(problems.join("\n"));
    } catch (error: unknown) {
      if (!(error instanceof OrderError)) throw error;
      this.order = before;
      this.refusedHeadHash = hash;
      this.log.error(
        "the changed order file is not valid; the dispatcher keeps the version it has",
        {
          problem: error.message,
        },
      );
      this.notify(
        "error",
        `The changed order file is not valid; the dispatcher keeps the version it has.\n${error.message}`,
      );
      return;
    }
    this.headHash = hash;
    this.refusedHeadHash = "";
    this.applySettings();
    this.log.warn("the order file changed; sessions that start from now on use it");
  }

  /** Decide what to start next, or whether the run is over. */
  private pump(): void {
    if (this.halted || this.mode === "stopping") return;
    this.refreshHead();
    this.notifyQuestions();
    // Batch tasks hold no session: a pause or a halt does not wait for them, and they go on
    // after a restart.
    const noSessions = (): boolean => this.workers.size === 0 && this.meta === null;
    const idle = (): boolean => noSessions() && this.batches.size === 0;
    if (this.haltWhenIdle !== null) {
      if (noSessions()) {
        this.leaveBatches();
        this.finish(this.haltWhenIdle);
      }
      return;
    }
    if (this.limitUntil !== null) return;
    // Every session start checks the free space first; without it nothing starts and the
    // dispatcher waits, so the run is neither done nor stuck.
    // The planner and the decider hold their plugin too; they wait for a free one.
    const fits = (names: readonly string[]): boolean =>
      claimsFit(names, heldClaims(this.order), this.order.settings?.limits);
    if (this.meta === null) {
      if ((this.order.replan?.length ?? 0) > 0) {
        const spec = this.plannerSpec();
        if (fits([spec.plugin])) {
          if (!this.enoughDisk()) return;
          this.startPlanner(spec);
        }
      } else if (this.order.decider !== undefined) {
        const untried = openQuestions(this.order).filter((q) => !this.deciderTried.has(q.id));
        if (untried.length > 0 && fits([this.order.decider.plugin])) {
          if (!this.enoughDisk()) return;
          this.startDecider(untried.map((q) => q.id));
        }
      }
    }
    // While a replan is owed, no task starts: the planner may change the backlog.
    if (this.meta === null && this.mode === "running" && (this.order.replan?.length ?? 0) === 0) {
      for (const task of runnableTasks(this.order)) {
        if (this.workers.size + this.batches.size >= this.pool) break;
        if (!fits(taskClaims(task))) continue;
        if (!this.enoughDisk()) return;
        if (isBatchTask(task)) {
          // A batch task that cannot even begin has failed and owes a replan: start over.
          if (!this.startBatch(task, false)) {
            this.pump();
            return;
          }
        } else this.startWorker(task);
      }
    }
    if (this.mode === "pausing" && noSessions()) {
      this.mode = "paused";
      this.modeSince = this.clock.now();
      this.log.warn("paused");
    }
    if (!idle()) {
      this.waitingOwnerSince = null;
      return;
    }
    if (this.mode === "paused") return;
    const pending = pendingTasks(this.order);
    const open = openQuestions(this.order);
    if (pending.length === 0 && open.length === 0) {
      this.finish({ reason: "done" });
      return;
    }
    if (open.length > 0) {
      if (this.waitingOwnerSince === null) {
        this.waitingOwnerSince = this.clock.now();
        this.log.warn("waiting for the owner's answers", { questions: open.map((q) => q.id) });
      }
      return;
    }
    const blockers = backlogBlockers(this.order);
    const waiting = pending[0];
    if (blockers.length > 0 && waiting !== undefined && (this.order.replan?.length ?? 0) === 0) {
      this.order = withReplan(this.order, {
        reason: "stuck",
        task: waiting.id,
        text: blockers.join("\n"),
      });
      this.save();
      this.log.warn("pending tasks wait for tasks that will not be done; replanning");
      this.pump();
      return;
    }
    this.finish({
      reason: "stuck",
      detail: `pending tasks wait for tasks that are not done: ${pending.map((task) => task.id).join(", ")}`,
    });
  }

  private startWorker(task: Task): void {
    const spec = task.model;
    const host = this.host(spec.plugin);
    const running = [...this.workers.values()].map((run) => run.task);
    const prompt = workerPrompt({
      order: this.order,
      task,
      minutes: this.minutes,
      pool: this.pool,
      running,
      files: this.filesShown(),
    });
    this.order = updateTask(this.order, task.id, (item) => {
      const { report: _old, ...rest } = item;
      return { ...rest, status: "running" };
    });
    this.save();
    this.log.info("task started", { task: task.id, model: modelText(spec) });
    const session = host.open(
      this.request("worker", task.id, spec.name, spec.effort, prompt, replySchema(WorkerReply)),
    );
    const run: WorkerRun = {
      task,
      session,
      startedAt: this.clock.now(),
      timers: [],
      settled: false,
      pauseAsked: false,
    };
    const minute = 60_000;
    const send = (text: string, priority: "now" | "next", label: string) => () => {
      this.log.info("time reminder", { task: task.id, at: label });
      session.send(text, priority);
    };
    for (const at of tickMinutes(this.minutes)) {
      run.timers.push(
        this.clock.delay(
          at * minute,
          send(tickText(at, this.minutes), "next", `tick ${String(at)}`),
        ),
      );
    }
    run.timers.push(
      this.clock.delay(
        this.minutes.remind * minute,
        send(remindText(this.minutes), "next", "remind"),
      ),
      this.clock.delay(this.minutes.wrap * minute, send(wrapText(this.minutes), "now", "wrap")),
      this.clock.delay(
        this.minutes.finish * minute,
        send(finishText(this.minutes), "now", "finish"),
      ),
      this.clock.delay(this.minutes.stop * minute, () => {
        this.guard(() => {
          this.endWorker(run, { kind: "timeout" });
        });
      }),
    );
    this.workers.set(task.id, run);
    session.finished.then(
      (answer) => {
        this.guard(() => {
          this.endWorker(run, { kind: "answer", answer });
        });
      },
      (error: unknown) => {
        this.guard(() => {
          this.endWorker(run, { kind: "error", error });
        });
      },
    );
  }

  private settleWorker(run: WorkerRun): void {
    run.settled = true;
    for (const timer of run.timers) timer.cancel();
    run.session.close();
    this.workers.delete(run.task.id);
  }

  private endWorker(run: WorkerRun, end: WorkerEnd): void {
    if (run.settled) return;
    this.settleWorker(run);
    const id = run.task.id;
    const now = this.clock.now();
    const base = { minutes: minutesSince(run.startedAt, now) };
    let report: TaskReport;
    let status: Task["status"];
    if (end.kind === "timeout") {
      status = "interrupted";
      report = { summary: timeoutSummary(this.minutes), proposal: "", reason: "time", ...base };
    } else if (end.kind === "error") {
      if (end.error instanceof SessionLimitError) {
        status = "interrupted";
        report = {
          summary: `The usage limit of the account cut the session off at minute ${String(Math.round(base.minutes))}, without a report.`,
          proposal: "",
          reason: "limit",
          ...base,
        };
        this.enterLimit(end.error.resetsAt);
      } else {
        status = "failed";
        report = { summary: errorText(end.error), proposal: "", ...base };
        this.order = withReplan(this.order, { reason: "failed", task: id, text: "" });
      }
    } else {
      const extra = withUsage(base, end.answer.usage);
      const reply = parseReply(WorkerReply, end.answer);
      if (reply === null) {
        status = "failed";
        report = { summary: unread(end.answer.text), proposal: "", ...extra };
        this.order = withReplan(this.order, { reason: "failed", task: id, text: "" });
      } else {
        if (reply.statePatch !== undefined) {
          this.order = { ...this.order, state: patchState(this.order.state, reply.statePatch) };
        }
        report = { summary: reply.summary, proposal: reply.proposal, ...extra };
        const note = reply.note?.trim() ?? "";
        if (note !== "") report.note = note;
        const questions = reply.questions ?? [];
        if (reply.outcome === "blocked" && questions.length > 0) {
          status = "blocked";
          this.order = addQuestions(this.order, id, questions, new Date(now));
        } else if (reply.outcome === "done") {
          status = "done";
          if (reply.proposal.trim() !== "") {
            this.order = withReplan(this.order, {
              reason: "proposal",
              task: id,
              text: reply.proposal,
            });
          }
        } else {
          status = "failed";
          if (reply.outcome === "blocked") report.summary += " (blocked, but asked no question)";
          this.order = withReplan(this.order, { reason: "failed", task: id, text: reply.proposal });
        }
      }
    }
    this.order = updateTask(this.order, id, (task) => ({ ...task, status, report }));
    if (status === "interrupted") {
      const count = this.order.tasks.length;
      this.order = afterInterrupt(this.order, id);
      if (this.order.tasks.length > count) {
        this.log.warn("the task goes on as a continuation, without a replan", { task: id });
      }
    }
    this.save();
    const level = status === "done" ? "info" : "warn";
    this.log[level]("task finished", {
      task: id,
      status,
      reason: report.reason,
      minutes: Math.round(report.minutes ?? 0),
      summary: report.summary,
      proposal: report.proposal,
    });
    this.pump();
  }

  private batchApi(): BatchApi {
    const make = this.options.batchApi;
    if (make === undefined) throw new OrderError(`no model plugin ${CLAUDE_BATCH_PLUGIN}`);
    return make(this.order.settings?.batch);
  }

  /** A path of a batch task: relative to the order file, or absolute. */
  private orderPath(path: string): string {
    return resolve(dirname(this.paths.order), path);
  }

  /**
   * Send a batch task's requests, or, with `resume`, go on with what an earlier dispatcher sent.
   * The task holds no session: the dispatcher only looks at its batches now and then. Returns
   * false when the task failed before it sent anything.
   */
  private startBatch(task: Task, resume: boolean): boolean {
    const batch = task.batch;
    if (batch === undefined) throw new OrderError(`task ${task.id} names no batch`);
    let api: BatchApi;
    try {
      api = this.batchApi();
    } catch (error: unknown) {
      if (!(error instanceof OrderError) || resume) throw error;
      // Nothing was sent: the task fails and the planner hears why.
      this.order = updateTask(this.order, task.id, (item) => ({
        ...item,
        status: "failed",
        report: { summary: error.message, proposal: "", minutes: 0 },
      }));
      this.order = withReplan(this.order, { reason: "failed", task: task.id, text: "" });
      this.save();
      this.log.error("batch task failed before it sent anything", {
        task: task.id,
        problem: error.message,
      });
      return false;
    }
    if (!resume) {
      this.order = updateTask(this.order, task.id, (item) => {
        const { report: _old, ...rest } = item;
        return { ...rest, status: "running" };
      });
      this.save();
    }
    const submitted = batch.submitted ?? [];
    const first = submitted[0];
    const startedAt = first === undefined ? this.clock.now() : Date.parse(first.at);
    const transcript = this.transcript("batch", task.id);
    const requests = this.orderPath(batch.requests);
    const results = this.orderPath(batch.results);
    transcript(
      `batch ${resume ? "resume" : "start"} task=${task.id} model=${task.model.name} requests=${requests} results=${results}`,
    );
    this.log.info(resume ? "batch task resumed" : "batch task started", {
      task: task.id,
      batches: submitted.map((item) => item.id),
    });
    const run: BatchRun = {
      task,
      startedAt,
      settled: false,
      counts: null,
      warnTimer: { cancel: () => undefined },
      job: runBatchJob({
        api,
        clock: this.clock,
        requests,
        results,
        model: task.model.name,
        submitted,
        settings: this.order.settings?.batch,
        onSubmitted: (entry) => {
          this.recordSubmitted(task.id, entry);
        },
        onProgress: (counts) => {
          run.counts = counts;
        },
        log: transcript,
      }),
    };
    const warnMs = (this.order.settings?.batch?.warnMinutes ?? BATCH_DEFAULTS.warnMinutes) * 60_000;
    run.warnTimer = this.clock.delay(Math.max(0, startedAt + warnMs - this.clock.now()), () => {
      this.guard(() => {
        if (run.settled) return;
        const waited = Math.round((this.clock.now() - run.startedAt) / 60_000);
        this.log.warn("a batch task is still waiting", { task: task.id, minutes: waited });
        this.notify(
          "batch",
          `Task ${task.id} (${task.title}) has waited ${String(waited)} min for its message batches${run.counts === null ? "" : `: ${countsText(run.counts)}`}. The API ends a batch within 24 hours; the dispatcher goes on waiting.`,
        );
      });
    });
    this.batches.set(task.id, run);
    run.job.finished.then(
      (outcome) => {
        this.guard(() => {
          this.endBatch(run, { kind: "answer", outcome });
        });
      },
      (error: unknown) => {
        this.guard(() => {
          this.endBatch(run, { kind: "error", error });
        });
      },
    );
    return true;
  }

  /**
   * Write a created batch into the live file at once, so a restart waits for it instead of
   * sending its requests again. Also after a stop: the batch exists and costs money.
   */
  private recordSubmitted(id: string, entry: SubmittedBatch): void {
    const record = (): void => {
      this.order = updateTask(this.order, id, (task) =>
        task.batch === undefined
          ? task
          : {
              ...task,
              batch: { ...task.batch, submitted: [...(task.batch.submitted ?? []), entry] },
            },
      );
      this.save();
    };
    if (!this.halted) {
      this.guard(record);
      return;
    }
    try {
      record();
    } catch (error: unknown) {
      this.log.error("a batch sent while stopping is not in the live file", {
        task: id,
        batch: entry.id,
        error: errorText(error),
      });
    }
  }

  private settleBatch(run: BatchRun): void {
    run.settled = true;
    run.warnTimer.cancel();
    run.job.close();
    this.batches.delete(run.task.id);
  }

  /** Stop looking at the batches; their tasks stay running and the next start waits for them. */
  private leaveBatches(): void {
    if (this.batches.size === 0) return;
    const ids = [...this.batches.keys()];
    for (const run of [...this.batches.values()]) this.settleBatch(run);
    this.log.warn("batch tasks stay running; the next start goes on waiting for them", {
      tasks: ids,
    });
  }

  private endBatch(run: BatchRun, end: BatchEnd): void {
    if (run.settled) return;
    this.settleBatch(run);
    const id = run.task.id;
    const minutes = minutesSince(run.startedAt, this.clock.now());
    let status: Task["status"];
    let report: TaskReport;
    if (end.kind === "answer") {
      const results = this.order.tasks.find((task) => task.id === id)?.batch?.results ?? "";
      const made = batchReport(end.outcome, results, minutes);
      report = made.report;
      status = made.done ? "done" : "failed";
      if (!made.done) {
        this.order = withReplan(this.order, {
          reason: "failed",
          task: id,
          text: `No request of the batch succeeded: ${countsText(end.outcome.counts)}.`,
        });
      }
    } else {
      const sent =
        this.order.tasks.find((task) => task.id === id)?.batch?.submitted?.map((item) => item.id) ??
        [];
      status = "failed";
      report = {
        summary: `${errorText(end.error)}${sent.length === 0 ? "" : ` (batches sent: ${sent.join(", ")})`}`,
        proposal: "",
        minutes,
      };
      this.order = withReplan(this.order, { reason: "failed", task: id, text: "" });
    }
    this.order = updateTask(this.order, id, (task) => ({ ...task, status, report }));
    this.save();
    this.log[status === "done" ? "info" : "warn"]("task finished", {
      task: id,
      status,
      minutes: Math.round(minutes),
      summary: report.summary,
      costUsd: report.costUsd,
    });
    this.pump();
  }

  /** The planner, or its fallback while the planner's plugin is limited. */
  private plannerSpec(): ModelSpec {
    if (this.fallbackUntil !== null && this.clock.now() < this.fallbackUntil) {
      const fallback = plannerFallbackOf(this.order);
      if (fallback !== undefined) return fallback;
    }
    this.fallbackUntil = null;
    return this.order.planner;
  }

  /**
   * The planner's plugin is limited. When the reset is unknown or further off than
   * `minutes.limitRetry`, and a fallback on another plugin exists, plan with it for that long
   * instead of waiting. Returns whether it did.
   */
  private fallBack(spec: ModelSpec, resetsAt: Date | undefined): boolean {
    const fallback = plannerFallbackOf(this.order);
    if (fallback === undefined || fallback.plugin === spec.plugin) return false;
    const now = this.clock.now();
    const retry = this.minutes.limitRetry * 60_000;
    const reset = resetsAt?.getTime();
    if (reset !== undefined && reset > now && reset - now <= retry) return false;
    this.fallbackUntil = now + retry;
    this.log.warn("the planner's plugin is limited; the fallback plans", {
      planner: modelText(spec),
      fallback: modelText(fallback),
      until: new Date(this.fallbackUntil).toISOString(),
    });
    return true;
  }

  private startPlanner(spec: ModelSpec): void {
    const items = this.order.replan ?? [];
    const prompt = plannerPrompt({
      runAs: spec,
      order: this.order,
      items,
      minutes: this.minutes,
      pool: this.pool,
      files: this.filesShown(),
    });
    this.log.info("replan started", {
      reasons: items.map((item) => `${item.reason}:${item.task}`),
    });
    const session = this.host(spec.plugin).open(
      this.request("planner", "replan", spec.name, spec.effort, prompt, replySchema(PlannerReply)),
    );
    this.startMeta("planner", spec, session, {
      consumed: items.length,
      questionIds: [],
    });
  }

  private startDecider(questionIds: string[]): void {
    const decider = this.order.decider;
    if (decider === undefined) return;
    const spec = decider;
    const questions = openQuestions(this.order).filter((q) => questionIds.includes(q.id));
    this.log.info("decider started", { questions: questionIds });
    const session = this.host(spec.plugin).open(
      this.request(
        "decider",
        "questions",
        spec.name,
        spec.effort,
        deciderPrompt(this.order, questions),
        replySchema(DeciderReply),
      ),
    );
    this.startMeta("decider", spec, session, { consumed: 0, questionIds });
  }

  private startMeta(
    kind: MetaRun["kind"],
    spec: ModelSpec,
    session: RunningSession,
    data: Pick<MetaRun, "consumed" | "questionIds">,
  ): void {
    const meta: MetaRun = {
      kind,
      spec,
      session,
      startedAt: this.clock.now(),
      settled: false,
      timer: { cancel: () => undefined },
      ...data,
    };
    meta.timer = this.clock.delay(this.minutes.replan * 60_000, () => {
      this.guard(() => {
        this.endMeta(meta, { kind: "timeout" });
      });
    });
    this.meta = meta;
    session.finished.then(
      (answer) => {
        this.guard(() => {
          this.endMeta(meta, { kind: "answer", answer });
        });
      },
      (error: unknown) => {
        this.guard(() => {
          this.endMeta(meta, { kind: "error", error });
        });
      },
    );
  }

  private settleMeta(meta: MetaRun): void {
    meta.settled = true;
    meta.timer.cancel();
    meta.session.close();
    if (this.meta === meta) this.meta = null;
  }

  private endMeta(meta: MetaRun, end: MetaEnd): void {
    if (meta.settled) return;
    this.settleMeta(meta);
    if (
      end.kind === "error" &&
      end.error instanceof SessionLimitError &&
      meta.kind === "planner" &&
      this.fallBack(meta.spec, end.error.resetsAt)
    ) {
      this.pump();
      return;
    }
    if (end.kind === "error" && end.error instanceof SessionLimitError) {
      this.log.warn(`usage limit cut the ${meta.kind}; it runs again after the wait`);
      this.enterLimit(end.error.resetsAt);
      this.pump();
      return;
    }
    if (meta.kind === "planner") this.endPlanner(meta, end);
    else this.endDecider(meta, end);
    this.pump();
  }

  private endPlanner(meta: MetaRun, end: MetaEnd): void {
    let problem: string;
    if (end.kind === "timeout")
      problem = `the replan did not finish in ${String(this.minutes.replan)} minutes`;
    else if (end.kind === "error") problem = errorText(end.error);
    else {
      const reply = parseReply(PlannerReply, end.answer);
      if (reply === null) problem = unread(end.answer.text);
      else {
        try {
          const next = applyPlan(this.order, reply, meta.consumed);
          const before = this.order;
          this.order = next;
          const missing = this.missingPlugins();
          if (missing.length > 0) {
            this.order = before;
            throw new OrderError(`no model plugin ${missing.join(", ")}`);
          }
          this.replanFailures = 0;
          this.save();
          this.log.info("backlog patched", { pending: pendingTasks(this.order).length });
          return;
        } catch (error: unknown) {
          if (!(error instanceof OrderError)) throw error;
          problem = `the planner's backlog is not valid: ${error.message}`;
        }
      }
    }
    this.replanFailures += 1;
    this.log.error("replan failed", { problem, attempt: this.replanFailures });
    if (this.replanFailures >= REPLAN_ATTEMPTS) {
      this.log.error("the dispatcher stops once the running tasks are done");
      this.haltWhenIdle = { reason: "replan-failed", detail: problem };
    }
  }

  private endDecider(meta: MetaRun, end: MetaEnd): void {
    for (const id of meta.questionIds) this.deciderTried.add(id);
    if (end.kind !== "answer") {
      this.log.warn("the decider gave no answers; the owner decides", {
        problem: end.kind === "timeout" ? "timeout" : errorText(end.error),
      });
      return;
    }
    const reply = parseReply(DeciderReply, end.answer);
    if (reply === null) {
      this.log.warn("the decider's reply is not readable; the owner decides");
      return;
    }
    const decider =
      this.order.decider === undefined ? "decider" : `decider ${modelText(this.order.decider)}`;
    const open = new Set(openQuestions(this.order).map((q) => q.id));
    for (const item of reply.answers) {
      if (item.answer.trim() === "" || !meta.questionIds.includes(item.id) || !open.has(item.id)) {
        continue;
      }
      this.order = answerQuestion(
        this.order,
        item.id,
        item.answer,
        decider,
        new Date(this.clock.now()),
      );
      this.log.warn("question answered by the decider", { question: item.id, answer: item.answer });
    }
    this.save();
  }

  /** Wait for the usage limit to reset; without a known time, try again after a while. */
  private enterLimit(resetsAt: Date | undefined): void {
    const now = this.clock.now();
    const reset = resetsAt?.getTime();
    const until =
      reset !== undefined && reset > now
        ? reset + LIMIT_GRACE_MS
        : now + this.minutes.limitRetry * 60_000;
    if (this.limitUntil !== null && this.limitUntil >= until) return;
    this.limitTimer?.cancel();
    this.limitUntil = until;
    this.limitSince ??= now;
    const iso = new Date(until).toISOString();
    this.log.warn("usage limit reached: waiting", {
      until: iso,
      known: reset !== undefined && reset > now,
    });
    if (until - now > LONG_LIMIT_MS && !this.limitNotified) {
      this.limitNotified = true;
      this.notify(
        "limit",
        `The usage limit is used up. The dispatcher waits until ${iso} and goes on by itself.`,
      );
    }
    this.limitTimer = this.clock.delay(until - now, () => {
      this.guard(() => {
        this.limitUntil = null;
        this.limitSince = null;
        this.limitTimer = null;
        this.limitNotified = false;
        this.log.info("the usage limit wait is over");
        this.pump();
      });
    });
  }

  private onUsage(window: UsageWindow): void {
    if (!window.type.startsWith("seven_day")) return;
    if (window.utilization === undefined || window.utilization < USAGE_WARNING) return;
    if (this.usageNotified.has(window.type)) return;
    this.usageNotified.add(window.type);
    const percent = Math.round(window.utilization * 100);
    this.log.warn("weekly usage window nearly used up", { window: window.type, percent });
    this.notify(
      "usage",
      `The weekly usage window (${window.type}) is at ${String(percent)} %. When it runs out, the wait can take days.`,
    );
  }

  private notifyQuestions(): void {
    const fresh = openQuestions(this.order).filter((question) => {
      if (this.questionsNotified.has(question.id)) return false;
      // The decider answers first; the owner hears only about what it left.
      return this.order.decider === undefined || this.deciderTried.has(question.id);
    });
    if (fresh.length === 0) return;
    for (const question of fresh) this.questionsNotified.add(question.id);
    const text = fresh
      .map((question) => `${question.id} [${question.task}]: ${question.text}`)
      .join("\n\n");
    this.notify("questions", `${text}\n\nAnswer: ordo answer ${this.paths.order} <id> "<answer>"`);
  }

  private notify(kind: NoticeKind, text: string): void {
    const notice: Notice = { kind, order: this.order.title, text };
    for (const notifier of this.notifiers) {
      this.notices.push(
        notifier.send(notice).then(
          () => {
            this.log.info("notification sent", { via: notifier.name, kind });
          },
          (error: unknown) => {
            this.log.warn("notification failed", {
              via: notifier.name,
              kind,
              error: errorText(error),
            });
          },
        ),
      );
    }
  }

  /**
   * Whether there is room for one more session where transcripts are written. When there is
   * not, the dispatcher starts nothing, tells the owner once, and looks again every few minutes;
   * running sessions go on. A full disk would lose transcripts and the order files.
   */
  private enoughDisk(): boolean {
    const minMb = this.order.settings?.minFreeMB ?? DEFAULT_MIN_FREE_MB;
    if (minMb <= 0) return true;
    let free: number;
    try {
      free = (this.options.freeBytes ?? statfsFree)(this.paths.sessions);
    } catch (error: unknown) {
      this.log.warn("free space is not known", { error: errorText(error) });
      return true;
    }
    const freeMb = Math.floor(free / MB);
    if (free >= minMb * MB) {
      if (this.diskLowSince !== null) {
        this.diskLowSince = null;
        this.diskTimer?.cancel();
        this.diskTimer = null;
        this.log.warn("free space is back; going on", { freeMB: freeMb });
        this.notify("disk", `${String(freeMb)} MB are free again; the dispatcher goes on.`);
      }
      return true;
    }
    if (this.diskLowSince === null) {
      this.diskLowSince = this.clock.now();
      this.log.error("too little free space: no session starts until there is more", {
        dir: this.paths.sessions,
        freeMB: freeMb,
        minFreeMB: minMb,
      });
      this.notify(
        "disk",
        `Only ${String(freeMb)} MB are free where the session transcripts are written (${this.paths.sessions}). No session starts until ${String(minMb)} MB are free; running sessions go on. The dispatcher looks again every ${String(DISK_RECHECK_MS / 60_000)} minutes.`,
      );
    }
    this.diskTimer ??= this.clock.delay(DISK_RECHECK_MS, () => {
      this.guard(() => {
        this.diskTimer = null;
        this.pump();
      });
    });
    return false;
  }

  private finish(result: RunResult): void {
    if (this.halted) return;
    this.halted = true;
    this.limitTimer?.cancel();
    this.diskTimer?.cancel();
    for (const run of [...this.workers.values()]) this.settleWorker(run);
    if (this.meta !== null) this.settleMeta(this.meta);
    this.leaveBatches();
    const data = result.detail === undefined ? { reason: result.reason } : { ...result };
    if (result.reason === "done" || result.reason === "stopped")
      this.log.warn("dispatcher stopped", data);
    else this.log.error("dispatcher stopped", data);
    if (result.reason === "done") {
      const sum = totals(this.order);
      this.notify(
        "done",
        `All tasks are done: ${String(this.order.tasks.filter((task) => task.status === "done").length)} done, ${String(sum.sessions)} sessions, ${String(sum.minutes)} min.`,
      );
    } else if (result.reason !== "stopped") {
      this.notify(
        "error",
        `${result.reason}${result.detail === undefined ? "" : `: ${result.detail}`}`,
      );
    }
    this.release();
    this.resolveResult(result);
  }

  /** Run an event handler. A conflict or an internal error ends the run. */
  private guard(run: () => void): void {
    if (this.halted) return;
    try {
      run();
    } catch (error: unknown) {
      if (error instanceof ConflictError) {
        const copy = join(this.paths.runDir, "order.conflict.yaml");
        writeFileSync(copy, formatOrder(this.order));
        this.finish({
          reason: "conflict",
          detail: `${error.message}; the dispatcher's version is in ${copy}`,
        });
        return;
      }
      this.finish({ reason: "error", detail: errorText(error) });
    }
  }

  private save(): void {
    if (liveHashNow(this.paths) !== this.liveHash) throw new ConflictError();
    this.liveHash = writeStored(this.paths, this.order, this.archived);
  }

  /** Paths of the live file and the archive as sessions see them: relative to their directory. */
  private filesShown(): OrderFilesShown {
    const shown = (path: string): string => {
      const rel = relative(this.options.cwd, path);
      return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? path : rel;
    };
    return { live: shown(this.paths.live), archive: shown(this.paths.archive) };
  }

  private missingPlugins(): string[] {
    return [...orderPlugins(this.order)].filter(
      (plugin) =>
        this.options.hosts[plugin] === undefined &&
        !(plugin === CLAUDE_BATCH_PLUGIN && this.options.batchApi !== undefined),
    );
  }

  private host(plugin: string): SessionHost {
    const host = this.options.hosts[plugin];
    if (host === undefined) throw new OrderError(`no model plugin ${plugin}`);
    return host;
  }

  /** A new transcript file in the sessions directory; returns its line writer. */
  private transcript(role: SessionRole | "batch", name: string): (line: string) => void {
    this.sessionSeq += 1;
    const file = join(
      this.paths.sessions,
      `${String(this.sessionSeq).padStart(4, "0")}-${role}-${name.replace(/[^A-Za-z0-9._-]/g, "_")}.log`,
    );
    let broken = false;
    this.log.debug("session transcript", { file });
    return (line: string): void => {
      if (broken) return;
      try {
        appendFileSync(file, `${new Date(this.clock.now()).toISOString()} ${redact(line)}\n`);
      } catch (error: unknown) {
        broken = true;
        this.log.warn("session transcript is not written", { file, error: errorText(error) });
      }
    };
  }

  private request(
    role: SessionRole,
    name: string,
    model: string,
    effort: SessionRequest["effort"],
    prompt: string,
    schema: Record<string, unknown>,
  ): SessionRequest {
    const transcript = this.transcript(role, name);
    for (const line of prompt.split("\n")) transcript(`prompt | ${line}`);
    const antigravity = this.order.settings?.antigravity;
    return {
      ...(antigravity === undefined ? {} : { antigravity }),
      role,
      model,
      effort,
      cwd: this.options.cwd,
      prompt,
      schema,
      disallowedTools: this.disallowedTools,
      niceness: this.niceness,
      transcript,
      onUsage: (window) => {
        this.guard(() => {
          this.onUsage(window);
        });
      },
    };
  }
}

function minutesSince(start: number, now: number): number {
  return Math.round(((now - start) / 60_000) * 10) / 10;
}

/** Turns always; a dollar cost only when the host reported one. */
function withUsage(
  base: { minutes: number },
  usage: SessionUsage | undefined,
): {
  minutes: number;
  turns?: number;
  costUsd?: number;
  tokens?: NonNullable<SessionUsage["tokens"]>;
} {
  if (usage === undefined) return base;
  const cost = usage.costUsd;
  return {
    ...base,
    turns: usage.turns,
    ...(usage.tokens === undefined ? {} : { tokens: usage.tokens }),
    ...(cost === undefined ? {} : { costUsd: Math.round(cost * 10_000) / 10_000 }),
  };
}

function parseReply<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  answer: SessionAnswer,
): T | null {
  const value = answer.structured !== undefined ? answer.structured : jsonValue(answer.text);
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function jsonValue(text: string): unknown {
  const body = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  if (body === "") return undefined;
  try {
    const value: unknown = JSON.parse(body);
    return value;
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function unread(text: string): string {
  const clipped = text.trim().slice(0, 500);
  return clipped === "" ? "the reply is not readable" : `the reply is not readable: ${clipped}`;
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message !== "") return error.message;
  return "the session closed without an answer";
}

/** Read an order and run it to the end in this process. */
export async function runOrder(options: DispatcherOptions): Promise<RunResult> {
  const dispatcher = new Dispatcher(options);
  dispatcher.start();
  const result = await dispatcher.result;
  await dispatcher.drained();
  return result;
}
