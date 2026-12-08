# The order file

YAML. Unknown keys are errors. `ordo check` reports every problem with the file and the path to the field.

## Three places

The owner writes a new order as one file, `work.yaml`, as below. The first `ordo start` (or `ordo split`) splits it, so that each session reads only what it needs and the owner can edit the order while it runs:

| File                     | Holds                                                                   | Who writes it                                                                                  |
| ------------------------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `work.yaml`              | `title`, `context`, `planner`, `plannerFallback`, `decider`, `settings` | The owner, at any time. The dispatcher reads it again before it starts a session.              |
| `work.live.yaml`         | `state`, `replan`, `questions`, and the tasks `pending` or `running`    | The dispatcher only. Edit it only after `ordo stop`.                                           |
| `work.archive/<id>.yaml` | One task that ran (any other status), with its report and `seq`         | The dispatcher, once, when the task finishes. `seq` numbers the tasks in the order they ended. |

The split keeps the owner's comments in `work.yaml`. An order in one file is still read by `ordo check`, `ordo status` and `ordo answer`; it is split only by `ordo start`, `ordo run` and `ordo split`. An order file that holds `state` or `tasks` while `work.live.yaml` exists is refused: the live part must be in one place.

A change to `work.yaml` while the dispatcher runs applies to the sessions that start after it; running sessions keep what they were started with. A change that is not valid (a bad key, a model plugin the dispatcher does not have, `state` or `tasks` put back) is refused: the dispatcher logs it, notifies the owner once and goes on with the version it has.

```yaml
title: Translate "The Lighthouse Keeper" # required
context: | # what every session reads first
  Where the material is, where results go, rules, conventions.
planner: { plugin: claude-code, name: claude-opus-5-5, effort: medium } # required
plannerFallback: { plugin: claude-code, name: claude-sonnet-5-5, effort: high } # optional
decider: { plugin: claude-code, name: claude-opus-5-5, effort: low } # optional
settings: # optional, every key optional
  pool: 1
  minFreeMB: 1024
  minutes: { tick: 10, remind: 30, wrap: 45, finish: 50, stop: 55, replan: 10, limitRetry: 30 }
  notify:
    - plugin: telegram
  disallowedTools: [AskUserQuestion, CronCreate]
  limits: { claude-code: 2, images: 1 } # optional: see Limits
  batch: { keyEnv: ORDO_ANTHROPIC_KEY, warnMinutes: 180 } # optional: see Batch tasks
state: {} # free mapping; `{}` when empty
tasks:
  - id: plan
    title: Plan the translation
    model: { plugin: claude-code, name: claude-sonnet-5-5, effort: high }
    after: [] # optional: ids that must be done first
    resources: [images] # optional: names from settings.limits this task holds
    prompt: |
      What to do and what to hand in.
  - id: draft-ch1
    title: Draft chapter 1 through the Message Batches API
    model: { plugin: claude-batch, name: claude-opus-5-5 }
    after: [plan]
    batch: { requests: work/ch1.requests.jsonl, results: work/ch1.results.jsonl }
    prompt: Drafts of chapter 1; a later task checks them.
```

## What each session reads

| Session | Its prompt holds                                                                                                                                                                                                                                                       |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker  | The context, the state, its own task, and the backlog as one line per task (id, title, `after`). It is told where the live file and the archive are, and may open them.                                                                                                |
| Planner | Why it is called, with the tasks named in the reasons in full (prompt and report); the context and the state; the tasks that ran as one line each (id, status, title) with the archive path where it may read any of them; the tasks running now; the backlog in full. |
| Decider | The context, the state, and the questions with the summary of the worker that asked them.                                                                                                                                                                              |

The context and the state go into every prompt. Keep them short; put bulky data in files the context names.

## Models

Every task, the planner and the decider name their model as `{plugin, name, effort}`:

