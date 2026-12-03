// The `claude-batch` tasks: a requests file sent as Anthropic Message Batches, waited for, and
// the results written to a file. No session runs: the dispatcher only sends, looks and writes.
// The batch ids go into the live file as they are created, so a dispatcher started again waits
// for the same batches instead of sending the requests twice.
import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import {
  type BatchSettings,
  DEFAULT_BATCH_KEY_ENV,
  type ModelPrice,
  OrderError,
  type SubmittedBatch,
  type TaskReport,
} from "./order.ts";
import { type Clock, type Timer } from "./session.ts";

/** Defaults of `settings.batch`. */
export const BATCH_DEFAULTS = { warnMinutes: 180, pollMinutes: 10, maxMB: 100 } as const;
/** The API takes at most this many requests in one batch. */
export const MAX_BATCH_REQUESTS = 100_000;
/** The first look at a batch, and the first wait after an error that may pass. */
const FIRST_POLL_MS = 60_000;
const MB = 1024 * 1024;

/** One line of the requests file: a Message Batches request. `params` is passed as it is. */
export const BatchRequestLine = z.looseObject({
  custom_id: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/, "custom_id: 1 to 64 letters, digits, '_' or '-'"),
  params: z.looseObject({ model: z.string().min(1).optional() }),
});
export type BatchRequestLine = z.infer<typeof BatchRequestLine>;

export interface BatchCounts {
  processing: number;
  succeeded: number;
  errored: number;
  canceled: number;
  expired: number;
}

export interface BatchInfo {
  id: string;
  /** `in_progress`, `canceling` or `ended`. */
  status: string;
  counts: BatchCounts;
}

/** The part of the Message Batches API the dispatcher uses. Tests pass their own. */
export interface BatchApi {
  create(requests: readonly BatchRequestLine[]): Promise<BatchInfo>;
  retrieve(id: string): Promise<BatchInfo>;
  /** The result lines of an ended batch, as the API returns them. */
  results(id: string): AsyncIterable<unknown>;
}

/**
 * A call that failed. `retry`: it may pass later (a connection error, a rate limit, a server
 * error), so the dispatcher waits and tries again instead of failing the task.
 */
export class BatchApiError extends Error {
  readonly retry: boolean;

  constructor(message: string, retry: boolean) {
    super(message);
    this.name = "BatchApiError";
    this.retry = retry;
  }
}

export interface AnthropicBatchOptions {
  apiKey: string;
  /** Defaults to `https://api.anthropic.com`; ANTHROPIC_BASE_URL is not read. */
  baseURL?: string;
  /** HTTP. Tests pass their own. */
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Retries of one call inside the SDK; the dispatcher retries on top. */
  maxRetries?: number;
}

/** The Message Batches API through the official SDK. */
export function anthropicBatchApi(options: AnthropicBatchOptions): BatchApi {
  const client = new Anthropic({
    apiKey: options.apiKey,
    // Without these the SDK would read ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL, which
    // belong to Claude Code sessions, not to the batch key.
    authToken: null,
    baseURL: options.baseURL ?? "https://api.anthropic.com",
    maxRetries: options.maxRetries ?? 2,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const info = (batch: Anthropic.Messages.MessageBatch): BatchInfo => ({
    id: batch.id,
    status: batch.processing_status,
    counts: { ...batch.request_counts },
  });
  return {
    async create(requests) {
      return info(
        await call(() =>
          client.messages.batches.create({
            // Each line passed BatchRequestLine; its params go to the API as the owner wrote
            // them, and the API judges them.
            requests: requests as unknown as Anthropic.Messages.BatchCreateParams.Request[],
          }),
        ),
      );
    },
    async retrieve(id) {
      return info(await call(() => client.messages.batches.retrieve(id)));
    },
    async *results(id) {
      const stream = await call(() => client.messages.batches.results(id));
      try {
        for await (const line of stream) yield line;
      } catch (error: unknown) {
        throw apiError(error);
      }
    },
  };
}

async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error: unknown) {
    throw apiError(error);
  }
}

