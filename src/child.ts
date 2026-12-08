// What a model plugin that starts a process of its own does to it: a lower scheduling priority,
// on Linux an easier target for the out-of-memory killer than the dispatcher, and on close a
// signal to everything it started.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { setPriority } from "node:os";

/**
 * Linux: how much more likely the kernel should pick a session over the dispatcher when memory
 * runs out. A session that dies is reported as failed; a dispatcher that dies stops the order.
 */
const SESSION_OOM_SCORE = 500;

/**
 * Linux: the processes below `pid`, nearest first. A tool a session runs may sit in a session
 * of its own, where a signal to the process group would not reach it. Empty elsewhere.
 */
export function descendants(pid: number): number[] {
  if (process.platform !== "linux") return [];
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  const children = new Map<number, number[]>();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, "utf8");
    } catch {
      continue;
    }
    // pid (comm) state ppid …; comm may hold spaces and parentheses.
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (!Number.isInteger(parent)) continue;
    const list = children.get(parent) ?? [];
    list.push(Number(entry));
    children.set(parent, list);
  }
  const found: number[] = [];
  const queue = [pid];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const child of children.get(next) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

/** Send a signal to processes that may have ended meanwhile. */
export function signalAll(pids: readonly number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

export function adjustSessionProcess(
  pid: number | undefined,
  niceness: number,
  log: (line: string) => void,
): void {
  if (pid === undefined) return;
  if (process.platform === "linux") {
    try {
      writeFileSync(`/proc/${String(pid)}/oom_score_adj`, String(SESSION_OOM_SCORE));
    } catch {
      // Not fatal: the session only loses its place in the OOM queue.
    }
  }
  if (niceness === 0) return;
  // Everything the session starts later (its shell, the tools it runs) inherits the priority.
  try {
    setPriority(pid, niceness);
  } catch (error) {
    log(
      `niceness ${String(niceness)} not applied: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  }
}