- `plugin`: the model plugin. `claude-code` is a Claude Code session through the Agent SDK, with its tools. `openai` is the OpenAI Responses API, with no tools: the session only sees the messages and returns the schema. It needs `OPENAI_API_KEY` in the environment (`OPENAI_BASE_URL` overrides the host). `antigravity` is one run of the Google Antigravity CLI (`agy`), with its tools and only the permissions the order gives: see [Antigravity](#antigravity). `claude-batch` runs no session: see [Batch tasks](#batch-tasks). The planner, its fallback and the decider cannot use it.
- `name`: the model name the plugin understands, such as `claude-sonnet-5-5`, the id the OpenAI API lists, or a name `agy models` lists.
- `effort`: optional, `low`, `medium`, `high`, `xhigh` or `max`. For `openai` this is sent as `reasoning.effort`. For `antigravity` it becomes part of the model name, as `agy` names its models: `{name: gemini-4-neon, effort: high}` runs `gemini-4-neon-high`. A name that already ends with an effort (`gemini-4-neon-high`) is used as it is, and so is a name without `effort`; leave `effort` out for a model `agy models` lists without one.

When the planner's plugin hits its usage limit with no reset time, or a reset further off than `minutes.limitRetry`, the dispatcher does not wait: for `minutes.limitRetry` minutes the planner runs as `plannerFallback`, and then the planner is tried again. Without `plannerFallback` the fallback is the `claude-code` model the order's tasks use most. A fallback on the planner's own plugin would hit the same limit, so then the dispatcher waits as before.

The planner names the model of each task it adds. Its prompt lists the models the order already uses and tells it not to give tasks its own model unless asked.

## Settings

| Key                  | Default              | Meaning                                                                                                                                                                                                                                                                                  |
| -------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pool`               | 1                    | Tasks that run at once. `--pool` and `ORDO_POOL` override it.                                                                                                                                                                                                                            |
| `minFreeMB`          | 1024                 | Free space needed where session transcripts are written before a session starts. Below it no session starts (mode `waiting-disk`), the owner is notified, and the dispatcher looks again every 5 minutes; running sessions go on. `0` turns the check off.                               |
| `niceness`           | 10                   | Scheduling priority of every session and of the processes it starts (`nice`: 0 normal, 19 lowest; whole numbers). The default keeps a site or a database on the same machine responsive while sessions run heavy tools. Linux and macOS; where it cannot be set, the transcript says so. |
| `minutes.tick`       | 10                   | The worker is told "minute N of `stop`, keep working" this often, until `wrap`.                                                                                                                                                                                                          |
| `minutes.remind`     | 30                   | First reminder: estimate what is left. Does not interrupt the current tool call.                                                                                                                                                                                                         |
| `minutes.wrap`       | 45                   | Finish the current unit of work and hand in.                                                                                                                                                                                                                                             |
| `minutes.finish`     | 50                   | Hand in at once.                                                                                                                                                                                                                                                                         |
| `minutes.stop`       | 55                   | The session is closed; the task becomes `interrupted` (see Continuations).                                                                                                                                                                                                               |
| `minutes.replan`     | 10                   | Time of a planner or decider session.                                                                                                                                                                                                                                                    |
| `minutes.limitRetry` | 30                   | Wait after a usage limit with no known reset time; how long the planner fallback plans.                                                                                                                                                                                                  |
| `notify`             | none                 | Notifiers; see the README. Secrets come from the environment.                                                                                                                                                                                                                            |
| `disallowedTools`    | see below            | Tools sessions may not use. Replaces the default list.                                                                                                                                                                                                                                   |
| `limits`             | none                 | How many running tasks may hold a model plugin or a resource at once. See [Limits](#limits).                                                                                                                                                                                             |
| `batch.keyEnv`       | `ORDO_ANTHROPIC_KEY` | The environment variable with the Anthropic API key for `claude-batch` tasks. `ANTHROPIC_API_KEY` is refused.                                                                                                                                                                            |
| `batch.warnMinutes`  | 180                  | The owner is notified once when a batch task has waited this long.                                                                                                                                                                                                                       |
| `batch.pollMinutes`  | 10                   | The longest pause between two looks at a batch.                                                                                                                                                                                                                                          |
| `batch.maxMB`        | 100                  | Requests go out in batches of at most this many megabytes (the API takes 256).                                                                                                                                                                                                           |
| `batch.prices`       | built in             | Standard prices by model, dollars per million tokens: `{input, output, cacheRead?, cacheWrite?}`. Adds models to the built-in table or overrides it. A batch costs half.                                                                                                                 |
| `antigravity.allow`  | none                 | Permission rules of `antigravity` sessions besides writing in the session's directory. See [Antigravity](#antigravity).                                                                                                                                                                  |

`remind < wrap < finish < stop` is required. The dispatcher owns time: the worker is told not to read the clock or judge time by its number of turns, and it stops for time only when one of these reminders arrives. So do not set time limits in the context or in a task ("no more than 45 minutes", "after minute 40 start nothing new"): a worker told so guesses the time and hands in early. Say what to finish when a reminder arrives instead. `ordo check` warns about a number with a unit of time (English or Ukrainian) in the context or an open task, and about a state larger than 10 KB. The default `disallowedTools` are `AskUserQuestion`, `EnterPlanMode`, `ExitPlanMode`, `CronCreate`, `CronDelete`, `CronList`, `ScheduleWakeup`, `RemoteTrigger`, `PushNotification`, `Monitor`, `EnterWorktree`, `ExitWorktree`.

## Limits

`settings.pool` caps how many tasks run at once. `settings.limits` caps them by what they hold:

```yaml
settings:
  pool: 5
  limits:
    claude-code: 2 # at most two Claude Code sessions at once
    images: 1 # one task at a time that works on images
    store: 1 # loads into one store never overlap
tasks:
  - id: crop-ch1
    model: { plugin: claude-code, name: claude-sonnet-5-5 }
    resources: [images]
    # ...
```

- A running task holds its model plugin and every name in its `resources`. A key of `limits` is a model plugin or a resource name; a name without a limit is not limited.
- The planner and the decider hold their plugin too. A replan waits for a free slot of its plugin, and no task starts while a replan is owed.
- A runnable task whose plugin or resource is used up waits; tasks after it in the backlog start meanwhile, if what they hold is free. `pool` still applies to all tasks together, batch tasks included.
- A pending or running task may list only names that `limits` has; anything else is refused as a typo. The planner sees the limits and gives the tasks it adds `resources`.
- An order without `limits` and `resources` runs as before.

## Antigravity

A session of the `antigravity` plugin is one run of the Google Antigravity CLI, `agy`, in the directory where `ordo start` ran. `agy` must be on `PATH` and signed in; `ordo check` reports one it cannot find.

```yaml
planner: { plugin: claude-code, name: claude-opus-5-5, effort: medium }
settings:
  limits: { antigravity: 1 }
  antigravity:
    allow: [command(magick), command(node), "command(pnpm tsx)", write_file(/var/tmp/work)]
tasks:
  - id: crop-ch1
    title: Crop the scans of chapter 1
    model: { plugin: antigravity, name: gemini-4-neon, effort: high }
    prompt: Crop the scans in scans/ch1 and write them to work/ch1.
```

- **Permissions.** `agy` runs headless and cannot ask, so a tool that needs a permission the session does not have is denied. Ordo never passes `--dangerously-skip-permissions`. Every session may write inside its own directory (`write_file(<directory>)`); reading inside it needs no rule. `settings.antigravity.allow` adds rules: `command(<prefix>)` runs the commands that start with the prefix (`command(git commit)`), `write_file(<directory>)` writes inside the directory and `read_file(<directory>)` reads inside a directory outside the session's own (agy denies reading there without it), both relative to the session's directory or absolute. Wildcards and rules as broad as one (`command(*)`, `write_file(/)`) are refused, and so is any other kind of rule. A run that ends without an answer because a tool was denied is a failed session; the error names what was denied. A run that answers in spite of a denial counts, and the transcript lists the denials.
- **Reminders.** A running `agy` turn takes no message, so the time reminders do not reach the session; the transcript records each one as dropped. At `minutes.stop` the session is closed as any other: `agy` and the commands it started get SIGTERM, then SIGKILL a few seconds later. Give an `antigravity` task work that fits in `minutes.stop`.
- **Usage limit.** Before each session the dispatcher reads `agy usage` and reports the weekly and five-hour windows of the model's pool (Gemini models, or Claude and GPT models) as `seven_day_gemini`, `five_hour_gemini`, `seven_day_claude_gpt`, `five_hour_claude_gpt`; the weekly one is notified above 90 % as for Claude. A run that fails is read against `agy usage` again: a window of its pool with nothing left is the usage limit, until that window resets. Without one, an error that speaks of a quota, a rate limit, `RESOURCE_EXHAUSTED` or 429 is the usage limit with no known reset.
- **Other settings.** `disallowedTools` has no counterpart in `agy` and is ignored (the transcript says so). `niceness` applies. A session reports turns, minutes and tokens; there is no `costUsd`, as the plan is a subscription.

## Tasks

| Field       | Meaning                                                                                                                                                                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`        | Unique; letters, digits, `.`, `_` and `-`, starting with a letter or digit (it names the archive file). A replanned task gets a new id; ids of tasks that ran are never reused.                                                                                             |
| `title`     | One line.                                                                                                                                                                                                                                                                   |
| `model`     | See Models.                                                                                                                                                                                                                                                                 |
| `after`     | Ids that must be `done` before this task starts. Without it a task may start as soon as a worker is free. Tasks start in file order. A pending task may name only tasks that are `done`, `pending` or `running`. `failed`, `blocked` and `interrupted` never become `done`. |
| `resources` | Optional names from `settings.limits` this task holds while it runs, besides its model plugin. See [Limits](#limits).                                                                                                                                                       |
| `batch`     | Only for `claude-batch`: `{requests, results}`, paths relative to the order file or absolute. The dispatcher adds `submitted`. See [Batch tasks](#batch-tasks).                                                                                                             |
| `prompt`    | The task. Say where results go and what the report should contain. A batch task's prompt is only read by the planner and the owner.                                                                                                                                         |
| `status`    | Written by the dispatcher; `pending` when missing.                                                                                                                                                                                                                          |
| `report`    | Written by the dispatcher.                                                                                                                                                                                                                                                  |

Statuses:

| Status        | Meaning                                                                                                                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`     | Not started: the backlog.                                                                                                                                                                                             |
| `running`     | A worker has it.                                                                                                                                                                                                      |
| `done`        | The worker reported `done`.                                                                                                                                                                                           |
| `failed`      | The worker reported `failed`, crashed, or its reply was not readable. A replan follows.                                                                                                                               |
| `blocked`     | The worker asked the owner questions. Once they are all answered, a replan follows.                                                                                                                                   |
| `interrupted` | Closed at `minutes.stop`, stopped by the owner, cut by the usage limit, or left running by a dead dispatcher. `report.reason` says which (`time`, `stop`, `limit`, `crash`). It goes on as a continuation; see below. |

### Continuations

A task cut off before its worker handed in a report did not fail: its session ended for a reason outside the task. It goes on as a new pending task right after it, without the planner: the id gets `-cont` (then `-cont-2`, …), the title, model and `after` stay, and the prompt is the original one plus a paragraph: a previous session (task `<id>`) did part of this and was cut off, see what it left and go on from there. Pending tasks that waited on the cut task wait on the continuation.

This holds for the usage limit, the owner's stop and a dead dispatcher, every time. A task closed at `minutes.stop` goes on once; if its continuation is closed at `minutes.stop` too, the task is too large and a replan (`interrupted`) follows, so the planner can split it. The planner is called only for a proposal, a failed task, answers to questions, a stuck backlog, and that case.

`report` holds `summary`, `proposal`, an optional `note`, and when known `reason`, `minutes`, `turns`, `costUsd` (the API-equivalent cost the session reports; for a batch task, the cost at batch prices) and `tokens` (`input`, `output`, `cacheRead`, `cacheWrite`; batch tasks).

## Batch tasks

A task with `model.plugin: claude-batch` sends a file of requests through the Anthropic [Message Batches API](https://platform.claude.com/docs/en/build-with-claude/batch-processing) at half price, waits for them, and writes the results to a file. It runs no session and holds no `claude-code` slot; it counts against `pool`, and against `limits.claude-batch` when that is set.

```yaml
- id: draft-ch1
  title: Draft chapter 1 through the Message Batches API
  model: { plugin: claude-batch, name: claude-opus-5-5 }
  after: [prepare-ch1]
  batch: { requests: work/ch1.requests.jsonl, results: work/ch1.results.jsonl }
  prompt: Drafts of chapter 1; check-ch1 reads them.
```

- **Requests.** `batch.requests` is JSONL: one Message Batches request per line, exactly as the API takes it, `{"custom_id": "...", "params": {Messages API parameters}}`. An earlier task writes it. `model.name` fills in a request without `params.model`. Before anything is sent, every line is checked: JSON, a `custom_id` of 1 to 64 letters, digits, `_` or `-`, unique in the file, and a `params` object. A bad line fails the task and nothing is sent.
- **Key.** The order names the environment variable that holds the Anthropic API key in `settings.batch.keyEnv`, for example `keyEnv: MY_PROJECT_ANTHROPIC_KEY`; without it the key is read from `ORDO_ANTHROPIC_KEY`. Only that variable is read. `ANTHROPIC_API_KEY` is never read, even when it is set, and naming it in `keyEnv` is refused: in the environment of Claude Code sessions that key would bill them to the API. Like every secret, the key may sit in the `.env` file of the directory where `ordo start` runs, which the CLI reads first. `ORDO_ANTHROPIC_BASE_URL` overrides the host. `ordo check` reports a missing key. Without it a batch task fails before it sends anything.
- **Sending.** The lines go out in file order, in batches of at most `batch.maxMB` megabytes and 100,000 requests. Each batch id goes into the live file (`batch.submitted`: `id`, `first` line, `count`, `at`) the moment the API returns it.
- **Waiting.** The dispatcher looks at the batches right after sending, then after 1, 2, 4, … minutes, at most `batch.pollMinutes` apart. A connection error, a rate limit or a server error is tried again after a pause; any other error fails the task. The status shows the counts. After `batch.warnMinutes` the owner is notified once; the API ends every batch within 24 hours.
- **Results.** When every batch has ended, the result lines of all of them are written to `batch.results` as the results endpoint returns them, `{"custom_id": ..., "result": {...}}` one per line, in no particular order, through a temporary file. Match them to requests by `custom_id`.
- **Report.** `done` when at least one request succeeded, with the counts (`succeeded`, `errored`, `canceled`, `expired`) in the summary and a note when some did not succeed. `failed` when none did; then the planner is called with the counts. `tokens` adds up the usage of the succeeded results, and `costUsd` prices them at half the standard price of each result's model (a built-in table, or `batch.prices`). A model without a price leaves `costUsd` empty and the summary says so. `ordo status` shows batch tasks apart from session minutes.
- **Stop, pause, restart.** Batches are never cancelled by the dispatcher. `ordo stop`, a crash or `replan-failed` leave the task `running` with its batch ids in the live file; the next start waits for the same batches and sends only the lines no recorded batch holds. A pause does not wait for batch tasks: they go on and finish while the dispatcher is paused. To give up a batch, cancel it in the Claude Console.
- **After.** Ordo only moves the files. A later task with a session checks the results and acts on them; give it `after` the batch task.

## The worker's reply

| Field        | Meaning                                                                                                                                   |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `outcome`    | `done`, `failed` or `blocked`.                                                                                                            |
| `summary`    | A few sentences on what was done.                                                                                                         |
| `proposal`   | What to add, drop or split in the backlog. Empty when the backlog stays. A non-empty proposal calls the planner even after `done`.        |
| `note`       | A note for the owner or a later task when the backlog stays. Whitespace-only is the same as omitted. A note does not call the planner.    |
| `questions`  | With `blocked`: questions to the owner. They are added to the order as `q1`, `q2`, …                                                      |
| `statePatch` | A JSON Merge Patch over `state`: changed top-level keys with their full new value, `null` removes a key. Parallel workers' patches merge. |

## Fields the dispatcher keeps

- `replan`: replan reasons not yet handled (`proposal`, `failed`, `interrupted`, `answers`, `stuck`; `limit` in files from an older Ordo), each with its `task` and `text`. Written before the planner starts, removed when its patch is saved, so a dispatcher stopped in between replans first on its next start. `stuck` means pending tasks wait on tasks that will not become `done`.
- `questions`: `id`, `task`, `text`, `askedAt`, and once answered `answer`, `answeredBy` (`owner` or the decider's model), `answeredAt`.

## Rules the dispatcher keeps

- The planner returns a patch, not the whole state and not the whole backlog. `remove` drops pending ids. `upsert` replaces a pending task in place or adds a new one. `order`, when present, is exactly the pending ids after the edit and becomes their order; it is required when a task is added or removed, and omitted when tasks are only replaced in place or nothing changes. Tasks that are not pending stay, in file order, and their ids are not reused. `statePatch` is a JSON Merge Patch on the state at the moment the reply is applied, so a key a worker wrote while the planner ran stays unless the patch names that key. Omit it to leave the state alone. The replan items the planner was shown are dropped; items queued while it ran stay.
- While the planner runs, no new task starts.
- A planner that fails twice in a row (timeout, unreadable reply, invalid patch) stops the dispatcher once the running tasks are done (`replan-failed`). The owed replan stays in the file.
- A planner patch that leaves a pending task waiting on a `failed`, `blocked` or `interrupted` task is rejected, and the planner is asked again. When the file is already in that state and no replan is owed, the dispatcher calls the planner before it stops. Two failed replans in a row stop the dispatcher once the running tasks are done (`replan-failed`).
- When pending tasks still cannot start and no question is open, the dispatcher stops as `stuck`.
- If the live file changes on disk while the dispatcher runs, it does not overwrite it: it stops (`conflict`) and leaves its own version of the whole order in `<order>.ordo/order.conflict.yaml`. Change the live file only through `ordo answer`, or after `ordo stop`. The order file is the owner's: editing it is never a conflict.
