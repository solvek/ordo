// Ordo as a library: the dispatcher, the order format, the session and notifier interfaces.
export {
  type AnthropicBatchOptions,
  type BatchApi,
  BatchApiError,
  type BatchInfo,
  type BatchRequestLine,
  STANDARD_PRICES,
  anthropicBatchApi,
  batchApiFromEnv,
  batchEnvProblems,
} from "./batch.ts";
export {
  ANTIGRAVITY_PLUGIN,
  type AgyChild,
  type AgySpawn,
  type AntigravityHostOptions,
  agyModel,
  antigravityEnvProblems,
  antigravityHost,
} from "./antigravity.ts";
export { claudeHost, type ClaudeHostOptions } from "./claude.ts";
export {
  openaiEnvProblems,
  openaiHost,
  type OpenAIFetch,
  type OpenAIHostOptions,
} from "./openai.ts";
export {
  ControlRequest,
  ControlResponse,
  registrations,
  sendControl,
  serveControl,
} from "./control.ts";
export {
  DEFAULT_DISALLOWED_TOOLS,
  Dispatcher,
  type DispatcherOptions,
  type RunResult,
  type StopReason,
  runOrder,
} from "./dispatcher.ts";
export { type OrderPaths, orderPaths } from "./files.ts";
export { type Log, createLogger, silentLog } from "./logger.ts";
export {
  BUILTIN_NOTIFIERS,
  type Notice,
  type Notifier,
  type NotifierPlugin,
  commandPlugin,
  createNotifiers,
  telegramPlugin,
} from "./notify.ts";
export * from "./order.ts";
export {
  type Clock,
  type RunningSession,
  type SessionAnswer,
  type SessionHost,
  SessionLimitError,
  type SessionRequest,
  systemClock,
} from "./session.ts";
export { type StatusReport, fileStatus, formatStatus } from "./status.ts";
export { type StoredOrder, readStored, splitOrder, writeStored } from "./store.ts";
