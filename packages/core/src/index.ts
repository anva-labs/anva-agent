export { AnvaError } from "./errors.ts";
export {
  createStderrLogger,
  formatErrorLogLine,
  redactSecrets,
  type AnvaLogger,
  type LogFieldValue,
  type LogFields,
  type StderrLoggerOptions,
} from "./logger.ts";
export { createId, type IdPrefix } from "./ids.ts";
export { resolveAnvaPaths, type AnvaPaths } from "./paths.ts";
export { ANVA_VERSION } from "./version.ts";
export {
  NO_REPLY_SENTINEL,
  appendAutomationDeliveryNote,
  buildDefaultMemoryMarkdown,
  buildDefaultPersonaMarkdown,
  buildSystemPromptSnapshot,
  formatAutomationContextPrompt,
  formatChannelAttachmentTag,
  formatChildNotificationsPrompt,
  hashPromptSnapshot,
  isSilentReply,
  wrapInlineSystemContext,
  type ChildCompletionNoticeSummary,
  type SystemPromptContext,
} from "./prompts.ts";
export { ensureAgentHome, readMemory, readPersona, validateSlug } from "./home/agent-home.ts";
export {
  formatDotEnv,
  isReservedEnvName,
  listAgentEnvNames,
  loadAgentEnv,
  parseDotEnv,
  readDotEnvFile,
  setAgentEnvVar,
  unsetAgentEnvVar,
  validateEnvName,
  validateEnvValue,
  writeDotEnvFile,
} from "./home/env.ts";
export {
  AnvaStore,
  type AgentRecord,
  type AutomationRecord,
  type AutomationRunRecord,
  type AutomationRunStatus,
  type AutomationTriggerType,
  type ChannelConnectionRecord,
  type ChannelRouteRecord,
  type MessageRecord,
  type MessageRole,
  type ThreadRecord,
  type ThreadSource,
  type ThreadStatus,
} from "./store/db.ts";
export type {
  ChannelBridge,
  ChannelBridgeContext,
  ChannelBridgeFactory,
  ChannelConnectInput,
  ChannelConnectionSummary,
  ChannelSendInput,
  ChannelSendResult,
} from "./channels/types.ts";
export {
  createOarHarnessAdapter,
  formatRemainingPercent,
  normalizeUsageWindowLabel,
  type HarnessAdapter,
  type HarnessAuthState,
  type HarnessCompactResult,
  type HarnessCompactionOutcome,
  type HarnessContextUsage,
  type HarnessDeliverLanded,
  type HarnessFailure,
  type HarnessInputImage,
  type HarnessManualCompaction,
  type HarnessModel,
  type HarnessModelList,
  type HarnessOpenOptions,
  type HarnessSessionCallbacks,
  type HarnessSessionHandle,
  type HarnessStatus,
  type HarnessTurnEnd,
  type HarnessUsageSnapshot,
  type HarnessUsageWindow,
} from "./harness/oar-adapter.ts";
export {
  HistoryIndex,
  splitSearchTerms,
  type SearchContextMessage,
  type ThreadReadResult,
  type ThreadSearchHit,
} from "./runtime/history-index.ts";
export {
  ThreadManager,
  type AskInput,
  type AskResult,
  type ChildCompletionNotice,
  type CompactThreadResult,
  type ThreadRuntimeStatus,
  type ThreadStatusDetail,
} from "./runtime/thread-manager.ts";
export {
  AutomationEngine,
  computeNextRunAt,
  type AutomationCreateInput,
  type AutomationEngineOptions,
  type AutomationUpdateInput,
} from "./runtime/automation-engine.ts";
export {
  parsePreflightJson,
  runPreflightScript,
  type PreflightOutcome,
  type ScriptExecOptions,
  type ScriptExecResult,
} from "./runtime/script-runner.ts";
export { createApiApp, type ApiDeps } from "./api/server.ts";
export {
  RESTART_NOTICE_TTL_MS,
  consumeRestartNotice,
  createAnvaApp,
  writeRestartNotice,
  type AnvaApp,
  type CreateAnvaAppOptions,
  type RestartNoticeFile,
  type RuntimeInfoFile,
} from "./app.ts";
