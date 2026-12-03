import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BatchApiError,
  type BatchApi,
  type BatchCounts,
  type BatchInfo,
  type BatchRequestLine,
  BatchTally,
  anthropicBatchApi,
  batchApiFromEnv,
  batchEnvProblems,
  checkRequests,
  requestChunks,
} from "../src/batch.ts";
import { orderPaths } from "../src/files.ts";
import { OrderError, type Order, parseOrder, recoverOrder } from "../src/order.ts";
import { readStored } from "../src/store.ts";
import { formatStatus } from "../src/status.ts";
import {
  ScriptedHost,
  cleanTemp,
  done,
  flush,
  orderText,
  started,
  task,
  tempDir,
  tempOrder,
  until,
} from "./helpers.ts";

afterEach(cleanTemp);

function saved(file: string): Order {
  return readStored(orderPaths(file)).order;
}

function statuses(file: string): string[] {
  return saved(file).tasks.map((item) => `${item.id}:${item.status}`);
}

function requestText(ids: readonly string[], model?: string): string {
  return ids
    .map((id) =>
      JSON.stringify({
        custom_id: id,
        params: {
          ...(model === undefined ? {} : { model }),
          max_tokens: 1000,
          messages: [{ role: "user", content: `Read page ${id}.` }],
        },
      }),
    )
    .join("\n");
}

/** A result line as the API returns it. */
interface ResultLine {
  custom_id: string;
  result: { type: keyof Omit<BatchCounts, "processing"> } & Record<string, unknown>;
}

function succeeded(id: string, input = 1_000_000, output = 100_000): ResultLine {
  return {
    custom_id: id,
    result: {
      type: "succeeded",
      message: {
        id: `msg_${id}`,
        model: "claude-opus-5-5",
        content: [{ type: "text", text: `text of ${id}` }],
        usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0 },
      },
    },
  };
}

function errored(id: string): ResultLine {
  return {
    custom_id: id,
    result: {
      type: "errored",
      error: { type: "error", error: { type: "api_error", message: "x" } },
    },
  };
}

const ZERO: BatchCounts = { processing: 0, succeeded: 0, errored: 0, canceled: 0, expired: 0 };

/** A Message Batches API in memory. The test ends batches by hand. */
class FakeBatchApi implements BatchApi {
  readonly created: { id: string; requests: BatchRequestLine[] }[] = [];
  readonly retrieved: string[] = [];
  readonly batches = new Map<string, { info: BatchInfo; results: unknown[] }>();
  /** Errors the next calls throw, in order. */
  readonly failures: BatchApiError[] = [];
  /** Calls of create, counting those still waiting at the gate. */
  creates = 0;
  /** The create call with this number, and those after it, wait for `gate`. */
  gateAt = Infinity;
  gate = new Promise<void>(() => undefined);
  private next = 1;

  constructor(from?: FakeBatchApi) {
    if (from === undefined) return;
    for (const [id, batch] of from.batches) this.batches.set(id, batch);
    this.next = from.next;
  }

  async create(requests: readonly BatchRequestLine[]): Promise<BatchInfo> {
    this.creates += 1;
    if (this.creates >= this.gateAt) await this.gate;
    this.fail();
    const id = `msgbatch_${String(this.next)}`;
    this.next += 1;
    this.created.push({ id, requests: [...requests] });
    const info: BatchInfo = {
      id,
      status: "in_progress",
      counts: { ...ZERO, processing: requests.length },
    };
    this.batches.set(id, { info, results: [] });
    return Promise.resolve(info);
  }

  retrieve(id: string): Promise<BatchInfo> {
    this.retrieved.push(id);
    this.fail();
    const batch = this.batches.get(id);
    if (batch === undefined) return Promise.reject(new BatchApiError("API 404: not found", false));
    return Promise.resolve(batch.info);
  }

  async *results(id: string): AsyncGenerator {
    await Promise.resolve();
    for (const line of this.batches.get(id)?.results ?? []) yield line;
  }

  /** End a batch with these result lines. */
  end(id: string, results: readonly ResultLine[]): void {
    const counts = { ...ZERO };
    for (const line of results) {
      const type = line.result.type;
      counts[type] += 1;
    }
    this.batches.set(id, { info: { id, status: "ended", counts }, results: [...results] });
  }