function apiError(error: unknown): BatchApiError {
  if (error instanceof Anthropic.APIConnectionError) {
    return new BatchApiError(`no connection: ${error.message}`, true);
  }
  if (error instanceof Anthropic.APIError) {
    const given: unknown = error.status;
    const status = typeof given === "number" ? given : undefined;
    const retry =
      status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;
    return new BatchApiError(`API ${String(status ?? "error")}: ${error.message}`, retry);
  }
  return new BatchApiError(error instanceof Error ? error.message : "the call failed", false);
}

/** The environment variable the key is read from: the order's choice, else ORDO_ANTHROPIC_KEY. */
export function batchKeyEnv(settings: BatchSettings | undefined): string {
  return settings?.keyEnv ?? DEFAULT_BATCH_KEY_ENV;
}

/**
 * The `batchApi` a dispatcher takes: the key from the environment variable the order names, or
 * ORDO_ANTHROPIC_KEY. ORDO_ANTHROPIC_BASE_URL overrides the host.
 */
export function batchApiFromEnv(
  env: NodeJS.ProcessEnv,
): (settings: BatchSettings | undefined) => BatchApi {
  return (settings) => {
    const problems = batchEnvProblems(env, settings);
    if (problems.length > 0) throw new OrderError(problems.join("\n"));
    const base = env.ORDO_ANTHROPIC_BASE_URL;
    return anthropicBatchApi({
      apiKey: env[batchKeyEnv(settings)] ?? "",
      ...(base === undefined || base === "" ? {} : { baseURL: base }),
    });
  };
}

/** What stops a batch task before any call. Empty when the key is there. */
export function batchEnvProblems(
  env: NodeJS.ProcessEnv,
  settings: BatchSettings | undefined,
): string[] {
  const name = batchKeyEnv(settings);
  const key = env[name];
  return key === undefined || key === "" ? [`claude-batch: ${name} is not set`] : [];
}

/**
 * Standard prices, dollars per million tokens, as published when this was written. A batch
 * costs half. `settings.batch.prices` adds models or overrides these.
 */
export const STANDARD_PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-mythos-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50 },
  "claude-mythos-5-1": { input: 10, output: 50 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-haiku-4-5": { input: 1, output: 5 },
};

export const BATCH_DISCOUNT = 0.5;

export interface TokenCount {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const Usage = z.looseObject({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_creation_input_tokens: z.number().nullish(),
  cache_read_input_tokens: z.number().nullish(),
  cache_creation: z
    .looseObject({
      ephemeral_5m_input_tokens: z.number().nullish(),
      ephemeral_1h_input_tokens: z.number().nullish(),
    })
    .nullish(),
});

const ResultLine = z.looseObject({
  custom_id: z.string(),
  result: z.looseObject({
    type: z.string(),
    message: z.looseObject({ model: z.string(), usage: Usage }).optional(),
  }),
});

function priceOf(
  model: string,
  prices: Readonly<Record<string, ModelPrice>> | undefined,
): ModelPrice | undefined {
  const bare = model.replace(/-\d{8}$/, "");
  return prices?.[model] ?? prices?.[bare] ?? STANDARD_PRICES[model] ?? STANDARD_PRICES[bare];
}

/** Adds up tokens and the cost at batch prices over result lines. */
export class BatchTally {
  readonly tokens: TokenCount = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  /** Dollars at batch prices, over the lines whose model has a price. */
  cost = 0;
  /** Models of succeeded lines that have no price. */
  readonly unpriced = new Set<string>();
  private readonly prices: Readonly<Record<string, ModelPrice>> | undefined;

  constructor(prices?: Readonly<Record<string, ModelPrice>>) {
    this.prices = prices;
  }

