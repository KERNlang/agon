export * from './models/types.js';
export * from './models/errors.js';
export { loadConfig, configGet, configSet, OPTIONAL_CONFIG_KEYS, configValueKind, parseConfigSetValue, invalidateConfigCache, ensureAgonHome, getAgonHome, agonPath, AGON_HOME, RATINGS_PATH, TEAM_ELO_PATH, CORPUS_PATH, SKILLS_DIR, RUNS_DIR } from './signals/config.js';
export { computeScore, tiebreak, DEFAULT_WEIGHTS } from './signals/scoring.js';
export { updateGlicko, updateGlickoRanked, getRatings, getEngineGlickoRating, advisorScore, effectivePhi, rankEnginesByRating, pickTopRatedEngine, seedSuccessorRating, seedEnginesFromLineage, lineageFromRegistry, seedNewEnginesFromRegistry } from './signals/glicko.js';
export type { RatingRankOptions } from './signals/glicko.js';
export { tapDispatchIdentities, resolveCurrentIdentities } from './signals/rating-identity.js';
export type { EngineIdentities } from './signals/rating-identity.js';
export { computeUnknownEngineIds, computeRunManifestPurge, purgeUnknownEngineData, resetRatings, applyRatingsReset } from './signals/ratings-maintenance.js';
export type { PurgeReport, RatingsResetPlan, RatingsResetReport } from './signals/ratings-maintenance.js';
export { classifyTask } from './blocks/task-classifier.js';
export { searchHistorySemantic } from '@kernlang/agon-support-persistence';
export type { HistorySearchItem, HistorySearchHit } from '@kernlang/agon-support-persistence';
export {
  validateSyntax, detectLanguageFromPath,
  SYNTAX_VALIDATOR_TIMEOUT_MS, SYNTAX_VALIDATOR_DISABLE_ENV,
} from './blocks/syntax-validator-bridge.js';
export { resolveDedupSidecar, resolveSidecarPython } from './blocks/dedup-resolver.js';
export { scanText, cleanText, countsByChannel } from './text/forensics.js';
export type { TextFinding, ScanReport, CleanResult } from './text/forensics.js';
export { scanMetadata, stripMetadata, countsByChannelMetadata } from './text/metadata-forensics.js';
export type { MetadataFinding, MetadataScanReport, MetadataStripResult } from './text/metadata-forensics.js';
export {
  createRunDir, writeRunStatus, printRunSummary, findLatestRunDir,
  sanitizeRunLabel,
} from '@kernlang/agon-support-persistence';
export type {
  CreateRunDirOptions, RunDirHandle, RunStatus, RunStatusEngine,
} from '@kernlang/agon-support-persistence';
export type {
  SyntaxValidatorInput, SyntaxValidatorResult, SyntaxValidationError,
} from './blocks/syntax-validator-bridge.js';
export { defaultFinalizeOnScoreForTask } from './blocks/finalize-policy.js';
export {
  repoRoot, headSha, worktreePrune, worktreeCreate, worktreeRemove,
  worktreeRemoveBestEffort, worktreePruneAll, worktreePruneOrphaned, stashSnapshot,
  worktreeDiff, worktreeChangedDiff, worktreeChangedShortstat,
  readOnlyDiff, diffLineCount, diffFileCount, applyPatch, recentCommits,
  currentBranch, isDirty,
  gitStatusShort, gitDiffStat, gitChangedFiles, gitTruncatedDiff,
  absoluteGitDir, branchExists, worktreeAddOnBranch, hydrateWorktreeBuildArtifacts,
  coAuthorTrailer, appendCoAuthor,
  AGON_ATTRIBUTION, AGON_ATTRIBUTION_PR, appendAttribution, appendPrAttribution,
  normalizeGitHubRemote, githubRepoUrl, defaultBaseBranch, prefilledPrUrl,
} from './blocks/git.js';
export {
  createSessionWorktree, listSessionWorktrees, findSessionWorktree,
  removeSessionWorktree, pruneSessionWorktrees, rehydrateSessionWorktree,
  detectPackageManager, sessionWorktreesDir, worktreePathFor,
} from './blocks/worktree-session.js';
export type { SessionWorktree } from './blocks/worktree-session.js';
export {
  acquireApplyLock, releaseApplyLock, headChanged, branchChanged,
} from './blocks/worktree-lock.js';
export type { ApplyLockInfo, ApplyLockResult } from './blocks/worktree-lock.js';
export { withFileLock } from '@kernlang/agon-support-persistence';
export type { FileLockInfo } from '@kernlang/agon-support-persistence';
export { spawnWithTimeout, spawnStream, planPromptDelivery, decodeEventStreamOutput } from './blocks/process.js';
export { capAdvisoryDiff, reviewMaxDiffChars } from '@kernlang/agon-support-verification';
export type { SpawnOptions } from './blocks/process.js';
export {
  buildForgePrompt, buildCritiquePrompt, buildSynthesisPrompt,
  buildBrainstormPrompt, buildTribunalPrompt, buildReviewPrompt,
  buildForgePromptWithContext,
} from './blocks/prompt-builder.js';
export { createLogger } from './signals/logger.js';
export type { Logger } from './signals/logger.js';
export { EngineRegistry } from './signals/engine-registry.js';
export { scanProjectContext, isKernProject, hasProjectBrief, buildKernContextSpine, discoverGate, bashRanGate, isGateSkipSignal } from './blocks/context-scanner.js';
export type { DiscoveredGate } from './blocks/context-scanner.js';
export { stripReasoning, stripTuiChrome, resolveReviewMaxTokens, cleanEngineText, classifyModEngineFault, modDispatchMaxTokens, modDispatchTimeoutSeconds, resolveReviewTimeoutSeconds, modDispatchFields, describeModEngines, describeModEnginesWithLockdown, resolveReviewMaxWallSeconds, DEFAULT_REVIEW_MAX_WALL_SECONDS, modDispatchCeilingSeconds, modEngineBackend } from './blocks/mod-dispatch-output.js';
export type { ModEngineFault, ModEngineDescription } from './blocks/mod-dispatch-output.js';
export { classifyApiFailure } from './api/failure-classify.js';
export type { ApiFailure, ApiFailureKind } from './api/failure-classify.js';
export { buildGlobalInstructionsBlock, GLOBAL_INSTRUCTIONS_FILE, MAX_GLOBAL_INSTRUCTIONS_CHARS } from './blocks/global-instructions.js';
export { buildCodebaseMap, collectSourceFiles, extractSymbols, clearCodebaseMapCache } from './blocks/codebase-map.js';
export {
  addWorkspace, removeWorkspace, listWorkspaces,
  getActiveWorkspace, switchWorkspace, getWorkspace,
  ensureCurrentWorkspace, snapshotWorkspace, snapshotPath, resolveWorkingDir,
  setSessionRoot, _resetSessionRootForTests,
} from './blocks/workspace.js';
export type { Workspace, WorkspaceState } from './blocks/workspace.js';
export type { ContextFormat } from './blocks/context-scanner.js';
export { tracker, estimateTokens, estimateCost, estimateCostCacheAware, isFlatRateEngine } from './signals/token-tracker.js';
export type { TokenUsage, SessionStats } from './signals/token-tracker.js';
export {
  createPlan, advanceStep, canAutoApprove,
  mergeStepResult, approvePlan, startPlan, cancelPlan, failPlan, resetStepForRetry,
} from './blocks/plan.js';
export type {
  Plan, PlanStep, PlanStepInput, PlanAction, StepResult, StepAttempt,
  ArtifactRef, WorkspaceSnapshot, PlanState, StepState, StepEffect,
  PlanStepKind, ApprovalLevel,
} from './blocks/plan.js';
export { savePlan, loadPlan, listPlans, deletePlan } from './signals/plan-store.js';
export { wordWrap } from './blocks/text.js';
export {
  formatSpinnerFrame, formatEngineBlock, formatStatusLine,
  clearLinesSequence, cursorUpSequence, clearLineSequence,
} from './signals/output-manager.js';
export { parseStreamChunk, StreamParser, parseStreamJsonFailure, isDeterministicStreamFailure } from './blocks/stream-parser.js';
export type { ParsedChunk, StreamJsonFailure } from './blocks/stream-parser.js';
export { discoverEngines } from './blocks/engine-discover.js';
export type { DiscoveryResult } from './blocks/engine-discover.js';
export { preflightApply, applyPatchToTree, readPatchFromManifest, readPatchFromPath, applyPatchWithUndo, undoPatch } from './blocks/patch-apply.js';
export type { PatchInfo, ApplyPreflight } from './blocks/patch-apply.js';
export { parsePatch, patchSummary, invertPatch, checkCliLockdown, runLockedCli } from '@kernlang/agon-support-worktree';
export type { PatchFile, PatchHunk } from '@kernlang/agon-support-worktree';
export { takeSnapshot, revertSnapshot, listSnapshots, getLatestSnapshotId } from '@kernlang/agon-support-persistence';
export type { FileSnapshot, HistoryEntry } from '@kernlang/agon-support-persistence';
export { copyToClipboard } from './blocks/clipboard.js';
export { pasteStore, PASTE_MAX_AGE } from './paste-store.js';
export type { PasteStoreResult } from './paste-store.js';
export {
  saveSessionState, loadSessionState, clearSessionState,
  saveToolResultToDisk, loadToolResultFromDisk, pruneToolCache,
  sessionCacheDir,
  saveConversation, loadConversation, clearConversation, stripEngineArtifacts,
} from '@kernlang/agon-support-persistence';
// ── Session budget — proactive context-window management ──
export {
  estimateSessionTokens, estimateMessageHistoryTokens, estimateFlatHistoryTokens,
  estimatePtyTokens, estimateMessageTokens, effectiveWindow, resolveCharsPerToken,
} from './sessions/token-estimator.js';
export type {
  EstimatorMessage, PtyAccumulation, SessionTokenInputs,
} from './sessions/token-estimator.js';
export {
  checkSessionBudget, resolveThresholds, budgetRatioPct,
} from './sessions/session-budget.js';
export type {
  BudgetCheck, BudgetThresholds,
} from './sessions/session-budget.js';
// ── Compaction primitives (pure helpers shared by session.compact() and the in-send emergency fold) ──
export {
  findSafeKeepStart, buildCompactionSummary, renderCompactionText, renderWorkingSet,
  buildSummarizationContext, buildCompactionPrompt,
} from './sessions/compaction.js';
export type { CompactMessage, SummarizationCaps, WorkingSetInput } from './sessions/compaction.js';
// ── Context Parts (structured message parts + StageContext) ──
export {
  buildStageContext, renderStageContext,
} from './models/context-parts.js';
export type {
  TextPart, ToolCallPart, ToolResultPart, ReasoningPart, CompactionSummaryPart,
  WorkingSet, MessagePart, ToolCacheEntry, StageContext, StageDecision, ToolResultRef,
} from './models/context-parts.js';
export { runApiAgentLoop } from './api/agent-loop.js';
export type { ApiAgentOptions, ApiAgentResult } from './api/agent-loop.js';
// ── Delegate tool ledger — per-dispatch per-backend tool-outcome ledger ──
export {
  recordDelegateDispatch, recordApiLoopDispatch, recordTextTransportDispatch,
  readDelegateLedgerRecords, summarizeDelegateReliability, summarizeDelegateReliabilityByEngine,
  deriveOutcomeCounts, delegateLedgerPath, buildApiLoopDigest, textTransportDigest,
  formatDelegateReliability, formatAllDelegateReliability,
} from '@kernlang/agon-support-persistence';
export type {
  AgentToolOutcome, DelegateToolStatus, DelegateBackend, OutcomeProvenance,
  DelegateOutcomeCounts, DelegateLedgerRecord, DelegateBackendSummary,
  DelegateReliabilitySummary, TextTransportOpts,
} from '@kernlang/agon-support-persistence';
export { safeAgentVisibleText } from './api/agent-visible.js';
// ── Engine dispatch isolation ──
export { resolveIsolationMode, planEngineIsolation, planRepoConfigGuard, isValidIsolationMode, ISOLATION_MODES } from './signals/isolation.js';
export type { EngineIsolationPlan } from './signals/isolation.js';
// ── Tool System ──
export type { ToolResult, ToolContext, ToolHandler, ToolDefinition, ToolCall, ToolCallResult, PermissionDecision, FileState as ToolFileState, ParsedPermissionRule, PermissionRuleSet, ToolHookDef, ParsedToolHooks } from './models/tool-types.js';
export { parseToolHooks, hasToolHooks, runPreToolUseHooks, runPostToolUseHooks } from './tools/tool-hooks.js';
export { FileStateCache, fileStateCache, getProjectFileStateCache, clearProjectFileStateCaches } from './file-state-cache.js';
export { ToolRegistry, executeToolCall, executeToolCalls, PERMISSION_DENIED_MESSAGE } from './signals/tool-registry.js';
export { isDangerousCommand, isNonMutatingCommand, isReadOnlyCommand, isPathUnderCwd } from './tools/tool-permissions.js';
export { parsePermissionRule, parsePermissionRuleSet, ruleMatches, evaluatePermissionRules, evaluateToolRules, evaluateBashRules, evaluateFilePathRules, hasShellControl, hasRedirection, hasSubstitution, splitShellSegments, resolveRulePath, pathRuleMatches } from './tools/tool-permissions.js';
export { createReadTool, createEditTool, createMultiEditTool, createWriteTool, createBashTool, createGrepTool, createGlobTool, createReportConfidenceTool, createProposePlanTool, createExitPlanModeTool, createListPlansTool, createRetrieveResultTool, createWebFetchTool, parseAndValidateUrl, htmlToText, createTodoWriteTool, normalizeTodos, createSaveMemoryTool, appendMemoryLine, normalizeMemoryLine, todayPrefix, canonicalMemorySection, MEMORY_SECTIONS, createWebSearchTool, buildSearchRequest, parseSearchResults, formatSearchResults, classifyQuery, cleanQuery, buildAuthoritativeRequest, parseAuthoritativeResults, extractCitations, judgeProbe, formatCitationReport, probeCitation, verifyCitations } from './tools.js';
export type { SearchResult, SearchRequest, ResearchIntent, CitationStatus, CitationProbe, CitationVerdict, CitationReport } from './tools.js';
export { formatCesarPlanMarkdown } from '@kernlang/agon-mod-plan';
export { generateToolPrompt, toolsToOpenAIFormat } from './tools/tool-prompt.js';
export { parseToolCalls, stripToolMarkup, toolCallsToApiFormat, formatToolResults, formatToolResult } from './tools/tool-parser.js';
export type { ParsedToolCall, ParseResult } from './tools/tool-parser.js';
export { discoverMcpServers, mcpDiscoveryFingerprint, mcpServersToWireFormat } from './tools/mcp-discovery.js';
export type { McpServerConfig } from './tools/mcp-discovery.js';
// ── Mutation testing (shared by `agon goal`'s mutation-witness and `agon mutate`) ──
export { canonicalPath, isInsideRealpath, resolveWithinRoot } from './blocks/paths.js';
export { generateMutants, applyMutantToSource } from './tools/mutant-generator.js';
export type { Mutant } from './tools/mutant-generator.js';
export { runMutants } from './tools/mutant-runner.js';
export type { MutantOutcome, MutationReport, MutantProgress, RunMutantsOptions } from './tools/mutant-runner.js';
export { buildToolSystemPrompt, processToolResponse, runToolLoop } from './tools/tool-loop.js';
export type { ToolLoopCallbacks, ToolLoopResult } from './tools/tool-loop.js';
export { startChatSession, appendMessage, appendUserTurnIfAbsent, updateChatSummary, formatChatHistoryForPrompt, formatChatContextForPrompt, buildHistoryPrimedPrompt, seedChatSessionFromThread, loadChatSession, resumeChatSession, listChatSessions, latestChatSession } from '@kernlang/agon-support-persistence';
export type { ChatMessage as StoredChatMessage, ChatSession } from '@kernlang/agon-support-persistence';
export {
  isImagePath, mimeFromExt, resolveImagePath,
  buildImageAttachment, extractImagesFromInput, normalizeDroppedPath,
  encodeImagesForDispatch, attachVisionToMessages, visionSupportNote,
  decodeDataUrlToImageFile, parseImageDimensions, sniffImageMime, MAX_DISPATCH_IMAGES, MAX_DISPATCH_IMAGE_BYTES,
} from './blocks/image.js';
export type { DataUrlImageResult, ImageDimensions } from './blocks/image.js';
// ── EventLog — append-only per-session event ledger (client/server split M1) ──
export {
  append as eventLogAppend, flush as eventLogFlush, replay as eventLogReplay,
  latestSeq as eventLogLatestSeq, listSessions as eventLogListSessions,
  readMeta as eventLogReadMeta, resetEventLogState, eventLogWriteFailures,
  sessionsRoot as eventLogSessionsRoot, sessionDir as eventLogSessionDir,
  eventsPath as eventLogEventsPath, metaPath as eventLogMetaPath,
  sanitizeSessionId as eventLogSanitizeSessionId,
  EVENT_LOG_FLUSH_MS, EVENT_LOG_ROTATE_BYTES,
} from '@kernlang/agon-support-persistence';
export type { LoggedEvent, SessionMeta as EventLogSessionMeta, AppendOptions as EventLogAppendOptions } from '@kernlang/agon-support-persistence';
// ── SessionHost — read-side seam over the EventLog ledger (client/server split M2) ──
export { InProcessSessionHost, inProcessSessionHost, getSessionHost, SUBSCRIBE_POLL_MS } from '@kernlang/agon-support-persistence';
export type { SessionHost, SessionDescriptor, SubscribeOptions } from '@kernlang/agon-support-persistence';
// ── Daemon wire protocol — newline-JSON frames agond speaks (client/server split M3) ──
export {
  encodeDaemonRequest, encodeDaemonResponse,
  parseDaemonRequest, parseDaemonResponse, splitFrames,
} from './sessions/daemon-protocol.js';
export type { DaemonRequest, DaemonResponse } from './sessions/daemon-protocol.js';
// ── JobService — cancellable autonomous execution + bounded replay ──
export { JobService } from '@kernlang/agon-mod-jobs';
export type { JobState, JobSnapshot, JobEvent, JobEventPage, JobOutcome, JobTaskContext, JobExecutor, JobServiceOptions } from '@kernlang/agon-mod-jobs';
// ── BrainClient — daemon↔brain boundary for the Agon Everywhere bridge (client/server split M4) ──
export { canonicalCapabilityInputDigest, conservativeControlCapabilities } from '@kernlang/agon-support-persistence';
export type {
  BrainClient, BrainClientConfig, BrainEvent, BrainTurnRequest, BrainTurnResult,
  ControlAck, ControlCapabilities, ClientRef, ApprovalResponse, AnswerResponse,
  SteerRequest, CancelRequest, CapabilitySpec, CapabilityRegistration,
  CapabilityUnregister, CapabilityResult, CapabilityAuthorizationLease, BrainHealth,
} from '@kernlang/agon-support-persistence';
export { logFlow, readFlows, analyzeFlows, FLOWS_DIR, FRICTION_TAGS } from '@kernlang/agon-support-persistence';
export type { FlowRecord, FlowTelemetry, FlowFeedback, FlowModeMeta, FlowWorkflowIdentity, FlowAnalysis, ModeStats } from '@kernlang/agon-support-persistence';
// ── Full Vertical Workflow Kernel V1 ──
export { RESERVED_WORKFLOW_ALIASES, normalizeWorkflowAlias, validateWorkflowAliases, assertWorkflowAliasesAllowed } from './workflows/alias-policy.js';
export { compileWorkflowSpec, defaultWorkflowMutationPolicy, mutationRank } from './workflows/compiler.js';
export { createWorkflowIssue, createWorkflowConformanceError, throwWorkflowConformance, hasWorkflowConformanceErrors } from './workflows/conformance.js';
export { createWorkflowRun, appendWorkflowPhaseEvent, cancelWorkflowRun } from './workflows/execution.js';
export { workflowGraphFromSpec, validateWorkflowGraphSpec, assertValidWorkflowGraphSpec } from './workflows/graph.js';
export { validateWorkflowPluginAdmission, admitWorkflowPlugin } from './workflows/plugins.js';
export { WorkflowRegistry } from './workflows/registry.js';
export { verifyWorkflowExecutionPlanFlow, verifyWorkflowRunFlow } from './workflows/flow-verification.js';
export { AGON_BUILD_REVIEW_FIX_SPEC, AGON_BRAINSTORM_FORGE_TRIBUNAL_SPEC, getCoreWorkflowRegistry, compileAndVerifyCoreWorkflowSpec } from './workflows/core-specs.js';
export type {
  WorkflowCapabilitySpec, WorkflowMutationPolicy, WorkflowMutationLevel,
  WorkflowPhaseSpec, WorkflowSpec, WorkflowGraphNodeSpec, WorkflowGraphEdgeSpec,
  WorkflowGraphSpec, WorkflowExecutionPlanPhase, WorkflowExecutionPlan,
  WorkflowPhaseEvent, WorkflowPhaseEventType, WorkflowRun, WorkflowRunStatus,
  WorkflowConformanceIssue, WorkflowConformanceCode, WorkflowPluginSpec,
  WorkflowPluginAdmissionOptions, WorkflowPluginAdmissionResult,
} from './workflows/specs.js';
export { apiDispatch, apiDispatchTools, apiDispatchToolsHistory, apiStreamDispatch, apiStreamDispatchWithHistory } from './api/dispatch-lazy.js';
export type { ApiConfig } from './api/dispatch.js';
export { companionDispatch, companionUsesNativeReview } from './sessions/companion-dispatch.js';
export type { CompanionResult } from './sessions/companion-dispatch.js';
export { fetchModelsRegistry, buildModelEntries, searchModels, modelEntryToEngineDef, lookupCatalogContextWindow, lookupCatalogModelCost, lookupCatalogModelAttachment, engineSupportsVision } from './signals/models-registry.js';
export type { CatalogModelCost } from './signals/models-registry.js';
export type { ModelEntry, ModelsDevProvider, ModelsDevModel } from './signals/models-registry.js';
export { buildCliModelGroups, buildCliModelGroupsAsync, buildCliGroupsImmediate, refreshCliGroup, refreshCliGroupVersion, getBinaryVersionAsync, discoverCliModelsAsync, findBinary, getBinaryVersion, readProbedCliModels, refreshProbedCliModels } from './cli-models-registry.js';
export type { CliModelEntry, CliProviderGroup } from './cli-models-registry.js';
export { loadAuthStore, saveAuthStore, setAuthKey, removeAuthKey, getAuthKey, loadAllAuthKeys, listStoredProviders } from './signals/auth-store.js';
export type { AuthEntry, AuthStore } from './signals/auth-store.js';
export {
  createPersistentSession, createCompanionSession, createAcpSession,
  createStreamJsonSession, createResumeSession,
} from './persistent-session.js';
export type {
  PersistentSession, PersistentSessionConfig, SessionChunk, SessionSendOptions,
} from './persistent-session.js';
export {
  classifyToolEffect, normalizeStepSignature, normalizeStepToolName, primaryStepInput,
  canonicalStepSignature, isReadRepeat, stepEarnsBudgetGrowth,
} from './sessions/step-effect.js';
export type { ToolStepEffect, ToolStepEffectEntry } from './sessions/step-effect.js';
export { claudeBrainUsesPty } from './sessions/claude-backend.js';
export { StreamBridge, createStreamBridge } from './cesar/stream-bridge.js';
export type { EngineSwitch } from './cesar/stream-bridge.js';
export {
  VirtualFS, createFileSnapshot, applyEffectPackage, relocateEffectPackage, effectPackageDiff, scoreEffectPackage, snapshotRead, snapshotList,
} from './forge/virtual-fs.js';
export type {
  FileEffect, EffectPackage, FileSnapshot as VfsSnapshot,
} from './forge/virtual-fs.js';
export { Speculator, createSpeculator } from './cesar/speculator.js';
export type {
  SpeculatorMemberConfig, SpeculatorOptions, SpeculatorResult,
} from './cesar/speculator.js';
export { createCesarMemory, buildProjectMemoryBlock, extractProjectMemorySections, stripProjectMemorySections } from './cesar/memory.js';
export type { CesarMemory, MemoryEntry } from './cesar/memory.js';
export {
  ContextThread, loadOrCreateActiveThread, forkActiveThread, listThreadsForProject, deleteThread, projectHash16, projectSha8,
} from './cesar/context-thread.js';
export type {
  ThreadMessage, ThreadCheckpoint, FileTouch, LoopMessage, ContextThreadConfig, ThreadSize,
} from './cesar/context-thread.js';
export { createCesarPlan, approveCesarPlan, advanceCesarStep, cancelCesarPlan, exitCesarPlan, saveCesarPlan, loadCesarPlan, listCesarPlans, getCesarPlansDir, cesarPlanJsonPath, cesarPlanMarkdownPath, CESAR_STEP_TYPES } from '@kernlang/agon-mod-plan';
export type { CesarPlan, CesarPlanStep, CesarStepResult } from '@kernlang/agon-mod-plan';
export { planCostEstimator, sanitizePlanSteps, executePlan } from './cesar/plan-cost-estimator.js';
export type { CostEstimate } from './cesar/plan-cost-estimator.js';
export { getReadySteps } from '@kernlang/agon-mod-plan';
export type { StepExecutor, PlanExecutorCallbacks } from '@kernlang/agon-mod-plan';
export { AgentSession, makeBudgetError } from './cesar/agent-session.js';
export type {
  AgentBudget, AgentStepResult, AgentSessionStats, AgentSessionConfig,
} from './cesar/agent-session.js';
export {
  AgentTeam, makeAgentTeamError, makeAgentTeamDisposedError,
} from './cesar/agent-team.js';
export type {
  AgentTeamConfig, AgentTeamMemberConfig, AgentTeamMemberResult, AgentTeamResult,
  AgentTeamBudget,
} from './cesar/agent-team.js';
export {
  determineWinner, scoreAgentTeamResult,
} from './cesar/synthesis-utils.js';
export {
  buildAgentSynthesisPrompt, buildAgentInvestigateSynthesisPrompt,
  runAgentTeamSynthesis, runAgentInvestigateSynthesis,
  runPostSynthesisFitnessCheck, detectSynthesisInsightMention,
} from './cesar/agent-synthesis.js';
export type {
  AgentSynthesisLoser, AgentSynthesisOptions, AgentSynthesisResult,
  AgentInvestigateSynthesisOptions, AgentInvestigateSynthesisResult,
  PostSynthesisFitnessResult, SynthesisBiasSignal,
} from './cesar/agent-synthesis.js';
export {
  tokensToCost, estimatedTokensToCost, getEnginePricing,
} from './blocks/pricing.js';
export type { PricingEntry } from './blocks/pricing.js';
export {
  Semaphore, isHeavyTool,
} from './blocks/semaphore.js';
export {
  createAgentState, beginTurn, completeTurn, requestApproval, approveTool, rejectTool,
  cancelAgent, failAgent, completeAgent, checkBudget, isTerminal,
} from './cesar/agent-state.js';
export type {
  AgentMessage, AgentTurn, AgentContext, AgentPhase, AgentState,
} from './cesar/agent-state.js';
export {
  makeAssistantChunk, makeToolCall, makeTurnComplete, makeError,
  normalizeSessionChunk, buildApiTurnEvents, unavailableUsage, estimatedUsage,
} from './models/agent-event.js';
export type { AgentEvent, AgentUsage, RawSessionChunk } from './models/agent-event.js';
export { runHooks, hooksFailed, hooksOutput } from './blocks/hooks.js';
export type { HookEvent, HookDef, HookResult } from './blocks/hooks.js';
export { loadSkills, findSkill, renderSkillPrompt } from './blocks/skill-loader.js';
export {
  loadEngineMemory, addEngineNote, setEngineStrengths, setEngineWeaknesses,
  addEngineTendency, getEngineProfile, buildRolePrompt, filePathToMemoryPattern,
  extractPatchFilePatterns, recordForgeOutcome, recordForgeJudgment,
} from './blocks/engine-memory.js';
export type { EngineNote, EngineProfile, EngineMemoryRecord, EngineStrengthObservation } from './blocks/engine-memory.js';
export { rankByTaskClass, buildSpecializedPrompt, assignForgeRoles } from './blocks/role-specialization.js';
export type { EngineRole } from './blocks/role-specialization.js';
export type { Skill } from './blocks/skill-loader.js';
export { createSidechainLogger } from '@kernlang/agon-kernel';
export { createBrainstormHostServices } from './blocks/brainstorm-host.js';
export { createForgeHostServices, createForgeWorkflowEffects } from './blocks/forge-host.js';
export type { SidechainEvent, SidechainLogger } from '@kernlang/agon-kernel';
export {
  buildForgeProvenance,
  renderProvenanceMarkdown,
  renderProvenanceJson,
  sha256OfFile,
  writeProvenanceReport,
} from './provenance.js';
export type { ProvenanceLedger, ProvenanceContribution } from './provenance.js';
export { validateEngineConfig, validateEngineDir, EngineDefinitionSchema } from './schemas/engine-schema.js';
export { validateManifest } from './models/extension-manifest.js';
export type { ExtensionManifest, ExtensionContributions, CommandContribution, LoadedExtension } from './models/extension-manifest.js';
export { CommandRegistry } from './signals/command-registry.js';
export type { CommandDefinition, CommandHandler } from './signals/command-registry.js';
export { registerBuiltinCommands } from './blocks/builtin-commands.js';
export { EventBus, bridgeShellHooks } from './signals/event-bus.js';
export type { EventPayload, EventListener } from './signals/event-bus.js';
export { EngineHealth, engineHealth, classifyDispatchFailure, authFailureHint, authLoginHint } from './signals/engine-health.js';
export type { EngineHealthRecord } from './signals/engine-health.js';
export type { ValidatedEngineDefinition } from './schemas/engine-schema.js';
export { sessionContext } from './blocks/session-context.js';
export type { SessionResult, BrainstormResultData, CampfireResultData, TribunalResultData, ForgeResultData, ThinkResultData, CouncilResultData, SynthesisResultData, NeroResultData, ReviewResultData, ResearchResultData, ChromeResultData } from '@kernlang/agon-support-persistence';
export {
  splitPromptBlocks, mergeBlocksByRole,
} from './blocks/prompt-builder.js';
export type { PromptBlock } from './blocks/prompt-builder.js';
// ── Team Competition ──
export {
  lineupKey, makeFormat, assignTeamRoles, composeTeams, computeContributionWeights,
} from './teams/team.js';
export type {
  TeamRole, TeamComposeMode, TeamCoopStrategy, TeamMember, TeamSpec, TeamFormat,
  TeamRoundTrace, TeamSubmission, TeamScoreCard, TeamMatchResult, TeamEvent,
} from './teams/team.js';
export { getTeamElo, updateTeamElo, predictTeamRating } from './teams/team-elo.js';
export type { TeamCompositionRating, TeamRoleRating, TeamEloRecord } from './teams/team-elo.js';
export { buildRagIndex, queryRag, collectCorpusFiles, chunkMarkdown, embedTexts, embedSidecarHint, ragDir, loadRagIndex, cosineTopK, isGrounded, formatCitedBlocks, formatCitationFootnotes, AgonPersistentRagVectorStore, adapterNamespaceDir, createAgonRagVectorStoreContract, RAG_DEFAULT_TOP_K, RAG_GROUNDED_MIN_SCORE } from './rag.js';
export type { RagChunk, RagHit, RagManifest, RagIndexResult, RagQueryResult } from './rag.js';
export { classifyRuntimePilotChange } from './workflows/runtime-pilot.js';
// ── Guard-fire telemetry (Phase 0) — pure tracker (Module A) + JSONL/counters store (Module A2) ──
export {
  normalizeForHash, contentHashOf, tokenSetJaccard,
  deriveGroundedWriteResolution, deriveGroundedWriteResolutionMulti, deriveCalibrationBucket,
  createTurnTracker, GuardTurnTracker,
  GUARD_TELEMETRY_THRESHOLDS,
  guardTelemetryDir, guardTelemetryEnabled,
  appendGuardTelemetry, applyGuardCounters, updateGuardCounters,
  readGuardCounters, recommendGuardAction,
} from './telemetry.js';
export type {
  GuardId, GuardResolutionLabel, CalibrationBucket,
  BlockedCallInfo, GuardFireResolution, GuardFireEvent,
  TurnTelemetryRecord, GuardTelemetryThresholds, ReadSpinThresholds,
  GuardCounterCell, GuardTurnAggregate, GuardCounters,
} from './telemetry.js';
// ── Diagnostics (Module D2) — post-edit checker discovery + per-session DiagnosticRunner ──
export {
  discoverChecker, parseCheckerOutput,
  normalizeMessage, fingerprintOf,
  REPO_ROOT_MARKERS, RUFF_CONFIG_FILES,
  DiagnosticRunner,
  normalizeEditedPath, renderDigestText,
  DEBOUNCE_MS, BUDGET_MS, DIGEST_MAX_LINES, QUEUE_CAP, CLEAN_BASELINE,
} from './diagnostics.js';
export type {
  CheckerPlan, CheckerLine, CheckerLang,
  DiagnosticDigest, SpawnLike,
} from './diagnostics.js';
// ── GuardPipeline (P1 Module D1) — pure mode resolution + per-call/per-turn
//    guard decisions (grounded-write / evidence / information-gain /
//    confidence-gate) + the per-session read-path registry. ──
export {
  resolveGuardMode, readGuardModesFromConfig, asGuardMode,
  DEFAULT_GUARD_MODE, GUARD_MODES,
  ReadPathRegistry, canonicalizePath, extractResultPaths,
  consultGroundedWrite, isWriteTool, writeTargetPath, groundedWriteFeedback,
  consultFinalText, isCompletionClaim, hasUnresolvedFailure, hasEvidence,
  stripNonAssertionSpans,
  computeInfoGain, isStallStep, advanceStall, createInfoGainState, hashBashStdout,
  STALL_NUDGE_STEP, STALL_STRONG_NUDGE_STEP, STALL_HARD_STOP_STEP, GLOBAL_STALL_HARD_STOP,
  consultConfidenceGate, isRiskyBash, isGatedCall, gatedCategory,
  BROAD_WRITE_THRESHOLD, DISPATCH_TOOLS, RISKY_BASH_RE,
  consultGuard, consultBatch, applyShadow, countDistinctWriteFiles,
} from './guards.js';
export type {
  GuardMode, GuardSnapshot, GuardVerdict, GuardCall,
  TurnEvidence, SpinState, ConfidenceState,
  UserGuardConfig, StepObservation, InfoGainState, StallResult,
  ShadowableVerdict, BatchVerdict,
} from './guards.js';