  private fail(): void {
    const error = this.failures.shift();
    if (error !== undefined) throw error;
  }
}

const BATCH_MODEL = "{ plugin: claude-batch, name: claude-opus-5-5 }";

function batchTask(id: string, extra = ""): string {
  return `  - id: ${id}
    title: Read ${id} in a batch
    model: ${BATCH_MODEL}
    batch: { requests: ${id}.requests.jsonl, results: out/${id}.results.jsonl }
    prompt: Read the pages of ${id}.
${extra}`;
}

/** An order with a batch task `b`, and its requests file. */
function batchOrder(tasks: string, ids: readonly string[], settings = ""): string {
  const file = tempOrder(orderText(tasks, settings));
  writeFileSync(join(dirname(file), "b.requests.jsonl"), `${requestText(ids)}\n`);
  return file;
}

const PAGES = ["p1", "p2", "p3"];
/** About two request lines per batch. */
const SMALL_BATCHES = "settings:\n  pool: 2\n  batch: { maxMB: 0.0002 }\n";

describe("batch tasks in the order file", () => {
  it("needs batch with claude-batch and only there, and no session runs as claude-batch", () => {
    expect(() =>
      parseOrder(orderText(`  - id: b\n    title: B\n    model: ${BATCH_MODEL}\n    prompt: P.\n`)),
    ).toThrow(/tasks.b.batch: a claude-batch task names its requests and results files/);
    expect(() =>
      parseOrder(orderText(task("a", "    batch: { requests: r.jsonl, results: s.jsonl }\n"))),
    ).toThrow(/tasks.a.batch: only for the claude-batch plugin/);
    const planner = orderText(batchTask("b")).replace(
      "planner: { plugin: test, name: big-model, effort: medium }",
      `planner: ${BATCH_MODEL}`,
    );
    expect(() => parseOrder(planner)).toThrow(/planner.plugin: claude-batch runs no session/);
  });

  it("refuses ANTHROPIC_API_KEY as the key variable", () => {
    expect(() =>
      parseOrder(orderText(batchTask("b"), "settings:\n  batch: { keyEnv: ANTHROPIC_API_KEY }\n")),
    ).toThrow(/would also switch Claude Code sessions to API billing/);
    expect(batchEnvProblems({}, undefined)).toEqual([
      "claude-batch: ORDO_ANTHROPIC_KEY is not set",
    ]);
    expect(batchEnvProblems({ MY_KEY: "k" }, { keyEnv: "MY_KEY" })).toEqual([]);
    expect(() => batchApiFromEnv({ ANTHROPIC_API_KEY: "k" })(undefined)).toThrow(OrderError);
  });

  it("leaves a running batch task running when a dispatcher is gone", () => {
    const order = parseOrder(orderText(batchTask("b", "    status: running\n")));
    expect(recoverOrder(order)).toBeNull();
  });
});

describe("request files", () => {
  it("splits requests by size, the same way every time, and goes on after a given line", async () => {
    const file = join(tempDir(), "r.jsonl");
    writeFileSync(file, `${requestText(["a", "b", "c", "d", "e"], "claude-opus-5-5")}\n\n`);
    const lineBytes = Buffer.byteLength(requestText(["a"], "claude-opus-5-5")) + 1;
    const chunks = [];
    for await (const chunk of requestChunks(file, "m", 0, lineBytes * 2)) chunks.push(chunk);
    expect(chunks.map((chunk) => [chunk.first, chunk.lines.map((line) => line.custom_id)])).toEqual(
      [
        [0, ["a", "b"]],
        [2, ["c", "d"]],
        [4, ["e"]],
      ],
    );
    const rest = [];
    for await (const chunk of requestChunks(file, "m", 2, lineBytes * 2)) rest.push(chunk.first);
    expect(rest).toEqual([2, 4]);
    expect(await checkRequests(file, "m")).toBe(5);
  });

  it("fills in a missing model and refuses a bad or repeated line", async () => {
    const file = join(tempDir(), "r.jsonl");
    writeFileSync(file, requestText(["a"]));
    for await (const chunk of requestChunks(file, "claude-opus-5-5", 0, 1e9)) {
      expect(chunk.lines[0]?.params.model).toBe("claude-opus-5-5");
    }
    writeFileSync(file, `${requestText(["a", "a"])}\n`);
    await expect(checkRequests(file, "m")).rejects.toThrow(/line 2 repeats custom_id a/);
    writeFileSync(file, `${requestText(["a"])}\n{"custom_id":"b"}\n`);
    await expect(checkRequests(file, "m")).rejects.toThrow(/line 2 is not a batch request: params/);
    writeFileSync(file, "not json\n");
    await expect(checkRequests(file, "m")).rejects.toThrow(/line 1 is not JSON/);
  });
});