  add(line: unknown): void {
    const parsed = ResultLine.safeParse(line);
    if (!parsed.success) return;
    const message = parsed.data.result.message;
    if (parsed.data.result.type !== "succeeded" || message === undefined) return;
    const usage = message.usage;
    const write1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    const writeAll = usage.cache_creation_input_tokens ?? 0;
    const write5m = usage.cache_creation?.ephemeral_5m_input_tokens ?? writeAll - write1h;
    const read = usage.cache_read_input_tokens ?? 0;
    this.tokens.input += usage.input_tokens;
    this.tokens.output += usage.output_tokens;
    this.tokens.cacheRead += read;
    this.tokens.cacheWrite += write5m + write1h;
    const price = priceOf(message.model, this.prices);
    if (price === undefined) {
      this.unpriced.add(message.model);
      return;
    }
    const dollars =
      usage.input_tokens * price.input +
      usage.output_tokens * price.output +
      read * (price.cacheRead ?? price.input * 0.1) +
      write5m * (price.cacheWrite ?? price.input * 1.25) +
      write1h * price.input * 2;
    this.cost += (dollars / 1_000_000) * BATCH_DISCOUNT;
  }

  merge(other: BatchTally): void {
    this.tokens.input += other.tokens.input;
    this.tokens.output += other.tokens.output;
    this.tokens.cacheRead += other.tokens.cacheRead;
    this.tokens.cacheWrite += other.tokens.cacheWrite;
    this.cost += other.cost;
    for (const model of other.unpriced) this.unpriced.add(model);
  }

  /** Dollars, or undefined when a model had no price: a part would be missing. */
  costUsd(): number | undefined {
    return this.unpriced.size > 0 ? undefined : Math.round(this.cost * 10_000) / 10_000;
  }
}

/** Non-empty lines of a text file, read in pieces: a requests file may not fit in a string. */
export async function* fileLines(file: string): AsyncGenerator<string> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(MB);
    let parts: Buffer[] = [];
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      let chunk = buffer.subarray(0, bytesRead);
      for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10)) {
        parts.push(chunk.subarray(0, at));
        const line = Buffer.concat(parts).toString("utf8").trim();
        parts = [];
        if (line !== "") yield line;
        chunk = chunk.subarray(at + 1);
      }
      if (chunk.length > 0) parts.push(Buffer.from(chunk));
    }
    const last = Buffer.concat(parts).toString("utf8").trim();
    if (last !== "") yield last;
  } finally {
    await handle.close();
  }
}

/** A request line, checked. `model` fills in a missing `params.model`. */
export function requestLine(text: string, index: number, model: string): BatchRequestLine {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`request line ${String(index + 1)} is not JSON`);
  }
  const parsed = BatchRequestLine.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where =
      issue === undefined ? "" : `${issue.path.map(String).join(".")}: ${issue.message}`;
    throw new Error(`request line ${String(index + 1)} is not a batch request: ${where}`);
  }
  const line = parsed.data;
  if (line.params.model === undefined) line.params = { ...line.params, model };
  return line;
}

/** Check every line of a requests file before the first batch goes out. Returns the count. */
export async function checkRequests(file: string, model: string): Promise<number> {
  const ids = new Set<string>();
  let index = 0;
  for await (const text of fileLines(file)) {
    const line = requestLine(text, index, model);
    if (ids.has(line.custom_id)) {
      throw new Error(`request line ${String(index + 1)} repeats custom_id ${line.custom_id}`);
    }
    ids.add(line.custom_id);
    index += 1;
  }
  return index;
}

export interface RequestChunk {
  /** Index of the first line in the file. */
  first: number;
  lines: BatchRequestLine[];
}

/**
 * The request lines from `skip` on, in chunks of at most `maxBytes` and `maxRequests`. The same
 * file always gives the same chunks, so a restart can go on after the chunks already sent.
 */
export async function* requestChunks(
  file: string,
  model: string,
  skip: number,
  maxBytes: number,
  maxRequests = MAX_BATCH_REQUESTS,
): AsyncGenerator<RequestChunk> {
  let index = 0;
  let chunk: RequestChunk = { first: skip, lines: [] };
  let bytes = 0;
  for await (const text of fileLines(file)) {
    const at = index;
    index += 1;
    if (at < skip) continue;
    const size = Buffer.byteLength(text) + 1;
    if (chunk.lines.length > 0 && (bytes + size > maxBytes || chunk.lines.length >= maxRequests)) {
      yield chunk;
      chunk = { first: at, lines: [] };
      bytes = 0;
    }
    chunk.lines.push(requestLine(text, at, model));
    bytes += size;
  }
  if (chunk.lines.length > 0) yield chunk;
}

