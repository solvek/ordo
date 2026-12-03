import { afterEach, describe, expect, it } from "vitest";
import { orderPaths } from "../src/files.ts";
import {
  type Order,
  applyPlan,
  claimsFit,
  continueTask,
  heldClaims,
  parseOrder,
  taskClaims,
} from "../src/order.ts";
import { plannerPrompt } from "../src/prompts.ts";
import { DEFAULT_MINUTES } from "../src/order.ts";
import { readStored } from "../src/store.ts";
import {
  ScriptedHost,
  cleanTemp,
  done,
  flush,
  orderText,
  started,
  task,
  tempOrder,
} from "./helpers.ts";

afterEach(cleanTemp);

function statuses(file: string): string[] {
  return readStored(orderPaths(file)).order.tasks.map((item) => `${item.id}:${item.status}`);
}

const OTHER = "{ plugin: other, name: other-model }";

function otherTask(id: string, extra = ""): string {
  return `  - id: ${id}
    title: Index ${id}
    model: ${OTHER}
    prompt: Index ${id} of the fictional book.
${extra}`;
}

describe("limits in the order file", () => {
  it("reads limits and resources, and an order without them as before", () => {
    const order = parseOrder(
      orderText(
        task("a", "    resources: [images]\n"),
        "settings:\n  pool: 4\n  limits: { test: 2, images: 1 }\n",
      ),
    );
    expect(order.settings?.limits).toEqual({ test: 2, images: 1 });
    expect(order.tasks[0]?.resources).toEqual(["images"]);
    const plain = parseOrder(orderText(task("a")));
    expect(plain.settings).toBeUndefined();
    expect(plain.tasks[0]?.resources).toBeUndefined();
  });

  it("refuses a resource the limits do not name, and a limit that is not a whole number ≥ 1", () => {
    expect(() =>
      parseOrder(
        orderText(task("a", "    resources: [imges]\n"), "settings:\n  limits: { images: 1 }\n"),
      ),
    ).toThrow(/tasks.a.resources: imges has no limit in settings.limits/);
    expect(() => parseOrder(orderText(task("a"), "settings:\n  limits: { images: 0 }\n"))).toThrow(
      /settings.limits.images/,
    );
    expect(() =>
      parseOrder(orderText(task("a"), "settings:\n  limits: { images: 1.5 }\n")),
    ).toThrow(/settings.limits.images/);
  });

  it("does not hold a task that already ran to the limits of today", () => {
    const order = parseOrder(
      orderText(
        task(
          "a",
          "    resources: [gone]\n    status: done\n    report: { summary: s, proposal: '' }\n",
        ),
      ),
    );
    expect(order.tasks[0]?.resources).toEqual(["gone"]);
  });

  it("counts what running tasks hold", () => {
    const order = parseOrder(
      orderText(
        `${task("a", "    resources: [images]\n    status: running\n")}${task("b")}`,
        "settings:\n  limits: { images: 1, test: 2 }\n",
      ),
    );
    const held = heldClaims(order);
    expect(held).toEqual(
      new Map([
        ["test", 1],
        ["images", 1],
      ]),
    );
    const b = order.tasks[1];
    if (b === undefined) throw new Error("no task b");
    expect(taskClaims(b)).toEqual(["test"]);
    expect(claimsFit(taskClaims(b), held, order.settings?.limits)).toBe(true);
    expect(claimsFit(["test", "images"], held, order.settings?.limits)).toBe(false);
    expect(claimsFit(["unlimited"], held, order.settings?.limits)).toBe(true);
  });

  it("keeps resources through a planner patch and a continuation, and shows them to the planner", () => {
    const order: Order = parseOrder(
      orderText(`${task("a")}${task("b")}`, "settings:\n  limits: { images: 1, test: 2 }\n"),
    );
    const next = applyPlan(
      order,
      {
        upsert: [
          {
            id: "b",
            title: "Crop b",
            model: { plugin: "test", name: "small-model" },
            resources: ["images"],
            prompt: "Crop b.",
          },
        ],
      },
      0,
    );
    expect(next.tasks[1]?.resources).toEqual(["images"]);
    const cont = continueTask(next, "b");
    expect(cont.order.tasks.find((item) => item.id === "b-cont")?.resources).toEqual(["images"]);
    const prompt = plannerPrompt({
      order: next,
      runAs: next.planner,
      items: [{ reason: "proposal", task: "a", text: "crop" }],
      minutes: DEFAULT_MINUTES,
      pool: 3,
      files: { live: "order.live.yaml", archive: "order.archive" },
    });
    expect(prompt).toContain(
      "Limits: at most this many running tasks hold a name at once: images 1, test 2.",
    );
    expect(prompt).toContain("  resources: [images]");
  });

  it("refuses a planner patch that names a resource without a limit", () => {
    const order = parseOrder(orderText(task("a"), "settings:\n  limits: { images: 1 }\n"));
    expect(() =>
      applyPlan(
        order,
        {
          upsert: [
            {
              id: "a",
              title: "Crop a",
              model: { plugin: "test", name: "small-model" },
              resources: ["bank"],
              prompt: "Crop a.",
            },
          ],
        },
        0,
      ),
    ).toThrow(/bank has no limit/);
  });
});

describe("dispatcher: limits", () => {
  it("runs at most the limit of a plugin, and other plugins beside it", async () => {
    const file = tempOrder(
      orderText(
        `${task("a")}${task("b")}${otherTask("c")}`,
        "settings:\n  pool: 3\n  limits: { test: 1 }\n",
      ),
    );
    const other = new ScriptedHost();
    const h = await started(file, { hosts: { other } });
    expect(statuses(file)).toEqual(["a:running", "b:pending", "c:running"]);
    h.host.answer(done());
    await flush();
    expect(statuses(file)).toEqual(["a:done", "b:running", "c:running"]);
    h.host.answer(done());
    other.answer(done());
    expect((await h.dispatcher.result).reason).toBe("done");
  });

  it("lets one task at a time hold a resource, and tasks without it go on", async () => {
    const file = tempOrder(
      orderText(
        `${task("a", "    resources: [images]\n")}${task("b", "    resources: [images, bank]\n")}${task("c")}`,
        "settings:\n  pool: 3\n  limits: { images: 1, bank: 1 }\n",
      ),
    );
    const h = await started(file);
    expect(statuses(file)).toEqual(["a:running", "b:pending", "c:running"]);
    h.host.answer(done(), h.host.sessions[0]);
    await flush();
    expect(statuses(file)).toEqual(["a:done", "b:running", "c:running"]);
  });

  it("makes the planner wait for a free slot of its plugin", async () => {
    const file = tempOrder(
      orderText(
        `${task("a")}${otherTask("b")}${otherTask("c")}`,
        "settings:\n  pool: 2\n  limits: { test: 1 }\n",
      ),
    );
    const other = new ScriptedHost();
    const h = await started(file, { hosts: { other } });
    expect(statuses(file)).toEqual(["a:running", "b:running", "c:pending"]);
    other.answer(done("b", { proposal: "rename c" }));
    await flush();
    // The planner runs on test, which a holds; c waits for the replan.
    expect(h.host.open_().map((session) => session.request.role)).toEqual(["worker"]);
    expect(statuses(file)).toEqual(["b:done", "a:running", "c:pending"]);
    h.host.answer(done());
    await flush();
    expect(h.host.lastOpen().request.role).toBe("planner");
    h.host.answer({});
    await flush();
    expect(statuses(file)).toEqual(["b:done", "a:done", "c:running"]);
  });
});