describe("batch prices", () => {
  it("counts tokens and half the standard price, and no cost for a model without a price", () => {
    const tally = new BatchTally();
    tally.add(succeeded("a", 1_000_000, 1_000_000));
    tally.add(errored("b"));
    expect(tally.tokens).toEqual({
      input: 1_000_000,
      output: 1_000_000,
      cacheRead: 0,
      cacheWrite: 0,
    });
    // Opus 5.5: $4 + $20 per million at standard prices, half in a batch.
    expect(tally.costUsd()).toBe(12);
    const cached = new BatchTally();
    cached.add({
      custom_id: "c",
      result: {
        type: "succeeded",
        message: {
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 1_000_000,
            cache_creation_input_tokens: 1_000_000,
          },
        },
      },
    });
    // Reads $0.20, writes 1.25 × $4, halved.
    expect(cached.costUsd()).toBe(2.6);
    const unknown = new BatchTally();
    unknown.add({
      custom_id: "x",
      result: {
        type: "succeeded",
        message: { model: "new-model", usage: { input_tokens: 1, output_tokens: 1 } },
      },
    });
    expect(unknown.costUsd()).toBeUndefined();
    expect([...unknown.unpriced]).toEqual(["new-model"]);
    const priced = new BatchTally({ "new-model": { input: 2, output: 4 } });
    priced.add({
      custom_id: "x",
      result: {
        type: "succeeded",
        message: {
          model: "new-model",
          usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
        },
      },
    });
    expect(priced.costUsd()).toBe(3);
  });
});