export interface BatchJobInput {
  api: BatchApi;
  clock: Clock;
  /** Absolute paths. */
  requests: string;
  results: string;
  /** The task's model name: fills in a request without `params.model`. */
  model: string;
  /** Batches sent before, from the live file. */
  submitted: readonly SubmittedBatch[];
  settings: BatchSettings | undefined;
  /** A batch was created: write its id down before anything else happens. */
  onSubmitted(batch: SubmittedBatch): void;
  /** Counts of all batches each time they are looked at. */
  onProgress?(counts: BatchCounts): void;
  log: (line: string) => void;
}

export interface BatchOutcome {
  ids: string[];
  counts: BatchCounts;
  tokens: TokenCount;
  costUsd: number | undefined;
  unpriced: string[];
}

export interface BatchJob {
  readonly finished: Promise<BatchOutcome>;
  /** Stop sending and looking. Batches already sent go on; nothing is cancelled. */
  close(): void;
}

/** Closed by the dispatcher. */
export class BatchClosed extends Error {
  constructor() {
    super("the batch job was closed");
    this.name = "BatchClosed";
  }
}

const EMPTY_COUNTS: BatchCounts = {
  processing: 0,
  succeeded: 0,
  errored: 0,
  canceled: 0,
  expired: 0,
};

export function addCounts(a: BatchCounts, b: BatchCounts): BatchCounts {
  return {
    processing: a.processing + b.processing,
    succeeded: a.succeeded + b.succeeded,
    errored: a.errored + b.errored,
    canceled: a.canceled + b.canceled,
    expired: a.expired + b.expired,
  };
}

export function countsText(counts: BatchCounts): string {
  return `${String(counts.succeeded)} succeeded, ${String(counts.errored)} errored, ${String(counts.canceled)} canceled, ${String(counts.expired)} expired${counts.processing > 0 ? `, ${String(counts.processing)} processing` : ""}`;
}

/**
 * Send what is not sent yet, look at the batches with a growing pause until all have ended,
 * then write their results into the results file (through a temporary file, so a reader never
 * sees half of it). An error that may pass is retried; any other rejects `finished`.
 */
export function runBatchJob(input: BatchJobInput): BatchJob {
  const { api, clock, log } = input;
  const settings = input.settings;
  const maxPoll = (settings?.pollMinutes ?? BATCH_DEFAULTS.pollMinutes) * 60_000;
  const maxBytes = Math.floor((settings?.maxMB ?? BATCH_DEFAULTS.maxMB) * MB);
  let closed = false;
  let timer: Timer | null = null;
  let wake: (() => void) | null = null;

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      wake = resolve;
      timer = clock.delay(ms, () => {
        timer = null;
        wake = null;
        resolve();
      });
    });
  const alive = (): void => {
    if (closed) throw new BatchClosed();
  };
  /** Run a call; wait and try again while its error may pass. */
  const retrying = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
    let wait = FIRST_POLL_MS;
    for (;;) {
      alive();
      try {
        return await run();
      } catch (error: unknown) {
        if (!(error instanceof BatchApiError) || !error.retry) throw error;
        log(
          `${what} failed, trying again in ${String(Math.round(wait / 1000))} s: ${error.message}`,
        );
        await sleep(wait);
        wait = Math.min(wait * 2, maxPoll);
      }
    }
  };

  const main = async (): Promise<BatchOutcome> => {
    const submitted = [...input.submitted];
    if (submitted.length === 0) {
      const count = await checkRequests(input.requests, input.model);
      if (count === 0) throw new Error(`${input.requests} holds no requests`);
      log(`requests checked: ${String(count)} lines in ${input.requests}`);
    } else {
      log(
        `resuming: ${String(submitted.length)} batch(es) sent before: ${submitted.map((b) => b.id).join(", ")}`,
      );
    }
    const next = Math.max(0, ...submitted.map((batch) => batch.first + batch.count));
    for await (const chunk of requestChunks(input.requests, input.model, next, maxBytes)) {
      alive();
      const created = await retrying("create", () => api.create(chunk.lines));
      const entry: SubmittedBatch = {
        id: created.id,
        first: chunk.first,
        count: chunk.lines.length,
        at: new Date(clock.now()).toISOString(),
      };
      submitted.push(entry);
      log(
        `batch created id=${entry.id} lines=${String(entry.first + 1)}..${String(entry.first + entry.count)}`,
      );
      input.onSubmitted(entry);
    }
    if (submitted.length === 0) throw new Error(`${input.requests} holds no requests`);

    const ended = new Map<string, BatchInfo>();
    let wait = FIRST_POLL_MS;
    for (;;) {
      const now = new Map(ended);
      for (const batch of submitted) {
        if (ended.has(batch.id)) continue;
        const info = await retrying("retrieve", () => api.retrieve(batch.id));
        now.set(batch.id, info);
        if (info.status === "ended") ended.set(batch.id, info);
      }
      const counts = [...now.values()].reduce(
        (sum, info) => addCounts(sum, info.counts),
        EMPTY_COUNTS,
      );
      log(
        `look: ${String(ended.size)}/${String(submitted.length)} batch(es) ended; ${countsText(counts)}`,
      );
      input.onProgress?.(counts);
      if (ended.size === submitted.length) break;
      await sleep(wait);
      alive();
      wait = Math.min(wait * 2, maxPoll);
    }

    const tally = new BatchTally(settings?.prices);
    mkdirSync(dirname(input.results), { recursive: true });
    const tmp = `${input.results}.${String(process.pid)}.tmp`;
    const fd = openSync(tmp, "w");
    let written = 0;
    try {
      for (const batch of submitted) {
        await retrying("results", async () => {
          // A retry writes this batch again from where it started, over the failed attempt.
          const start = written;
          const part = new BatchTally(settings?.prices);
          try {
            for await (const line of api.results(batch.id)) {
              alive();
              const text = Buffer.from(`${JSON.stringify(line)}\n`);
              writeSync(fd, text, 0, text.length, written);
              written += text.length;
              part.add(line);
            }
            tally.merge(part);
          } catch (error: unknown) {
            written = start;
            throw error;
          }
        });
      }
      // A retried batch may have left a longer tail; keep only what was counted.
      ftruncateSync(fd, written);
      closeSync(fd);
    } catch (error: unknown) {
      closeSync(fd);
      rmSync(tmp, { force: true });
      throw error;
    }
    renameSync(tmp, input.results);
    const counts = [...ended.values()].reduce(
      (sum, info) => addCounts(sum, info.counts),
      EMPTY_COUNTS,
    );
    log(`results written to ${input.results}: ${countsText(counts)}`);
    return {
      ids: submitted.map((batch) => batch.id),
      counts,
      tokens: tally.tokens,
      costUsd: tally.costUsd(),
      unpriced: [...tally.unpriced],
    };
  };

  const finished = main();
  finished.catch(() => undefined);
  return {
    finished,
    close() {
      if (closed) return;
      closed = true;
      const cancel: Timer | null = timer;
      cancel?.cancel();
      const resolve: (() => void) | null = wake;
      wake = null;
      resolve?.();
    },
  };
}

/** What a batch task hands in: counts, tokens and the cost at batch prices. */
export function batchReport(
  outcome: BatchOutcome,
  results: string,
  minutes: number,
): { done: boolean; report: TaskReport } {
  const { counts } = outcome;
  const done = counts.succeeded > 0;
  const priced =
    outcome.unpriced.length === 0
      ? ""
      : ` No price for ${outcome.unpriced.join(", ")}: set settings.batch.prices to count the cost.`;
  const summary = `Message batch(es) ${outcome.ids.join(", ")} ended: ${countsText(counts)}. Results in ${results}.${priced}`;
  const report: TaskReport = {
    summary,
    proposal: "",
    minutes,
    tokens: outcome.tokens,
    ...(outcome.costUsd === undefined ? {} : { costUsd: outcome.costUsd }),
  };
  const lost = counts.errored + counts.canceled + counts.expired;
  if (done && lost > 0) {
    report.note = `${String(lost)} request(s) did not succeed; the results file has their custom_id and result.type.`;
  }
  return { done, report };
}