describe("anthropicBatchApi", () => {
  interface Call {
    method: string;
    url: string;
    headers: Headers;
    body: string;
  }

  function fakeFetch(reply: (call: Call) => Response): {
    calls: Call[];
    fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  } {
    const calls: Call[] = [];
    return {
      calls,
      fetch: (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const body = typeof init?.body === "string" ? init.body : "";
        const call = {
          method: init?.method ?? "GET",
          url,
          headers: new Headers(init?.headers),
          body,
        };
        calls.push(call);
        return Promise.resolve(reply(call));
      },
    };
  }

  const batchJson = (status: string, resultsUrl: string | null): string =>
    JSON.stringify({
      id: "msgbatch_1",
      type: "message_batch",
      processing_status: status,
      request_counts: {
        processing: status === "ended" ? 0 : 2,
        succeeded: status === "ended" ? 2 : 0,
        errored: 0,
        canceled: 0,
        expired: 0,
      },
      results_url: resultsUrl,
      created_at: "2030-01-01T00:00:00Z",
      expires_at: "2030-01-02T00:00:00Z",
      ended_at: null,
      archived_at: null,
      cancel_initiated_at: null,
    });

  const json = { status: 200, headers: { "content-type": "application/json" } };

  it("creates, looks at and reads a batch through the SDK with the given key", async () => {
    const results = `${JSON.stringify(succeeded("a"))}\n${JSON.stringify(succeeded("b"))}\n`;
    const http = fakeFetch((call) => {
      if (call.method === "POST") return new Response(batchJson("in_progress", null), json);
      if (call.url.endsWith("/results")) return new Response(results, json);
      return new Response(
        batchJson("ended", "https://api.test/v1/messages/batches/msgbatch_1/results"),
        json,
      );
    });
    const api = anthropicBatchApi({
      apiKey: "sk-test-key",
      baseURL: "https://api.test",
      fetch: http.fetch,
    });
    const created = await api.create([
      { custom_id: "a", params: { model: "claude-opus-5-5", max_tokens: 10, messages: [] } },
      { custom_id: "b", params: { model: "claude-opus-5-5", max_tokens: 10, messages: [] } },
    ]);
    expect(created).toEqual({
      id: "msgbatch_1",
      status: "in_progress",
      counts: { processing: 2, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
    });
    const post = http.calls[0];
    expect(post?.url).toBe("https://api.test/v1/messages/batches");
    const auth = `${post?.headers.get("x-api-key") ?? ""} ${post?.headers.get("authorization") ?? ""}`;
    expect(auth).toContain("sk-test-key");
    expect(JSON.parse(post?.body ?? "{}")).toMatchObject({
      requests: [{ custom_id: "a" }, { custom_id: "b" }],
    });
    expect((await api.retrieve("msgbatch_1")).status).toBe("ended");
    const lines = [];
    for await (const line of api.results("msgbatch_1")) lines.push(line);
    expect(lines).toEqual([succeeded("a"), succeeded("b")]);
  });

  it("sends the key from the variable the order names and never ANTHROPIC_API_KEY", async () => {
    const http = fakeFetch(() => new Response(batchJson("in_progress", null), json));
    vi.stubGlobal("fetch", http.fetch);
    try {
      const env = {
        PROJECT_KEY: "sk-named-key",
        ORDO_ANTHROPIC_KEY: "sk-default-key",
        ANTHROPIC_API_KEY: "sk-session-key",
        ORDO_ANTHROPIC_BASE_URL: "https://api.test",
      };
      await batchApiFromEnv(env)({ keyEnv: "PROJECT_KEY" }).retrieve("msgbatch_1");
      await batchApiFromEnv(env)(undefined).retrieve("msgbatch_1");
    } finally {
      vi.unstubAllGlobals();
    }
    const sent = http.calls.map((call) =>
      [...call.headers.entries()].map(([name, value]) => `${name}=${value}`).join(" "),
    );
    expect(sent[0]).toContain("sk-named-key");
    expect(sent[1]).toContain("sk-default-key");
    expect(sent.join(" ")).not.toContain("sk-session-key");
  });

  it("tells an error that may pass from one that will not", async () => {
    let status = 529;
    const http = fakeFetch(
      () =>
        new Response(
          JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "busy" } }),
          { status, headers: { "content-type": "application/json" } },
        ),
    );
    const api = anthropicBatchApi({
      apiKey: "k",
      baseURL: "https://api.test",
      fetch: http.fetch,
      maxRetries: 0,
    });
    await expect(api.retrieve("msgbatch_1")).rejects.toMatchObject({
      name: "BatchApiError",
      retry: true,
    });
    status = 400;
    await expect(api.retrieve("msgbatch_1")).rejects.toMatchObject({
      name: "BatchApiError",
      retry: false,
    });
  });
});

describe("dispatcher: batch tasks", () => {
  it("sends the requests in batches, writes the ids, waits, writes the results and hands in the cost", async () => {
    const file = batchOrder(
      `${batchTask("b")}${task("after-b", "    after: [b]\n")}`,
      PAGES,
      SMALL_BATCHES,
    );
    const api = new FakeBatchApi();
    const h = await started(file, { batchApi: () => api });
    await until(() => api.created.length === 2, "two batches");
    await flush();
    expect(api.created.map((item) => item.requests.map((line) => line.custom_id))).toEqual([
      ["p1", "p2"],
      ["p3"],
    ]);
    const live = saved(file).tasks[0];
    expect(live?.status).toBe("running");
    expect(live?.batch?.submitted?.map(({ id, first, count }) => ({ id, first, count }))).toEqual([
      { id: "msgbatch_1", first: 0, count: 2 },
      { id: "msgbatch_2", first: 2, count: 1 },
    ]);
    expect(h.host.sessions).toHaveLength(0);
    // The first look comes right after sending, then after 1 minute, then after 2 more.
    await until(() => api.retrieved.length === 2, "the first look");
    expect(h.dispatcher.status().running).toEqual([
      {
        id: "b",
        title: "Read b in a batch",
        minutes: 0,
        note: "message batch: 0 succeeded, 0 errored, 0 canceled, 0 expired, 3 processing",
      },
    ]);
    api.end("msgbatch_1", [succeeded("p2"), succeeded("p1")]);
    await h.clock.advanceMinutes(1);
    await until(() => api.retrieved.length === 4, "a second look");
    expect(statuses(file)).toEqual(["b:running", "after-b:pending"]);
    api.end("msgbatch_2", [errored("p3")]);
    await h.clock.advanceMinutes(2);
    // A batch that has ended is not looked at again.
    await until(() => api.retrieved.length === 5, "a third look");
    await until(() => statuses(file)[0] === "b:done", "the batch task to end");
    const results = join(dirname(file), "out", "b.results.jsonl");
    expect(
      readFileSync(results, "utf8")
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line)),
    ).toEqual([succeeded("p2"), succeeded("p1"), errored("p3")]);
    const report = saved(file).tasks.find((item) => item.id === "b")?.report;
    expect(report).toMatchObject({
      costUsd: 6,
      tokens: { input: 2_000_000, output: 200_000, cacheRead: 0, cacheWrite: 0 },
      minutes: 3,
      note: "1 request(s) did not succeed; the results file has their custom_id and result.type.",
    });
    expect(report?.summary).toContain("msgbatch_1, msgbatch_2 ended: 2 succeeded, 1 errored");
    await flush();
    expect(h.host.lastOpen().request.role).toBe("worker");
    const status = h.dispatcher.status();
    expect(status.totals).toEqual({
      minutes: 0,
      costUsd: 6,
      sessions: 0,
      batchTasks: 1,
      batchCostUsd: 6,
    });
    expect(formatStatus(status, h.clock.now())).toContain(
      "batch tasks: 1, $6.00 billed at batch prices",
    );
  });

  it("waits for the batches a stopped dispatcher sent, without sending them again", async () => {
    const file = batchOrder(batchTask("b"), PAGES, SMALL_BATCHES);
    const api = new FakeBatchApi();
    let release: () => void = () => undefined;
    api.gateAt = 2;
    api.gate = new Promise((resolve) => {
      release = resolve;
    });
    const first = await started(file, { batchApi: () => api });
    // The second batch is being created when the owner stops.
    await until(() => api.creates === 2, "the second create");
    expect(saved(file).tasks[0]?.batch?.submitted?.length).toBe(1);
    first.dispatcher.stop();
    expect((await first.dispatcher.result).reason).toBe("stopped");
    expect(statuses(file)).toEqual(["b:running"]);
    // A batch the API created after the stop is still written down.
    release();
    await until(() => saved(file).tasks[0]?.batch?.submitted?.length === 2, "the late id saved");

    const again = new FakeBatchApi(api);
    const second = await started(file, { batchApi: () => again });
    await until(() => again.retrieved.length === 2, "the first look after the restart");
    expect(again.created).toHaveLength(0);
    again.end("msgbatch_1", [succeeded("p1"), succeeded("p2")]);
    again.end("msgbatch_2", [succeeded("p3")]);
    await second.clock.advanceMinutes(1);
    expect((await second.dispatcher.result).reason).toBe("done");
    expect(again.retrieved).toEqual(["msgbatch_1", "msgbatch_2", "msgbatch_1", "msgbatch_2"]);
    expect(again.created).toHaveLength(0);
  });

  it("sends only the lines no recorded batch holds when a dispatcher died while sending", async () => {
    const file = batchOrder(batchTask("b"), PAGES, SMALL_BATCHES);
    const api = new FakeBatchApi();
    // The second create never returns: as if the process died while sending it.
    api.gateAt = 2;
    const first = await started(file, { batchApi: () => api });
    await until(() => api.creates === 2, "the second create");
    first.dispatcher.stop();
    await first.dispatcher.result;
    const again = new FakeBatchApi(api);
    const second = await started(file, { batchApi: () => again });
    await until(() => again.created.length === 1, "the rest sent");
    expect(again.created[0]?.requests.map((line) => line.custom_id)).toEqual(["p3"]);
    expect(saved(file).tasks[0]?.batch?.submitted?.map((item) => item.id)).toEqual([
      "msgbatch_1",
      "msgbatch_2",
    ]);
    second.dispatcher.stop();
  });

  it("fails the task and replans when no request succeeded", async () => {
    const file = batchOrder(batchTask("b"), ["p1"]);
    const api = new FakeBatchApi();
    const h = await started(file, { batchApi: () => api });
    await until(() => api.created.length === 1, "the batch");
    api.end("msgbatch_1", [{ custom_id: "p1", result: { type: "expired" } }]);
    await h.clock.advanceMinutes(1);
    await until(() => h.host.sessions.length === 1, "the planner");
    expect(statuses(file)).toEqual(["b:failed"]);
    const planner = h.host.lastOpen();
    expect(planner.request.role).toBe("planner");
    expect(planner.request.prompt).toContain(
      "No request of the batch succeeded: 0 succeeded, 0 errored, 0 canceled, 1 expired.",
    );
    expect(planner.request.prompt).toContain("A task with plugin claude-batch runs no session.");
  });

  it("tries again while an error may pass, and fails on one that will not", async () => {
    const file = batchOrder(batchTask("b"), ["p1"]);
    const api = new FakeBatchApi();
    api.failures.push(new BatchApiError("API 529: overloaded", true));
    const h = await started(file, { batchApi: () => api });
    await until(() => api.failures.length === 0, "the first try");
    await flush();
    expect(api.created).toHaveLength(0);
    await h.clock.advanceMinutes(1);
    await until(() => api.created.length === 1, "the batch after a retry");
    api.failures.push(new BatchApiError("API 404: not found", false));
    await h.clock.advanceMinutes(1);
    await until(() => statuses(file)[0] === "b:failed", "the task to fail");
    expect(saved(file).tasks[0]?.report?.summary).toBe(
      "API 404: not found (batches sent: msgbatch_1)",
    );
  });

  it("tells the owner once when a batch waits long", async () => {
    const file = batchOrder(
      batchTask("b"),
      ["p1"],
      "settings:\n  batch: { warnMinutes: 30, pollMinutes: 10 }\n",
    );
    const api = new FakeBatchApi();
    const h = await started(file, { batchApi: () => api });
    await until(() => api.created.length === 1, "the batch");
    await h.clock.advanceMinutes(29);
    expect(h.notifier.notices).toEqual([]);
    await h.clock.advanceMinutes(60);
    expect(h.notifier.notices.map((notice) => notice.kind)).toEqual(["batch"]);
    expect(h.notifier.notices[0]?.text).toContain("Task b (Read b in a batch) has waited 30 min");
  });

  it("fails a batch task at once when the key is missing, and refuses to start with batches waiting", async () => {
    const file = batchOrder(batchTask("b"), ["p1"]);
    const noKey = (): never => {
      throw new OrderError("claude-batch: ORDO_ANTHROPIC_KEY is not set");
    };
    const h = await started(file, { batchApi: noKey });
    expect(statuses(file)).toEqual(["b:failed"]);
    expect(h.host.lastOpen().request.role).toBe("planner");
    h.dispatcher.stop();
    await h.dispatcher.result;

    const waiting = batchOrder(
      batchTask(
        "b",
        "    status: running\n    batch: { requests: b.requests.jsonl, results: r.jsonl, submitted: [{ id: msgbatch_9, first: 0, count: 1, at: '2030-01-01T00:00:00Z' }] }\n",
      ).replace(/ {4}batch: \{ requests: b.requests.jsonl, results: out\/b.results.jsonl \}\n/, ""),
      ["p1"],
    );
    await expect(started(waiting, { batchApi: noKey })).rejects.toThrow(
      /ORDO_ANTHROPIC_KEY is not set/,
    );
  });

  it("holds no session slot: a pause waits for workers only, and the batch ends while paused", async () => {
    const file = batchOrder(
      `${batchTask("b")}${task("a")}${task("c")}`,
      ["p1"],
      "settings:\n  pool: 3\n  limits: { test: 1 }\n",
    );
    const api = new FakeBatchApi();
    const h = await started(file, { batchApi: () => api, hosts: { spare: new ScriptedHost() } });
    await until(() => api.created.length === 1, "the batch");
    expect(statuses(file)).toEqual(["b:running", "a:running", "c:pending"]);
    h.dispatcher.pause(true);
    h.host.answer(done());
    await flush();
    expect(h.dispatcher.status().mode).toBe("paused");
    api.end("msgbatch_1", [succeeded("p1")]);
    await h.clock.advanceMinutes(1);
    await until(() => statuses(file).includes("b:done"), "the batch to end");
    expect(statuses(file)).toEqual(["a:done", "b:done", "c:pending"]);
    expect(existsSync(join(dirname(file), "out", "b.results.jsonl"))).toBe(true);
  });
});
