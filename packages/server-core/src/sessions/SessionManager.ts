import type { EventSink, RpcServer } from '@craft-agent/server-core/transport'
import { CLIENT_BROWSER_INVOKE } from '@craft-agent/server-core/transport'
import type { ISessionManager, IBrowserPaneManager, ExecutePromptAutomationInput } from '@craft-agent/server-core/handlers'
import { RemoteBrowserPaneManager } from './RemoteBrowserPaneManager'
import { validateFilePath, getWorkspaceAllowedDirs } from '@craft-agent/server-core/handlers'
import { createScopedLogger, CONSOLE_LOGGER, type PlatformServices, type Logger } from '@craft-agent/server-core/runtime'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'path'
import { closeSync, constants as FS_CONSTANTS, existsSync, openSync, readFileSync, readSync, statSync } from 'fs'
import { access, open, readFile, stat, writeFile, mkdir } from 'fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { totalmem } from 'node:os'
import { type AgentEvent, setPermissionMode, hydratePreviousPermissionMode, getPermissionModeDiagnostics, type PermissionMode, unregisterSessionScopedToolCallbacks, mergeSessionScopedToolCallbacks, AbortReason, type AuthRequest, type AuthResult, type CredentialAuthRequest, type BrowserPaneFns, generateConversationSummary, type SpawnSessionRequest, type SpawnSessionResult } from '@craft-agent/shared/agent'
import {
  resolveSessionConnection,
  createBackendFromConnection,
  resolveBackendContext,
  createBackendFromResolvedContext,
  cleanupSourceRuntimeArtifacts,
  providerTypeToAgentProvider,
  type AgentBackend,
  type BackendHostRuntimeContext,
  type PostInitResult,
} from '@craft-agent/shared/agent/backend'
import { LLM_QUERY_TIMEOUT_MS, withTimeout, type LLMQueryRequest, type LLMQueryResult } from '@craft-agent/shared/agent/llm-tool'
import { getLlmConnection, getLlmConnections, getDefaultLlmConnection, getDefaultThinkingLevel, resetManagedAnthropicAuthEnvVars, resolveMidStreamBehavior, getPersistedUiLanguage, resolveTitleLanguageName, connectionUsesVisionBridge, resolveVisionBridgeConfig } from '@craft-agent/shared/config'
import { PrivilegedExecutionBroker } from '@craft-agent/server-core/services'
import { isValidWorkingDirectory } from '../utils/path-validation'
import { InitGate } from '@craft-agent/server-core/domain'
import { i18n } from '@craft-agent/shared/i18n'
import {
  getWorkspaces,
  getWorkspaceByNameOrId,
  loadConfigDefaults,
  loadPreferences,
  migrateLegacyCredentials,
  migrateLegacyLlmConnectionsConfig,
  migrateOrphanedDefaultConnections,
  MODEL_REGISTRY,
  type Workspace,
  type WorkspaceInfo,
} from '@craft-agent/shared/config'
import type { ActiveSessionInfo, SessionProcessingStatus } from '@craft-agent/core/types'
import type { CreateSessionOptions } from '@craft-agent/shared/protocol'
import { loadWorkspaceConfig, type WorkspaceGoalLoopDefaultMode, type WorkspaceGoalLoopQualityMode } from '@craft-agent/shared/workspaces'
import {
  // Session persistence functions
  listSessions as listStoredSessions,
  loadSession as loadStoredSession,
  loadSessionAsync as loadStoredSessionAsync,
  saveSession as saveStoredSession,
  createSession as createStoredSession,
  deleteSession as deleteStoredSession,
  updateSessionMetadata,
  patchSessionHeaderFromSource,
  setSessionBusinessStage,
  canUpdateSdkCwd,
  setPendingPlanExecution as setStoredPendingPlanExecution,
  markCompactionComplete as markStoredCompactionComplete,
  markPendingPlanExecutionDispatched as markStoredPendingPlanExecutionDispatched,
  clearPendingPlanExecution as clearStoredPendingPlanExecution,
  getPendingPlanExecution as getStoredPendingPlanExecution,
  getSessionAttachmentsPath,
  getSessionPath as getSessionStoragePath,
  getSessionOutputPath,
  ensureSessionDir,
  getSessionFilePath,
  generateSessionId,
  sessionPersistenceQueue,
  getHeaderMetadataSignature,
  writeSessionJsonl,
  serializeSession,
  validateBundle,
  type SessionBundle,
  type DispatchMode,
  type StoredSession,
  type StoredMessage,
  type SessionMetadata,
  type SessionStatus,
  type SessionHeader,
  type SessionGoalMode,
  type SessionGoalCriterionKind,
  type SessionGoalAuditResult,
  type SessionGoalState,
  type SessionTaskContract,
  type SessionGoalFailureCategory,
  type SessionDocumentQualityMode,
  type SessionOrchestrationState,
  type ProjectMemoryScope,
  buildSessionOrchestrationState,
  appendSubAgentLifecycleEntry,
  attachOrchestrationArtifacts,
  filterSupersededSubAgentHandoffs,
  markSubAgentHandoffNeedsReview,
  markSubAgentHandoffReady,
  mergeSessionOrchestrationState,
  resumeSessionOrchestrationForFollowUp,
  syncOrchestrationSelectedSources,
  transitionOrchestrationPhase,
  updateOrchestrationTaskStatus,
  pickSessionFields,
} from '@craft-agent/shared/sessions'
import { loadWorkspaceSources, loadAllSources, getSourcesBySlugs, isSourceUsable, type LoadedSource, type McpServerConfig, getSourcesNeedingAuth, getSourceCredentialManager, getSourceServerBuilder, type SourceWithCredential, isApiOAuthProvider, hasRenewEndpoint, SERVER_BUILD_ERRORS, TokenRefreshManager, createTokenGetter } from '@craft-agent/shared/sources'
import { ConfigWatcher, type ConfigWatcherCallbacks } from '@craft-agent/shared/config'
import { getValidClaudeOAuthToken } from '@craft-agent/shared/auth'
import { resolveAuthEnvVars } from '@craft-agent/shared/config'
import { toolMetadataStore, getLastApiError } from '@craft-agent/shared/interceptor'
import { isParentTaskTool } from '@craft-agent/shared/utils/toolNames'
import { restoreFiles } from '@craft-agent/shared/utils/bundle-files'
import { getCredentialManager } from '@craft-agent/shared/credentials'
import { CraftMcpClient, McpClientPool, McpPoolServer } from '@craft-agent/shared/mcp'
import { type Session, type SessionEvent, type FileAttachment, type SendMessageOptions, type UnreadSummary, type RemoteSessionTransferPayload, type ImportRemoteSessionTransferResult, type OptimizePromptRequest, type OptimizePromptResult, type SuggestKnowledgeBaseCategoryRequest, type SuggestKnowledgeBaseCategoryResult, type SessionGoalUpdate, RPC_CHANNELS, generateMessageId } from '@craft-agent/shared/protocol'
import { messageToStored, storedToMessage, type Message, type StoredAttachment, type ToolDisplayMeta } from '@craft-agent/core/types'
import { formatPathsToRelative, formatToolInputPaths, perf, encodeIconToDataUrlAsync, getEmojiIcon, resetSummarizationClient, resolveToolIcon, readFileAttachment, selectSpreadMessages, normalizePath } from '@craft-agent/shared/utils'
import { loadAllSkills, loadSkillBySlug, invalidateSkillsCache, type LoadedSkill } from '@craft-agent/shared/skills'
import { invalidateContextFileCache } from '@craft-agent/shared/prompts/system'
import { buildPromptOptimizationInstruction, createPromptOptimizationFallback, normalizeOptimizedPrompt } from '@craft-agent/shared/prompts'
import { getToolIconsDir, getMiniModel } from '@craft-agent/shared/config'
import { getDefaultSummarizationModel } from '@craft-agent/shared/config/models'
import type { SummarizeCallback } from '@craft-agent/shared/sources'
import { type ThinkingLevel, DEFAULT_THINKING_LEVEL, normalizeThinkingLevel } from '@craft-agent/shared/agent/thinking-levels'
import { MarkItDown } from 'markitdown-js'
import { evaluateAutoLabels } from '@craft-agent/shared/labels/auto'
import { listLabels, loadLabelConfig } from '@craft-agent/shared/labels/storage'
import { extractLabelId, resolveSessionLabels } from '@craft-agent/shared/labels'
import { ensureLabelsExist } from '@craft-agent/shared/labels/crud'
import { loadStatusConfig } from '@craft-agent/shared/statuses/storage'
import { AutomationSystem, createPromptHistoryEntry, appendAutomationHistoryEntry, resolveAutomationsConfigPath, type AutomationSystemMetadataSnapshot } from '@craft-agent/shared/automations'
import { buildBackendRuntimeSignature, buildRestartRequiredSignature, filterAttachmentsForModelInput } from './runtime-config'
import { applyVisionBridgeToMessage } from './vision-bridge'
import type { SessionSpawnStatus } from '@craft-agent/session-tools-core'
import { GOAL_FULL_TEXT_AUDIT_MAX_BYTES, GoalController, type GoalEvidencePackageWriter, type GoalFileVerifier, type GoalReviewInput, type GoalReviewResult, type GoalSpawnedSessionSummary } from './goal-controller'
import { enforceGoalCompletionGates } from './goal-completion-gates'
import { getAgentSessionStatusGateError } from './goal-completion-gate'
import {
  decideSpawnMemoryGuard,
  readSpawnMemoryGuardEnvLimits,
  resolveSpawnTotalLimitKb,
  type SpawnMemoryGuardDecision,
} from './runtime-memory-guard'
import { decideTenderParentSpawnGate } from './tender-spawn-gate'
import {
  getSpawnActivityTimeoutMs,
  isSpawnReportReady,
  resolveParentSpawnHandoffBarrier,
  resolveSpawnActivityState,
  type ParentSpawnHandoffBarrierDecision,
} from './spawn-lifecycle'
import { verifyDocumentArtifactReadiness } from './document-artifact-readiness'
import { buildGoalCriteriaFromMessage, buildGoalCriteriaUpdateFromMessage, buildGoalExecutionPolicyFromMessage, buildTaskContractFromMessage, formatTaskContractForPrompt, mergeTaskContracts } from './goal-criteria'
import { attachWritingSkillToSend } from './writing-skill-attach'
import { runGoalQualityCouncilReview } from './quality-orchestrator'
import {
  extractDocxTemplateProfile,
  extractMarkdownTemplateProfile,
  extractPdfTemplateProfile,
} from '../documents/template-profile'
import { getWorkingDirectoryLockDecision } from './working-directory-lock'
import {
  buildOrchestrationArtifactPaths,
  getOrchestrationReportPath,
  pickOrchestrationTaskForSpawn,
  writeGoalEvidencePackage,
  writeOrchestrationProgressLedger,
  writeOrchestrationTaskBrief,
} from './orchestration-artifacts'
import {
  buildKnowledgeBaseCategoryFallback,
  buildKnowledgeBaseCategorySuggestionInstruction,
  normalizeKnowledgeBaseCategorySuggestion,
} from './knowledge-base-category-suggestion'
import { createSpreadsheetMarkdownPreview } from '../handlers/rpc/files'
import { ensureProjectMemoryLite, loadProjectMemoryReviewerPerformanceSummary, recordProjectMemoryGoalAudit } from '../project-memory-lite'
import {
  resolveTenderStageParentBarrier,
  readTenderStageBoardMaxConcurrency,
  bindTenderStageTaskToSpawnedSession,
  readMarkdownPathFromBrief,
} from '../tender-stage-executor'
import { collectSessionThreadIds, isSessionInsideViewedThread } from './unread-thread'
import {
  createToolRecoveryRuntime,
  guardToolRetry,
  registerToolFailure,
  registerToolSuccess,
  type ToolRecoveryRuntime,
} from './tool-recovery'
import {
  buildHarnessGuidance,
  classifyQualityFeedback,
  getHarnessStoreSummary,
  getReusableRouteHints,
  listApprovedHarnessPolicies,
  recordQualityFeedback,
  recordRecoveredToolRoute,
  type HarnessExecutionProfile,
} from './harness-learning'

// Import from server-core domain utilities
import { sanitizeForTitle, shouldActivateBrowserOverlay, normalizeBrowserToolName, rollbackFailedBranchCreation, releaseBrowserOwnershipOnForcedStop } from '@craft-agent/server-core/domain'
import { resizeImageForAPI, resizeIconBuffer } from '@craft-agent/server-core/services'
export { sanitizeForTitle }

// Module-level platform ref — set once during init via setSessionPlatform()
let _platform: PlatformServices | null = null

// Scoped logger — upgraded from console fallback when setSessionPlatform() is called.
// Named `sessionLog` so all ~30 existing call sites remain unchanged.
let sessionLog: Logger = createScopedLogger(CONSOLE_LOGGER, 'session')

export function setSessionPlatform(platform: PlatformServices): void {
  _platform = platform
  sessionLog = createScopedLogger(platform.logger, 'session')
}

type ResolvedSessionConnection = NonNullable<ReturnType<typeof resolveSessionConnection>>

function connectionAllowsModel(connection: ResolvedSessionConnection | null | undefined, model: string | null): boolean {
  if (!model || !connection) return true
  const modelIds = connection.models
    ?.map(entry => typeof entry === 'string' ? entry : entry.id)
    .filter((id): id is string => Boolean(id))

  // Older/custom connections may not have a synced model catalog. In that
  // case we cannot safely validate membership, so keep the legacy behavior.
  if (!modelIds || modelIds.length === 0) return true

  return modelIds.includes(model) || connection.defaultModel === model
}

interface SessionRuntimeHooks {
  updateBadgeCount: (count: number) => void
  captureException: (error: unknown, context?: { errorSource?: string; sessionId?: string }) => void
  onSessionStarted: () => void
  onSessionStopped: () => void
}

const defaultSessionRuntimeHooks: SessionRuntimeHooks = {
  updateBadgeCount: () => {},
  onSessionStarted: () => {},
  onSessionStopped: () => {},
  captureException: (error, context) => {
    const err = error instanceof Error ? error : new Error(String(error))
    if (_platform?.captureError) {
      _platform.captureError(err)
      return
    }
    sessionLog.error('[runtime-hooks] captureException fallback:', {
      errorSource: context?.errorSource,
      sessionId: context?.sessionId,
      message: err.message,
      stack: err.stack,
    })
  },
}

let sessionRuntimeHooks: SessionRuntimeHooks = defaultSessionRuntimeHooks

export function setSessionRuntimeHooks(hooks: Partial<SessionRuntimeHooks>): void {
  sessionRuntimeHooks = {
    ...sessionRuntimeHooks,
    ...hooks,
  }
}

function buildBackendHostRuntimeContext(): BackendHostRuntimeContext {
  if (!_platform) throw new Error('setSessionPlatform() must be called before session creation')
  return {
    appRootPath: _platform.appRootPath,
    resourcesPath: _platform.resourcesPath,
    isPackaged: _platform.isPackaged,
  }
}

/**
 * Feature flags for agent behavior
 */
export const AGENT_FLAGS = {
  /** Default modes enabled for new sessions */
  defaultModesEnabled: true,
} as const

const MAX_ADMIN_REMEMBER_MINUTES = 60
const MAX_ANNOTATIONS_PER_MESSAGE = 200
const MAX_ANNOTATION_JSON_BYTES = 32 * 1024

// Window during which fs.watch metadata-revert events from our own atomic write
// are ignored, so the watcher does not roll back the in-memory mutation we
// just persisted. See onSessionMetadataChange.
const METADATA_WRITE_GUARD_MS = 5000

/**
 * Text sent to the session when a plan is approved from outside the desktop
 * UI (e.g. Telegram button). Mirrors the English `plan.approved` i18n key
 * used by the desktop flow at `plan-approval-message.ts`. Not localized —
 * the agent reads this, not the end user.
 */
const PLAN_APPROVAL_MESSAGE = 'Plan approved, please execute.'

// validateSpawnAttachmentPath removed — use shared validateFilePath from @craft-agent/server-core/handlers

const PI_TURN_ANCHORS_VERSION = 1
const PI_TURN_ANCHORS_FILE = 'pi-turn-anchors.json'

interface PiTurnAnchorsIndex {
  version: number
  anchors: Record<string, string>
}

function getPiTurnAnchorsPath(sessionPath: string): string {
  return join(sessionPath, 'meta', PI_TURN_ANCHORS_FILE)
}

export async function loadPiTurnAnchors(sessionPath: string): Promise<PiTurnAnchorsIndex> {
  const filePath = getPiTurnAnchorsPath(sessionPath)
  try {
    const raw = await readFile(filePath, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<PiTurnAnchorsIndex>
    const anchors = (parsed.anchors && typeof parsed.anchors === 'object') ? parsed.anchors : {}
    const normalized: Record<string, string> = {}
    for (const [messageId, anchor] of Object.entries(anchors)) {
      if (typeof messageId === 'string' && typeof anchor === 'string' && messageId && anchor) {
        normalized[messageId] = anchor
      }
    }
    return {
      version: PI_TURN_ANCHORS_VERSION,
      anchors: normalized,
    }
  } catch {
    return {
      version: PI_TURN_ANCHORS_VERSION,
      anchors: {},
    }
  }
}

async function getPiTurnAnchor(sessionPath: string, messageId: string): Promise<string | undefined> {
  if (!messageId) return undefined
  const index = await loadPiTurnAnchors(sessionPath)
  return index.anchors[messageId]
}

export async function savePiTurnAnchor(sessionPath: string, messageId: string, anchorId: string): Promise<void> {
  if (!messageId || !anchorId) return

  const index = await loadPiTurnAnchors(sessionPath)
  if (index.anchors[messageId] === anchorId) return

  index.anchors[messageId] = anchorId

  const filePath = getPiTurnAnchorsPath(sessionPath)
  await mkdir(join(sessionPath, 'meta'), { recursive: true })
  await writeFile(filePath, JSON.stringify(index), 'utf-8')
}

/**
 * Copy Pi turn anchors from the source session into the branch session,
 * filtered to the messages actually carried into the branch.
 *
 * Without this, branching a branch is silently lossy: the source branch's
 * sidecar contains no anchors for messages copied from its own parent, so a
 * downstream branch falls back to "full-history fork" — discarding the
 * branch cutoff and producing a session whose visible history doesn't match
 * what the LLM sees. See craft-agents-oss#782.
 */
export async function copyPiTurnAnchorsForBranch(
  sourceSessionPath: string,
  branchSessionPath: string,
  branchedMessageIds: Iterable<string>,
): Promise<void> {
  const index = await loadPiTurnAnchors(sourceSessionPath)
  if (Object.keys(index.anchors).length === 0) return
  const idSet = new Set(branchedMessageIds)
  const filtered: Record<string, string> = {}
  for (const [messageId, anchor] of Object.entries(index.anchors)) {
    if (idSet.has(messageId)) {
      filtered[messageId] = anchor
    }
  }
  if (Object.keys(filtered).length === 0) return
  await mkdir(join(branchSessionPath, 'meta'), { recursive: true })
  await writeFile(
    getPiTurnAnchorsPath(branchSessionPath),
    JSON.stringify({ version: PI_TURN_ANCHORS_VERSION, anchors: filtered }),
    'utf-8',
  )
}

const CLAUDE_TURN_ANCHORS_VERSION = 1
const CLAUDE_TURN_ANCHORS_FILE = 'claude-turn-anchors.json'

interface ClaudeTurnAnchorRecord {
  sdkSessionId: string
  sdkMessageUuid: string
}

interface ClaudeTurnAnchorsIndex {
  version: number
  anchors: Record<string, ClaudeTurnAnchorRecord>
}

function getClaudeTurnAnchorsPath(sessionPath: string): string {
  return join(sessionPath, 'meta', CLAUDE_TURN_ANCHORS_FILE)
}

function isClaudeMessageUuid(turnId: string): boolean {
  return /^msg_[A-Za-z0-9]+$/.test(turnId)
}

async function loadClaudeTurnAnchors(sessionPath: string): Promise<ClaudeTurnAnchorsIndex> {
  const filePath = getClaudeTurnAnchorsPath(sessionPath)
  try {
    const raw = await readFile(filePath, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<ClaudeTurnAnchorsIndex>
    const anchors = (parsed.anchors && typeof parsed.anchors === 'object') ? parsed.anchors : {}
    const normalized: Record<string, ClaudeTurnAnchorRecord> = {}

    for (const [messageId, value] of Object.entries(anchors)) {
      if (!messageId || typeof messageId !== 'string') continue
      if (!value || typeof value !== 'object') continue
      const sdkSessionId = (value as { sdkSessionId?: unknown }).sdkSessionId
      const sdkMessageUuid = (value as { sdkMessageUuid?: unknown }).sdkMessageUuid
      if (typeof sdkSessionId === 'string' && sdkSessionId && typeof sdkMessageUuid === 'string' && sdkMessageUuid) {
        normalized[messageId] = { sdkSessionId, sdkMessageUuid }
      }
    }

    return {
      version: CLAUDE_TURN_ANCHORS_VERSION,
      anchors: normalized,
    }
  } catch {
    return {
      version: CLAUDE_TURN_ANCHORS_VERSION,
      anchors: {},
    }
  }
}

async function getClaudeTurnAnchor(sessionPath: string, messageId: string): Promise<ClaudeTurnAnchorRecord | undefined> {
  if (!messageId) return undefined
  const index = await loadClaudeTurnAnchors(sessionPath)
  return index.anchors[messageId]
}

async function saveClaudeTurnAnchor(
  sessionPath: string,
  messageId: string,
  sdkSessionId: string,
  sdkMessageUuid: string,
): Promise<void> {
  if (!messageId || !sdkSessionId || !sdkMessageUuid) return

  const index = await loadClaudeTurnAnchors(sessionPath)
  const previous = index.anchors[messageId]
  if (previous && previous.sdkSessionId === sdkSessionId && previous.sdkMessageUuid === sdkMessageUuid) return

  index.anchors[messageId] = {
    sdkSessionId,
    sdkMessageUuid,
  }

  const filePath = getClaudeTurnAnchorsPath(sessionPath)
  await mkdir(join(sessionPath, 'meta'), { recursive: true })
  await writeFile(filePath, JSON.stringify(index), 'utf-8')
}

/**
 * Build MCP and API servers from sources using the new unified modules.
 * Handles credential loading and server building in one step.
 * When auth errors occur, updates source configs to reflect actual state.
 *
 * @param sources - Sources to build servers for
 * @param sessionPath - Optional path to session folder for saving large API responses
 * @param tokenRefreshManager - Optional TokenRefreshManager for OAuth token refresh
 */
async function buildServersFromSources(
  sources: LoadedSource[],
  sessionPath?: string,
  tokenRefreshManager?: TokenRefreshManager,
  summarize?: SummarizeCallback
) {
  const span = perf.span('sources.buildServers', { count: sources.length })
  const credManager = getSourceCredentialManager()
  const serverBuilder = getSourceServerBuilder()

  // Load credentials for all sources
  const sourcesWithCreds: SourceWithCredential[] = await Promise.all(
    sources.map(async (source) => ({
      source,
      token: await credManager.getToken(source),
      credential: await credManager.getApiCredential(source),
    }))
  )
  span.mark('credentials.loaded')

  // Build token getter for refreshable sources (OAuth + renew-endpoint)
  // Uses TokenRefreshManager for unified refresh logic (DRY principle)
  const getTokenForSource = (source: LoadedSource) => {
    const provider = source.config.provider
    // Provider-specific OAuth (Google, Slack, Microsoft) or generic OAuth (authType: 'oauth')
    if (isApiOAuthProvider(provider) || source.config.api?.authType === 'oauth') {
      const manager = tokenRefreshManager ?? new TokenRefreshManager(credManager, {
        log: (msg) => sessionLog.debug(msg),
      })
      return createTokenGetter(manager, source)
    }
    // API renew endpoint — non-OAuth token refresh
    if (hasRenewEndpoint(source)) {
      const manager = tokenRefreshManager ?? new TokenRefreshManager(credManager, {
        log: (msg) => sessionLog.debug(msg),
      })
      return createTokenGetter(manager, source)
    }
    return undefined
  }

  // Per-request credential getter for non-OAuth / non-renew API sources
  // (bearer / header / query / basic auth).
  //
  // Without this, the in-process API tool captures the credential as a static
  // string at build time and keeps using it forever — meaning a fresh JWT
  // entered via source_credential_prompt is ignored until session restart.
  //
  // With this getter, every API call reads the latest credential from the
  // vault, so credential updates take effect on the next call. OAuth and
  // renew-endpoint sources have their own refresh logic via TokenRefreshManager
  // and are skipped here.
  const getCredentialForSource = (source: LoadedSource) => {
    if (source.config.type !== 'api') return undefined
    if (source.config.api?.authType === 'none') return undefined
    if (isApiOAuthProvider(source.config.provider)) return undefined
    if (source.config.api?.authType === 'oauth') return undefined
    if (hasRenewEndpoint(source)) return undefined
    return async () => credManager.getApiCredential(source)
  }

  // Pass sessionPath to enable saving large API responses to session folder
  const result = await serverBuilder.buildAll(
    sourcesWithCreds,
    getTokenForSource,
    sessionPath,
    summarize,
    getCredentialForSource,
  )
  span.mark('servers.built')
  span.setMetadata('mcpCount', Object.keys(result.mcpServers).length)
  span.setMetadata('apiCount', Object.keys(result.apiServers).length)

  // Update source configs for auth errors so UI reflects actual state.
  // Re-classify AUTH_REQUIRED → TOKEN_EXPIRED when the credential is merely
  // expired-but-refreshable; in that case the refresh cycle handles recovery
  // and we must NOT prematurely mark the source as needing re-auth (#710).
  for (const error of result.errors) {
    if (error.error !== SERVER_BUILD_ERRORS.AUTH_REQUIRED) continue
    const source = sources.find(s => s.config.slug === error.sourceSlug)
    if (!source) continue

    const cred = await credManager.load(source)
    const isExpiredRefreshable =
      cred &&
      (credManager.isExpired(cred) || credManager.needsRefresh(cred)) &&
      (cred.refreshToken || hasRenewEndpoint(source))

    if (isExpiredRefreshable) {
      error.error = SERVER_BUILD_ERRORS.TOKEN_EXPIRED
      sessionLog.debug(`Source ${error.sourceSlug}: TOKEN_EXPIRED — refresh cycle will handle`)
      continue
    }

    credManager.markSourceNeedsReauth(source, 'Token missing or expired')
    sessionLog.info(`Marked source ${error.sourceSlug} as needing re-auth`)
  }

  span.end()
  return result
}

/**
 * Result of expired-credential refresh.
 */
interface RefreshExpiredCredentialsResult {
  /** Number of sources whose tokens were successfully refreshed */
  refreshedCount: number
  /** Sources that failed to refresh (for warning display) */
  failedSources: Array<{ slug: string; reason: string }>
}

/**
 * Refresh expired OAuth / renew-endpoint tokens for the given sources.
 *
 * Side effects (carried by `TokenRefreshManager.ensureFreshToken`):
 * - Success: source.config.isAuthenticated = true (in-memory + on disk).
 * - Failure: source.config.isAuthenticated = false + connectionStatus = 'needs_auth'
 *   (in-memory + on disk), so isSourceUsable() returns false and the source is
 *   excluded from intendedSlugs by callers.
 *
 * The caller is responsible for building servers AFTER this returns — that way
 * a single fresh build sees the correct credentials and the correct usable set.
 * Issue #710.
 */
async function refreshExpiredCredentials(
  sources: LoadedSource[],
  tokenRefreshManager: TokenRefreshManager
): Promise<RefreshExpiredCredentialsResult> {
  sessionLog.debug('[OAuth] Checking if any tokens need refresh')

  const needRefresh = await tokenRefreshManager.getSourcesNeedingRefresh(sources)
  if (needRefresh.length === 0) {
    return { refreshedCount: 0, failedSources: [] }
  }

  sessionLog.debug(`[OAuth] Refreshing ${needRefresh.length} source(s): ${needRefresh.map(s => s.config.slug).join(', ')}`)

  const { refreshed, failed } = await tokenRefreshManager.refreshSources(needRefresh)

  const failedSources = failed.map(({ source, reason }) => ({
    slug: source.config.slug,
    reason,
  }))

  return { refreshedCount: refreshed.length, failedSources }
}

/**
 * Apply bridge-mcp-server updates for backends that use it.
 * Delegates to the backend's own applyBridgeUpdates() method.
 * Each backend handles its own strategy via applyBridgeUpdates().
 */
async function applyBridgeUpdates(
  agent: AgentInstance,
  sessionPath: string,
  enabledSources: LoadedSource[],
  mcpServers: Record<string, import('@craft-agent/shared/agent/backend').SdkMcpServerConfig>,
  sessionId: string,
  workspaceRootPath: string,
  context: string,
  poolServerUrl?: string
): Promise<void> {
  await agent.applyBridgeUpdates({
    sessionPath,
    enabledSources,
    mcpServers,
    sessionId,
    workspaceRootPath,
    context,
    poolServerUrl,
  })
}

function stringArraysEqual(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false
  return left.every((value, index) => value === right[index])
}

/**
 * Resolve tool display metadata for a tool call.
 * Returns metadata with base64-encoded icon for viewer compatibility.
 *
 * @param toolName - Tool name from the event (e.g., "Skill", "mcp__linear__list_issues")
 * @param toolInput - Tool input (used for Skill tool to get skill identifier)
 * @param workspaceRootPath - Path to workspace for loading skills/sources
 * @param sources - Loaded sources for the workspace
 */
const BROWSER_TOOL_ICON_FILENAME = 'chrome.svg'
let browserToolIconDataUrlCache: string | null | undefined

async function getBrowserToolIconDataUrl(): Promise<string | undefined> {
  // Cache miss sentinel: undefined means "not computed yet"
  if (browserToolIconDataUrlCache !== undefined) {
    return browserToolIconDataUrlCache ?? undefined
  }

  try {
    const iconCandidates = [
      join(getToolIconsDir(), BROWSER_TOOL_ICON_FILENAME),
      // Dev fallback (before sync to ~/.agent-pi/tool-icons)
      join(process.cwd(), 'apps', 'electron', 'resources', 'tool-icons', BROWSER_TOOL_ICON_FILENAME),
      // Packaged fallback (app resources)
      join(process.resourcesPath, 'tool-icons', BROWSER_TOOL_ICON_FILENAME),
    ]

    for (const iconPath of iconCandidates) {
      if (!existsSync(iconPath)) continue
      const encoded = await encodeIconToDataUrlAsync(iconPath, { resize: resizeIconBuffer })
      if (encoded) {
        browserToolIconDataUrlCache = encoded
        return encoded
      }
    }

    browserToolIconDataUrlCache = null
  } catch {
    browserToolIconDataUrlCache = null
  }

  return browserToolIconDataUrlCache ?? undefined
}

async function resolveToolDisplayMeta(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  workspaceRootPath: string,
  sources: LoadedSource[]
): Promise<ToolDisplayMeta | undefined> {
  // Check if it's an MCP tool (format: mcp__<serverSlug>__<toolName>)
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__')
    if (parts.length >= 3) {
      const serverSlug = parts[1]
      const toolSlug = parts.slice(2).join('__')

      // Internal MCP server tools (session, docs)
      const internalMcpServers: Record<string, Record<string, string>> = {
        'session': {
          'SubmitPlan': 'Submit Plan',
          'call_llm': 'LLM Query',
          'config_validate': 'Validate Config',
          'skill_validate': 'Validate Skill',
          'mermaid_validate': 'Validate Mermaid',
          'source_test': 'Test Source',
          'source_oauth_trigger': 'OAuth',
          'source_google_oauth_trigger': 'Google Auth',
          'source_slack_oauth_trigger': 'Slack Auth',
          'source_microsoft_oauth_trigger': 'Microsoft Auth',
          'source_credential_prompt': 'Enter Credentials',
          'transform_data': 'Transform Data',
          'render_template': 'Render Template',
          'update_user_preferences': 'Update Preferences',
          'send_developer_feedback': 'Send Feedback',
          'browser_tool': 'Browser',
        },
        'craft-agents-docs': {
          'SearchCraftAgents': 'Search Docs',
        },
      }

      const internalServer = internalMcpServers[serverSlug]
      if (internalServer) {
        const displayName = internalServer[toolSlug]
        if (displayName) {
          const normalizedBrowserTool = normalizeBrowserToolName(toolSlug)
          return {
            displayName,
            iconDataUrl: normalizedBrowserTool ? await getBrowserToolIconDataUrl() : undefined,
            category: 'native' as const,
          }
        }
      }

      // External source tools
      let sourceSlug = serverSlug

      // Special case: api-bridge server embeds source slug in tool name as "api_{slug}"
      // e.g., mcp__api-bridge__api_stripe → sourceSlug = "stripe"
      if (sourceSlug === 'api-bridge' && toolSlug.startsWith('api_')) {
        sourceSlug = toolSlug.slice(4)
      }

      const source = sources.find(s => s.config.slug === sourceSlug)
      if (source) {
        // Try file-based icon first, fall back to emoji icon from config
        const iconDataUrl = source.iconPath
          ? await encodeIconToDataUrlAsync(source.iconPath, { resize: resizeIconBuffer })
          : getEmojiIcon(source.config.icon)
        return {
          displayName: source.config.name,
          iconDataUrl,
          description: source.config.tagline,
          category: 'source' as const,
        }
      }
    }
    return undefined
  }

  // Check if it's the Skill tool
  if (toolName === 'Skill' && toolInput) {
    // Skill input has 'skill' param with format: "skillSlug" or "workspaceId:skillSlug"
    const skillParam = toolInput.skill as string | undefined
    if (skillParam) {
      // Extract skill slug (remove workspace prefix if present)
      const skillSlug = skillParam.includes(':') ? skillParam.split(':').pop() : skillParam
      if (skillSlug) {
        // Load skills and find the one being invoked
        try {
          const skills = loadAllSkills(workspaceRootPath)
          const skill = skills.find(s => s.slug === skillSlug)
          if (skill) {
            // Try file-based icon first, fall back to emoji icon from metadata
            const iconDataUrl = skill.iconPath
              ? await encodeIconToDataUrlAsync(skill.iconPath, { resize: resizeIconBuffer })
              : getEmojiIcon(skill.metadata.icon)
            return {
              displayName: skill.metadata.name,
              iconDataUrl,
              description: skill.metadata.description,
              category: 'skill' as const,
            }
          }
        } catch {
          // Skills loading failed, skip
        }
      }
    }
    return undefined
  }

  // CLI tool icon resolution for Bash commands
  // Parses the command string to detect known tools (git, npm, docker, etc.)
  // and resolves their brand icon from ~/.agent-pi/tool-icons/
  if (toolName === 'Bash' && toolInput?.command) {
    try {
      const toolIconsDir = getToolIconsDir()
      const match = resolveToolIcon(String(toolInput.command), toolIconsDir)
      if (match) {
        return {
          displayName: match.displayName,
          iconDataUrl: match.iconDataUrl,
          category: 'native' as const,
        }
      }
    } catch {
      // Icon resolution is best-effort — never crash the session for it
    }
  }

  // Native browser tool names (with Chrome icon)
  const normalizedBrowserToolName = normalizeBrowserToolName(toolName)
  if (normalizedBrowserToolName) {
    const browserDisplayName = normalizedBrowserToolName
      .split('_')
      .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
      .join(' ')
      .replace(/^browser\s+/i, 'Browser ')

    return {
      displayName: browserDisplayName,
      iconDataUrl: await getBrowserToolIconDataUrl(),
      category: 'native' as const,
    }
  }

  // Native tool display names (no icons - UI handles these with built-in icons)
  // This ensures toolDisplayMeta is always populated for consistent display
  const nativeToolNames: Record<string, string> = {
    'Read': 'Read',
    'Write': 'Write',
    'Edit': 'Edit',
    'Bash': 'Terminal',
    'Grep': 'Search',
    'Glob': 'Find Files',
    'Task': 'Agent',
    'Agent': 'Agent',
    'WebFetch': 'Fetch URL',
    'WebSearch': 'Web Search',
    'TodoWrite': 'Update Todos',
    'NotebookEdit': 'Edit Notebook',
    'KillShell': 'Kill Shell',
    'TaskOutput': 'Task Output',
  }

  const nativeDisplayName = nativeToolNames[toolName]
  if (nativeDisplayName) {
    return {
      displayName: nativeDisplayName,
      category: 'native' as const,
    }
  }

  // Unknown tool - no display metadata (will fall back to tool name in UI)
  return undefined
}

/** Agent type - unified backend interface for all providers */
type AgentInstance = AgentBackend

type QueryLlmCapableAgent = AgentInstance & {
  queryLlm(request: LLMQueryRequest): Promise<LLMQueryResult>
}

const DEFAULT_IDLE_AGENT_RUNTIME_DISPOSE_MS = 30_000

function getIdleAgentRuntimeDisposeMs(): number {
  const raw = process.env.CRAFT_IDLE_AGENT_RUNTIME_DISPOSE_MS
  if (raw === undefined || raw.trim() === '') return DEFAULT_IDLE_AGENT_RUNTIME_DISPOSE_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_IDLE_AGENT_RUNTIME_DISPOSE_MS
  return Math.floor(parsed)
}

export function resolveSpawnedSessionWorkingDirectory(
  requestedWorkingDirectory: string | undefined,
  parentWorkingDirectory: string | undefined,
): CreateSessionOptions['workingDirectory'] {
  if (requestedWorkingDirectory) return requestedWorkingDirectory
  return parentWorkingDirectory ?? 'none'
}

export function resolveExplicitSpawnDispatchPaths(
  request: { briefPath?: string; reportPath?: string },
  workingDirectory: CreateSessionOptions['workingDirectory'],
): { briefPath?: string; reportPath?: string } {
  const hasBrief = Boolean(request.briefPath)
  const hasReport = Boolean(request.reportPath)
  if (!hasBrief && !hasReport) return {}
  if (!hasBrief || !hasReport) {
    throw new Error('spawn_session briefPath and reportPath must be provided together.')
  }
  if (!workingDirectory || workingDirectory === 'none') {
    throw new Error('Explicit spawn dispatch requires a working directory.')
  }

  const root = resolve(workingDirectory)
  const briefPath = resolve(root, request.briefPath!)
  const reportPath = resolve(root, request.reportPath!)
  const isWithinRoot = (candidate: string): boolean => {
    const child = relative(root, candidate)
    return child === '' || (child !== '..' && !child.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(child))
  }
  if (!isWithinRoot(briefPath) || !isWithinRoot(reportPath)) {
    throw new Error('spawn_session briefPath and reportPath must stay inside the spawned session working directory.')
  }
  if (!existsSync(briefPath) || !statSync(briefPath).isFile()) {
    throw new Error(`spawn_session briefPath does not reference an existing file: ${briefPath}`)
  }
  if (briefPath === reportPath) {
    throw new Error('spawn_session reportPath must be different from briefPath.')
  }
  if (existsSync(reportPath) && !statSync(reportPath).isFile()) {
    throw new Error(`spawn_session reportPath must reference a file path: ${reportPath}`)
  }
  return { briefPath, reportPath }
}

export function buildSpawnedSessionGovernancePrompt(
  prompt: string,
  options: {
    parentObjective?: string
    orchestration?: SessionOrchestrationState
    taskBriefPath?: string
    reportPath?: string
    evidencePackagesPath?: string
  } = {},
): string {
  const hasBriefDispatch = Boolean(options.taskBriefPath && options.reportPath)
  if (!options.orchestration && !hasBriefDispatch) return prompt

  const selectedSources = options.orchestration?.policy.selectedSourceSlugs.length
    ? options.orchestration.policy.selectedSourceSlugs.join(', ')
    : '(inherit selected sources)'
  const sourceBoundary = options.orchestration?.policy.forbidWorkingDirectoryDiscovery !== false
    ? 'Use only selected sources, user attachments, or explicitly named paths. Do not inventory/search the working directory as a source corpus.'
    : 'Use working-directory discovery only if the parent prompt explicitly asks for it.'

  return [
    '<spawned_session_contract>',
    'role: child_agent',
    options.parentObjective ? `parent_objective: ${options.parentObjective.slice(0, 500)}` : undefined,
    `selected_sources: ${selectedSources}`,
    `allowed_sources: ${selectedSources}`,
    options.taskBriefPath ? `brief_path: ${options.taskBriefPath}` : undefined,
    options.reportPath ? `report_path: ${options.reportPath}` : undefined,
    options.evidencePackagesPath ? `evidence_packages_path: ${options.evidencePackagesPath}` : undefined,
    `source_boundary: ${sourceBoundary}`,
    hasBriefDispatch
      ? 'scope: read the task brief first, execute only that brief, and write the structured handoff report to report_path.'
      : 'scope: execute only the assigned task in the parent prompt. Do not broaden to other pages, sheets, chapters, formats, or review stages.',
    'spawn_session: forbidden. Do not call spawn_session or create child sessions. If the task is too large or ambiguous, return a structured <agent_handoff> with gaps and recommendation to the main session.',
    'final_artifact: do not write final synthesis artifacts unless the parent prompt explicitly assigns you as final synthesis owner.',
    '</spawned_session_contract>',
    '',
    hasBriefDispatch
      ? 'Read brief_path, use only allowed_sources and explicitly attached files, write report_path, then reply with a concise status and the report path.'
      : prompt,
  ].filter(Boolean).join('\n')
}

function canQueryLlm(agent: AgentInstance | null): agent is QueryLlmCapableAgent {
  return !!agent && typeof (agent as { queryLlm?: unknown }).queryLlm === 'function'
}

async function disposeTemporaryAgentRuntime(agent: AgentInstance, reason: string): Promise<void> {
  try {
    if (agent.disposeForRestart) {
      await agent.disposeForRestart()
    } else {
      agent.destroy()
    }
  } catch (error) {
    sessionLog.warn(`Failed to dispose temporary agent during ${reason}: ${error instanceof Error ? error.message : error}`)
  }
}

interface ManagedSession {
  id: string
  workspace: Workspace
  agent: AgentInstance | null  // Lazy-loaded - null until first message
  idleRuntimeDisposeTimer?: ReturnType<typeof setTimeout>
  spawnHandoffMonitorTimer?: ReturnType<typeof setTimeout>
  spawnHandoffWait?: {
    childSessionIds: string[]
    startedAt: number
    resumeScheduled: boolean
    source: 'goal_orchestration' | 'tender_task_board'
    reportPaths: string[]
    markdownPaths: string[]
    /** Path-backed child deliverables (JSON + MD + brief) attached on parent resume. */
    handoffArtifactPaths: string[]
    reviewNotified?: boolean
  }
  /** True until a restored session starts a new live turn in this process. */
  restoredFromDisk?: boolean
  /** Runtime-only dedup key for the latest persisted handoff wait notice. */
  lastSpawnHandoffNoticeKey?: string
  messages: Message[]
  isProcessing: boolean
  /** Set when user requests stop - allows event loop to drain before clearing isProcessing */
  stopRequested?: boolean
  lastMessageAt: number
  streamingText: string
  /** Identity of the unfinished assistant text, used for retry discard boundaries. */
  streamingTurnId?: string
  // Incremented each time a new message starts processing.
  // Used to detect if a follow-up message has superseded the current one (stale-request guard).
  processingGeneration: number
  /** Last processing generation whose stop callback entered centralized cleanup. */
  lastStoppedProcessingGeneration?: number
  toolRecoveryRuntime: ToolRecoveryRuntime
  toolRecoveryInputs: Map<string, { toolName: string; input: Record<string, unknown> }>
  // NOTE: Parent-child tracking state (pendingTools, parentToolStack, toolToParentMap,
  // pendingTextParent) has been removed. CraftAgent now provides parentToolUseId
  // directly on all events using the SDK's authoritative parent_tool_use_id field.
  // See: packages/shared/src/agent/tool-matching.ts
  // Session name (user-defined or AI-generated)
  name?: string
  isFlagged: boolean
  /** Whether this session is archived */
  isArchived?: boolean
  /** Timestamp when session was archived (for retention policy) */
  archivedAt?: number
  /** Permission mode for this session ('safe', 'ask', 'allow-all') */
  permissionMode?: PermissionMode
  /** Previous permission mode (preserved across restarts for session_state modeTransition context) */
  previousPermissionMode?: PermissionMode
  /** Centralized MCP client pool for this session's source connections */
  mcpPool?: McpClientPool
  /** HTTP MCP server exposing pool tools to external SDK subprocesses */
  poolServer?: McpPoolServer
  // SDK session ID for conversation continuity
  sdkSessionId?: string
  // Token usage for display
  tokenUsage?: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    contextTokens: number
    costUsd: number
    cacheReadTokens?: number
    cacheCreationTokens?: number
    /** Model's context window size in tokens (from SDK modelUsage) */
    contextWindow?: number
  }
  // Session status (user-controlled) - determines open vs closed
  // Dynamic status ID referencing workspace status config
  sessionStatus?: string
  // Read/unread tracking - ID of last message user has read
  lastReadMessageId?: string
  /**
   * Explicit unread flag - single source of truth for NEW badge.
   * Set to true when assistant message completes while user is NOT viewing.
   * Set to false when user views the session (and not processing).
   */
  hasUnread?: boolean
  // Per-session source selection (slugs of enabled sources)
  enabledSourceSlugs?: string[]
  // Application-level goal audit state. Omitted/off means legacy completion behavior.
  goalState?: SessionGoalState
  // Labels applied to this session (additive tags, many-per-session)
  labels?: string[]
  // Working directory for this session (used by agent for bash commands)
  workingDirectory?: string
  // Professional module/project/workflow location for this session.
  businessContext?: import('@craft-agent/shared/protocol').SessionBusinessContext
  // SDK cwd for session storage - set once at creation, never changes.
  // Ensures SDK can find session transcripts regardless of workingDirectory changes.
  sdkCwd?: string
  // Shared viewer URL (if shared via viewer)
  sharedUrl?: string
  // Shared session ID in viewer (for revoke)
  sharedId?: string
  // Model to use for this session (overrides global config if set)
  model?: string
  // LLM connection slug for this session. Idle sessions can rebuild runtime on connection changes.
  llmConnection?: string
  // Whether a concrete connection has been resolved for this session.
  connectionLocked?: boolean
  // Thinking level for this session ('off', 'think', 'max')
  thinkingLevel?: ThinkingLevel
  // System prompt preset for mini agents ('default' | 'mini')
  systemPromptPreset?: 'default' | 'mini' | string
  // Role/type of the last message (for badge display without loading messages)
  lastMessageRole?: 'user' | 'assistant' | 'plan' | 'tool' | 'error'
  // ID of the last final (non-intermediate) assistant message - pre-computed for unread detection
  lastFinalMessageId?: string
  // Turn baseline: last final assistant message ID at turn start (runtime-only, not persisted)
  turnStartFinalMessageId?: string
  // External session metadata updates seen while processing (applied after turn stop)
  pendingExternalMetadata?: SessionHeader
  // Guard: suppress external metadata revert after programmatic writes (setSessionStatus/setSessionLabels).
  // fs.watch fires during atomic write (unlink+rename) and can read stale data, reverting in-memory state.
  _metadataWriteGuardUntil?: number
  // Whether an async operation is ongoing (sharing, updating share, revoking, title regeneration)
  // Used for shimmer effect on session title
  isAsyncOperationOngoing?: boolean
  // Preview of first user message (for sidebar display fallback)
  preview?: string
  // When the session was first created (ms timestamp from JSONL header)
  createdAt?: number
  // Total message count (pre-computed in JSONL header for fast list loading)
  messageCount?: number
  // Message queue for handling new messages while processing
  // When a message arrives during processing, we interrupt and queue
  messageQueue: Array<{
    message: string
    attachments?: FileAttachment[]
    storedAttachments?: StoredAttachment[]
    options?: SendMessageOptions
    messageId?: string  // Pre-generated ID for matching with UI
    optimisticMessageId?: string  // Frontend's ID for reliable event matching
  }>
  // Map of shellId -> command for killing background shells
  backgroundShellCommands: Map<string, string>
  // Map of taskId -> output info for background task results
  backgroundTaskOutputs: Map<string, { outputFile: string; summary: string; status: string; completedAt: number }>
  // Runtime-only Project Memory Lite writes that should settle before session flush/cleanup.
  pendingProjectMemoryWrites: Set<Promise<void>>
  // Whether messages have been loaded from disk (for lazy loading)
  messagesLoaded: boolean
  // Pending auth request tracking (for unified auth flow)
  pendingAuthRequestId?: string
  pendingAuthRequest?: AuthRequest
  // Auth retry tracking (for mid-session token expiry)
  // Store last sent message/attachments to enable retry after token refresh
  lastSentMessage?: string
  lastSentAttachments?: FileAttachment[]
  lastSentStoredAttachments?: StoredAttachment[]
  lastSentOptions?: SendMessageOptions
  // Flag to prevent infinite retry loops (reset at start of each sendMessage)
  authRetryAttempted?: boolean
  // Flag indicating auth retry is in progress (to prevent complete handler from interfering)
  authRetryInProgress?: boolean
  // Whether this session is hidden from session list (e.g., mini edit sessions)
  hidden?: boolean
  // Display-only parent session relationship used by session lists
  parentSessionId?: string
  // How this session was created from its parent
  parentSessionKind?: 'branch' | 'spawn'
  branchFromMessageId?: string
  // Branch context strategy:
  // - sdk-fork: provider-level fork from parent SDK session
  // - seeded-fresh-session: fresh backend session seeded with transcript up to branch cutoff
  branchContextStrategy?: 'sdk-fork' | 'seeded-fresh-session'
  // Parent session's SDK session ID (used only when branchContextStrategy === 'sdk-fork')
  branchFromSdkSessionId?: string
  // Parent session's storage path (used only when branchContextStrategy === 'sdk-fork')
  branchFromSessionPath?: string
  // Parent session's sdkCwd — needed so the fork subprocess uses the correct
  // ~/.claude/projects/{cwd-hash}/ directory to find the parent's session file.
  branchFromSdkCwd?: string
  // SDK assistant message UUID at the branch point — used as resumeSessionAt
  // to trim the forked conversation at the branch point.
  branchFromSdkTurnId?: string
  // One-shot flag for seeded branch mode - set true after first turn seed injection.
  branchSeedApplied?: boolean
  // One-shot hidden summary injected on the first turn after a remote transfer.
  transferredSessionSummary?: string
  // Whether the transferred-session summary has already been injected.
  transferredSessionSummaryApplied?: boolean
  // Token refresh manager for OAuth token refresh with rate limiting
  tokenRefreshManager: TokenRefreshManager
  // Metadata for sessions created by automations
  triggeredBy?: { automationName?: string; event?: string; timestamp?: number }
  // Promise that resolves when the agent instance is ready (for title gen to await)
  agentReady?: Promise<void>
  agentReadyResolve?: () => void
  // Per-session env overrides for SDK subprocess (e.g., ANTHROPIC_BASE_URL).
  // Stored on managed session so it persists across agent recreations (auth-retry, etc.)
  envOverrides?: Record<string, string>
  // Runtime-affecting backend config signature captured when the live agent was created/refreshed.
  backendRuntimeSignature?: string
  /**
   * Signature over fields that cannot be propagated via `update_runtime_config`
   * (see `runtime-config.ts:buildRestartRequiredSignature`). When this drifts,
   * the agent must be disposed + recreated rather than refreshed in place.
   */
  backendRestartSignature?: string
  // Whether the previous turn was interrupted (for context injection on next message).
  // Ephemeral — not persisted to disk. Cleared after one-shot injection.
  wasInterrupted?: boolean
  /**
   * Runtime-only: Pi SDK message id → Craft assistant message id.
   * Populated when a `text_complete` arrives carrying `sdkMessageId`, and read
   * when the follow-up `pi_turn_anchor` event arrives (deferred by one microtask
   * so the SDK's session-manager has updated its leaf — see craft-agents-oss#782).
   * Capped at PI_SDK_MESSAGE_ID_CACHE_LIMIT to bound memory in long sessions.
   */
  piSdkMessageToCraftMessage?: Map<string, string>
  // Source-activation auto-retry (craft-agents-oss#804). When a source activates
  // mid-turn, we re-send the original message with a "[<slug> activated]" suffix
  // after a short delay. The pending slot lets `sendMessage` dedup a duplicate
  // RPC from a legacy renderer that still ships the client-side auto_retry.
  autoRetryTimer?: ReturnType<typeof setTimeout>
  autoRetryPending?: {
    content: string
    deadlineMs: number
    /** True after the first matching sendMessage consumes the slot; later matches drop. */
    committed: boolean
  }
}

const PI_SDK_MESSAGE_ID_CACHE_LIMIT = 256

export interface AutoRetryPendingHost {
  autoRetryPending?: {
    content: string
    deadlineMs: number
    committed: boolean
  }
}

export function claimAutoRetryPending(
  host: AutoRetryPendingHost,
  message: string,
  nowMs = Date.now(),
): 'send' | 'drop' {
  const pending = host.autoRetryPending
  if (pending && message === pending.content) {
    if (nowMs < pending.deadlineMs) {
      if (pending.committed) return 'drop'
      pending.committed = true
      return 'send'
    }
    host.autoRetryPending = undefined
    return 'send'
  }

  if (pending && nowMs >= pending.deadlineMs) {
    host.autoRetryPending = undefined
  }

  return 'send'
}

function buildGoalReviewPrompt(input: GoalReviewInput): string {
  const requiredCriteria = input.goalState.criteria
    .filter(criterion => criterion.required)
    .map((criterion, index) => `${index + 1}. [${criterion.kind}] ${criterion.text}`)
    .join('\n')
  const auditEvidence = input.result.evidence.length > 0
    ? input.result.evidence.map((item, index) => {
        const detail = item.detail ? ` - ${item.detail}` : ''
        return `${index + 1}. [${item.type}] ${item.label}${detail}`
      }).join('\n')
    : '(none)'
  const previousAudits = buildGoalReviewAuditHistory(input.goalState.auditHistory)
  const recentTurnContext = buildGoalReviewTurnContext(input.messages, input.finalAssistant.id)
  const taskContract = formatTaskContractForPrompt(input.goalState.taskContract)
  const reviewerPerformanceMemory = input.reviewerPerformanceMemory?.trim() || '(none)'

  return [
    'You are reviewing whether an agent response completed the user objective.',
    'Return only compact JSON with this exact shape:',
    '{"status":"pass|fail|uncertain","summary":"...","missingCriteria":["..."],"failureCategories":["scope_gap|evidence_gap|verification_gap|shallow_output|tool_failure"],"correctivePrompt":"..."}',
    '',
    'Objective:',
    input.goalState.objective,
    '',
    'Task contract:',
    taskContract,
    '',
    'Required criteria:',
    requiredCriteria || '(none)',
    '',
    'Deterministic audit summary:',
    input.result.summary,
    '',
    'Audit evidence:',
    auditEvidence,
    '',
    'Previous goal audits:',
    previousAudits,
    '',
    'Reviewer performance memory:',
    reviewerPerformanceMemory,
    '',
    'Recent turn context:',
    recentTurnContext,
    '',
    'Assistant final response:',
    input.finalAssistant.content.slice(0, 12000),
    '',
    'Rules:',
    '- Instruction-following review comes first. Compare the final response and verified artifacts against the original request, follow-up requests, selected sources, named chapters/files/folders, requested output format, and response language before judging polish or depth.',
    '- Do not pass outputs that broaden beyond selected sources, named chapters/files/folders, requested output format, or response language.',
    '- Treat the task contract as binding. Do not accept scope reduction, skipped granularity, missing deliverables, or omitted hard constraints.',
    '- Use "pass" only when the final response and verified artifacts clearly satisfy every required criterion.',
    '- When verified file previews are present, judge the artifact content instead of relying only on the final response.',
    '- When orchestration_evidence_package evidence is present, treat it as the preferred compact audit bundle before inferring from broader conversation or workspace context.',
    '- When source_file_preview evidence is present, use it as source material for grounding and citation checks, not as proof that a requested output file was produced.',
    '- When status is "pass", missingCriteria must be [] and correctivePrompt must be omitted.',
    '- If any criterion is missing or any correctivePrompt is needed, status must not be "pass".',
    '- Use "fail" when concrete missing work can be fixed by another pass.',
    '- Use "uncertain" when the evidence is insufficient or the task needs human input.',
    '- Keep missingCriteria specific and grounded in the required criteria.',
    '- Use evidence_gap for missing citations, source grounding, files, or artifact proof.',
    '- Use verification_gap for missing test/build/check evidence.',
    '- Use scope_gap for unmet requested scope or omitted requirements.',
    '- Use shallow_output for outline-level, placeholder, or insufficiently detailed work.',
    '- Use tool_failure only for failed tools or execution errors.',
  ].join('\n')
}

function buildManualGoalImprovementPrompt(goalState: SessionGoalState): string {
  const latestAudit = goalState.auditHistory.at(-1)
  const missing = latestAudit?.missingCriteria.length
    ? latestAudit.missingCriteria.map((criterion, index) => `${index + 1}. ${criterion}`).join('\n')
    : '1. Re-check the deliverable against the original objective and acceptance criteria.'
  const corrective = latestAudit?.correctivePrompt?.trim()
    ? latestAudit.correctivePrompt.trim()
    : 'Improve the current deliverable against the missing or unproven criteria.'
  const taskContract = formatTaskContractForPrompt(goalState.taskContract)
  const correctiveFocus = buildManualGoalFailureCategoryGuidance(latestAudit?.failureCategories)
  const requiredCheckpoints = buildManualGoalRequiredCheckpoints(latestAudit)

  return [
    '<goal-audit>',
    'This is an internal manual goal improvement instruction, not a new user request.',
    '',
    'Objective:',
    goalState.objective,
    '',
    'Task contract:',
    taskContract,
    '',
    'The user requested one more improvement pass from the current goal review state.',
    latestAudit ? `Last audit summary: ${latestAudit.summary}` : 'Last audit summary: (none)',
    '',
    'Missing or unproven criteria:',
    missing,
    '',
    'Corrective action:',
    corrective,
    '',
    'Corrective focus:',
    correctiveFocus,
    '',
    'Required checkpoints:',
    requiredCheckpoints,
    '',
    'Continue from the existing conversation. Improve the actual deliverable, verify the missing criteria, and finish with a concise summary of what changed.',
    '</goal-audit>',
  ].join('\n')
}

function buildManualGoalFailureCategoryGuidance(categories: SessionGoalFailureCategory[] | undefined): string {
  if (!categories || categories.length === 0) {
    return '1. Re-check the missing criteria and produce verifiable improvements.'
  }

  const guidance: Record<SessionGoalFailureCategory, string> = {
    scope_gap: 'Restore the full requested scope and explicitly cover each omitted requirement.',
    evidence_gap: 'Add concrete citations, source references, file paths, or artifact evidence that prove the claims.',
    verification_gap: 'Run or cite the required tests, builds, checks, validations, or other verification evidence.',
    shallow_output: 'Expand the deliverable with specific, substantive content instead of an outline or placeholder.',
    tool_failure: 'Resolve the failed tool or execution error before claiming the task is complete.',
  }

  return categories
    .filter(category => guidance[category])
    .map((category, index) => `${index + 1}. ${guidance[category]}`)
    .join('\n') || '1. Re-check the missing criteria and produce verifiable improvements.'
}

function buildManualGoalRequiredCheckpoints(latestAudit: SessionGoalAuditResult | undefined): string {
  const categories = new Set(latestAudit?.failureCategories ?? [])
  const checkpoints: string[] = []
  const councilDisagreement = latestAudit?.evidence.find(item => item.label === 'quality_council_disagreement')?.detail

  if (categories.has('tool_failure')) {
    checkpoints.push('Resolve the failed tool or command and confirm the later attempt succeeded.')
  }
  if (councilDisagreement) {
    checkpoints.push(`Resolve the Quality Council reviewer disagreement by addressing each failing or uncertain role before finalizing: ${councilDisagreement}.`)
  }
  if (categories.has('scope_gap')) {
    checkpoints.push('Map the original requested scope to concrete sections, files, or outputs that now satisfy it.')
  }
  if (categories.has('shallow_output')) {
    checkpoints.push('Replace outlines, placeholders, or generic summaries with substantive task-specific content.')
  }
  if (categories.has('evidence_gap')) {
    checkpoints.push('Identify the exact source, file, artifact, or citation that proves the corrected claim.')
  }
  if (categories.has('verification_gap')) {
    checkpoints.push('Run the requested verification or equivalent check and capture the concrete result.')
  }
  if (checkpoints.length === 0) {
    checkpoints.push('Re-check every missing criterion against the updated deliverable.')
  }
  checkpoints.push('Do not produce the final response until every checkpoint above is satisfied or explicitly reported as blocked.')

  return checkpoints.map((checkpoint, index) => `${index + 1}. ${checkpoint}`).join('\n')
}

const SESSION_GOAL_CRITERION_KINDS = new Set<SessionGoalCriterionKind>([
  'deliverable',
  'evidence',
  'format',
  'test',
  'coverage',
  'user_constraint',
  'safety',
])

const SPAWN_SESSION_ACTIVE_HANDOFF_LIMIT = 4
const SPAWN_HANDOFF_MONITOR_INTERVAL_MS = 5_000
/** Full JSONL rewrite of a tender parent every 500ms freezes the Electron UI. */
const LARGE_TRANSCRIPT_PERSIST_DEBOUNCE_MS = 8_000
const LARGE_TRANSCRIPT_MESSAGE_COUNT = 80
const LARGE_TRANSCRIPT_TEXT_CHARS = 100_000

export const SPAWNED_CHILD_SEND_OPTIONS = Object.freeze({
  goalLoopMode: 'off',
  documentQualityMode: 'native_quick',
} satisfies SendMessageOptions)

interface ParentSpawnHandoffBarrierContext extends ParentSpawnHandoffBarrierDecision {
  source: 'none' | 'goal_orchestration' | 'tender_task_board'
  reportPaths: string[]
  markdownPaths: string[]
  handoffArtifactPaths: string[]
  taskBoardPath?: string
}

function isSessionGoalCriterionKind(value: unknown): value is SessionGoalCriterionKind {
  return typeof value === 'string' && SESSION_GOAL_CRITERION_KINDS.has(value as SessionGoalCriterionKind)
}

const GOAL_REVIEW_TIMEOUT_MS = Math.min(LLM_QUERY_TIMEOUT_MS, 60_000)
const GOAL_CONTINUATION_ACTIVE_RETRY_MS = 1_000
const GOAL_CONTINUATION_MAX_ACTIVE_RETRIES = 3
const GOAL_FILE_PREVIEW_MAX_BYTES = 12_000
const GOAL_SPREADSHEET_PREVIEW_MAX_BYTES = 25 * 1024 * 1024
const GOAL_OFFICE_PREVIEW_MAX_BYTES = 12 * 1024 * 1024
const GOAL_OFFICE_PREVIEW_TIMEOUT_MS = 20_000
const GOAL_PDF_PREVIEW_MAX_BYTES = 25 * 1024 * 1024
const GOAL_PDF_PREVIEW_TIMEOUT_MS = 20_000
const PROJECT_MEMORY_FLUSH_GRACE_MS = 1_000

async function waitForProjectMemoryWrites(writes: Set<Promise<void>>): Promise<void> {
  if (!writes.size) return

  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.allSettled([...writes]).then(() => undefined),
      new Promise<void>(resolve => {
        timeout = setTimeout(resolve, PROJECT_MEMORY_FLUSH_GRACE_MS)
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}
const GOAL_FILE_PREVIEW_SPREADSHEET_EXTENSIONS = new Set(['.xlsx', '.xls', '.xlsm'])
const GOAL_FILE_PREVIEW_OFFICE_EXTENSIONS = new Set(['.docx', '.doc', '.pptx', '.ppt', '.rtf'])
const GOAL_FILE_PREVIEW_TEXT_EXTENSIONS = new Set([
  '.c',
  '.cc',
  '.cpp',
  '.cs',
  '.css',
  '.csv',
  '.go',
  '.h',
  '.html',
  '.java',
  '.js',
  '.json',
  '.jsx',
  '.kt',
  '.md',
  '.mjs',
  '.py',
  '.rs',
  '.sh',
  '.sql',
  '.ts',
  '.tsx',
  '.txt',
  '.xml',
  '.yaml',
  '.yml',
])
const GOAL_SPAWN_PREVIEW_MAX_CHARS = 1200

function compactGoalSpawnPreview(content: string): string {
  const compact = content.replace(/\s+/g, ' ').trim()
  return compact.length > GOAL_SPAWN_PREVIEW_MAX_CHARS
    ? `${compact.slice(0, GOAL_SPAWN_PREVIEW_MAX_CHARS - 1)}…`
    : compact
}

function ensureGoalPdfjsPolyfills(): void {
  if (typeof (globalThis as any).DOMMatrix === 'undefined') {
    ;(globalThis as any).DOMMatrix = class DOMMatrix {
      a = 1
      b = 0
      c = 0
      d = 1
      e = 0
      f = 0
      m11 = 1
      m12 = 0
      m13 = 0
      m14 = 0
      m21 = 0
      m22 = 1
      m23 = 0
      m24 = 0
      m31 = 0
      m32 = 0
      m33 = 1
      m34 = 0
      m41 = 0
      m42 = 0
      m43 = 0
      m44 = 1
      is2D = true

      constructor(init?: unknown) {
        if (Array.isArray(init) && init.length >= 6) {
          this.a = Number(init[0])
          this.b = Number(init[1])
          this.c = Number(init[2])
          this.d = Number(init[3])
          this.e = Number(init[4])
          this.f = Number(init[5])
        }
      }

      multiply() { return new (globalThis as any).DOMMatrix() }
      preMultiplySelf() { return this }
      invertSelf() { return this }
      translate() { return new (globalThis as any).DOMMatrix() }
      scale() { return new (globalThis as any).DOMMatrix() }
      transformPoint(point: unknown) { return point ?? { x: 0, y: 0 } }
      static fromMatrix() { return new (globalThis as any).DOMMatrix() }
    }
  }

  if (typeof (globalThis as any).Path2D === 'undefined') {
    ;(globalThis as any).Path2D = class Path2D {
      addPath() {}
    }
  }
}

async function extractGoalPdfPreview(filePath: string): Promise<{ content: string; truncated: boolean } | undefined> {
  const buffer = await readFile(filePath)
  const directText = extractGoalPdfUtf16Text(buffer).trim()
  if (directText) {
    return {
      content: directText.slice(0, GOAL_FILE_PREVIEW_MAX_BYTES),
      truncated: directText.length > GOAL_FILE_PREVIEW_MAX_BYTES,
    }
  }

  let content = ''

  ensureGoalPdfjsPolyfills()
  try {
    if (!(globalThis as any).pdfjsWorker) {
      ;(globalThis as any).pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs')
    }

    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const documentTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      useWorkerFetch: false,
      isEvalSupported: false,
      useSystemFonts: true,
    })
    const document = await documentTask.promise

    try {
      for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
        const page = await document.getPage(pageNumber)
        const pageContent = await page.getTextContent()
        const pageText = pageContent.items
          .filter((item: any) => typeof item?.str === 'string')
          .map((item: any) => item.str)
          .join(' ')
          .trim()
        if (!pageText) continue

        content += `${content ? '\n\n' : ''}--- Page ${pageNumber} ---\n${pageText}`
      }
    } finally {
      await document.destroy?.()
    }
  } catch {
    content = ''
  }

  const preview = content.trim()
  if (!preview) return undefined

  return {
    content: preview.slice(0, GOAL_FILE_PREVIEW_MAX_BYTES),
    truncated: preview.length > GOAL_FILE_PREVIEW_MAX_BYTES,
  }
}

function extractGoalPdfUtf16Text(buffer: Buffer): string {
  return [...buffer.toString('latin1').matchAll(/<([0-9A-Fa-f]+)> Tj/g)]
    .map((match) => {
      const bytes = Buffer.from(match[1], 'hex')
      let offset = bytes[0] === 0xFE && bytes[1] === 0xFF ? 2 : 0
      let text = ''
      for (; offset + 1 < bytes.length; offset += 2) {
        text += String.fromCharCode((bytes[offset] << 8) | bytes[offset + 1])
      }
      return text
    })
    .filter(Boolean)
    .join('\n')
}

async function readGoalFilePreview(filePath: string, sizeBytes: number): Promise<{
  content: string
  truncated: boolean
  auditContent?: string
  auditContentOversized?: boolean
} | undefined> {
  const extension = extname(filePath).toLowerCase()

  if (extension === '.pdf') {
    if (sizeBytes > GOAL_PDF_PREVIEW_MAX_BYTES) {
      return {
        content: `PDF output is too large for automatic goal audit preview (${sizeBytes} bytes).`,
        truncated: true,
      }
    }

    try {
      return await withTimeout(extractGoalPdfPreview(filePath), GOAL_PDF_PREVIEW_TIMEOUT_MS, 'Goal PDF preview conversion')
    } catch {
      return undefined
    }
  }

  if (GOAL_FILE_PREVIEW_SPREADSHEET_EXTENSIONS.has(extension)) {
    if (sizeBytes > GOAL_SPREADSHEET_PREVIEW_MAX_BYTES) {
      return {
        content: `Spreadsheet output is too large for automatic goal audit preview (${sizeBytes} bytes).`,
        truncated: true,
      }
    }

    try {
      const preview = createSpreadsheetMarkdownPreview(filePath, basename(filePath))
      return {
        content: preview.textContent,
        truncated: !preview.fullConversionAllowed,
      }
    } catch {
      return undefined
    }
  }

  if (GOAL_FILE_PREVIEW_OFFICE_EXTENSIONS.has(extension)) {
    if (sizeBytes > GOAL_OFFICE_PREVIEW_MAX_BYTES) {
      return {
        content: `Office output is too large for automatic goal audit preview (${sizeBytes} bytes).`,
        truncated: true,
      }
    }

    try {
      const markitdown = new MarkItDown()
      const result = await withTimeout(markitdown.convert(filePath), GOAL_OFFICE_PREVIEW_TIMEOUT_MS, 'Goal Office preview conversion')
      const content = result?.textContent?.trim()
      return content ? { content, truncated: false } : undefined
    } catch {
      return undefined
    }
  }

  if (!GOAL_FILE_PREVIEW_TEXT_EXTENSIONS.has(extension)) {
    return undefined
  }

  if (sizeBytes <= GOAL_FULL_TEXT_AUDIT_MAX_BYTES) {
    try {
      const auditContent = (await readFile(filePath, 'utf-8')).replace(/\0/g, '').trim()
      if (!auditContent) return undefined
      return {
        content: auditContent.slice(0, GOAL_FILE_PREVIEW_MAX_BYTES),
        truncated: auditContent.length > GOAL_FILE_PREVIEW_MAX_BYTES,
        auditContent,
      }
    } catch {
      return undefined
    }
  }

  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(filePath, 'r')
    const bytesToRead = Math.min(sizeBytes, GOAL_FILE_PREVIEW_MAX_BYTES + 1)
    const buffer = Buffer.alloc(bytesToRead)
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0)
    if (bytesRead === 0) return undefined

    const truncated = bytesRead > GOAL_FILE_PREVIEW_MAX_BYTES || sizeBytes > GOAL_FILE_PREVIEW_MAX_BYTES
    const content = buffer
      .subarray(0, Math.min(bytesRead, GOAL_FILE_PREVIEW_MAX_BYTES))
      .toString('utf-8')
      .replace(/\0/g, '')
      .trim()

    return content ? { content, truncated, auditContentOversized: true } : undefined
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function buildGoalReviewAuditHistory(history: SessionGoalState['auditHistory']): string {
  if (history.length === 0) {
    return '(none)'
  }

  return history.slice(-3).map(result => {
    const missing = result.missingCriteria.length > 0
      ? `\n  Missing: ${result.missingCriteria.slice(0, 4).map(summarizeGoalReviewMessage).join('; ')}`
      : ''
    const correction = result.correctivePrompt
      ? `\n  Correction: ${summarizeGoalReviewMessage(result.correctivePrompt)}`
      : ''
    return `Iteration ${result.iteration}: ${result.status} - ${summarizeGoalReviewMessage(result.summary)}${missing}${correction}`
  }).join('\n')
}

function buildGoalReviewTurnContext(messages: Message[], finalAssistantId: string): string {
  const lines = messages
    .filter(message => message.id !== finalAssistantId)
    .filter(message => message.role === 'user' || message.role === 'tool' || message.role === 'error' || message.role === 'info')
    .slice(-8)
    .map(message => {
      if (message.role === 'tool') {
        const label = message.toolName ? `tool ${message.toolName}` : 'tool'
        const status = message.toolStatus ? ` (${message.toolStatus})` : ''
        return `${label}${status}: ${summarizeGoalReviewMessage(message.toolResult ?? message.content)}`
      }
      return `${message.role}: ${summarizeGoalReviewMessage(message.content)}`
    })

  return lines.length > 0 ? lines.join('\n') : '(none)'
}

function summarizeGoalReviewMessage(value: unknown): string {
  const text = typeof value === 'string'
    ? value
    : value == null
    ? ''
    : JSON.stringify(value)
  return text.replace(/\s+/g, ' ').trim().slice(0, 1000) || '(empty)'
}

function parseGoalReviewResult(raw: string | null): GoalReviewResult {
  if (!raw?.trim()) {
    throw new Error('Goal reviewer returned empty output')
  }

  const jsonText = extractJsonObject(raw)
  const parsed = JSON.parse(jsonText) as Record<string, unknown>
  const status = normalizeGoalReviewStatus(parsed.status)

  const missingCriteria = normalizeGoalReviewMissingCriteria(parsed.missingCriteria)
  const failureCategories = normalizeGoalReviewFailureCategories(parsed.failureCategories)
  const correctivePrompt = normalizeGoalReviewCorrectivePrompt(parsed.correctivePrompt)

  return {
    status,
    summary: typeof parsed.summary === 'string' && parsed.summary.trim()
      ? parsed.summary.trim()
      : `Reviewer returned ${status}.`,
    missingCriteria,
    failureCategories,
    correctivePrompt,
  }
}

function normalizeGoalReviewStatus(value: unknown): GoalReviewResult['status'] {
  if (typeof value !== 'string') {
    throw new Error('Goal reviewer returned invalid status')
  }

  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, '_')
  switch (normalized) {
    case 'pass':
    case 'passed':
      return 'pass'
    case 'fail':
    case 'failed':
    case 'needs_review':
      return 'fail'
    case 'uncertain':
      return 'uncertain'
    default:
      throw new Error('Goal reviewer returned invalid status')
  }
}

function normalizeGoalReviewMissingCriteria(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const normalized = value
      .map(normalizeGoalReviewMissingCriterion)
      .filter((item): item is string => item !== undefined)
    return normalized.length > 0 ? normalized : undefined
  }

  if (typeof value === 'string' && value.trim()) {
    return [value.trim()]
  }

  if (value && typeof value === 'object') {
    const direct = normalizeGoalReviewMissingCriterion(value)
    if (direct) {
      return [direct]
    }

    for (const key of ['items', 'criteria', 'missing', 'missingCriteria', 'reasons']) {
      const nested = normalizeGoalReviewMissingCriteria((value as Record<string, unknown>)[key])
      if (nested && nested.length > 0) {
        return nested
      }
    }
  }

  return undefined
}

function normalizeGoalReviewMissingCriterion(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    return value.trim()
  }

  if (value && typeof value === 'object') {
    for (const key of ['text', 'message', 'criterion', 'reason']) {
      const candidate = (value as Record<string, unknown>)[key]
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim()
      }
    }
  }

  return undefined
}

function normalizeGoalReviewCorrectivePrompt(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    return value.trim()
  }

  if (Array.isArray(value)) {
    const lines = value
      .map(item => normalizeGoalReviewCorrectivePrompt(item))
      .filter((item): item is string => item !== undefined)
    return lines.length > 0 ? lines.join('\n') : undefined
  }

  if (value && typeof value === 'object') {
    for (const key of ['text', 'message', 'prompt', 'correction']) {
      const candidate = (value as Record<string, unknown>)[key]
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim()
      }
    }
  }

  return undefined
}

function normalizeGoalReviewFailureCategories(value: unknown): SessionGoalFailureCategory[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }

  const valid = new Set<SessionGoalFailureCategory>([
    'scope_gap',
    'evidence_gap',
    'verification_gap',
    'shallow_output',
    'tool_failure',
  ])
  const categories = [...new Set(value
    .map(item => typeof item === 'string' ? item.trim().toLowerCase().replace(/[\s-]+/g, '_') : '')
    .filter((item): item is SessionGoalFailureCategory => valid.has(item as SessionGoalFailureCategory)))]

  return categories.length > 0 ? categories : undefined
}

function extractJsonObject(raw: string): string {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced?.[1] ?? raw
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Goal reviewer output did not contain a JSON object')
  }
  return candidate.slice(start, end + 1)
}

function isWorkLikeGoalMessage(
  message: string,
  storedAttachments: StoredAttachment[] | undefined,
  options: SendMessageOptions | undefined,
): boolean {
  const trimmed = message.trim()
  if (!trimmed) return false

  if ((storedAttachments?.length ?? 0) > 0 || (options?.skillSlugs?.length ?? 0) > 0) {
    return true
  }

  const documentQualityMode = normalizeSendDocumentQualityMode(options?.documentQualityMode)
  if (documentQualityMode && documentQualityMode !== 'native_quick' && documentQualityMode !== 'quick') {
    return true
  }

  if (options?.badges?.some(badge => badge.type === 'file' || badge.type === 'folder' || badge.type === 'skill')) {
    return true
  }

  const workVerbPattern = /实现|修复|改造|生成|输出|撰写|整理|分析|总结|审查|检查|验证|测试|打包|发布|导出|转换|预览|设计|开发|优化|调研|编制|提取|评估|对比|风险|review|build|create|implement|fix|generate|write|draft|summari[sz]e|analy[sz]e|verify|test|package|release|export|convert|preview|design|develop|optimi[sz]e|research|extract|assess|evaluate|compare|risk/i
  return workVerbPattern.test(trimmed)
}

function appendGoalObjectiveFollowUp(objective: string, message: string): string {
  const followUp = `Follow-up: ${message.trim().slice(0, 1000)}`
  if (!message.trim() || objective.includes(followUp)) return objective

  const separator = '\n\n'
  const maxLength = 4000
  const remaining = maxLength - separator.length - followUp.length
  if (remaining <= 0) return followUp.slice(0, maxLength)

  const base = objective.trim().slice(0, remaining)
  return `${base}${separator}${followUp}`.slice(0, maxLength)
}

function normalizeWorkspaceGoalLoopDefaultMode(value: unknown): WorkspaceGoalLoopDefaultMode | undefined {
  return value === 'off' || value === 'check_only' || value === 'auto_improve'
    ? value
    : undefined
}

function normalizeWorkspaceGoalLoopQualityMode(value: unknown): WorkspaceGoalLoopQualityMode | undefined {
  return value === 'standard' || value === 'council'
    ? value
    : undefined
}

function normalizeWorkspaceGoalLoopReviewerModels(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const entries = Object.entries(value)
    .map(([role, model]) => [role.trim(), typeof model === 'string' ? model.trim() : ''] as const)
    .filter(([role, model]) => role.length > 0 && model.length > 0)
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

function normalizeWorkspaceGoalLoopMaxExtraReviewers(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined
}

function normalizeSendGoalLoopMode(value: unknown): SessionGoalMode | undefined {
  return value === 'off' || value === 'check_only' || value === 'auto_improve' || value === 'strict_work'
    ? value
    : undefined
}

function normalizeSendDocumentQualityMode(value: unknown): SessionDocumentQualityMode | undefined {
  return value === 'native_quick'
    || value === 'quick'
    || value === 'professional_document'
    || value === 'strict_delivery'
    || value === 'multi_agent_deep'
    ? value
    : undefined
}

function hydrateTaskContractTemplateProfile(
  taskContract: SessionTaskContract,
  storedAttachments: StoredAttachment[] | undefined,
): SessionTaskContract {
  const plan = taskContract.documentPlan
  if (!plan?.strictTemplate || !storedAttachments?.length) return taskContract

  const declaredTemplatePath = taskContract.artifactDeliverables
    ?.find(deliverable => deliverable.templatePath)?.templatePath
  const candidates = storedAttachments
    .filter(attachment => /\.(?:docx?|pdf|md|markdown)$/i.test(attachment.name) || Boolean(attachment.markdownPath))
    .sort((left, right) => templateAttachmentScore(right, declaredTemplatePath) - templateAttachmentScore(left, declaredTemplatePath))
  const template = candidates[0]
  if (!template) return taskContract

  try {
    const extension = extname(template.name || template.storedPath).toLowerCase()
    const semanticMarkdown = template.markdownPath && existsSync(template.markdownPath)
      ? readFileSync(template.markdownPath, 'utf8')
      : undefined
    const profile = extension === '.docx'
      ? extractDocxTemplateProfile(readFileSync(template.storedPath), {
          sourcePath: template.name,
          strictLayout: true,
          semanticMarkdown,
        })
      : extension === '.pdf'
        ? extractPdfTemplateProfile(semanticMarkdown ?? '', { sourcePath: template.name })
        : extractMarkdownTemplateProfile(
            semanticMarkdown ?? readFileSync(template.storedPath, 'utf8'),
            { sourcePath: template.name, generatedBy: semanticMarkdown ? 'markitdown' : undefined },
          )
    const profileSections = profile.sectionOrder.map(section => section.trim()).filter(Boolean)
    return {
      ...taskContract,
      documentPlan: {
        ...plan,
        templateProfileId: profile.id,
        templateProfile: profile,
        sections: profileSections.length > 0
          ? [...new Set([...profileSections, ...plan.sections])].slice(0, 24)
          : plan.sections,
      },
    }
  } catch {
    return taskContract
  }
}

function templateAttachmentScore(attachment: StoredAttachment, declaredTemplatePath: string | undefined): number {
  const normalizedStoredPath = attachment.storedPath.replace(/\\/g, '/').toLowerCase()
  const normalizedDeclaredPath = declaredTemplatePath?.replace(/\\/g, '/').toLowerCase()
  if (normalizedDeclaredPath && normalizedDeclaredPath === normalizedStoredPath) return 100
  if (/(?:template|reference|format|layout|模板|样板|版式|格式)/i.test(attachment.name)) return 20
  if (/\.docx$/i.test(attachment.name)) return 10
  if (/\.pdf$/i.test(attachment.name)) return 5
  return 1
}

function getErrorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

function summarizeGoalFileVerifierError(error: unknown): string {
  return error instanceof Error
    ? error.message.slice(0, 300)
    : String(error).slice(0, 300)
}

function recoverStaleGoalStateOnRestore(goalState: SessionGoalState | undefined): SessionGoalState | undefined {
  if (!goalState || (goalState.status !== 'auditing' && goalState.status !== 'improving')) {
    return goalState
  }

  const now = Date.now()
  const staleStatus = goalState.status
  return {
    ...goalState,
    status: 'needs_review',
    updatedAt: now,
    auditHistory: [
      ...goalState.auditHistory,
      {
        iteration: goalState.iteration,
        status: 'uncertain',
        summary: `Goal loop was interrupted before completion while ${staleStatus}; manual review is required before continuing.`,
        missingCriteria: ['The previous automatic goal audit or improvement pass did not finish. Review the last output and continue the goal if needed.'],
        evidence: [{
          type: 'system',
          label: 'stale_goal_state',
          detail: staleStatus,
        }],
        createdAt: now,
      },
    ],
  }
}

/**
 * Create a ManagedSession from any session-like source (SessionMetadata, SessionConfig, StoredSession).
 * Spreads all matching fields from the source so new persistent fields automatically propagate.
 * Runtime-only fields get sensible defaults.
 */
export function createManagedSession(
  source: { id: string } & Partial<ManagedSession>,
  workspace: Workspace,
  overrides?: Partial<ManagedSession>,
): ManagedSession {
  const s = source as Record<string, unknown>
  const sourceFields = Object.fromEntries(
    Object.entries(s).filter(([, v]) => v !== undefined)
  ) as Partial<ManagedSession>

  if ('thinkingLevel' in sourceFields) {
    // TODO: Remove legacy 'think' normalization after old persisted session
    // headers have realistically aged out across upgrades.
    const normalizedThinkingLevel = normalizeThinkingLevel(sourceFields.thinkingLevel)
    if (normalizedThinkingLevel) {
      sourceFields.thinkingLevel = normalizedThinkingLevel
    } else {
      delete sourceFields.thinkingLevel
    }
  }
  sourceFields.goalState = recoverStaleGoalStateOnRestore(sourceFields.goalState)

  const managed = {
    // Spread all session-like fields from source (id, name, permissionMode, labels, model, etc.)
    // This ensures new persistent fields automatically flow through without manual copying.
    ...sourceFields,
    // Runtime-only defaults (not persisted)
    workspace,
    agent: null,
    messages: [],
    isProcessing: false,
    lastMessageAt: (s.lastMessageAt ?? s.lastUsedAt ?? Date.now()) as number,
    streamingText: '',
    processingGeneration: 0,
    toolRecoveryRuntime: createToolRecoveryRuntime(),
    toolRecoveryInputs: new Map(),
    isFlagged: (s.isFlagged ?? false) as boolean,
    messageQueue: [],
    backgroundShellCommands: new Map(),
    backgroundTaskOutputs: new Map(),
    pendingProjectMemoryWrites: new Set(),
    messagesLoaded: false,
    tokenRefreshManager: new TokenRefreshManager(getSourceCredentialManager(), {
      log: (msg) => sessionLog.debug(msg),
    }),
    // Caller overrides (permissionMode defaults, thinkingLevel, messagesLoaded, etc.)
    ...overrides,
  } as ManagedSession

  if (managed.branchFromMessageId && !managed.branchContextStrategy) {
    managed.branchContextStrategy = managed.branchFromSdkSessionId
      ? 'sdk-fork'
      : 'seeded-fresh-session'
  }

  if (managed.branchContextStrategy === 'seeded-fresh-session' && managed.branchSeedApplied === undefined) {
    // If an SDK session ID already exists, first turn has already happened.
    managed.branchSeedApplied = !!managed.sdkSessionId
  }

  return managed
}

/**
 * Resolve supportsBranching for a managed session.
 * Prefers the live agent instance; falls back to true for all backends.
 */
function resolveSupportsBranching(managed: ManagedSession): boolean {
  // If agent is live, use its instance property (authoritative)
  if (managed.agent) {
    return managed.agent.supportsBranching
  }

  return true // default: branching enabled for all backends
}

const DEFAULT_TOKEN_USAGE = {
  inputTokens: 0, outputTokens: 0, totalTokens: 0,
  contextTokens: 0, costUsd: 0,
}

/**
 * Convert a ManagedSession to a renderer-side Session object.
 * Uses pickSessionFields() for persistent fields so new fields propagate automatically.
 */
function managedToSession(m: ManagedSession, overrides?: Partial<Session>): Session {
  return {
    ...pickSessionFields(m),
    // Pre-computed fields from header (not in SESSION_PERSISTENT_FIELDS)
    preview: m.preview,
    lastMessageRole: m.lastMessageRole,
    tokenUsage: m.tokenUsage,
    messageCount: m.messageCount,
    lastFinalMessageId: m.lastFinalMessageId,
    // Runtime-only fields
    workspaceId: m.workspace.id,
    workspaceName: m.workspace.name,
    messages: [],
    isProcessing: m.isProcessing,
    sessionFolderPath: getSessionStoragePath(m.workspace.rootPath, m.id),
    supportsBranching: resolveSupportsBranching(m),
    ...overrides,
  } as Session
}

// Performance: Batch IPC delta events to reduce renderer load
const DELTA_BATCH_INTERVAL_MS = 50  // Flush batched deltas every 50ms

interface PendingDelta {
  delta: string
  turnId?: string
}

export class SessionManager implements ISessionManager {
  private sessions: Map<string, ManagedSession> = new Map()
  // Delta batching for performance - reduces IPC events from 50+/sec to ~20/sec
  private pendingDeltas: Map<string, PendingDelta> = new Map()
  private deltaFlushTimers: Map<string, NodeJS.Timeout> = new Map()
  // Config watchers for live updates (sources, etc.) - one per workspace
  private configWatchers: Map<string, ConfigWatcher> = new Map()
  // Automation systems for workspace event automations - one per workspace (includes scheduler, diffing, and handlers)
  private automationSystems: Map<string, AutomationSystem> = new Map()
  // Pending credential request resolvers (keyed by requestId)
  private pendingCredentialResolvers: Map<string, (response: import('@craft-agent/shared/protocol').CredentialResponse) => void> = new Map()
  // Permission request metadata tracking (keyed by requestId)
  private pendingPermissionRequests: Map<string, {
    sessionId: string
    type?: 'bash' | 'file_write' | 'mcp_mutation' | 'api_mutation' | 'admin_approval'
    commandHash?: string
  }> = new Map()
  // Privileged approval binding + audit logger
  private privilegedExecutionBroker = new PrivilegedExecutionBroker(sessionLog)
  // Session-local admin remember windows (exact command hash binding)
  private adminRememberApprovals: Map<string, {
    createdAt: number
    expiresAt: number
    sourceRequestId: string
  }> = new Map()
  // Promise deduplication for lazy-loading messages (prevents race conditions)
  private messageLoadingPromises: Map<string, Promise<void>> = new Map()
  /** Cold sessions marked read before JSONL hydrate — persist after lazy load. */
  private pendingReadPersist = new Set<string>()
  /** persistSession while JSONL is already lazy-loading — enqueue after hydrate. */
  private pendingPersistAfterLoad = new Set<string>()
  private inactiveMessageRelease: Promise<void> = Promise.resolve()
  /**
   * Track which session the user is actively viewing (per workspace).
   * Map of workspaceId -> sessionId. Used to determine if a session should be
   * marked as unread when assistant completes - if user is viewing it, don't mark unread.
   */
  private activeViewingSession: Map<string, string> = new Map()
  /** Coordinates startup initialization waiters from IPC handlers. */
  private initGate = new InitGate()
  // O(1) index: taskId → sessionId for background task output lookup (avoids O(n) session scan)
  private taskOutputIndex: Map<string, string> = new Map()
  /**
   * Per-session in-flight runtime-refresh promise. Ensures `updateRuntimeConfig`
   * (or a dispose) cannot overlap with another refresh OR with a send-path
   * `getOrCreateAgent` on the same session. Without this serialization, a
   * `SAVE`-triggered refresh and a `sendMessage`-triggered refresh can both
   * see `agent.isProcessing()=false`, both fire `updateRuntimeConfig`, and the
   * subprocess can race the resulting `chat` against the still-pending update.
   */
  private agentRefreshLocks: Map<string, Promise<void>> = new Map()
  private goalController = new GoalController()
  /** Monotonic clock to ensure strictly increasing message timestamps */
  private lastTimestamp = 0

  private loadAllSourcesForSession(managed: ManagedSession): LoadedSource[] {
    return loadAllSources(managed.workspace.rootPath)
  }

  private getSourcesBySlugsForSession(
    managed: ManagedSession,
    sourceSlugs: string[],
  ): LoadedSource[] {
    return getSourcesBySlugs(managed.workspace.rootPath, sourceSlugs)
  }

  private getHarnessExecutionProfile(
    managed: ManagedSession,
    provider?: string,
    model?: string,
  ): HarnessExecutionProfile {
    return {
      provider: provider ?? resolveBackendContext({
        sessionConnectionSlug: managed.llmConnection,
        workspaceDefaultConnectionSlug: loadWorkspaceConfig(managed.workspace.rootPath)?.defaults?.defaultLlmConnection,
        managedModel: managed.model,
      }).provider,
      model: model ?? managed.model,
      mode: managed.goalState?.taskContract?.documentQualityMode ?? managed.goalState?.mode,
    }
  }

  private updateHarnessState(
    managed: ManagedSession,
    patch: Partial<NonNullable<SessionGoalState['harness']>>,
    refreshStoreSummary = false,
  ): void {
    if (!managed.goalState) return
    const current = managed.goalState.harness
    const summary = refreshStoreSummary || !current
      ? getHarnessStoreSummary(managed.workspace.rootPath)
      : {
          routeCount: current.verifiedRouteCount,
          feedbackCount: current.feedbackCount,
          regressionCandidateCount: current.regressionCandidateCount,
        }
    const now = Date.now()
    managed.goalState = {
      ...managed.goalState,
      updatedAt: now,
      harness: {
        version: 1,
        updatedAt: now,
        matchedRouteIds: current?.matchedRouteIds ?? [],
        verifiedRouteCount: summary.routeCount,
        feedbackCount: summary.feedbackCount,
        regressionCandidateCount: summary.regressionCandidateCount,
        ...current,
        ...patch,
      },
    }
    managed.agent?.updateSessionGoalState?.(managed.goalState)
    this.persistSession(managed)
    this.sendEvent({
      type: 'goal_state_changed',
      sessionId: managed.id,
      goalState: managed.goalState,
    }, managed.workspace.id)
  }

  /**
   * Keep the hard source-boundary snapshot aligned with live enabled sources.
   * Model-switch MCP remounts used to leave policy.selectedSourceSlugs frozen
   * (e.g. anysearch) while new tools were already mounted, so image/other MCP
   * calls stayed blocked even after activate_source succeeded.
   */
  private syncLiveSourceBoundary(managed: ManagedSession): void {
    const orchestration = managed.goalState?.orchestration
    if (!orchestration) return
    const now = Date.now()
    const next = syncOrchestrationSelectedSources(orchestration, managed.enabledSourceSlugs, now)
    if (next === orchestration) return
    managed.goalState = {
      ...managed.goalState!,
      updatedAt: now,
      orchestration: next,
    }
    managed.agent?.updateSessionGoalState?.(managed.goalState)
    this.persistSession(managed)
    this.sendEvent({
      type: 'goal_state_changed',
      sessionId: managed.id,
      goalState: managed.goalState,
    }, managed.workspace.id)
  }

  private captureUserQualityFeedback(managed: ManagedSession, message: string): void {
    if (!/(?:没(?:有)?|未|不符合|跑偏|漏|遗漏|错误|失败|质量差|没做到|不对|重新|修正|纠正|did not|didn't|failed|wrong|missing|omitted|off[- ]scope)/i.test(message)) {
      return
    }
    const previousUser = [...managed.messages].reverse().find(item => item.role === 'user')
    const hasPriorAssistant = managed.messages.some(item => item.role === 'assistant')
    if (!previousUser || !hasPriorAssistant) return

    const categories = classifyQualityFeedback(message)
    const artifactRefs = managed.messages
      .filter(item => item.role === 'tool' && item.toolStatus === 'completed')
      .slice(-30)
      .flatMap(item => {
        const input = item.toolInput ?? {}
        return ['file_path', 'path', 'output_path', 'outputPath']
          .map(key => input[key])
          .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      })
    const scopeSource = managed.businessContext?.projectId
      ?? managed.workingDirectory
      ?? managed.workspace.id
    try {
      recordQualityFeedback(managed.workspace.rootPath, {
        sessionId: managed.id,
        projectScope: createHash('sha256').update(scopeSource).digest('hex').slice(0, 24),
        originalTask: previousUser.content,
        feedback: message,
        artifactRefs,
      })
      sessionLog.info(`Recorded harness quality feedback for ${managed.id}: ${categories.join(', ')}`)
      this.updateHarnessState(managed, {}, true)
    } catch (error) {
      sessionLog.warn(`Failed to record harness quality feedback for ${managed.id}:`, error)
    }
  }

  private async ensureProjectMemoryForWorkingDirectory(
    workingDirectory: string | undefined,
    scope: ProjectMemoryScope = {},
  ): Promise<void> {
    if (!workingDirectory) return

    const validation = isValidWorkingDirectory(workingDirectory)
    if (!validation.valid) {
      sessionLog.warn('Skipping Project Memory Lite initialization for invalid working directory', {
        workingDirectory,
        reason: validation.reason,
      })
      return
    }

    try {
      await ensureProjectMemoryLite(workingDirectory, scope)
    } catch (error) {
      sessionLog.warn('Failed to initialize Project Memory Lite', {
        workingDirectory,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async recordGoalAuditInProjectMemory(
    managed: ManagedSession,
    result: SessionGoalAuditResult,
    goalState: SessionGoalState,
  ): Promise<void> {
    if (!managed.workingDirectory) return

    try {
      await recordProjectMemoryGoalAudit({
        workingDirectory: managed.workingDirectory,
        sessionId: managed.id,
        businessContext: managed.businessContext,
        goalState,
        result,
      })
    } catch (error) {
      sessionLog.warn('Failed to record Goal audit in Project Memory Lite', {
        sessionId: managed.id,
        workingDirectory: managed.workingDirectory,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private recordGoalAuditInProjectMemoryInBackground(
    managed: ManagedSession,
    result: SessionGoalAuditResult,
    goalState: SessionGoalState,
  ): void {
    const write = this.recordGoalAuditInProjectMemory(managed, result, goalState).catch(error => {
      sessionLog.warn('Failed to record Goal audit in Project Memory Lite', {
        sessionId: managed.id,
        workingDirectory: managed.workingDirectory,
        error: error instanceof Error ? error.message : String(error),
      })
    })
    managed.pendingProjectMemoryWrites.add(write)
    void write.finally(() => {
      managed.pendingProjectMemoryWrites.delete(write)
    })
  }

  /**
   * Optional binder installed by the messaging-gateway bootstrap. When set,
   * `executePromptAutomation` calls it after creating a session whose matcher
   * declared `telegramTopic`, so the new session is bound to a Telegram forum
   * topic in the workspace's paired supergroup. Best-effort — failures must
   * not block the session.
   */
  private automationBinder?: (input: {
    workspaceId: string
    sessionId: string
    topicName: string
  }) => Promise<void>

  /**
   * Optional host probe for spawn memory gating. Electron wires this with
   * process.memoryUsage() + app.getAppMetrics(); headless falls back to RSS only.
   */
  private runtimeMemoryProbe?: () => {
    mainRssBytes: number
    totalWorkingSetKb?: number
    totalPrivateKb?: number
    physicalMemoryBytes?: number
    platform?: NodeJS.Platform
  }

  /**
   * Centralized setter for session processing state.
   * Automatically notifies the power manager on transitions (true→false, false→true)
   * so callers don't need to remember to call onSessionStarted/onSessionStopped.
   */
  private setProcessing(managed: ManagedSession, processing: boolean): void {
    const was = managed.isProcessing
    managed.isProcessing = processing
    if (!was && processing) {
      this.clearIdleRuntimeDisposeTimer(managed)
      sessionRuntimeHooks.onSessionStarted()
    } else if (was && !processing) {
      sessionRuntimeHooks.onSessionStopped()
    }
  }

  private clearIdleRuntimeDisposeTimer(managed: ManagedSession): void {
    if (!managed.idleRuntimeDisposeTimer) return
    clearTimeout(managed.idleRuntimeDisposeTimer)
    managed.idleRuntimeDisposeTimer = undefined
  }

  private scheduleIdleRuntimeDispose(managed: ManagedSession): void {
    this.clearIdleRuntimeDisposeTimer(managed)
    const agent = managed.agent
    if (!agent?.disposeForRestart) return

    const delayMs = getIdleAgentRuntimeDisposeMs()
    if (delayMs <= 0) return

    managed.idleRuntimeDisposeTimer = setTimeout(() => {
      managed.idleRuntimeDisposeTimer = undefined
      const current = this.sessions.get(managed.id)
      if (!current || current !== managed) return
      if (current.isProcessing || current.messageQueue.length > 0) return
      if (current.agent !== agent) return

      void this.disposeManagedAgentRuntime(current, 'idle runtime timeout').catch((error) => {
        sessionLog.warn(`Failed to dispose idle runtime for ${current.id}: ${error instanceof Error ? error.message : error}`)
      })
    }, delayMs)
  }

  /** Wait until initialize() has completed (sessions loaded from disk).
   *  Resolves immediately if already initialized. */
  waitForInit(): Promise<void> {
    return this.initGate.wait()
  }

  /**
   * Install the automation→topic binder. Wired by the messaging-gateway
   * bootstrap so SessionManager doesn't need to import the messaging
   * package (avoids a package-level circular dependency).
   */
  setAutomationBinder(
    fn: (input: { workspaceId: string; sessionId: string; topicName: string }) => Promise<void>,
  ): void {
    this.automationBinder = fn
  }

  setRuntimeMemoryProbe(
    probe: (() => {
      mainRssBytes: number
      totalWorkingSetKb?: number
      totalPrivateKb?: number
      physicalMemoryBytes?: number
      platform?: NodeJS.Platform
    }) | null,
  ): void {
    this.runtimeMemoryProbe = probe ?? undefined
  }

  private browserPaneManager: IBrowserPaneManager | null = null
  private rpcServer: RpcServer | null = null
  private remoteBpms = new Map<string, RemoteBrowserPaneManager>()
  /** Pinned desktop client per session for `client:browser:invoke` routing. */
  private browserHostByCanvas = new Map<string, string>()
  private eventSink: EventSink | null = null

  setEventSink(sink: EventSink): void {
    this.eventSink = sink
  }

  setBrowserPaneManager(bpm: IBrowserPaneManager): void {
    this.browserPaneManager = bpm
    bpm.setSessionPathResolver((sessionId) => this.getSessionPath(sessionId))
  }

  /**
   * Provide the WS RPC server so remote clients can host browser tools.
   *
   * When called, the SM activates the remote-bridge code path: per-session
   * `RemoteBrowserPaneManager` instances are created lazily by
   * {@link getBrowserPaneManagerForSession}, and the browser-host client is
   * resolved via {@link getBrowserHostClient} with capability-aware fallback.
   *
   * Local Electron callers do not need to call this — they already
   * call `setBrowserPaneManager(bpm)` with the in-process BPM, which takes
   * precedence over the remote bridge in {@link getBrowserPaneManagerForSession}.
   */
  setRpcServer(server: RpcServer): void {
    this.rpcServer = server
    sessionLog.info('[browser-pane] setRpcServer called — remote browser bridge is now available')
  }

  /**
   * Resolve the {@link IBrowserPaneManager} that owns the user's local browser
   * for a given session. Returns:
   *
   * 1. The locally-injected `browserPaneManager` when present (Electron client co-located
   *    with the agent), regardless of session.
   * 2. A session-bound {@link RemoteBrowserPaneManager} when `rpcServer` is set.
   *    Cached in `remoteBpms` so repeat lookups don't allocate.
   * 3. `null` when there's neither a local BPM nor an RPC server.
   */
  getBrowserPaneManagerForSession(sid: string): IBrowserPaneManager | null {
    if (this.browserPaneManager) return this.browserPaneManager
    if (!this.rpcServer) return null

    const cached = this.remoteBpms.get(sid)
    if (cached) return cached

    const session = this.sessions.get(sid)
    if (!session) return null

    const bridge = new RemoteBrowserPaneManager({
      sessionId: sid,
      workspaceId: session.workspace.id,
      rpcServer: this.rpcServer,
      getHostClient: () => this.getBrowserHostClient(sid),
    })
    this.remoteBpms.set(sid, bridge)
    return bridge
  }

  /**
   * Record which desktop client should host this session's browser. Called
   * with `ctx.clientId` from the `sessions.sendMessage` RPC handler so the
   * agent's browser_* tools route back to the client that posted the message.
   *
   * No-op when `callerClientId` is undefined — preserves the existing pin
   * (lets reconnected clients continue holding the host role).
   */
  private setLastMessageClientId(sid: string, callerClientId: string | undefined): void {
    if (!callerClientId) return
    this.browserHostByCanvas.set(sid, callerClientId)
  }

  /**
   * Called by the transport bootstrap on `onClientDisconnected`. Drops any
   * pins held by `clientId` so the next browser tool call re-resolves via
   * {@link findClientsWithCapability} instead of trying to ship to a dead client.
   */
  onClientDisconnected(clientId: string): void {
    for (const [sid, pinned] of this.browserHostByCanvas) {
      if (pinned === clientId) this.browserHostByCanvas.delete(sid)
    }
  }

  /**
   * Pinned client first, with fallback to any connected client for the workspace
   * that advertises `client:browser:invoke`. The fallback handles reconnect-with-
   * new-clientId so the agent isn't stuck waiting for another user message.
   */
  private getBrowserHostClient(sid: string): string | null {
    if (!this.rpcServer) return null
    const pinned = this.browserHostByCanvas.get(sid)
    if (pinned && this.rpcServer.hasClientCapability(pinned, CLIENT_BROWSER_INVOKE)) {
      return pinned
    }
    const session = this.sessions.get(sid)
    if (!session) return null
    const candidates = this.rpcServer.findClientsWithCapability(
      CLIENT_BROWSER_INVOKE,
      { workspaceId: session.workspace.id },
    )
    const fallback = candidates[0]
    if (!fallback) return null
    this.browserHostByCanvas.set(sid, fallback)
    return fallback
  }

  /** Returns a strictly increasing timestamp (ms). When Date.now() collides with
   *  the previous value, increments by 1 to preserve event ordering. */
  private monotonic(): number {
    const now = Date.now()
    this.lastTimestamp = now > this.lastTimestamp ? now : this.lastTimestamp + 1
    return this.lastTimestamp
  }

  private getAdminRememberKey(sessionId: string, commandHash: string): string {
    return `${sessionId}:${commandHash}`
  }

  private hasActiveAdminRememberApproval(sessionId: string, commandHash: string): boolean {
    const key = this.getAdminRememberKey(sessionId, commandHash)
    const entry = this.adminRememberApprovals.get(key)
    if (!entry) {
      return false
    }

    if (Date.now() > entry.expiresAt) {
      this.adminRememberApprovals.delete(key)
      this.privilegedExecutionBroker.auditEvent('privileged_remember_window_expired', {
        sessionId,
        commandHash,
        sourceRequestId: entry.sourceRequestId,
        expiresAt: entry.expiresAt,
      })
      return false
    }

    return true
  }

  private storeAdminRememberApproval(sessionId: string, commandHash: string, sourceRequestId: string, rememberForMinutes: number): void {
    const boundedMinutes = Math.min(Math.max(Math.floor(rememberForMinutes), 1), MAX_ADMIN_REMEMBER_MINUTES)
    const now = Date.now()
    const expiresAt = now + boundedMinutes * 60 * 1000

    this.adminRememberApprovals.set(this.getAdminRememberKey(sessionId, commandHash), {
      createdAt: now,
      expiresAt,
      sourceRequestId,
    })

    this.privilegedExecutionBroker.auditEvent('privileged_remember_window_stored', {
      sessionId,
      commandHash,
      sourceRequestId,
      rememberForMinutes: boundedMinutes,
      createdAt: now,
      expiresAt,
    })
  }

  private clearAdminRememberApprovalsForSession(sessionId: string): void {
    const prefix = `${sessionId}:`
    for (const key of this.adminRememberApprovals.keys()) {
      if (key.startsWith(prefix)) {
        this.adminRememberApprovals.delete(key)
      }
    }
  }

  private clearPendingPermissionRequestsForSession(sessionId: string): void {
    for (const [requestId, metadata] of this.pendingPermissionRequests.entries()) {
      if (metadata.sessionId === sessionId) {
        this.pendingPermissionRequests.delete(requestId)
      }
    }
  }

  /**
   * Apply external session header metadata to in-memory state and emit UI events.
   * Returns true if any in-memory metadata field changed.
   */
  private applyExternalSessionMetadata(managed: ManagedSession, header: SessionHeader): boolean {
    const sessionId = managed.id
    let changed = false
    let structuralChanged = false

    // Labels
    const oldLabels = JSON.stringify(managed.labels ?? [])
    const newLabels = JSON.stringify(header.labels ?? [])
    if (oldLabels !== newLabels) {
      managed.labels = header.labels
      this.sendEvent({ type: 'labels_changed', sessionId, labels: header.labels ?? [] }, managed.workspace.id)
      changed = true
    }

    // Flagged
    if ((managed.isFlagged ?? false) !== (header.isFlagged ?? false)) {
      managed.isFlagged = header.isFlagged ?? false
      this.sendEvent(
        { type: header.isFlagged ? 'session_flagged' : 'session_unflagged', sessionId },
        managed.workspace.id
      )
      changed = true
    }

    // Session status
    if (managed.sessionStatus !== header.sessionStatus) {
      managed.sessionStatus = header.sessionStatus
      this.sendEvent({ type: 'session_status_changed', sessionId, sessionStatus: header.sessionStatus ?? '' }, managed.workspace.id)
      changed = true
    }

    // Name
    if (managed.name !== header.name) {
      managed.name = header.name
      this.sendEvent({ type: 'name_changed', sessionId, name: header.name }, managed.workspace.id)
      changed = true
    }

    if (managed.parentSessionId !== header.parentSessionId) {
      managed.parentSessionId = header.parentSessionId
      structuralChanged = true
      changed = true
    }

    if (managed.parentSessionKind !== header.parentSessionKind) {
      managed.parentSessionKind = header.parentSessionKind
      structuralChanged = true
      changed = true
    }

    if (managed.branchFromMessageId !== header.branchFromMessageId) {
      managed.branchFromMessageId = header.branchFromMessageId
      structuralChanged = true
      changed = true
    }

    if (structuralChanged) {
      this.sendEvent({ type: 'session_metadata_changed', sessionId }, managed.workspace.id)
    }

    if (changed) {
      sessionLog.info(`External metadata change detected for session ${sessionId}`)

      // Prevent stale pending writes from reverting externally-updated metadata.
      sessionPersistenceQueue.cancel(sessionId)
      this.persistSession(managed)
    }

    return changed
  }

  private ensureAutomationSystem(workspaceRootPath: string, workspaceId: string): AutomationSystem {
    const existing = this.automationSystems.get(workspaceRootPath)
    if (existing) return existing

    const automationSystem = new AutomationSystem({
      workspaceRootPath,
      workspaceId,
      enableScheduler: true,
      onPromptsReady: async (prompts) => {
        const settled = await Promise.allSettled(
          prompts.map((pending) =>
            this.executePromptAutomation({
              workspaceId,
              workspaceRootPath,
              prompt: pending.prompt,
              labels: pending.labels,
              permissionMode: pending.permissionMode,
              mentions: pending.mentions,
              llmConnection: pending.llmConnection,
              model: pending.model,
              thinkingLevel: pending.thinkingLevel,
              automationName: pending.automationName,
              telegramTopic: pending.telegramTopic,
            })
          )
        )

        for (const [idx, result] of settled.entries()) {
          const pending = prompts[idx]
          if (!pending.matcherId) continue

          const entry = createPromptHistoryEntry({
            matcherId: pending.matcherId,
            ok: result.status === 'fulfilled',
            sessionId: result.status === 'fulfilled' ? result.value.sessionId : undefined,
            prompt: pending.prompt,
            error: result.status === 'rejected' ? String(result.reason) : undefined,
          })

          appendAutomationHistoryEntry(workspaceRootPath, entry).catch(e => sessionLog.warn('[Automations] Failed to write history:', e))

          if (result.status === 'rejected') {
            sessionLog.error(`[Automations] Failed to execute prompt action ${idx + 1}:`, result.reason)
          } else {
            sessionLog.info(`[Automations] Created session ${result.value.sessionId} from prompt action`)
          }
        }
      },
      onError: (event, error) => {
        sessionLog.error(`Automation failed for ${event}:`, error.message)
      },
    })
    this.automationSystems.set(workspaceRootPath, automationSystem)
    sessionLog.info(`Initialized AutomationSystem for workspace ${workspaceId}`)
    return automationSystem
  }

  private disposeAutomationSystem(workspaceRootPath: string): void {
    const automationSystem = this.automationSystems.get(workspaceRootPath)
    if (!automationSystem) return

    void automationSystem.dispose().catch((error) => {
      sessionLog.error(`Failed to dispose AutomationSystem for ${workspaceRootPath}:`, error)
    })
    this.automationSystems.delete(workspaceRootPath)
    sessionLog.info(`Disposed AutomationSystem for workspace ${workspaceRootPath}`)
  }

  /**
   * Set up ConfigWatcher for a workspace to broadcast live updates
   * (sources added/removed, guide.md changes, etc.)
   * Called eagerly at boot for all workspaces (automations/scheduler) and
   * on client connect (GET_WORKSPACE / SWITCH_WORKSPACE).
   * Idempotent — returns immediately if already watching.
   * workspaceId must be the global config ID (what the renderer knows).
   */
  setupConfigWatcher(workspaceRootPath: string, workspaceId: string): void {
    // Check if already watching this workspace
    if (this.configWatchers.has(workspaceRootPath)) {
      return // Already watching this workspace
    }

    sessionLog.info(`Setting up ConfigWatcher for workspace: ${workspaceId} (${workspaceRootPath})`)

    const callbacks: ConfigWatcherCallbacks = {
      onSourcesListChange: async (sources: LoadedSource[]) => {
        sessionLog.info(`Sources list changed in ${workspaceRootPath} (${sources.length} sources)`)
        this.broadcastSourcesChanged(workspaceId, sources)
        await this.reloadSourcesForWorkspace(workspaceRootPath)
      },
      onSourceChange: async (slug: string, source: LoadedSource | null) => {
        sessionLog.info(`Source '${slug}' changed:`, source ? 'updated' : 'deleted')
        const sources = loadWorkspaceSources(workspaceRootPath)
        this.broadcastSourcesChanged(workspaceId, sources)
        await this.reloadSourcesForWorkspace(workspaceRootPath)
      },
      onSourceGuideChange: (sourceSlug: string) => {
        sessionLog.info(`Source guide changed: ${sourceSlug}`)
        // Broadcast the updated sources list so sidebar picks up guide changes
        // Note: Guide changes don't require session source reload (no server changes)
        const sources = loadWorkspaceSources(workspaceRootPath)
        this.broadcastSourcesChanged(workspaceId, sources)
      },
      onStatusConfigChange: () => {
        sessionLog.info(`Status config changed in ${workspaceId}`)
        this.broadcastStatusesChanged(workspaceId)
      },
      onStatusIconChange: (_workspaceId: string, iconFilename: string) => {
        sessionLog.info(`Status icon changed: ${iconFilename} in ${workspaceId}`)
        this.broadcastStatusesChanged(workspaceId)
      },
      onLabelConfigChange: () => {
        sessionLog.info(`Label config changed in ${workspaceId}`)
        this.broadcastLabelsChanged(workspaceId)
        // Emit LabelConfigChange event via AutomationSystem
        const automationSystem = this.automationSystems.get(workspaceRootPath)
        if (automationSystem) {
          automationSystem.emitLabelConfigChange().catch((error) => {
            sessionLog.error(`[Automations] Failed to emit LabelConfigChange:`, error)
          })
        }
      },
      onAutomationsConfigChange: () => {
        sessionLog.info(`Automations config changed in ${workspaceId}`)
        const automationConfigPath = resolveAutomationsConfigPath(workspaceRootPath)
        let automationSystem = this.automationSystems.get(workspaceRootPath)
        if (!existsSync(automationConfigPath)) {
          this.disposeAutomationSystem(workspaceRootPath)
        } else {
          automationSystem = this.ensureAutomationSystem(workspaceRootPath, workspaceId)
        }
        if (automationSystem && existsSync(automationConfigPath)) {
          const result = automationSystem.reloadConfig()
          if (result.errors.length === 0) {
            sessionLog.info(`Reloaded ${result.automationCount} automations for workspace ${workspaceId}`)
          } else {
            sessionLog.error(`Failed to reload automations for workspace ${workspaceId}:`, result.errors)
          }
        }
        // Notify renderer to re-read automations.json
        this.broadcastAutomationsChanged(workspaceId)
      },
      onLlmConnectionsChange: () => {
        sessionLog.info(`LLM connections changed in ${workspaceId}`)
        this.broadcastLlmConnectionsChanged()
      },
      onAppThemeChange: (theme) => {
        sessionLog.info(`App theme changed`)
        this.broadcastAppThemeChanged(theme)
      },
      onDefaultPermissionsChange: () => {
        sessionLog.info('Default permissions changed')
        this.broadcastDefaultPermissionsChanged()
      },
      onSkillsListChange: async (skills) => {
        sessionLog.info(`Skills list changed in ${workspaceRootPath} (${skills.length} skills)`)
        this.broadcastSkillsChanged(workspaceId, skills)
      },
      onSkillChange: async (slug, skill) => {
        sessionLog.info(`Skill '${slug}' changed:`, skill ? 'updated' : 'deleted')
        // Broadcast updated list to UI
        const { loadAllSkills } = await import('@craft-agent/shared/skills')
        const skills = loadAllSkills(workspaceRootPath)
        this.broadcastSkillsChanged(workspaceId, skills)
      },

      // Session metadata changes (edits to session.jsonl headers).
      // Detects changes from both internal writes (self) and external sources
      // (other instances, scripts, manual edits).
      onSessionMetadataChange: (sessionId, header) => {
        const managed = this.sessions.get(sessionId)
        if (!managed) return

        // Check if this is our own write echoing back via fs.watch().
        // Self-writes don't need in-memory sync (already up to date), but
        // still need to notify the automation system for event matching.
        const incomingSignature = getHeaderMetadataSignature(header)
        const lastWrittenSignature = sessionPersistenceQueue.getLastWrittenSignature(sessionId)
        const isSelfWrite = !!(lastWrittenSignature && incomingSignature === lastWrittenSignature)

        // For external writes: sync in-memory state + emit UI events.
        // Skip for self-writes to avoid feedback loops (especially on Windows
        // where fs.watch fires aggressively: unlink + rename = 2+ events).
        if (!isSelfWrite) {
          // Defer external metadata application when:
          // 1. Session is actively processing (agent running), OR
          // 2. Session was just written programmatically (set_session_status/labels tool)
          //    — fs.watch fires during atomic write (unlink+rename) and can read stale data
          const hasWriteGuard = managed._metadataWriteGuardUntil && Date.now() < managed._metadataWriteGuardUntil
          if (managed.isProcessing || hasWriteGuard) {
            managed.pendingExternalMetadata = header
            if (hasWriteGuard) {
              sessionLog.info(`Deferred external metadata update for session ${sessionId} (recent programmatic write)`)
            } else {
              sessionLog.info(`Deferred external metadata update for session ${sessionId} (processing active)`)
            }
          } else {
            this.applyExternalSessionMetadata(managed, header)
          }
        }

        // Always notify automation system — it does its own diffing and needs
        // to see both self-writes and external changes for event matching.
        const automationSystem = this.automationSystems.get(managed.workspace.rootPath)
        if (automationSystem) {
          automationSystem.updateSessionMetadata(sessionId, {
            permissionMode: header.permissionMode,
            labels: header.labels,
            isFlagged: header.isFlagged,
            sessionStatus: header.sessionStatus,
            sessionName: header.name,
          }).catch((error) => {
            sessionLog.error(`[Automations] Failed to update session metadata:`, error)
          })
        }
      },
    }

    const watcher = new ConfigWatcher(workspaceRootPath, callbacks)
    watcher.start()
    this.configWatchers.set(workspaceRootPath, watcher)

    // Initialize AutomationSystem only when the workspace actually defines automations.
    if (existsSync(resolveAutomationsConfigPath(workspaceRootPath))) {
      this.ensureAutomationSystem(workspaceRootPath, workspaceId)
    } else {
      sessionLog.info(`AutomationSystem not started for workspace ${workspaceId}; automations.json is not present`)
    }
  }

  /**
   * Manually notify the ConfigWatcher of a file change.
   * Workaround for Bun's fs.watch on Linux not detecting atomic renames.
   */
  notifyConfigFileChange(workspaceRootPath: string, relativePath: string): void {
    const watcher = this.configWatchers.get(workspaceRootPath)
    watcher?.notifyFileChange(relativePath)
  }

  /**
   * Reload sources for all sessions in a workspace, skipping those currently processing.
   */
  private async reloadSourcesForWorkspace(workspaceRootPath: string): Promise<void> {
    for (const [_, managed] of this.sessions) {
      if (managed.workspace.rootPath === workspaceRootPath) {
        if (managed.isProcessing) {
          sessionLog.info(`Skipping source reload for session ${managed.id} (processing)`)
          continue
        }
        await this.reloadSessionSources(managed)
      }
    }
  }

  private broadcastSourcesChanged(workspaceId: string, sources: LoadedSource[]): void {
    if (!this.eventSink) return
    this.eventSink(RPC_CHANNELS.sources.CHANGED, { to: 'workspace', workspaceId }, workspaceId, sources)
  }

  private broadcastStatusesChanged(workspaceId: string): void {
    if (!this.eventSink) return
    sessionLog.info(`Broadcasting statuses changed for ${workspaceId}`)
    this.eventSink(RPC_CHANNELS.statuses.CHANGED, { to: 'workspace', workspaceId }, workspaceId)
  }

  private broadcastLabelsChanged(workspaceId: string): void {
    if (!this.eventSink) return
    sessionLog.info(`Broadcasting labels changed for ${workspaceId}`)
    this.eventSink(RPC_CHANNELS.labels.CHANGED, { to: 'workspace', workspaceId }, workspaceId)
  }

  private broadcastAutomationsChanged(workspaceId: string): void {
    if (!this.eventSink) return
    sessionLog.info(`Broadcasting automations changed for ${workspaceId}`)
    this.eventSink(RPC_CHANNELS.automations.CHANGED, { to: 'workspace', workspaceId }, workspaceId)
  }

  private broadcastAppThemeChanged(theme: import('@craft-agent/shared/config').ThemeOverrides | null): void {
    if (!this.eventSink) return
    sessionLog.info(`Broadcasting app theme changed`)
    this.eventSink(RPC_CHANNELS.theme.APP_CHANGED, { to: 'all' }, theme)
  }

  private broadcastLlmConnectionsChanged(): void {
    if (!this.eventSink) return
    sessionLog.info('Broadcasting LLM connections changed')
    this.eventSink(RPC_CHANNELS.llmConnections.CHANGED, { to: 'all' })
  }

  private broadcastSkillsChanged(workspaceId: string, skills: import('@craft-agent/shared/skills').LoadedSkill[]): void {
    if (!this.eventSink) return
    sessionLog.info(`Broadcasting skills changed (${skills.length} skills)`)
    this.eventSink(RPC_CHANNELS.skills.CHANGED, { to: 'workspace', workspaceId }, workspaceId, skills)
  }

  private broadcastDefaultPermissionsChanged(): void {
    if (!this.eventSink) return
    sessionLog.info('Broadcasting default permissions changed')
    this.eventSink(RPC_CHANNELS.permissions.DEFAULTS_CHANGED, { to: 'all' }, null)
  }

  /**
   * Reload sources for a session with an active agent.
   * Called by ConfigWatcher when source files change on disk.
   * If agent is null (session hasn't sent any messages), skip - fresh build happens on next message.
   */
  private async reloadSessionSources(managed: ManagedSession): Promise<void> {
    if (!managed.agent) return  // No agent = nothing to update (fresh build on next message)

    const workspaceRootPath = managed.workspace.rootPath
    sessionLog.info(`Reloading sources for session ${managed.id}`)

    // Reload all sources from disk (craft-agents-docs is always available as MCP server)
    const allSources = this.loadAllSourcesForSession(managed)
    managed.agent.setAllSources(allSources)

    // Rebuild MCP and API servers for session's enabled sources
    const enabledSlugs = managed.enabledSourceSlugs || []
    const enabledSources = allSources.filter(s =>
      enabledSlugs.includes(s.config.slug) && isSourceUsable(s)
    )
    // Pass session path so large API responses can be saved to session folder
    const sessionPath = getSessionStoragePath(workspaceRootPath, managed.id)
    const { mcpServers, apiServers } = await buildServersFromSources(enabledSources, sessionPath, managed.tokenRefreshManager, managed.agent?.getSummarizeCallback())
    const intendedSlugs = enabledSources.map(s => s.config.slug)

    // Update bridge-mcp-server config/credentials for backends that need it
    await applyBridgeUpdates(managed.agent, sessionPath, enabledSources, mcpServers, managed.id, workspaceRootPath, 'source reload', managed.poolServer?.url)

    await managed.agent.setSourceServers(mcpServers, apiServers, intendedSlugs)
    this.syncLiveSourceBoundary(managed)

    sessionLog.info(`Sources reloaded for session ${managed.id}: ${Object.keys(mcpServers).length} MCP, ${Object.keys(apiServers).length} API`)
  }

  /**
   * Reinitialize authentication environment variables.
   * Call this after onboarding or settings changes to pick up new credentials.
   *
   * SECURITY NOTE: These env vars are propagated to the SDK subprocess via options.ts.
   * Bun's automatic .env loading is disabled in the subprocess (--env-file=/dev/null)
   * to prevent a user's project .env from injecting ANTHROPIC_API_KEY and overriding
   * OAuth auth — Claude Code prioritizes API key over OAuth token when both are set.
   * See: https://github.com/lukilabs/craft-agents-oss/issues/39
   */
  /**
   * Reinitialize authentication environment variables.
   *
   * Uses the default LLM connection to determine which credentials to set.
   *
   * @param connectionSlug - Optional connection slug to use (overrides default)
   */
  async reinitializeAuth(connectionSlug?: string): Promise<void> {
    try {
      const manager = getCredentialManager()

      // Get the connection to use (explicit parameter or default)
      const slug = connectionSlug || getDefaultLlmConnection()
      if (!slug) {
        sessionLog.warn('No LLM connection slug available for reinitializeAuth')
      }
      const connection = slug ? getLlmConnection(slug) : null

      // Restore managed auth env vars to their baseline before applying this connection.
      resetManagedAnthropicAuthEnvVars()

      if (!connection) {
        sessionLog.error(`No LLM connection found for slug: ${slug}`)
        resetSummarizationClient()
        return
      }

      sessionLog.info(`Reinitializing auth for connection: ${slug} (${connection.authType})`)

      // Resolve auth env vars via shared utility (provider-agnostic)
      const result = await resolveAuthEnvVars(connection, slug!, manager, getValidClaudeOAuthToken)

      if (!result.success) {
        sessionLog.error(`Auth resolution failed for ${slug}: ${result.warning}`)
      } else {
        // Apply resolved env vars to process.env
        for (const [key, value] of Object.entries(result.envVars)) {
          process.env[key] = value
        }
        sessionLog.info(`Auth env vars set for connection: ${slug}`)
      }

      // Reset cached summarization client so it picks up new credentials/base URL
      resetSummarizationClient()
    } catch (error) {
      sessionLog.error('Failed to reinitialize auth:', error)
      throw error
    }
  }

  async initialize(): Promise<void> {
    try {
      // Backfill missing `models` arrays on existing LLM connections
      migrateLegacyLlmConnectionsConfig()

      // Fix defaultLlmConnection if it points to a non-existent connection
      migrateOrphanedDefaultConnections()

      // Migrate legacy credentials to LLM connection format (one-time migration)
      // This ensures credentials saved before LLM connections are available via the new system
      await migrateLegacyCredentials()

      // Set up authentication environment variables (critical for SDK to work)
      await this.reinitializeAuth()

      // Eagerly activate ConfigWatcher + AutomationSystem for every workspace so
      // the scheduler and event handlers start at boot — not lazily on first
      // client connect. This is critical for headless servers where no UI may
      // ever connect, yet scheduled/event-driven automations must still fire.
      const workspaces = getWorkspaces()
      for (const workspace of workspaces) {
        this.setupConfigWatcher(workspace.rootPath, workspace.id)
      }

      // Load existing sessions from disk
      this.loadSessionsFromDisk()

      // Signal that initialization is complete — IPC handlers waiting on initGate will proceed
      this.initGate.markReady()
    } catch (error) {
      this.initGate.markFailed(error)
      throw error
    }
  }

  // Load all existing sessions from disk into memory (metadata only - messages are lazy-loaded)
  private loadSessionsFromDisk(): void {
    try {
      const workspaces = getWorkspaces()
      let totalSessions = 0

      // Iterate over each workspace and load its sessions
      for (const workspace of workspaces) {
        const workspaceRootPath = workspace.rootPath
        const sessionMetadata = listStoredSessions(workspaceRootPath)
        this.inferLegacyParentSessionLinks(workspaceRootPath, sessionMetadata)
        // Load workspace config once per workspace for default working directory
        const wsConfig = loadWorkspaceConfig(workspaceRootPath)
        const wsDefaultWorkingDir = wsConfig?.defaults?.workingDirectory

        for (const meta of sessionMetadata) {
          // Create managed session from metadata only (messages lazy-loaded on demand)
          // This dramatically reduces memory usage at startup - messages are loaded
          // when getSession() is called for a specific session
          const managed = createManagedSession(meta, workspace, {
            enabledSourceSlugs: undefined,  // Loaded with messages
            workingDirectory: meta.workingDirectory ?? wsDefaultWorkingDir,
            restoredFromDisk: true,
          })

          // Migration: clear orphaned llmConnection references (e.g., after connection was deleted)
          if (managed.llmConnection) {
            const conn = resolveSessionConnection(managed.llmConnection, undefined)
            if (!conn) {
              sessionLog.warn(`Session ${meta.id} has orphaned llmConnection "${managed.llmConnection}", clearing`)
              managed.llmConnection = undefined
              managed.connectionLocked = false
            }
          }

          // Initialize mode-manager state for restored sessions even before agent creation.
          // This keeps diagnostics/effective mode aligned with persisted session metadata.
          setPermissionMode(meta.id, managed.permissionMode ?? 'ask', { changedBy: 'restore' })
          if (managed.previousPermissionMode) {
            hydratePreviousPermissionMode(meta.id, managed.previousPermissionMode)
          }

          this.sessions.set(meta.id, managed)

          // Initialize session metadata in AutomationSystem for diffing
          const automationSystem = this.automationSystems.get(workspaceRootPath)
          if (automationSystem) {
            automationSystem.setInitialSessionMetadata(meta.id, {
              permissionMode: meta.permissionMode,
              labels: meta.labels,
              isFlagged: meta.isFlagged,
              sessionStatus: meta.sessionStatus,
              sessionName: managed.name,
            })
          }

          totalSessions++
        }
      }

      sessionLog.info(`Loaded ${totalSessions} sessions from disk (metadata only)`)
    } catch (error) {
      sessionLog.error('Failed to load sessions from disk:', error)
    }
  }

  private inferLegacyParentSessionLinks(workspaceRootPath: string, metadata: SessionMetadata[]): void {
    const sessionsById = new Map(metadata.map(meta => [meta.id, meta]))
    const legacyBranches = metadata.filter(meta => meta.branchFromMessageId && !meta.parentSessionId)
    if (legacyBranches.length === 0) return

    let inferredCount = 0
    const loadedSessions = new Map<string, StoredSession | null>()
    const loadForInference = (sessionId: string): StoredSession | null => {
      if (!loadedSessions.has(sessionId)) {
        loadedSessions.set(sessionId, loadStoredSession(workspaceRootPath, sessionId))
      }
      return loadedSessions.get(sessionId) ?? null
    }

    for (const meta of legacyBranches) {
      let inferredParentId: string | undefined

      if (meta.branchFromSessionPath) {
        const candidateId = basename(meta.branchFromSessionPath)
        if (candidateId && candidateId !== meta.id && sessionsById.has(candidateId)) {
          inferredParentId = candidateId
        }
      }

      if (!inferredParentId && meta.branchFromMessageId) {
        const candidates: string[] = []
        const childCreatedAt = meta.createdAt || Number.MAX_SAFE_INTEGER

        for (const candidate of metadata) {
          if (candidate.id === meta.id) continue
          if ((candidate.createdAt || 0) > childCreatedAt) continue

          const stored = loadForInference(candidate.id)
          if (stored?.messages.some(message => message.id === meta.branchFromMessageId)) {
            candidates.push(candidate.id)
            if (candidates.length > 1) break
          }
        }

        if (candidates.length === 1) {
          inferredParentId = candidates[0]
        }
      }

      if (inferredParentId) {
        meta.parentSessionId = inferredParentId
        meta.parentSessionKind = 'branch'
        inferredCount++
      }
    }

    if (inferredCount > 0) {
      sessionLog.info(`Inferred parent session links for ${inferredCount} legacy branch session(s) in ${workspaceRootPath}`)
    }
  }

  // Suppress fs.watch metadata-revert events for the window in which our own
  // atomic write completes. See onSessionMetadataChange.
  private setMetadataWriteGuard(managed: ManagedSession): void {
    managed._metadataWriteGuardUntil = Date.now() + METADATA_WRITE_GUARD_MS
  }

  /**
   * Persist a session to disk (async, with debouncing in the persistence queue).
   *
   * Cold-session path: never parse/rewrite the transcript. Header-only patch
   * keeps status/labels/unread/child links durable without blocking GET_MESSAGES
   * on a multi-MB tender JSONL. Message mutations require messagesLoaded=true.
   */
  private persistSession(managed: ManagedSession): void {
    if (!managed.messagesLoaded) {
      if (this.messageLoadingPromises.has(managed.id)) {
        this.pendingPersistAfterLoad.add(managed.id)
        return
      }
      patchSessionHeaderFromSource(managed.workspace.rootPath, managed.id, managed)
      return
    }
    this.enqueuePersist(managed)
  }

  private isLargeTranscript(managed: ManagedSession): boolean {
    if (!managed.messagesLoaded) return false
    if (managed.messages.length >= LARGE_TRANSCRIPT_MESSAGE_COUNT) return true
    return managed.messages.some((message) => (
      (message.content?.length ?? 0) > LARGE_TRANSCRIPT_TEXT_CHARS
      || (message.toolResult?.length ?? 0) > LARGE_TRANSCRIPT_TEXT_CHARS
    ))
  }

  /**
   * A queued user message persisted by a previous process is not safe to replay:
   * its source and child-session state may be stale, and merely opening a
   * session must remain passive. Keep the message in history, mark the previous
   * turn interrupted, and wait for an explicit user action before resuming.
   */
  private recoverInterruptedQueuedMessages(managed: ManagedSession): number {
    const orphanedQueued = managed.messages.filter(message =>
      message.role === 'user' && message.isQueued === true
    )
    if (orphanedQueued.length === 0) return 0

    const orphanedIds = new Set(orphanedQueued.map(message => message.id))
    for (const message of orphanedQueued) {
      message.isQueued = false
    }
    managed.messageQueue = managed.messageQueue.filter(queued =>
      !queued.messageId || !orphanedIds.has(queued.messageId)
    )
    managed.wasInterrupted = true
    sessionLog.warn(
      `Recovered ${orphanedQueued.length} interrupted queued message(s) for session ${managed.id}; explicit user action is required to resume`,
    )
    return orphanedQueued.length
  }

  // Build the StoredSession snapshot and hand it to the persistence queue.
  // Caller must ensure `managed.messagesLoaded` is true.
  private enqueuePersist(managed: ManagedSession): void {
    try {
      // Materialize only the latest debounced snapshot. Building StoredSession
      // eagerly on every tool event repeatedly cloned the entire message history
      // and could exhaust the main process heap during polling-heavy turns.
      const large = this.isLargeTranscript(managed)
      sessionPersistenceQueue.enqueueLazy(managed.id, () => {
        // Filter out transient status messages (progress indicators like "Compacting...")
        // Error messages are now persisted with rich fields for diagnostics
        const persistableMessages = managed.messages.filter(m =>
          m.role !== 'status'
        )

        return {
          ...pickSessionFields(managed),
          workspaceRootPath: managed.workspace.rootPath,
          createdAt: managed.createdAt ?? Date.now(),
          lastUsedAt: Date.now(),
          messages: persistableMessages.map(messageToStored),
          tokenUsage: managed.tokenUsage ?? DEFAULT_TOKEN_USAGE,
        } as StoredSession
      }, large
        ? { debounceMs: LARGE_TRANSCRIPT_PERSIST_DEBOUNCE_MS, stickyTimer: true }
        : undefined)
    } catch (error) {
      sessionLog.error(`Failed to queue session ${managed.id} for persistence:`, error)
    }
  }

  // Flush a specific session immediately (call on session close/switch).
  // Cold metadata persists are header-patched synchronously; loaded sessions
  // may still have a queued full JSONL rewrite.
  async flushSession(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed?.pendingProjectMemoryWrites.size) await waitForProjectMemoryWrites(managed.pendingProjectMemoryWrites)
    const loading = this.messageLoadingPromises.get(sessionId)
    if (loading) await loading
    await sessionPersistenceQueue.flush(sessionId)
  }

  // Flush all pending sessions (call on app quit).
  async flushAllSessions(): Promise<void> {
    await sessionPersistenceQueue.flushAll()
  }

  // ============================================
  // Unified Auth Request Helpers
  // ============================================

  /**
   * Get human-readable description for auth request
   */
  private getAuthRequestDescription(request: AuthRequest): string {
    switch (request.type) {
      case 'credential':
        return `Authentication required for ${request.sourceName}`
      case 'oauth':
        return `OAuth authentication for ${request.sourceName}`
      case 'oauth-google':
        return `Sign in with Google for ${request.sourceName}`
      case 'oauth-slack':
        return `Sign in with Slack for ${request.sourceName}`
      case 'oauth-microsoft':
        return `Sign in with Microsoft for ${request.sourceName}`
    }
  }

  /**
   * Format auth result message to send back to agent
   */
  private formatAuthResultMessage(result: AuthResult): string {
    if (result.success) {
      let msg = `Authentication completed for ${result.sourceSlug}.`
      if (result.email) msg += ` Signed in as ${result.email}.`
      if (result.workspace) msg += ` Connected to workspace: ${result.workspace}.`
      msg += ' Credentials have been saved.'
      return msg
    }
    if (result.cancelled) {
      return `Authentication cancelled for ${result.sourceSlug}.`
    }
    return `Authentication failed for ${result.sourceSlug}: ${result.error || 'Unknown error'}`
  }


  /**
   * Complete an auth request and send result back to agent
   * This updates the auth message status and sends a faked user message
   */
  async completeAuthRequest(sessionId: string, result: AuthResult): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`Cannot complete auth request - session ${sessionId} not found`)
      return
    }

    // Find and update the pending auth-request message
    const authMessage = managed.messages.find(m =>
      m.role === 'auth-request' &&
      m.authRequestId === result.requestId &&
      m.authStatus === 'pending'
    )

    if (authMessage) {
      authMessage.authStatus = result.success ? 'completed' :
                               result.cancelled ? 'cancelled' : 'failed'
      authMessage.authError = result.error
      authMessage.authEmail = result.email
      authMessage.authWorkspace = result.workspace
    }

    // Emit auth_completed event to update UI
    this.sendEvent({
      type: 'auth_completed',
      sessionId,
      requestId: result.requestId,
      success: result.success,
      cancelled: result.cancelled,
      error: result.error,
    }, managed.workspace.id)

    // Create faked user message with result
    const resultContent = this.formatAuthResultMessage(result)

    // Clear pending auth state
    managed.pendingAuthRequestId = undefined
    managed.pendingAuthRequest = undefined

    // Auto-enable the source in the session after successful auth
    if (result.success && result.sourceSlug) {
      const slugSet = new Set(managed.enabledSourceSlugs || [])
      if (!slugSet.has(result.sourceSlug)) {
        slugSet.add(result.sourceSlug)
        managed.enabledSourceSlugs = Array.from(slugSet)
        sessionLog.info(`Auto-enabled source ${result.sourceSlug} in session ${sessionId} after auth`)
      }

      // Clear any refresh cooldown so the source is immediately usable
      managed.tokenRefreshManager.clearCooldown(result.sourceSlug)
      this.syncLiveSourceBoundary(managed)
    }

    // Persist session with updated auth message and enabled sources
    this.persistSession(managed)

    // Update bridge-mcp-server config/credentials for backends that need it
    if (result.success && result.sourceSlug && managed.agent) {
      const workspaceRootPath = managed.workspace.rootPath
      const sessionPath = getSessionStoragePath(workspaceRootPath, managed.id)
      const enabledSlugs = managed.enabledSourceSlugs || []
      const allSources = this.loadAllSourcesForSession(managed)
      const enabledSources = allSources.filter(s =>
        enabledSlugs.includes(s.config.slug) && isSourceUsable(s)
      )
      const { mcpServers } = await buildServersFromSources(
        enabledSources, sessionPath, managed.tokenRefreshManager
      )
      await applyBridgeUpdates(managed.agent, sessionPath, enabledSources, mcpServers, managed.id, workspaceRootPath, 'source auth', managed.poolServer?.url)
    }

    // Send the result as a new message to resume conversation
    // Use empty arrays for attachments since this is a system-generated message
    await this.sendMessage(sessionId, resultContent, [], [], {})

    sessionLog.info(`Auth request completed for ${result.sourceSlug}: ${result.success ? 'success' : 'failed'}`)
  }

  /**
   * Handle credential input from the UI (for non-OAuth auth)
   * Called when user submits credentials via the inline form
   */
  async handleCredentialInput(
    sessionId: string,
    requestId: string,
    response: import('@craft-agent/shared/protocol').CredentialResponse
  ): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed?.pendingAuthRequest) {
      sessionLog.warn(`Cannot handle credential input - no pending auth request for session ${sessionId}`)
      return
    }

    const request = managed.pendingAuthRequest as CredentialAuthRequest
    if (request.requestId !== requestId) {
      sessionLog.warn(`Credential request ID mismatch: expected ${request.requestId}, got ${requestId}`)
      return
    }

    if (response.cancelled) {
      await this.completeAuthRequest(sessionId, {
        requestId,
        sourceSlug: request.sourceSlug,
        success: false,
        cancelled: true,
      })
      return
    }

    try {
      // Store credentials using existing workspace ID extraction pattern
      const credManager = getCredentialManager()
      // Extract workspace ID from root path (last segment of path)
      const wsId = basename(managed.workspace.rootPath) || managed.workspace.id

      if (request.mode === 'basic') {
        // Store value as JSON string {username, password} - credential-manager.ts parses it for basic auth
        await credManager.set(
          { type: 'source_basic', workspaceId: wsId, sourceId: request.sourceSlug },
          { value: JSON.stringify({ username: response.username, password: response.password }) }
        )
      } else if (request.mode === 'bearer') {
        await credManager.set(
          { type: 'source_bearer', workspaceId: wsId, sourceId: request.sourceSlug },
          { value: response.value! }
        )
      } else if (request.mode === 'multi-header') {
        // Store multi-header credentials as JSON { "DD-API-KEY": "...", "DD-APPLICATION-KEY": "..." }
        await credManager.set(
          { type: 'source_apikey', workspaceId: wsId, sourceId: request.sourceSlug },
          { value: JSON.stringify(response.headers) }
        )
      } else {
        // header or query - both use API key storage
        await credManager.set(
          { type: 'source_apikey', workspaceId: wsId, sourceId: request.sourceSlug },
          { value: response.value! }
        )
      }

      // Update source config to mark as authenticated
      const { markSourceAuthenticated } = await import('@craft-agent/shared/sources')
      markSourceAuthenticated(managed.workspace.rootPath, request.sourceSlug)

      // Mark source as unseen so fresh guide is injected on next message
      if (managed.agent) {
        managed.agent.markSourceUnseen(request.sourceSlug)
      }

      await this.completeAuthRequest(sessionId, {
        requestId,
        sourceSlug: request.sourceSlug,
        success: true,
      })
    } catch (error) {
      sessionLog.error(`Failed to save credentials for ${request.sourceSlug}:`, error)
      await this.completeAuthRequest(sessionId, {
        requestId,
        sourceSlug: request.sourceSlug,
        success: false,
        error: error instanceof Error ? error.message : 'Failed to save credentials',
      })
    }
  }

  getWorkspaces(): Workspace[] {
    return getWorkspaces()
  }

  getWorkspacesInfo(): WorkspaceInfo[] {
    return getWorkspaces().map(({ rootPath, createdAt, ...info }) => info)
  }

  getActiveSessionCount(workspaceId?: string): number {
    let count = 0
    for (const managed of this.sessions.values()) {
      if (workspaceId && managed.workspace.id !== workspaceId) continue
      if (managed.isProcessing) count++
    }
    return count
  }

  getWorkspaceAutomationSummary(workspaceId: string): { automationCount: number; schedulerRunning: boolean } {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) return { automationCount: 0, schedulerRunning: false }

    const automationSystem = this.automationSystems.get(workspace.rootPath)
    if (!automationSystem) return { automationCount: 0, schedulerRunning: false }

    const config = automationSystem.getConfig()
    let automationCount = 0
    if (config) {
      for (const matchers of Object.values(config.automations)) {
        automationCount += matchers?.length ?? 0
      }
    }

    return {
      automationCount,
      // SchedulerService is running if the system was created with enableScheduler
      schedulerRunning: !automationSystem.isDisposed(),
    }
  }

  getActiveSessionsInfo(): ActiveSessionInfo[] {
    const result: ActiveSessionInfo[] = []
    for (const managed of this.sessions.values()) {
      if (!managed.isProcessing) continue

      let status: SessionProcessingStatus = 'processing'
      if (managed.stopRequested) status = 'idle'

      result.push({
        sessionId: managed.id,
        workspaceId: managed.workspace.id,
        workspaceName: managed.workspace.name,
        title: managed.name || undefined,
        status,
        triggeredBy: managed.triggeredBy
          ? { automationName: managed.triggeredBy.automationName ?? 'Unknown', timestamp: managed.triggeredBy.timestamp ?? 0 }
          : undefined,
        createdAt: managed.lastMessageAt,
      })
    }
    return result
  }

  /**
   * Reload all sessions from disk.
   * Used after importing sessions to refresh the in-memory session list.
   */
  reloadSessions(): void {
    this.loadSessionsFromDisk()
  }

  getSessions(workspaceId?: string): Session[] {
    // Returns session metadata only - messages are NOT included to save memory
    // Use getSession(id) to load messages for a specific session
    let sessions = Array.from(this.sessions.values())

    // Filter by workspace if specified (used when switching workspaces)
    if (workspaceId) {
      sessions = sessions.filter(m => m.workspace.id === workspaceId)
    }

    return sessions
      .map(m => managedToSession(m))
      .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
  }

  /** Sync membership check for tender parent healing (deleted sessions are absent). */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  /**
   * Aggregate unread state across all workspaces.
   * Excludes hidden and archived sessions from counts/indicators.
   */
  getUnreadSummary(): UnreadSummary {
    const byWorkspace: Record<string, number> = {}
    const hasUnreadByWorkspace: Record<string, boolean> = {}

    for (const workspace of getWorkspaces()) {
      byWorkspace[workspace.id] = 0
      hasUnreadByWorkspace[workspace.id] = false
    }

    for (const session of this.sessions.values()) {
      if (session.hidden || session.isArchived) continue
      if (!session.hasUnread) continue

      const workspaceId = session.workspace.id
      byWorkspace[workspaceId] = (byWorkspace[workspaceId] ?? 0) + 1
      hasUnreadByWorkspace[workspaceId] = true
    }

    const totalUnreadSessions = Object.values(byWorkspace).reduce((sum, count) => sum + count, 0)

    return {
      totalUnreadSessions,
      byWorkspace,
      hasUnreadByWorkspace,
    }
  }

  /**
   * Refresh badge count from current unread state.
   * Called by renderer on mount — ensures badge is set even if the initial
   * emitUnreadSummaryChanged() fired before the renderer was ready.
   */
  refreshBadge(): void {
    const summary = this.getUnreadSummary()
    sessionRuntimeHooks.updateBadgeCount(summary.totalUnreadSessions)
  }

  /**
   * Broadcast global unread summary to all workspace windows.
   */
  private emitUnreadSummaryChanged(): void {
    const summary = this.getUnreadSummary()

    // Update badge via runtime hook — host decides whether/how to render badges
    sessionRuntimeHooks.updateBadgeCount(summary.totalUnreadSessions)

    if (!this.eventSink) return

    // Broadcast to renderers for UI updates (session list dots, etc.)
    this.eventSink(RPC_CHANNELS.sessions.UNREAD_SUMMARY_CHANGED, { to: 'all' }, summary)
  }

  /**
   * Get a single session by ID with all messages loaded.
   * Used for lazy loading session messages when session is selected.
   * Messages are loaded from disk on first access to reduce memory usage.
   */
  async getSession(sessionId: string): Promise<Session | null> {
    const m = this.sessions.get(sessionId)
    if (!m) return null

    // Lazy-load messages from disk if not yet loaded
    await this.ensureMessagesLoaded(m)

    return managedToSession(m, { messages: m.messages })
  }

  /**
   * Tender task-board reconcile only needs processing/status/goal — never the
   * transcript. `getSession()` lazy-loads JSONL and is what starved the main
   * process on every Overview/monitor tick.
   */
  getSessionRuntimeState(sessionId: string): {
    id: string
    isProcessing: boolean
    sessionStatus?: string
    goalState?: { status: string }
  } | null {
    const managed = this.sessions.get(sessionId)
    if (!managed) return null
    return {
      id: managed.id,
      isProcessing: managed.isProcessing,
      sessionStatus: managed.sessionStatus,
      ...(managed.goalState ? { goalState: { status: managed.goalState.status } } : {}),
    }
  }

  getSessionBrowseContext(sessionId: string): {
    workingDirectory?: string
    businessContext?: Session['businessContext']
  } | null {
    const managed = this.sessions.get(sessionId)
    if (!managed) return null
    return {
      workingDirectory: managed.workingDirectory,
      businessContext: managed.businessContext,
    }
  }

  hasLiveAgentRuntime(sessionId: string): boolean {
    return Boolean(this.sessions.get(sessionId)?.agent)
  }

  /**
   * Ensure messages are loaded for a managed session.
   * Uses promise deduplication to prevent race conditions when multiple
   * concurrent calls (e.g., rapid session switches + message send) try
   * to load messages simultaneously.
   */
  private async ensureMessagesLoaded(managed: ManagedSession): Promise<void> {
    if (managed.messagesLoaded) return

    // Deduplicate concurrent loads - return existing promise if already loading
    const existingPromise = this.messageLoadingPromises.get(managed.id)
    if (existingPromise) {
      return existingPromise
    }

    const loadPromise = this.loadMessagesFromDisk(managed)
    this.messageLoadingPromises.set(managed.id, loadPromise)

    try {
      await loadPromise
    } finally {
      this.messageLoadingPromises.delete(managed.id)
    }
  }

  /**
   * Internal: Load messages from disk storage into the managed session.
   */
  private finishPendingLoadPersist(managed: ManagedSession, extra = false): void {
    const shouldFullPersist = extra || this.pendingPersistAfterLoad.has(managed.id)
    this.pendingReadPersist.delete(managed.id)
    this.pendingPersistAfterLoad.delete(managed.id)
    if (shouldFullPersist) this.enqueuePersist(managed)
  }

  private async loadMessagesFromDisk(managed: ManagedSession): Promise<void> {
    const preserveRead = this.pendingReadPersist.has(managed.id)
    const preservedLastRead = managed.lastReadMessageId
    const preservedUnread = managed.hasUnread
    const storedSession = await loadStoredSessionAsync(managed.workspace.rootPath, managed.id)
    // persistSession may have sync-hydrated while we awaited disk I/O.
    if (managed.messagesLoaded) {
      this.finishPendingLoadPersist(managed)
      return
    }
    if (storedSession) {
      managed.messages = (storedSession.messages || []).map(storedToMessage)
      managed.tokenUsage = storedSession.tokenUsage
      managed.lastReadMessageId = preserveRead ? preservedLastRead : storedSession.lastReadMessageId
      managed.hasUnread = preserveRead ? preservedUnread : storedSession.hasUnread
      managed.enabledSourceSlugs = storedSession.enabledSourceSlugs
      managed.goalState = recoverStaleGoalStateOnRestore(storedSession.goalState)
      managed.sharedUrl = storedSession.sharedUrl
      managed.sharedId = storedSession.sharedId
      // Sync name from disk - ensures title persistence across lazy loading
      managed.name = storedSession.name
      // Restore LLM connection state - ensures correct provider on resume
      if (storedSession.llmConnection) {
        managed.llmConnection = storedSession.llmConnection
      }
      if (storedSession.connectionLocked) {
        managed.connectionLocked = storedSession.connectionLocked
      }
      // Sync transferred session summary state from disk
      managed.transferredSessionSummary = storedSession.transferredSessionSummary
      managed.transferredSessionSummaryApplied = storedSession.transferredSessionSummaryApplied
      sessionLog.debug(`Lazy-loaded ${managed.messages.length} messages for session ${managed.id}`)

      const recoveredQueuedCount = this.recoverInterruptedQueuedMessages(managed)
      managed.messagesLoaded = true
      this.finishPendingLoadPersist(managed, recoveredQueuedCount > 0)
      return
    }
    managed.messagesLoaded = true
    this.pendingReadPersist.delete(managed.id)
    this.pendingPersistAfterLoad.delete(managed.id)
  }

  private isSessionViewedInAnyWorkspace(sessionId: string): boolean {
    for (const viewedId of this.activeViewingSession.values()) {
      if (viewedId === sessionId) return true
    }
    return false
  }

  private isSessionMessagePinned(managed: ManagedSession): boolean {
    if (managed.isProcessing) return true
    if (managed.messageQueue.length > 0) return true
    if (managed.agent) return true
    if (managed.spawnHandoffWait) return true
    if (managed.pendingAuthRequest) return true
    if (this.messageLoadingPromises.has(managed.id)) return true
    const goalStatus = managed.goalState?.status
    if (goalStatus === 'running' || goalStatus === 'improving' || goalStatus === 'auditing') return true
    if (this.isSessionViewedInAnyWorkspace(managed.id)) return true
    return false
  }

  private canReleaseSessionMessages(managed: ManagedSession): boolean {
    if (!managed.messagesLoaded) return false
    if (managed.messages.length === 0) return false
    return !this.isSessionMessagePinned(managed)
  }

  /**
   * Drop in-memory transcripts after an idle runtime is gone.
   * Do not flush JSONL here — a forced rewrite on session switch starved
   * `file:read` for in-chat datatable / markdown-preview blocks.
   * Skip sessions that still have a pending persist; they will be released
   * on a later idle dispose once the queue is quiet.
   */
  private releaseInactiveSessionMessages(): Promise<void> {
    const next = this.inactiveMessageRelease.then(
      () => this.releaseInactiveSessionMessagesOnce(),
      () => this.releaseInactiveSessionMessagesOnce(),
    )
    this.inactiveMessageRelease = next.then(() => undefined, (error) => {
      sessionLog.warn(
        `Failed to release inactive session messages: ${error instanceof Error ? error.message : error}`,
      )
    })
    return next
  }

  private releaseInactiveSessionMessagesOnce(): void {
    for (const managed of this.sessions.values()) {
      if (!this.canReleaseSessionMessages(managed)) continue
      if (sessionPersistenceQueue.hasPending(managed.id)) continue
      const released = managed.messages.length
      managed.messagesLoaded = false
      managed.messages = []
      sessionLog.debug(`Released ${released} in-memory message(s) for idle session ${managed.id}`)
    }
  }

  /**
   * Get the filesystem path to a session's folder
   */
  getSessionPath(sessionId: string): string | null {
    const managed = this.sessions.get(sessionId)
    if (!managed) return null
    return getSessionStoragePath(managed.workspace.rootPath, sessionId)
  }

  async createSession(workspaceId: string, options?: import('@craft-agent/shared/protocol').CreateSessionOptions): Promise<Session> {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) {
      throw new Error(`Workspace ${workspaceId} not found`)
    }

    // Get new session defaults from workspace config (with global fallback)
    // Options.permissionMode overrides the workspace default (used by EditPopover for auto-execute)
    const workspaceRootPath = workspace.rootPath
    const wsConfig = loadWorkspaceConfig(workspaceRootPath)
    const globalDefaults = loadConfigDefaults()

    // Read permission mode from workspace config, fallback to global defaults
    const defaultPermissionMode = options?.permissionMode
      ?? wsConfig?.defaults?.permissionMode
      ?? globalDefaults.workspaceDefaults.permissionMode

    const userDefaultWorkingDir = wsConfig?.defaults?.workingDirectory || undefined
    // Resolve thinking level with caller-first precedence, matching permissionMode above:
    //   caller override → workspace default → global default.
    // normalizeThinkingLevel() tolerates undefined/unknown inputs.
    const defaultThinkingLevel =
      normalizeThinkingLevel(options?.thinkingLevel)
      ?? normalizeThinkingLevel(wsConfig?.defaults?.thinkingLevel)
      ?? getDefaultThinkingLevel()
    // Get default model from workspace config (used when no session-specific model is set)
    const defaultModel = wsConfig?.defaults?.model
    // Get default enabled sources from workspace config.
    const defaultEnabledSourceSlugs = options?.enabledSourceSlugs ?? wsConfig?.defaults?.enabledSourceSlugs

    // Resolve model tier hints ('fast' / 'default') to actual model IDs.
    // EditPopover uses tier hints instead of hardcoded Anthropic model names
    // so the right model is selected regardless of the active LLM provider.
    let resolvedModelOption = options?.model || defaultModel
    if (resolvedModelOption === 'fast' || resolvedModelOption === 'default') {
      const tierConnection = resolveSessionConnection(
        options?.llmConnection,
        wsConfig?.defaults?.defaultLlmConnection,
      )
      if (tierConnection) {
        resolvedModelOption = resolvedModelOption === 'fast'
          ? (getMiniModel(tierConnection) ?? tierConnection.defaultModel ?? defaultModel)
          : (tierConnection.defaultModel ?? defaultModel)
      } else {
        resolvedModelOption = defaultModel
      }
    }

    // Resolve backend target early for branching policy checks.
    const targetBackendContext = resolveBackendContext({
      sessionConnectionSlug: options?.llmConnection,
      workspaceDefaultConnectionSlug: wsConfig?.defaults?.defaultLlmConnection,
      managedModel: resolvedModelOption,
    })
    const targetProviderType = targetBackendContext.connection?.providerType
      ?? (targetBackendContext.provider === 'pi' ? 'pi' : 'anthropic')
    const targetPiAuthProvider = targetBackendContext.connection?.piAuthProvider

    // Resolve working directory from options:
    // - 'user_default' or undefined: Use workspace's configured default
    // - 'none': No working directory (empty string means session folder only)
    // - Absolute path: Use as-is
    let resolvedWorkingDir: string | undefined
    if (options?.workingDirectory === 'none') {
      resolvedWorkingDir = undefined  // No working directory
    } else if (options?.workingDirectory === 'user_default' || options?.workingDirectory === undefined) {
      resolvedWorkingDir = userDefaultWorkingDir
    } else {
      resolvedWorkingDir = options.workingDirectory
    }
    // Validate branch request up-front so branch metadata is only set for valid branches.
    // This prevents creating sessions that claim to be branched but don't have copied history.
    let validatedBranch: {
      sourceSessionId: string
      sourceMessageId: string
      sourceSession: StoredSession
      branchIdx: number
      branchContextStrategy: 'sdk-fork' | 'seeded-fresh-session'
      branchFromSdkSessionId?: string
      branchFromSessionPath?: string
      branchFromSdkCwd?: string
      branchFromSdkTurnId?: string
      sourceProvider?: 'anthropic' | 'pi'
    } | undefined

    if (options?.branchFromSessionId || options?.branchFromMessageId) {
      if (!options.branchFromSessionId || !options.branchFromMessageId) {
        sessionLog.warn('Branch validation failed: missing branchFromSessionId or branchFromMessageId', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
          branchFromMessageId: options.branchFromMessageId,
        })
        throw new Error('Invalid branch request: both branchFromSessionId and branchFromMessageId are required')
      }

      const sourceManaged = this.sessions.get(options.branchFromSessionId)
      if (sourceManaged) {
        if (sourceManaged.workspace.rootPath !== workspaceRootPath) {
          sessionLog.warn('Branch validation failed: source session belongs to different workspace', {
            workspaceId,
            targetWorkspaceRootPath: workspaceRootPath,
            sourceWorkspaceRootPath: sourceManaged.workspace.rootPath,
            branchFromSessionId: options.branchFromSessionId,
          })
          throw new Error('Invalid branch request: source session belongs to a different workspace')
        }

        // Flush source session to disk to ensure latest message list is available for branch copy.
        this.persistSession(sourceManaged)
        await sessionPersistenceQueue.flush(sourceManaged.id)
      }

      const sourceSession = loadStoredSession(workspaceRootPath, options.branchFromSessionId)
      if (!sourceSession) {
        sessionLog.warn('Branch validation failed: source session not found on disk', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
        })
        throw new Error(`Invalid branch request: source session ${options.branchFromSessionId} not found`)
      }

      const sourceBackendContext = resolveBackendContext({
        sessionConnectionSlug: sourceManaged?.llmConnection || sourceSession.llmConnection,
        workspaceDefaultConnectionSlug: wsConfig?.defaults?.defaultLlmConnection,
        managedModel: sourceManaged?.model || sourceSession.model,
      })
      const sourceProviderType = sourceBackendContext.connection?.providerType
        ?? (sourceBackendContext.provider === 'pi' ? 'pi' : 'anthropic')
      const sourcePiAuthProvider = sourceBackendContext.connection?.piAuthProvider

      const providerMismatch = sourceBackendContext.provider !== targetBackendContext.provider
      const providerTypeMismatch = sourceProviderType !== targetProviderType
      const piAuthProviderMismatch =
        sourceBackendContext.provider === 'pi' && sourcePiAuthProvider !== targetPiAuthProvider

      if (providerMismatch || providerTypeMismatch || piAuthProviderMismatch) {
        sessionLog.warn('Branch validation failed: source and target providers are incompatible', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
          sourceProvider: sourceBackendContext.provider,
          sourceProviderType,
          sourcePiAuthProvider,
          targetProvider: targetBackendContext.provider,
          targetProviderType,
          targetPiAuthProvider,
        })
        throw new Error('Branching is only supported within the same provider/backend. Switch this panel connection and try again.')
      }

      const branchIdx = sourceSession.messages.findIndex(m => m.id === options.branchFromMessageId)
      if (branchIdx === -1) {
        sessionLog.warn('Branch validation failed: message not found in source session', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
          branchFromMessageId: options.branchFromMessageId,
        })
        throw new Error(`Invalid branch request: message ${options.branchFromMessageId} not found in source session`)
      }

      // New branches always use strict provider-level SDK fork semantics.
      // Seeded mode remains only for legacy sessions created before strict fork was enforced.
      const branchContextStrategy: 'sdk-fork' | 'seeded-fresh-session' = 'sdk-fork'

      const branchFromSdkSessionId = branchContextStrategy === 'sdk-fork'
        ? (sourceManaged?.sdkSessionId || sourceSession.sdkSessionId)
        : undefined
      const branchFromSessionPath = branchContextStrategy === 'sdk-fork'
        ? getSessionStoragePath(workspaceRootPath, options.branchFromSessionId)
        : undefined
      // Capture parent's sdkCwd so the child SDK subprocess can find the parent's
      // session file (stored under ~/.claude/projects/{cwd-hash}/).
      const branchFromSdkCwd = branchContextStrategy === 'sdk-fork'
        ? (sourceManaged?.sdkCwd || sourceSession.sdkCwd)
        : undefined

      // Provider-native branch anchor at branch point.
      // - Claude: assistant message UUID (resumeSessionAt), but only when anchor lineage
      //   matches the parent SDK session being resumed.
      // - Pi: session entry ID loaded from sidecar (pi-turn-anchors.json)
      const branchMessage = sourceSession.messages[branchIdx]
      let branchFromSdkTurnId: string | undefined
      if (branchContextStrategy === 'sdk-fork') {
        if (sourceBackendContext.provider === 'pi') {
          if (branchFromSessionPath) {
            branchFromSdkTurnId = await getPiTurnAnchor(branchFromSessionPath, options.branchFromMessageId)
            if (!branchFromSdkTurnId) {
              sessionLog.warn('Pi branch anchor missing: falling back to full-history fork for this branch', {
                workspaceId,
                branchFromSessionId: options.branchFromSessionId,
                branchFromMessageId: options.branchFromMessageId,
              })
            }
          }
        } else if (sourceBackendContext.provider === 'anthropic') {
          if (branchFromSessionPath && branchFromSdkSessionId) {
            const anchor = await getClaudeTurnAnchor(branchFromSessionPath, options.branchFromMessageId)
            if (!anchor) {
              sessionLog.warn('Claude branch anchor missing: falling back to full-history fork for this branch', {
                workspaceId,
                branchFromSessionId: options.branchFromSessionId,
                branchFromMessageId: options.branchFromMessageId,
              })
            } else if (!anchor.sdkMessageUuid || !isClaudeMessageUuid(anchor.sdkMessageUuid)) {
              sessionLog.warn('Claude branch anchor malformed: falling back to full-history fork for this branch', {
                workspaceId,
                branchFromSessionId: options.branchFromSessionId,
                branchFromMessageId: options.branchFromMessageId,
                anchorSdkSessionId: anchor.sdkSessionId,
              })
            } else if (anchor.sdkSessionId !== branchFromSdkSessionId) {
              sessionLog.warn('Claude branch anchor lineage mismatch: falling back to full-history fork for this branch', {
                workspaceId,
                branchFromSessionId: options.branchFromSessionId,
                branchFromMessageId: options.branchFromMessageId,
                anchorSdkSessionId: anchor.sdkSessionId,
                parentSdkSessionId: branchFromSdkSessionId,
              })
            } else {
              branchFromSdkTurnId = anchor.sdkMessageUuid
            }
          }
        } else {
          branchFromSdkTurnId = branchMessage?.turnId
        }
      }

      if (branchContextStrategy === 'sdk-fork' && !branchFromSdkSessionId) {
        sessionLog.warn('Branch validation failed: sdk-fork requires parent SDK session ID', {
          workspaceId,
          branchFromSessionId: options.branchFromSessionId,
          sourceProvider: sourceBackendContext.provider,
          targetProvider: targetBackendContext.provider,
        })
        throw new Error('Cannot create branch yet: parent session SDK context is not initialized. Send one message in the parent session and try again.')
      }

      validatedBranch = {
        sourceSessionId: options.branchFromSessionId,
        sourceMessageId: options.branchFromMessageId,
        sourceSession,
        branchIdx,
        branchContextStrategy,
        branchFromSdkSessionId,
        branchFromSessionPath,
        branchFromSdkCwd,
        branchFromSdkTurnId,
        sourceProvider: sourceBackendContext.provider,
      }

      sessionLog.info('Branch validation succeeded', {
        workspaceId,
        branchFromSessionId: validatedBranch.sourceSessionId,
        branchFromMessageId: validatedBranch.sourceMessageId,
        branchContextStrategy: validatedBranch.branchContextStrategy,
        branchFromSdkSessionId: !!validatedBranch.branchFromSdkSessionId,
        copiedMessageCount: validatedBranch.branchIdx + 1,
      })
    }

    const parentSessionId = validatedBranch?.sourceSessionId ?? options?.parentSessionId
    const parentSessionKind = validatedBranch ? 'branch' : options?.parentSessionKind

    // Use storage layer to create and persist the session
    const storedSession = await createStoredSession(workspaceRootPath, {
      name: options?.name,
      permissionMode: defaultPermissionMode,
      workingDirectory: resolvedWorkingDir,
      hidden: options?.hidden,
      sessionStatus: options?.sessionStatus,
      labels: options?.labels,
      isFlagged: options?.isFlagged,
      goalState: options?.goalState,
      parentSessionId,
      parentSessionKind,
      businessContext: options?.businessContext,
    })
    await this.ensureProjectMemoryForWorkingDirectory(resolvedWorkingDir, {
      sessionId: storedSession.id,
      businessContext: options?.businessContext,
    })

    // Branch: copy messages from source session up to and including the branch point
    if (validatedBranch) {
      const branchedStored = loadStoredSession(workspaceRootPath, storedSession.id)
      if (!branchedStored) {
        throw new Error(`Failed to load newly created session ${storedSession.id} for branch copy`)
      }

      const sourceMessages = validatedBranch.sourceSession.messages.slice(0, validatedBranch.branchIdx + 1)

      // Re-map embedded paths: source messages were loaded with expandSessionPath(sourceDir),
      // so they contain absolute paths to the *source* session directory. When saved to the
      // branch session, makeSessionPathPortable uses the *branch* dir — which won't match.
      // Fix: replace source dir paths with branch dir paths so tokenization works on save.
      const sourceDir = normalizePath(getSessionStoragePath(workspaceRootPath, validatedBranch.sourceSessionId))
      const branchDir = normalizePath(getSessionStoragePath(workspaceRootPath, storedSession.id))
      if (sourceDir !== branchDir) {
        branchedStored.messages = sourceMessages.map(m => {
          const json = JSON.stringify(m)
          if (!json.includes(sourceDir)) return m
          return JSON.parse(json.replaceAll(sourceDir, branchDir)) as StoredMessage
        })
      } else {
        branchedStored.messages = sourceMessages
      }

      branchedStored.branchFromMessageId = validatedBranch.sourceMessageId
      if (validatedBranch.branchContextStrategy === 'sdk-fork') {
        branchedStored.branchFromSdkSessionId = validatedBranch.branchFromSdkSessionId
        branchedStored.branchFromSessionPath = validatedBranch.branchFromSessionPath
        branchedStored.branchFromSdkCwd = validatedBranch.branchFromSdkCwd
        branchedStored.branchFromSdkTurnId = validatedBranch.branchFromSdkTurnId
      } else {
        delete branchedStored.branchFromSdkSessionId
        delete branchedStored.branchFromSessionPath
        delete branchedStored.branchFromSdkCwd
        delete branchedStored.branchFromSdkTurnId
      }
      await saveStoredSession(branchedStored)

      // Propagate the Pi turn-anchor sidecar into the branch so a downstream
      // branch can still resolve anchors for messages copied here from the
      // source. Without this step, branch-of-branch silently falls back to
      // full-history fork — see craft-agents-oss#782.
      if (
        validatedBranch.branchContextStrategy === 'sdk-fork' &&
        validatedBranch.sourceProvider === 'pi'
      ) {
        try {
          await copyPiTurnAnchorsForBranch(
            sourceDir,
            branchDir,
            branchedStored.messages.map((m) => m.id),
          )
        } catch (err) {
          sessionLog.warn('Failed to copy Pi turn-anchors sidecar to branch', {
            err,
            sourceSessionId: validatedBranch.sourceSessionId,
            branchSessionId: storedSession.id,
          })
        }
      }
    }

    // Resolve connection/provider/auth/model using the provider-agnostic backend resolver.
    // Reuse precomputed target context so branch validation and session construction share the same target identity.
    const resolvedContext = targetBackendContext
    const resolvedModel = resolvedContext.resolvedModel

    // Log mini agent session creation
    if (options?.systemPromptPreset === 'mini' || options?.model) {
      sessionLog.info(`🤖 Creating mini agent session: model=${resolvedModel}, systemPromptPreset=${options?.systemPromptPreset}`)
    }

    const isBranch = !!validatedBranch

    const managed = createManagedSession(storedSession, workspace, {
      permissionMode: defaultPermissionMode,
      workingDirectory: resolvedWorkingDir,
      model: resolvedModel,
      llmConnection: options?.llmConnection,
      thinkingLevel: defaultThinkingLevel,
      systemPromptPreset: options?.systemPromptPreset,
      enabledSourceSlugs: defaultEnabledSourceSlugs,
      goalState: options?.goalState,
      parentSessionId,
      parentSessionKind,
      businessContext: options?.businessContext,
      branchFromMessageId: validatedBranch?.sourceMessageId,
      branchContextStrategy: validatedBranch?.branchContextStrategy,
      branchFromSdkSessionId: validatedBranch?.branchFromSdkSessionId,
      branchFromSessionPath: validatedBranch?.branchFromSessionPath,
      branchFromSdkCwd: validatedBranch?.branchFromSdkCwd,
      branchFromSdkTurnId: validatedBranch?.branchFromSdkTurnId,
      branchSeedApplied: validatedBranch ? validatedBranch.branchContextStrategy === 'sdk-fork' : undefined,
      messagesLoaded: !isBranch,  // Branched sessions: lazy-load messages from JSONL
    })

    // Eagerly load messages for branched sessions so the renderer gets the full
    // conversation immediately (needed for scroll-to-bottom on panel open)
    if (isBranch) {
      await this.ensureMessagesLoaded(managed)

      const requiresBranchPreflight = managed.branchContextStrategy === 'sdk-fork'
      if (requiresBranchPreflight) {
        // Enforce branch correctness at creation time.
        // A branch is only valid if backend context can be established now,
        // not deferred to the first user message.
        try {
          await this.getOrCreateAgent(managed)
          await managed.agent!.ensureBranchReady()
        } catch (error) {
          sessionLog.warn('Branch creation failed during backend preflight handshake', {
            workspaceId,
            sessionId: storedSession.id,
            branchFromSessionId: validatedBranch?.sourceSessionId,
            branchFromMessageId: validatedBranch?.sourceMessageId,
            branchContextStrategy: managed.branchContextStrategy,
            error: error instanceof Error ? error.message : String(error),
          })

          await rollbackFailedBranchCreation({
            managed,
            workspaceRootPath,
            sessionId: storedSession.id,
            deleteFromRuntimeSessions: (id) => {
              const m = this.sessions.get(id)
              if (m?.autoRetryTimer) {
                clearTimeout(m.autoRetryTimer)
                m.autoRetryTimer = undefined
              }
              if (m) m.autoRetryPending = undefined
              this.sessions.delete(id)
            },
            deleteStoredSession,
          })

          throw new Error(
            `Could not create branch: ${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
    }

    // Initialize mode-manager state immediately to avoid UI/enforcement races
    // before the agent instance is lazily created.
    setPermissionMode(storedSession.id, managed.permissionMode ?? 'ask', { changedBy: 'restore' })
    if (managed.previousPermissionMode) {
      hydratePreviousPermissionMode(storedSession.id, managed.previousPermissionMode)
    }

    this.sessions.set(storedSession.id, managed)

    // Initialize session metadata in AutomationSystem for diffing
    const automationSystem = this.automationSystems.get(workspaceRootPath)
    if (automationSystem) {
      automationSystem.setInitialSessionMetadata(storedSession.id, {
        permissionMode: storedSession.permissionMode,
        labels: storedSession.labels,
        isFlagged: storedSession.isFlagged,
        sessionStatus: storedSession.sessionStatus,
        sessionName: managed.name,
      })
    }

    return managedToSession(managed, isBranch ? { messages: managed.messages } : undefined)
  }

  async spawnSession(parentSessionId: string, request: SpawnSessionRequest): Promise<SpawnSessionResult> {
    const parent = this.sessions.get(parentSessionId)
    if (!parent) throw new Error(`Parent session ${parentSessionId} does not exist.`)
    const agent = await this.getOrCreateAgent(parent)
    if (!agent.onSpawnSession) throw new Error(`Parent session ${parentSessionId} cannot spawn child sessions.`)
    return agent.onSpawnSession(request)
  }

  private async disposeManagedAgentRuntime(managed: ManagedSession, reason: string): Promise<void> {
    const sessionId = managed.id
    this.clearIdleRuntimeDisposeTimer(managed)

    if (managed.agent) {
      try {
        if (managed.agent.disposeForRestart) {
          await managed.agent.disposeForRestart()
        } else {
          await managed.agent.dispose()
        }
      } catch (error) {
        sessionLog.warn(`Failed to dispose agent for ${sessionId} during ${reason}: ${error instanceof Error ? error.message : error}`)
      }
    }

    if (managed.poolServer) {
      try {
        await managed.poolServer.stop()
      } catch (error) {
        sessionLog.warn(`Failed to stop pool server for ${sessionId} during ${reason}: ${error instanceof Error ? error.message : error}`)
      }
    }

    if (managed.mcpPool) {
      try {
        await managed.mcpPool.disconnectAll()
      } catch (error) {
        sessionLog.warn(`Failed to disconnect MCP pool for ${sessionId} during ${reason}: ${error instanceof Error ? error.message : error}`)
      }
    }

    managed.agent = null
    managed.poolServer = undefined
    managed.mcpPool = undefined
    managed.envOverrides = undefined
    managed.agentReady = undefined
    managed.agentReadyResolve = undefined
    managed.backendRuntimeSignature = undefined
    managed.backendRestartSignature = undefined
    unregisterSessionScopedToolCallbacks(sessionId)
    void this.releaseInactiveSessionMessages().catch((error) => {
      sessionLog.warn(
        `Failed to release messages after disposing ${sessionId}: ${error instanceof Error ? error.message : error}`,
      )
    })
  }

  /**
   * Refresh an existing agent's runtime config in place when the session's
   * resolved connection signature has drifted from what the agent was created
   * with. No-ops when the agent doesn't exist, when the signature still
   * matches, or when the agent is mid-stream (the gate is `agent.isProcessing()`
   * — `managed.isProcessing` is not used because `sendMessage` flips it before
   * calling `getOrCreateAgent`, which would make every send-path refresh dead
   * code).
   *
   * Concurrency: per-session serialization via `agentRefreshLocks`. A second
   * caller (e.g. `sendMessage` arriving mid-`SAVE`-refresh) awaits the
   * in-flight refresh, then re-evaluates from the post-refresh state — so the
   * subsequent `agent.chat()` is sent only after the subprocess has applied
   * the runtime update (or the agent has been disposed for recreation).
   *
   * The helper distinguishes two kinds of drift:
   *   - Restart-required (provider/auth/slug/piAuthProvider): goes straight
   *     to dispose + recreate because `update_runtime_config` cannot fully
   *     re-route credential/provider state in a live subprocess.
   *   - In-place safe (model/baseUrl/customEndpoint/customModels): attempts
   *     `agent.updateRuntimeConfig` and falls back to dispose if the backend
   *     can't apply the update.
   */
  private async tryRefreshAgentRuntime(managed: ManagedSession, reason: string): Promise<void> {
    // Serialize against any in-flight refresh on this session. The waiter
    // doesn't propagate the prior call's errors — those are logged at the
    // origin call site.
    const inflight = this.agentRefreshLocks.get(managed.id)
    if (inflight) {
      await inflight.catch(() => undefined)
    }

    if (!managed.agent) return

    const workspaceConfig = loadWorkspaceConfig(managed.workspace.rootPath)
    const backendContext = resolveBackendContext({
      sessionConnectionSlug: managed.llmConnection,
      workspaceDefaultConnectionSlug: workspaceConfig?.defaults?.defaultLlmConnection,
      managedModel: managed.model,
    })
    const connection = backendContext.connection
    const sigInput = {
      connection,
      provider: backendContext.provider,
      authType: backendContext.authType,
      resolvedModel: backendContext.resolvedModel,
    }
    const runtimeSignature = buildBackendRuntimeSignature(sigInput)
    const restartSignature = buildRestartRequiredSignature(sigInput)

    if (!managed.backendRuntimeSignature || !managed.backendRestartSignature) {
      managed.backendRuntimeSignature = runtimeSignature
      managed.backendRestartSignature = restartSignature
      return
    }

    const restartRequired = managed.backendRestartSignature !== restartSignature
    const runtimeChanged = managed.backendRuntimeSignature !== runtimeSignature

    if (!restartRequired && !runtimeChanged) return

    if (managed.agent.isProcessing()) {
      sessionLog.info(`Runtime config changed for ${managed.id}; deferring refresh until session is idle (${reason})`)
      return
    }

    const work = this.runAgentRuntimeRefresh(
      managed,
      backendContext,
      runtimeSignature,
      restartSignature,
      restartRequired,
      reason,
    )
    // Track the work so concurrent callers serialize. Swallow errors on the
    // tracked promise — the awaiter shouldn't get someone else's exception;
    // errors are logged inside `runAgentRuntimeRefresh`.
    const tracked = work.then(() => undefined, () => undefined)
    this.agentRefreshLocks.set(managed.id, tracked)
    try {
      await work
    } finally {
      // Concurrent callers awaited `tracked` before reaching this point and
      // each registered their own work serially, so the slot is always ours
      // to clear when our own work resolves.
      if (this.agentRefreshLocks.get(managed.id) === tracked) {
        this.agentRefreshLocks.delete(managed.id)
      }
    }
  }

  private async runAgentRuntimeRefresh(
    managed: ManagedSession,
    backendContext: ReturnType<typeof resolveBackendContext>,
    runtimeSignature: string,
    restartSignature: string,
    restartRequired: boolean,
    reason: string,
  ): Promise<void> {
    if (restartRequired) {
      sessionLog.info(`Restart-required field changed for session ${managed.id}; recreating backend runtime (${reason})`)
      await this.disposeManagedAgentRuntime(managed, 'restart-required runtime change')
      return
    }

    const connection = backendContext.connection
    let refreshed = false
    if (managed.agent?.updateRuntimeConfig) {
      try {
        refreshed = await managed.agent.updateRuntimeConfig({
          model: backendContext.resolvedModel,
          providerType: connection?.providerType,
          authType: backendContext.authType,
          runtime: connection ? {
            baseUrl: connection.baseUrl,
            piAuthProvider: connection.piAuthProvider,
            customEndpoint: connection.customEndpoint,
            customModels: connection.models?.map(model => {
              if (typeof model === 'string') return model
              const supportsImages = typeof model.supportsImages === 'boolean' ? model.supportsImages : undefined
              const maxTokens = typeof model.maxTokens === 'number' ? model.maxTokens : undefined
              if (model.contextWindow || maxTokens || supportsImages !== undefined) {
                return {
                  id: model.id,
                  ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
                  ...(maxTokens ? { maxTokens } : {}),
                  ...(supportsImages !== undefined ? { supportsImages } : {}),
                }
              }
              return model.id
            }),
          } : undefined,
        })
      } catch (error) {
        sessionLog.warn(`Runtime config in-place refresh failed for ${managed.id}: ${error instanceof Error ? error.message : error}`)
      }
    }

    if (refreshed) {
      managed.backendRuntimeSignature = runtimeSignature
      managed.backendRestartSignature = restartSignature
      sessionLog.info(`Refreshed runtime config for session ${managed.id} (${reason})`)
      this.syncLiveSourceBoundary(managed)
    } else {
      sessionLog.info(`Recreating backend runtime for session ${managed.id} after config change (${reason})`)
      await this.disposeManagedAgentRuntime(managed, 'runtime config refresh')
    }
  }

  /**
   * Push a connection's runtime updates (e.g. `supportsImages` toggle) to every
   * active session that uses it. Called from the `llmConnections.SAVE` handler
   * so capability changes reach live Pi subprocesses immediately instead of
   * waiting for the next send to lazily notice the signature drift.
   */
  async refreshConnectionRuntime(connectionSlug: string): Promise<void> {
    for (const managed of this.sessions.values()) {
      if (managed.llmConnection !== connectionSlug) continue
      try {
        await this.tryRefreshAgentRuntime(managed, 'connection update')
      } catch (error) {
        sessionLog.warn(`refreshConnectionRuntime failed for ${managed.id}: ${error instanceof Error ? error.message : error}`)
      }
    }
  }

  /**
   * Get or create agent for a session (lazy loading)
   * Creates the appropriate backend agent based on LLM connection.
   *
   * Provider resolution order:
   * 1. session.llmConnection (session-level connection)
   * 2. workspace.defaults.defaultLlmConnection
   * 3. global defaultLlmConnection
   * 4. fallback: no connection configured
   */
  private async getOrCreateAgent(managed: ManagedSession): Promise<AgentInstance> {
    // Refresh runtime config in-place when the connection has drifted since
    // the agent was created. May null out `managed.agent` if the in-place
    // refresh fails, in which case the create branch below rebuilds it.
    await this.tryRefreshAgentRuntime(managed, 'send-path refresh')

    const workspaceConfig = loadWorkspaceConfig(managed.workspace.rootPath)
    const backendContext = resolveBackendContext({
      sessionConnectionSlug: managed.llmConnection,
      workspaceDefaultConnectionSlug: workspaceConfig?.defaults?.defaultLlmConnection,
      managedModel: managed.model,
    })
    const connection = backendContext.connection
    const sigInput = {
      connection,
      provider: backendContext.provider,
      authType: backendContext.authType,
      resolvedModel: backendContext.resolvedModel,
    }
    const runtimeSignature = buildBackendRuntimeSignature(sigInput)
    const restartSignature = buildRestartRequiredSignature(sigInput)

    if (!managed.agent) {
      // Creating a Pi/Claude backend is RSS-heavy. The spawn_session gate already
      // uses this cap; continuing or resuming extra children used to bypass it and
      // freeze the main process (sendMessage / file-tree RPCs time out, then OOM).
      this.assertSpawnMemoryAvailable()
      const end = perf.start('agent.create', { sessionId: managed.id })

      // Lock the connection after first resolution
      // This ensures the session always uses the same provider
      if (connection && !managed.connectionLocked) {
        managed.llmConnection = connection.slug
        managed.connectionLocked = true
        sessionLog.info(`Locked session ${managed.id} to connection "${connection.slug}"`)
        this.persistSession(managed)

        // Keep renderer session capabilities in sync when auto-locking the connection.
        this.sendEvent({
          type: 'connection_changed',
          sessionId: managed.id,
          connectionSlug: connection.slug,
          supportsBranching: resolveSupportsBranching(managed),
        }, managed.workspace.id)
      }

      const provider = backendContext.provider
      if (connection) {
        sessionLog.info(`Using LLM connection "${connection.slug}" (${connection.providerType}) for session ${managed.id}`)
      } else {
        sessionLog.warn(`No LLM connection found for session ${managed.id}, using default anthropic provider`)
      }

      // Set session directory for tool metadata cross-process sharing.
      // The SDK subprocess reads CRAFT_SESSION_DIR to write tool-metadata.json;
      // the main process reads it via toolMetadataStore.setSessionDir().
      const sessionDirForMetadata = getSessionStoragePath(managed.workspace.rootPath, managed.id)
      process.env.CRAFT_SESSION_DIR = sessionDirForMetadata
      toolMetadataStore.setSessionDir(sessionDirForMetadata)

      // Set up agentReady promise so title generation can await agent creation
      managed.agentReady = new Promise<void>(r => { managed.agentReadyResolve = r })

      // ============================================================
      // Common setup: sources, MCP pool, session config
      // ============================================================

      const sessionPath = getSessionStoragePath(managed.workspace.rootPath, managed.id)
      const enabledSlugs = managed.enabledSourceSlugs || []
      const allSources = this.loadAllSourcesForSession(managed)
      const enabledSources = allSources.filter(s =>
        enabledSlugs.includes(s.config.slug) && isSourceUsable(s)
      )

      // Build server configs for enabled sources
      const { mcpServers, apiServers } = await buildServersFromSources(enabledSources, sessionPath, managed.tokenRefreshManager)

      // Create centralized MCP client pool (all backends use it)
      managed.mcpPool = new McpClientPool({ debug: (msg) => sessionLog.debug(msg), workspaceRootPath: managed.workspace.rootPath, sessionPath })

      // Backends that run as external subprocesses need an HTTP pool server
      let poolServerUrl: string | undefined
      if (backendContext.capabilities.needsHttpPoolServer) {
        managed.poolServer = new McpPoolServer(managed.mcpPool, { debug: (msg) => sessionLog.debug(msg) })
        managed.mcpPool.onToolsChanged = () => managed.poolServer?.notifyToolsChanged()
        poolServerUrl = await managed.poolServer.start()
        await managed.mcpPool.sync(mcpServers) // Ensure pool has tools before SDK connects
      }

      // Per-session env overrides
      const miniModel = connection ? (getMiniModel(connection) ?? connection.defaultModel) : undefined
      const envOverrides: Record<string, string> = {
        CRAFT_WORKSPACE_PATH: managed.workspace.rootPath,
        ...(managed.workingDirectory ? { CRAFT_WORKING_DIRECTORY: managed.workingDirectory } : {}),
        // Pass mini model to SDK subprocess so built-in tools like WebFetch
        // use the correct model for summarization (instead of hardcoded Haiku)
        ...(miniModel ? { ANTHROPIC_DEFAULT_HAIKU_MODEL: miniModel } : {}),
      }
      managed.envOverrides = envOverrides

      // ============================================================
      // Common session + callback config (identical for all backends)
      // ============================================================

      const sessionConfig = {
        id: managed.id,
        workspaceRootPath: managed.workspace.rootPath,
        sdkSessionId: managed.sdkSessionId,
        branchFromSdkSessionId: managed.branchContextStrategy === 'sdk-fork' ? managed.branchFromSdkSessionId : undefined,
        branchFromSessionPath: managed.branchContextStrategy === 'sdk-fork' ? managed.branchFromSessionPath : undefined,
        branchFromSdkCwd: managed.branchContextStrategy === 'sdk-fork' ? managed.branchFromSdkCwd : undefined,
        branchFromSdkTurnId: managed.branchContextStrategy === 'sdk-fork' ? managed.branchFromSdkTurnId : undefined,
        branchFromMessageId: managed.branchFromMessageId,
        createdAt: managed.lastMessageAt,
        lastUsedAt: managed.lastMessageAt,
        workingDirectory: managed.workingDirectory,
        sdkCwd: managed.sdkCwd,
        model: managed.model,
        llmConnection: managed.llmConnection,
        permissionMode: managed.permissionMode,
        previousPermissionMode: managed.previousPermissionMode,
        goalState: managed.goalState,
      }

      const onSdkSessionIdUpdate = (sdkSessionId: string) => {
        managed.sdkSessionId = sdkSessionId
        // Retire branch-only fork metadata now that child session is established
        if (managed.branchFromSdkSessionId) {
          sessionLog.info(`Branch fork established for ${managed.id}: child=${sdkSessionId}, retiring parent fork metadata (parent=${managed.branchFromSdkSessionId})`)
          managed.branchFromSdkSessionId = undefined
          managed.branchFromSdkCwd = undefined
          managed.branchFromSdkTurnId = undefined
        } else {
          sessionLog.info(`SDK session ID captured for ${managed.id}: ${sdkSessionId}`)
        }
        this.persistSession(managed)
        sessionPersistenceQueue.flush(managed.id)
      }

      const onSdkSessionIdCleared = () => {
        managed.sdkSessionId = undefined
        sessionLog.info(`SDK session ID cleared for ${managed.id} (resume recovery)`)
        this.persistSession(managed)
        sessionPersistenceQueue.flush(managed.id)
      }

      const onBranchForkInvalidated = () => {
        managed.sdkSessionId = undefined
        managed.branchFromSdkSessionId = undefined
        managed.branchFromSdkCwd = undefined
        managed.branchFromSdkTurnId = undefined
        sessionLog.info(`Branch fork invalidated for ${managed.id}: cleared all fork metadata`)
        this.persistSession(managed)
        sessionPersistenceQueue.flush(managed.id)
      }

      const getRecoveryMessages = () => {
        const relevantMessages = managed.messages
          .filter(m => m.role === 'user' || m.role === 'assistant')
          .filter(m => !m.isIntermediate)
          .slice(-6)
        return relevantMessages.map(m => ({
          type: m.role as 'user' | 'assistant',
          content: m.content,
        }))
      }

      const getBranchFallbackMessages = () => {
        if (!managed.branchFromMessageId) return []
        return managed.messages
          .filter(m => m.role === 'user' || m.role === 'assistant')
          .filter(m => !m.isIntermediate)
          .map(m => ({
            type: m.role as 'user' | 'assistant',
            content: m.content,
          }))
      }

      const getBranchSeedMessages = () => {
        if (managed.branchContextStrategy !== 'seeded-fresh-session') return []
        if (managed.branchSeedApplied) return []

        const seedMessages = managed.messages
          .filter(m => m.role === 'user' || m.role === 'assistant')
          .filter(m => !m.isIntermediate)

        return seedMessages.map(m => ({
          type: m.role as 'user' | 'assistant',
          content: m.content,
        }))
      }

      const markBranchSeedApplied = () => {
        if (managed.branchContextStrategy !== 'seeded-fresh-session') return
        if (managed.branchSeedApplied) return
        managed.branchSeedApplied = true
        sessionLog.info('Branch seed context applied', {
          sessionId: managed.id,
          strategy: managed.branchContextStrategy,
        })
      }

      const getTransferredSessionSummary = () => {
        const summary = managed.transferredSessionSummaryApplied ? null : (managed.transferredSessionSummary ?? null)
        sessionLog.info(`[transfer-context] getTransferredSessionSummary for ${managed.id}: applied=${managed.transferredSessionSummaryApplied}, has_summary=${!!managed.transferredSessionSummary}, returning=${summary ? `${summary.length} chars` : 'null'}`)
        return summary
      }

      const markTransferredSessionSummaryApplied = () => {
        if (managed.transferredSessionSummaryApplied || !managed.transferredSessionSummary) return
        managed.transferredSessionSummaryApplied = true
        this.persistSession(managed)
        sessionLog.info('Transferred session summary applied', {
          sessionId: managed.id,
        })
      }

      // ============================================================
      // Construct backend via factory
      // ============================================================

      managed.agent = createBackendFromResolvedContext({
        context: backendContext,
        hostRuntime: buildBackendHostRuntimeContext(),
        coreConfig: {
        workspace: managed.workspace,
        miniModel,
        thinkingLevel: managed.thinkingLevel,
        session: sessionConfig,
        onSdkSessionIdUpdate,
        onSdkSessionIdCleared,
        onBranchForkInvalidated,
        getRecoveryMessages,
        getBranchFallbackMessages,
        getBranchSeedMessages,
        markBranchSeedApplied,
        getTransferredSessionSummary,
        markTransferredSessionSummaryApplied,
        mcpPool: managed.mcpPool,
        poolServerUrl,
        envOverrides,
        // Claude-specific
        isHeadless: !AGENT_FLAGS.defaultModesEnabled,
        skipConfigWatcher: true, // Server owns workspace-level ConfigWatcher — don't duplicate in agents
        automationSystem: this.automationSystems.get(managed.workspace.rootPath),
        systemPromptPreset: managed.systemPromptPreset,
        debugMode: _platform?.isDebugMode ? { enabled: true, logFilePath: _platform.getLogFilePath?.() } : undefined,
        enable1MContext: await (async () => { const { getEnable1MContext } = await import('@craft-agent/shared/config/storage'); return getEnable1MContext(); })(),
        // Image resize callback — prevents oversized images from entering conversation history
        onImageResize: async (filePath: string, maxSizeBytes: number): Promise<string | null> => {
          try {
            const buffer = await readFile(filePath)
            const result = await resizeImageForAPI(buffer, { maxSizeBytes })
            if (!result) return null

            // Write to session tmp directory (cleaned up with session)
            const sessionTmpDir = join(sessionPath, 'tmp')
            await mkdir(sessionTmpDir, { recursive: true })
            const ext = result.format === 'jpeg' ? 'jpg' : 'png'
            const outPath = join(sessionTmpDir, `resized-${randomUUID()}.${ext}`)
            await writeFile(outPath, result.buffer)

            sessionLog.info(`Image resized for Read: ${(buffer.length / 1024 / 1024).toFixed(1)}MB → ${(result.buffer.length / 1024 / 1024).toFixed(1)}MB (→ ${result.width}×${result.height})`)
            return outPath
          } catch (err) {
            sessionLog.error('Image resize failed:', err)
            return null
          }
        },
        // Source configs for postInit() — backends set up their own bridge/config
        initialSources: {
          enabledSources,
          mcpServers,
          apiServers,
          enabledSlugs,
        },
        },
      }) as AgentInstance

      sessionLog.info(`Created ${provider} agent for session ${managed.id} (model: ${backendContext.resolvedModel})${managed.sdkSessionId ? ' (resuming)' : ''}`)

      // ============================================================
      // Post-construction: debug callback, auth callback, postInit()
      // ============================================================

      managed.agent.onDebug = (msg: string) => {
        const marker = '__PERMISSION_BLOCK__'
        if (msg.includes(marker)) {
          const idx = msg.indexOf(marker)
          const payloadRaw = msg.slice(idx + marker.length)
          try {
            const payload = JSON.parse(payloadRaw) as {
              sessionId: string
              toolName: string
              effectiveMode: string
              modeVersion: number
              changedBy: string
              changedAt: string
              reason: string
            }
            sessionLog.info('Tool blocked by permission mode', payload)
            return
          } catch {
            // fall through to plain logging when payload parsing fails
          }
        }

        sessionLog.info(msg)
      }

      // Unified auth callback — replaces per-backend onChatGptAuthRequired/onGithubAuthRequired
      managed.agent.onBackendAuthRequired = (reason: string) => {
        sessionLog.warn(`Backend auth required for session ${managed.id}: ${reason}`)
        this.sendEvent({
          type: 'info',
          sessionId: managed.id,
          message: `Authentication required: ${reason}`,
          level: 'error',
        }, managed.workspace.id)
      }

      // Run post-init (auth injection) — each backend handles its own
      const postInitResult = await managed.agent.postInit()
      if (postInitResult.authWarning) {
        sessionLog.warn(`Auth warning for session ${managed.id}: ${postInitResult.authWarning}`)
        this.sendEvent({
          type: 'info',
          sessionId: managed.id,
          message: postInitResult.authWarning,
          level: postInitResult.authWarningLevel || 'error',
        }, managed.workspace.id)
      }

      // Wire up large response handling in the MCP pool (all backends)
      if (managed.mcpPool && managed.agent) {
        managed.mcpPool.setSummarizeCallback(managed.agent.getSummarizeCallback())
      }

      // Wire up browser pane tools — merge BrowserPaneFns into session callbacks
      // so browser_* tools can delegate to BrowserPaneManager.
      //
      // Always register when EITHER a local BPM is set OR an RPC server is
      // available (which lets `getBrowserPaneManagerForSession` lazily build a
      // RemoteBrowserPaneManager). Calls fail per-method with
      // BROWSER_NO_CAPABLE_CLIENT if no desktop client is connected, instead
      // of "tool unavailable".
      sessionLog.info('[browser-pane] BPF gate check', {
        sessionId: managed.id,
        hasLocalBpm: !!this.browserPaneManager,
        hasRpcServer: !!this.rpcServer,
      })
      if (this.browserPaneManager || this.rpcServer) {
        const sid = managed.id
        const bpm = this.getBrowserPaneManagerForSession(sid)
        if (!bpm) {
          throw new Error('Browser pane manager unavailable despite passing the gate — this is a bug.')
        }
        sessionLog.info('[browser-pane] BPF block resolved BPM', {
          sessionId: sid,
          bpmKind: this.browserPaneManager === bpm ? 'local' : 'remote',
        })

        const workspaceId = managed.workspace.id
        const resolveSessionBrowserInstance = async (toolName: string, options?: { show?: boolean }): Promise<string> => {
          const instanceId = await bpm.createForSessionAsync(sid, {
            show: options?.show ?? false,
            workspaceId,
          })
          const info = await bpm.getInstanceAsync(instanceId)
          sessionLog.info(`[browser-pane] tool target resolved: ${toolName} session=${sid} instance=${instanceId} ownerType=${info?.ownerType ?? 'unknown'} ownerSessionId=${info?.ownerSessionId ?? 'none'} visible=${info?.isVisible ?? false}`)
          return instanceId
        }

        const resolveLifecycleWindowTarget = async (command: 'release' | 'close' | 'hide', requestedInstanceId?: string) => {
          const windows = await bpm.listInstancesAsync()

          if (windows.length === 0) {
            return { windows, reason: 'No browser windows are available. Use "open" first.' }
          }

          const validateTarget = (target: (typeof windows)[number] | undefined) => {
            if (!target) {
              return { ok: false as const, reason: `Browser window "${requestedInstanceId}" not found. Use "windows" to list available windows.` }
            }

            if (target.boundSessionId && target.boundSessionId !== sid) {
              return { ok: false as const, reason: `Browser window "${target.id}" is locked to session ${target.boundSessionId}.` }
            }

            if (!target.boundSessionId && target.ownerSessionId && target.ownerSessionId !== sid) {
              return { ok: false as const, reason: `Browser window "${target.id}" is currently owned by session ${target.ownerSessionId}.` }
            }

            return { ok: true as const, target }
          }

          if (requestedInstanceId) {
            const validated = validateTarget(windows.find((w) => w.id === requestedInstanceId))
            if (!validated.ok) {
              return { windows, reason: validated.reason }
            }
            return { windows, target: validated.target }
          }

          const fallbackTarget = windows.find((w) => w.boundSessionId === sid)
            ?? windows.find((w) => w.ownerSessionId === sid)

          if (!fallbackTarget) {
            return { windows, reason: `No ${command} target is currently associated with this session. Use "windows", then "${command} <id>".` }
          }

          const validated = validateTarget(fallbackTarget)
          if (!validated.ok) {
            return { windows, reason: validated.reason }
          }

          return { windows, target: validated.target }
        }

        sessionLog.info('[browser-pane] BPF registering browserPaneFns', { sessionId: sid })
        mergeSessionScopedToolCallbacks(sid, {
          browserPaneFns: {
            openPanel: async (options) => {
              const instanceId = options?.background
                ? await bpm.createForSessionAsync(sid, { show: false, workspaceId })
                : await bpm.focusBoundForSessionAsync(sid, { workspaceId })
              const info = await bpm.getInstanceAsync(instanceId)
              sessionLog.info(`[browser-pane] route decision: browser_open session=${sid} instance=${instanceId} background=${options?.background ?? false} ownerType=${info?.ownerType ?? 'unknown'} ownerSessionId=${info?.ownerSessionId ?? 'none'} visible=${info?.isVisible ?? false}`)
              return { instanceId }
            },
            navigate: async (url) => {
              const instanceId = await resolveSessionBrowserInstance('browser_navigate')
              return bpm.navigate(instanceId, url)
            },
            snapshot: async () => {
              const instanceId = await resolveSessionBrowserInstance('browser_snapshot')
              return bpm.getAccessibilitySnapshot(instanceId)
            },
            click: async (ref, options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_click')
              return bpm.clickElement(instanceId, ref, options)
            },
            clickAt: async (x, y) => {
              const instanceId = await resolveSessionBrowserInstance('browser_click_at')
              return bpm.clickAtCoordinates(instanceId, x, y)
            },
            drag: async (x1, y1, x2, y2) => {
              const instanceId = await resolveSessionBrowserInstance('browser_drag')
              return bpm.drag(instanceId, x1, y1, x2, y2)
            },
            fill: async (ref, value) => {
              const instanceId = await resolveSessionBrowserInstance('browser_fill')
              return bpm.fillElement(instanceId, ref, value)
            },
            type: async (text) => {
              const instanceId = await resolveSessionBrowserInstance('browser_type')
              return bpm.typeText(instanceId, text)
            },
            select: async (ref, value) => {
              const instanceId = await resolveSessionBrowserInstance('browser_select')
              return bpm.selectOption(instanceId, ref, value)
            },
            setClipboard: async (text) => {
              const instanceId = await resolveSessionBrowserInstance('browser_set_clipboard')
              return bpm.setClipboard(instanceId, text)
            },
            getClipboard: async () => {
              const instanceId = await resolveSessionBrowserInstance('browser_get_clipboard')
              return bpm.getClipboard(instanceId)
            },
            screenshot: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_screenshot')
              return bpm.screenshot(instanceId, options)
            },
            screenshotRegion: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_screenshot_region')
              return bpm.screenshotRegion(instanceId, options)
            },
            getConsoleLogs: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_console')
              return bpm.getConsoleLogs(instanceId, options)
            },
            windowResize: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_window_resize')
              return bpm.windowResize(instanceId, options.width, options.height)
            },
            getNetworkLogs: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_network')
              return bpm.getNetworkLogs(instanceId, options)
            },
            waitFor: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_wait')
              return bpm.waitFor(instanceId, options)
            },
            sendKey: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_key')
              return bpm.sendKey(instanceId, options)
            },
            getDownloads: async (options) => {
              const instanceId = await resolveSessionBrowserInstance('browser_downloads')
              return bpm.getDownloads(instanceId, options)
            },
            upload: async (ref, filePaths) => {
              const instanceId = await resolveSessionBrowserInstance('browser_upload')
              return bpm.uploadFile(instanceId, ref, filePaths).then(() => {})
            },
            scroll: async (direction, amount) => {
              const instanceId = await resolveSessionBrowserInstance('browser_scroll')
              return bpm.scroll(instanceId, direction, amount)
            },
            goBack: async () => {
              const instanceId = await resolveSessionBrowserInstance('browser_back')
              return bpm.goBack(instanceId)
            },
            goForward: async () => {
              const instanceId = await resolveSessionBrowserInstance('browser_forward')
              return bpm.goForward(instanceId)
            },
            evaluate: async (expression) => {
              const instanceId = await resolveSessionBrowserInstance('browser_evaluate')
              return bpm.evaluate(instanceId, expression)
            },
            focusWindow: async (targetInstanceId) => {
              const windows = await bpm.listInstancesAsync()
              if (windows.length === 0) {
                throw new Error('No browser windows available to focus. Use "open" first.')
              }

              const target = targetInstanceId
                ? windows.find(w => w.id === targetInstanceId)
                : windows.find(w => w.boundSessionId === sid || w.ownerSessionId === sid)

              if (!target) {
                if (targetInstanceId) {
                  throw new Error(`Browser window "${targetInstanceId}" not found. Use "windows" to list available windows.`)
                }
                throw new Error('No browser window is currently bound to this session. Use "open --foreground" to create or reuse one.')
              }

              const availableToSession = !target.boundSessionId || target.boundSessionId === sid
              if (!availableToSession) {
                throw new Error(`Browser window "${target.id}" is locked to session ${target.boundSessionId}.`)
              }

              if (!target.boundSessionId) {
                bpm.bindSession(target.id, sid, { workspaceId })
              }

              bpm.focus(target.id)
              const focused = await bpm.getInstanceAsync(target.id)
              return {
                instanceId: target.id,
                title: focused?.title ?? target.title,
                url: focused?.currentUrl ?? target.url,
              }
            },
            releaseControl: async (requestedInstanceId) => {
              if (requestedInstanceId === 'all') {
                const before = await bpm.listInstancesAsync()
                const beforeActive = before.filter((w) => !!w.agentControlActive).length
                bpm.clearAgentControl(sid)
                const after = await bpm.listInstancesAsync()
                const afterActive = after.filter((w) => !!w.agentControlActive).length
                const released = afterActive < beforeActive

                sessionLog.info(`[browser-pane] lifecycle release-all session=${sid} overlays=${beforeActive}->${afterActive}`)

                return {
                  action: released ? 'released' : 'noop',
                  requestedInstanceId,
                  affectedIds: released ? before.filter((w) => !!w.agentControlActive).map((w) => w.id) : [],
                  reason: released ? undefined : 'No active overlay was found for this session.',
                }
              }

              const resolution = await resolveLifecycleWindowTarget('release', requestedInstanceId)
              if (!resolution.target) {
                sessionLog.info(`[browser-pane] lifecycle release session=${sid} requested=${requestedInstanceId ?? 'auto'} result=noop reason=${resolution.reason}`)
                return {
                  action: 'noop',
                  requestedInstanceId,
                  affectedIds: [],
                  reason: resolution.reason,
                }
              }

              const result = bpm.clearAgentControlForInstance(resolution.target.id, sid)
              const action = result.released ? 'released' : 'noop'
              sessionLog.info(`[browser-pane] lifecycle release session=${sid} requested=${requestedInstanceId ?? 'auto'} resolved=${resolution.target.id} result=${action} reason=${result.reason ?? 'none'}`)

              return {
                action,
                requestedInstanceId,
                resolvedInstanceId: resolution.target.id,
                affectedIds: result.released ? [resolution.target.id] : [],
                reason: result.reason,
              }
            },
            closeWindow: async (requestedInstanceId) => {
              const resolution = await resolveLifecycleWindowTarget('close', requestedInstanceId)
              if (!resolution.target) {
                sessionLog.info(`[browser-pane] lifecycle close session=${sid} requested=${requestedInstanceId ?? 'auto'} result=noop reason=${resolution.reason}`)
                return {
                  action: 'noop',
                  requestedInstanceId,
                  affectedIds: [],
                  reason: resolution.reason,
                }
              }

              bpm.destroyInstance(resolution.target.id)
              sessionLog.info(`[browser-pane] lifecycle close session=${sid} requested=${requestedInstanceId ?? 'auto'} resolved=${resolution.target.id} result=closed`)

              return {
                action: 'closed',
                requestedInstanceId,
                resolvedInstanceId: resolution.target.id,
                affectedIds: [resolution.target.id],
              }
            },
            hideWindow: async (requestedInstanceId) => {
              const resolution = await resolveLifecycleWindowTarget('hide', requestedInstanceId)
              if (!resolution.target) {
                sessionLog.info(`[browser-pane] lifecycle hide session=${sid} requested=${requestedInstanceId ?? 'auto'} result=noop reason=${resolution.reason}`)
                return {
                  action: 'noop',
                  requestedInstanceId,
                  affectedIds: [],
                  reason: resolution.reason,
                }
              }

              bpm.hide(resolution.target.id)
              sessionLog.info(`[browser-pane] lifecycle hide session=${sid} requested=${requestedInstanceId ?? 'auto'} resolved=${resolution.target.id} result=hidden`)

              return {
                action: 'hidden',
                requestedInstanceId,
                resolvedInstanceId: resolution.target.id,
                affectedIds: [resolution.target.id],
              }
            },
            listWindows: async () => {
              return bpm.listInstancesAsync()
            },
            detectChallenge: async () => {
              const instanceId = await resolveSessionBrowserInstance('browser_detect_challenge')
              return bpm.detectSecurityChallenge(instanceId)
            },
          } satisfies BrowserPaneFns,
        })
      }

      // Signal that the agent instance is ready (unblocks title generation)
      managed.agentReadyResolve?.()

      // Set up permission handler to forward requests to renderer
      managed.agent.onPermissionRequest = (request: {
        requestId: string;
        toolName: string;
        command?: string;
        description: string;
        type?: 'bash' | 'file_write' | 'mcp_mutation' | 'api_mutation' | 'admin_approval';
        appName?: string;
        reason?: string;
        impact?: string;
        requiresSystemPrompt?: boolean;
        rememberForMinutes?: number;
        commandHash?: string;
        approvalTtlSeconds?: number;
      }) => {
        sessionLog.info(`Permission request for session ${managed.id}:`, request.command)
        let brokerMetadata: {
          commandHash?: string
          approvalTtlSeconds?: number
        } = {}

        if (request.type === 'admin_approval' && request.command) {
          const brokerRequest = this.privilegedExecutionBroker.createRequest({
            requestId: request.requestId,
            sessionId: managed.id,
            command: request.command,
            reason: request.reason,
            impact: request.impact,
            approvalTtlSeconds: request.approvalTtlSeconds,
          })

          brokerMetadata = {
            commandHash: brokerRequest.commandHash,
            approvalTtlSeconds: brokerRequest.approvalTtlSeconds,
          }
        }

        const effectiveCommandHash = brokerMetadata.commandHash ?? request.commandHash

        this.pendingPermissionRequests.set(request.requestId, {
          sessionId: managed.id,
          type: request.type,
          commandHash: effectiveCommandHash,
        })

        if (request.type === 'admin_approval' && effectiveCommandHash && this.hasActiveAdminRememberApproval(managed.id, effectiveCommandHash)) {
          const brokerResult = this.privilegedExecutionBroker.resolveApproval(request.requestId, true, {
            expectedCommandHash: effectiveCommandHash,
          })

          this.pendingPermissionRequests.delete(request.requestId)

          if (brokerResult.ok) {
            this.privilegedExecutionBroker.auditEvent('privileged_auto_approved_remember_window', {
              sessionId: managed.id,
              requestId: request.requestId,
              commandHash: effectiveCommandHash,
            })
            const liveAgent = managed.agent
            if (liveAgent) {
              liveAgent.respondToPermission(request.requestId, true, false)
              return
            }
          }

          sessionLog.warn(`Remember-window auto-approval skipped for ${request.requestId}: ${brokerResult.reason}`)
        }

        this.sendEvent({
          type: 'permission_request',
          sessionId: managed.id,
          request: {
            ...request,
            ...brokerMetadata,
            sessionId: managed.id,
          }
        }, managed.workspace.id)
      }

      // Note: Credential requests now flow through onAuthRequest (unified auth flow)
      // The legacy onCredentialRequest callback has been removed from CraftAgent
      // Auth refresh for mid-session token expiry is handled by the error handler in sendMessage
      // which destroys/recreates the agent to get fresh credentials

      // Set up mode change handlers
      managed.agent.onPermissionModeChange = (mode) => {
        if (managed.permissionMode === mode) {
          return
        }

        managed.permissionMode = mode
        const diagnostics = getPermissionModeDiagnostics(managed.id)
        managed.previousPermissionMode = diagnostics.previousPermissionMode
        sessionLog.info('Permission mode changed (agent callback)', {
          sessionId: managed.id,
          permissionMode: mode,
          modeVersion: diagnostics.modeVersion,
          changedBy: diagnostics.lastChangedBy,
          changedAt: diagnostics.lastChangedAt,
        })
        this.sendEvent({
          type: 'permission_mode_changed',
          sessionId: managed.id,
          permissionMode: managed.permissionMode,
          modeVersion: diagnostics.modeVersion,
          changedBy: diagnostics.lastChangedBy,
          changedAt: diagnostics.lastChangedAt,
          previousPermissionMode: diagnostics.previousPermissionMode,
          transitionDisplay: diagnostics.transitionDisplay,
        }, managed.workspace.id)
      }

      // Wire up onPlanSubmitted to add plan message to conversation
      managed.agent.onPlanSubmitted = async (planPath) => {
        sessionLog.info(`Plan submitted for session ${managed.id}:`, planPath)
        try {
          // Read the plan file content
          const planContent = await readFile(planPath, 'utf-8')

          // Mark the SubmitPlan tool message as completed (it won't get a tool_result due to forceAbort)
          const submitPlanMsg = managed.messages.find(
            m => m.toolName?.includes('SubmitPlan') && m.toolStatus === 'executing'
          )
          if (submitPlanMsg) {
            submitPlanMsg.toolStatus = 'completed'
            submitPlanMsg.content = 'Plan submitted for review'
            submitPlanMsg.toolResult = 'Plan submitted for review'
          }

          // Create a plan message
          const planMessage = {
            id: `plan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            role: 'plan' as const,
            content: planContent,
            timestamp: this.monotonic(),
            planPath,
          }

          // Add to session messages
          managed.messages.push(planMessage)

          // Update lastMessageRole for badge display
          managed.lastMessageRole = 'plan'

          // Send event to renderer
          this.sendEvent({
            type: 'plan_submitted',
            sessionId: managed.id,
            message: planMessage,
          }, managed.workspace.id)

          // Interrupt execution - plan presentation is a stopping point
          // The user needs to review and respond before continuing
          if (managed.isProcessing && managed.agent) {
            sessionLog.info(`Interrupting for plan submission in session ${managed.id}`)
            managed.agent.interruptForHandoff(AbortReason.PlanSubmitted)
            this.setProcessing(managed, false)

            // Release browser overlay + session binding because the agent is no longer running.
            // Plan submission pauses execution until user review, so browser ownership should not remain locked.
            await releaseBrowserOwnershipOnForcedStop(
              (sid) => this.getBrowserPaneManagerForSession(sid),
              managed.id,
            )

            // Send complete event so renderer knows processing stopped (include tokenUsage for real-time updates)
            this.sendEvent({ type: 'complete', sessionId: managed.id, tokenUsage: managed.tokenUsage }, managed.workspace.id)

            // Persist session state
            this.persistSession(managed)
          }
        } catch (error) {
          sessionLog.error(`Failed to read plan file:`, error)
        }
      }

      // Wire up onAuthRequest to add auth message to conversation and pause execution
      managed.agent.onAuthRequest = (request) => {
        sessionLog.info(`Auth request for session ${managed.id}:`, request.type, request.sourceSlug)

        // Create auth-request message
        const authMessage: Message = {
          id: generateMessageId(),
          role: 'auth-request',
          content: this.getAuthRequestDescription(request),
          timestamp: this.monotonic(),
          authRequestId: request.requestId,
          authRequestType: request.type,
          authSourceSlug: request.sourceSlug,
          authSourceName: request.sourceName,
          authStatus: 'pending',
          // Copy type-specific fields for credentials
          ...(request.type === 'credential' && {
            authCredentialMode: request.mode,
            authLabels: request.labels,
            authDescription: request.description,
            authHint: request.hint,
            authHeaderName: request.headerName,
            authHeaderNames: request.headerNames,
            authSourceUrl: request.sourceUrl,
            authPasswordRequired: request.passwordRequired,
          }),
        }

        // Add to session messages
        managed.messages.push(authMessage)

        // Store pending auth request for later resolution
        managed.pendingAuthRequestId = request.requestId
        managed.pendingAuthRequest = request

        // Interrupt execution (like SubmitPlan)
        if (managed.isProcessing && managed.agent) {
          sessionLog.info(`Interrupting for auth request in session ${managed.id}`)
          managed.agent.interruptForHandoff(AbortReason.AuthRequest)
          this.setProcessing(managed, false)

          // Release browser overlay + session binding because the agent is paused awaiting user auth.
          void releaseBrowserOwnershipOnForcedStop(
            (sid) => this.getBrowserPaneManagerForSession(sid),
            managed.id,
          )

          // Send complete event so renderer knows processing stopped (include tokenUsage for real-time updates)
          this.sendEvent({ type: 'complete', sessionId: managed.id, tokenUsage: managed.tokenUsage }, managed.workspace.id)
        }

        // Emit auth_request event to renderer
        this.sendEvent({
          type: 'auth_request',
          sessionId: managed.id,
          message: authMessage,
          request: request,
        }, managed.workspace.id)

        // Persist session state
        this.persistSession(managed)

        // OAuth flow is client-driven via performOAuth() (preload).
        // The UI calls window.electronAPI.performOAuth() when user clicks "Sign in".
      }

      // Wire up onSpawnSession to create independent sessions from agent tool calls
      managed.agent.onSpawnSession = async (request) => {
        sessionLog.info(`Spawn session request from session ${managed.id}:`, request.name || '(unnamed)')

        if (managed.parentSessionKind === 'spawn') {
          throw new Error('Nested spawn_session is disabled for spawned sub-agents. Return a structured handoff with gaps and recommendations to the parent session instead.')
        }

        const activeSpawnCount = this.getActiveSpawnHandoffCount(managed.id)
        const dispatchSource = request.dispatchSource ?? 'agent'
        const tenderSpawnGate = decideTenderParentSpawnGate({
          businessContext: managed.businessContext,
          dispatchSource,
          activeSpawnCount,
          boardMaxConcurrency: this.readTenderStageBoardMaxConcurrency(managed),
        })
        if (!tenderSpawnGate.allowed) {
          throw new Error(tenderSpawnGate.message ?? 'spawn_session blocked by tender stage concurrency.')
        }

        // Global / stage-aware cap for agent-initiated spawns. Stage-controller
        // dispatches are already limited by the task board maxConcurrency.
        if (dispatchSource !== 'stage-controller') {
          const spawnLimit = tenderSpawnGate.concurrencyLimit ?? SPAWN_SESSION_ACTIVE_HANDOFF_LIMIT
          if (activeSpawnCount >= spawnLimit) {
            throw new Error(`spawn_session active handoff limit reached (${activeSpawnCount}/${spawnLimit}). Return control and let the runtime monitor existing handoffs before spawning more.`)
          }
        }
        this.assertSpawnMemoryAvailable()

        const spawnedWorkingDirectory = resolveSpawnedSessionWorkingDirectory(request.workingDirectory, managed.workingDirectory)
        const explicitDispatch = resolveExplicitSpawnDispatchPaths(request, spawnedWorkingDirectory)
        if (explicitDispatch.reportPath) {
          await mkdir(dirname(explicitDispatch.reportPath), { recursive: true })
        }
        const parentOrchestration = managed.goalState?.orchestration
        const artifacts = parentOrchestration
          ? parentOrchestration.artifacts ?? buildOrchestrationArtifactPaths(managed.workspace.rootPath, managed.id)
          : undefined
        const spawnTask = pickOrchestrationTaskForSpawn(parentOrchestration, request.name, request.prompt)
        const allowedSourceSlugs = spawnTask?.allowedSourceSlugs?.length
          ? spawnTask.allowedSourceSlugs
          : request.enabledSourceSlugs ?? managed.enabledSourceSlugs ?? parentOrchestration?.policy.selectedSourceSlugs ?? []
        const reportPath = explicitDispatch.reportPath
          ?? (artifacts ? getOrchestrationReportPath(artifacts, spawnTask?.id ?? request.name) : undefined)
        // Tender / explicit brief+report dispatches already list allowed sources.
        // Do not also pull the parent's latest user attachments (often large PDFs)
        // into every child — that multiplies RSS and caused OOM exits.
        const hasExplicitSpawnAttachments = (request.attachments?.length ?? 0) > 0
        const skipParentAttachmentInherit = hasExplicitSpawnAttachments && (
          request.dispatchSource === 'stage-controller'
          || Boolean(explicitDispatch.briefPath && explicitDispatch.reportPath)
          || managed.businessContext?.module === 'tender'
        )
        const spawnAttachmentRequests = new Map<string, { path: string; name?: string }>()
        if (!skipParentAttachmentInherit) {
          const latestParentAttachments = [...managed.messages].reverse().find(message =>
            message.role === 'user' && (message.attachments?.length ?? 0) > 0
          )?.attachments ?? []
          for (const attachment of latestParentAttachments) {
            if (attachment.storedPath) spawnAttachmentRequests.set(attachment.storedPath, { path: attachment.storedPath, name: attachment.name })
          }
        }
        for (const attachment of request.attachments ?? []) {
          spawnAttachmentRequests.set(attachment.path, attachment)
        }
        const allowedFilePaths = [...spawnAttachmentRequests.keys()]
        const taskBriefPath = explicitDispatch.briefPath ?? (artifacts && reportPath
          ? await writeOrchestrationTaskBrief({
              artifacts,
              task: spawnTask,
              parentObjective: managed.goalState?.objective,
              prompt: request.prompt,
              reportPath,
              workingDirectory: spawnedWorkingDirectory,
              allowedSourceSlugs,
              allowedFilePaths,
            })
          : undefined)
        const spawnedPrompt = buildSpawnedSessionGovernancePrompt(request.prompt, {
          parentObjective: managed.goalState?.objective,
          orchestration: parentOrchestration,
          taskBriefPath,
          reportPath,
          evidencePackagesPath: artifacts?.evidencePackagesPath,
        })
        const session = await this.createSession(managed.workspace.id, {
          name: request.name,
          llmConnection: request.llmConnection ?? managed.llmConnection,
          model: request.model ?? managed.model,
          enabledSourceSlugs: allowedSourceSlugs,
          permissionMode: request.permissionMode ?? managed.permissionMode,
          thinkingLevel: request.thinkingLevel ?? managed.thinkingLevel,
          labels: request.labels ?? managed.labels,
          workingDirectory: spawnedWorkingDirectory,
          parentSessionId: managed.id,
          parentSessionKind: 'spawn',
          // Snapshot at spawn — parent stageId may mutate later on the project parent.
          businessContext: managed.businessContext
            ? { ...managed.businessContext }
            : undefined,
        })

        // Build FileAttachment[] from paths (if any)
        let fileAttachments: FileAttachment[] | undefined
        if (spawnAttachmentRequests.size > 0) {
          const attachments: FileAttachment[] = []
          for (const a of spawnAttachmentRequests.values()) {
            try {
              const extraDirs = getWorkspaceAllowedDirs(managed.workspace.id)
              if (spawnedWorkingDirectory && spawnedWorkingDirectory !== 'none') extraDirs.push(spawnedWorkingDirectory)
              const safePath = await validateFilePath(a.path, extraDirs)
              // Path metadata only — never inflate PDF/Office into base64 per child.
              const attachment = readFileAttachment(safePath, {
                allowPathBackedLargeFile: true,
                pathBackedOnly: true,
              })
              if (attachment) {
                if (a.name) attachment.name = a.name
                attachment.storedPath = safePath
                attachments.push(attachment)
              } else {
                sessionLog.warn(`Spawn session: attachment not found: ${a.path}`)
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              sessionLog.warn(`Spawn session: blocked attachment path ${a.path}: ${message}`)
            }
          }
          if (attachments.length > 0) fileAttachments = attachments
        }

        // Notify renderer to hydrate full session metadata (including name)
        // before streaming events arrive. Without this, the renderer creates
        // a synthetic empty session and shows "New Chat" in the sidebar.
        this.sendEvent({ type: 'session_created', sessionId: session.id }, managed.workspace.id)

        const lifecycleUpdatedAt = Date.now()
        if (managed.goalState?.orchestration) {
          const taskUpdated = updateOrchestrationTaskStatus(
            attachOrchestrationArtifacts(managed.goalState.orchestration, artifacts ?? buildOrchestrationArtifactPaths(managed.workspace.rootPath, managed.id), lifecycleUpdatedAt),
            spawnTask?.id,
            'running',
            {
              currentTaskId: spawnTask?.id,
              artifactPaths: [taskBriefPath, reportPath].filter((path): path is string => Boolean(path)),
              now: lifecycleUpdatedAt,
            },
          )
          managed.goalState = {
            ...managed.goalState,
            orchestration: appendSubAgentLifecycleEntry(taskUpdated, {
              sessionId: session.id,
              name: session.name || request.name || session.id,
              taskId: spawnTask?.id,
              status: 'started',
              workingDirectory: session.workingDirectory,
              briefPath: taskBriefPath,
              reportPath,
              sourceSlugs: allowedSourceSlugs,
            }, lifecycleUpdatedAt),
            updatedAt: lifecycleUpdatedAt,
          }
          managed.agent?.updateSessionGoalState?.(managed.goalState)
          this.persistSession(managed)
          this.persistOrchestrationLedgerInBackground(managed)
          this.sendEvent({
            type: 'goal_state_changed',
            sessionId: managed.id,
            goalState: managed.goalState,
          }, managed.workspace.id)
        }

        // Spawned sessions are narrow workers. The parent owns audit and merge;
        // starting another document/goal loop inside the child multiplies work
        // and can recursively stall the handoff.
        this.sendMessage(
          session.id,
          spawnedPrompt,
          fileAttachments,
          undefined,
          SPAWNED_CHILD_SEND_OPTIONS,
        ).catch(err => {
          sessionLog.error(`Failed to send message to spawned session ${session.id}:`, err)
        })

        // Keep tender task board / 流程监控 aligned when the parent agent spawns
        // against an existing batch reportPath (UI advance uses the same board).
        if (
          reportPath
          && managed.businessContext?.module === 'tender'
          && dispatchSource !== 'stage-controller'
        ) {
          try {
            bindTenderStageTaskToSpawnedSession({
              workingDirectory: managed.workingDirectory,
              projectId: managed.businessContext.projectId,
              stageId: managed.businessContext.stageId,
              parentSessionId: managed.id,
              childSessionId: session.id,
              reportPath,
              briefPath: taskBriefPath,
              name: session.name || request.name,
            })
          } catch (error) {
            sessionLog.warn(
              `Failed to bind tender task board for spawn ${session.id}: ${error instanceof Error ? error.message : error}`,
            )
          }
        }

        if (reportPath) {
          const spawnBarrier = this.getParentSpawnHandoffBarrierDecision(managed)
          if (spawnBarrier.action === 'wait' || spawnBarrier.action === 'review') {
            this.enterSpawnHandoffWait(managed, spawnBarrier)
            this.scheduleParentPauseForSpawnHandoff(managed)
          }
        }

        return {
          sessionId: session.id,
          name: session.name || request.name || session.id,
          status: 'started' as const,
          connection: session.llmConnection,
          model: session.model,
          taskId: spawnTask?.id,
          briefPath: taskBriefPath,
          reportPath,
          handoffRequired: Boolean(reportPath),
        }
      }

      // Wire up session self-management tools (set_session_labels, set_session_status, etc.)
      mergeSessionScopedToolCallbacks(managed.id, {
        toolRecoveryGuardFn: (toolName, input) => guardToolRetry(
          managed.toolRecoveryRuntime,
          toolName,
          input,
        ),
        setSessionLabelsFn: async (sessionId: string | undefined, labels: string[]) => {
          await this.setSessionLabels(sessionId ?? managed.id, labels)
        },
        setSessionStatusFn: async (sessionId: string | undefined, status: string) => {
          const targetId = sessionId ?? managed.id
          const targetSession = this.sessions.get(targetId)
          const gateError = getAgentSessionStatusGateError(targetSession?.goalState, status)
          if (gateError) throw new Error(gateError)
          await this.setSessionStatus(targetId, status as SessionStatus)
        },
        getSessionInfoFn: (sessionId?: string) => {
          const targetId = sessionId ?? managed.id
          const session = this.sessions.get(targetId)
          if (!session) return null
          return {
            id: session.id,
            name: session.name ?? session.id,
            labels: session.labels ?? [],
            status: session.sessionStatus ?? 'todo',
            permissionMode: session.permissionMode ?? 'ask',
            createdAt: session.createdAt ?? 0,
            workingDirectory: session.workingDirectory,
            llmConnection: session.llmConnection,
            model: session.model,
            isActive: session.agent != null,
            parentSessionId: session.parentSessionId,
            parentSessionKind: session.parentSessionKind,
            isProcessing: session.isProcessing,
            queueLength: session.messageQueue.length,
            lastMessageAt: session.lastMessageAt,
            spawnStatus: this.getSpawnStatus(targetId) ?? undefined,
            isArchived: session.isArchived === true,
          }
        },
        getSpawnStatusFn: (sessionId?: string) => {
          const targetId = sessionId ?? managed.id
          const status = this.getSpawnStatus(targetId)
          if (status?.parentSessionId === managed.id && status.parentAction === 'wait') {
            const barrier = this.getParentSpawnHandoffBarrierDecision(managed)
            if (barrier.action === 'wait' || barrier.action === 'review') {
              this.enterSpawnHandoffWait(managed, barrier)
              this.scheduleParentPauseForSpawnHandoff(managed)
            }
          }
          return status
        },
        listSessionsFn: (options) => {
          const DEFAULT_LIMIT = 20
          const MAX_LIMIT = 100
          const limit = Math.min(options?.limit ?? DEFAULT_LIMIT, MAX_LIMIT)
          const offset = options?.offset ?? 0

          let sessions = this.getSessions(managed.workspace.id)

          // Filter. Default matches the session list: archived sessions stay out
          // unless the caller asks for them explicitly.
          if (options?.archived === true) {
            sessions = sessions.filter(s => s.isArchived === true)
          } else {
            sessions = sessions.filter(s => s.isArchived !== true)
          }
          if (options?.status) {
            sessions = sessions.filter(s => s.sessionStatus === options.status)
          }
          if (options?.label) {
            sessions = sessions.filter(s => s.labels?.includes(options.label!))
          }
          if (options?.search) {
            const needle = options.search.toLowerCase()
            sessions = sessions.filter(s => s.name?.toLowerCase().includes(needle))
          }

          // Sort
          const sortBy = options?.sortBy ?? 'recent'
          if (sortBy === 'recent') {
            sessions.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
          } else if (sortBy === 'name') {
            sessions.sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
          } else if (sortBy === 'status') {
            sessions.sort((a, b) => (a.sessionStatus ?? '').localeCompare(b.sessionStatus ?? ''))
          }

          const total = sessions.length

          // Paginate
          const page = sessions.slice(offset, offset + limit)

          return {
            total,
            returned: page.length,
            sessions: page.map(s => ({
              id: s.id,
              name: s.name ?? s.id,
              labels: s.labels ?? [],
              status: s.sessionStatus ?? 'todo',
              createdAt: s.createdAt ?? 0,
              isArchived: s.isArchived === true,
            })),
          }
        },
        resolveLabelsFn: (labels: string[]) => {
          const labelConfig = loadLabelConfig(managed.workspace.rootPath)
          return resolveSessionLabels(labels, labelConfig.labels)
        },
        resolveStatusFn: (status: string) => {
          const statusConfig = loadStatusConfig(managed.workspace.rootPath)
          const allStatuses = statusConfig.statuses
          const available = allStatuses.map(s => s.id)

          // Exact ID match
          const byId = allStatuses.find(s => s.id === status)
          if (byId) return { resolved: byId.id, available }
          // Case-insensitive label → ID
          const byLabel = allStatuses.find(s => s.label.toLowerCase() === status.toLowerCase())
          if (byLabel) return { resolved: byLabel.id, available }

          return { resolved: null, available }
        },
        sendAgentMessageFn: async (sessionId: string, message: string, attachments?: Array<{ path: string; name?: string }>) => {
          // Build FileAttachment[] from paths (same pattern as spawn_session)
          let fileAttachments: FileAttachment[] | undefined
          if (attachments?.length) {
            const builtAttachments: FileAttachment[] = []
            for (const a of attachments) {
              try {
                const extraDirs = getWorkspaceAllowedDirs(managed.workspace.id)
                const safePath = await validateFilePath(a.path, extraDirs)
                const attachment = readFileAttachment(safePath, { allowPathBackedLargeFile: true })
                if (attachment) {
                  if (a.name) attachment.name = a.name
                  attachment.storedPath = safePath
                  builtAttachments.push(attachment)
                }
              } catch (error) {
                const msg = error instanceof Error ? error.message : String(error)
                sessionLog.warn(`send_agent_message: blocked attachment path ${a.path}: ${msg}`)
              }
            }
            if (builtAttachments.length > 0) fileAttachments = builtAttachments
          }

          await this.sendMessage(sessionId, message, fileAttachments)
        },
        activateSourceInSessionFn: async (sourceSlug: string) => {
          const cb = managed.agent?.onSourceActivationRequest
          if (!cb) {
            return { ok: false, reason: 'Agent has no activation callback wired' }
          }
          const ok = await cb(sourceSlug)
          if (!ok) {
            return {
              ok: false,
              reason: 'Activation failed — source may be unusable (disabled/unauthenticated) or server build failed. Check session logs.',
            }
          }
          // Both backends need the current turn to end before new tools are visible:
          // Claude SDK freezes mcpServers at query() start; Pi only picks up new proxy
          // tool defs on the next handlePrompt (`toolsChanged` flag in pi-agent-server).
          // Mark a pending restart on the agent — ClaudeAgent/PiAgent consume it after
          // the next tool_result, yield source_activated, and forceAbort. The
          // `source_activated` handler in this class then schedules a server-side
          // resend of the original user message with a "[{slug} activated]" suffix —
          // landing in a fresh turn with tools live (craft-agents-oss#804).
          const userMessage = managed.agent?.getCurrentTurnUserMessage?.() ?? ''
          if (userMessage) {
            managed.agent?.setPendingSourceActivationRestart({ sourceSlug, userMessage })
          }
          return { ok: true, availability: 'next-turn' as const }
        },
      })

      // Wire up onSourceActivationRequest to auto-enable sources when agent tries to use them
      managed.agent.onSourceActivationRequest = async (sourceSlug: string): Promise<boolean> => {
        sessionLog.info(`Source activation request for session ${managed.id}:`, sourceSlug)

        const workspaceRootPath = managed.workspace.rootPath

        // Check if source is already enabled
        if (managed.enabledSourceSlugs?.includes(sourceSlug)) {
          sessionLog.info(`Source ${sourceSlug} already in enabledSourceSlugs, checking server status`)
          // Source is in the list but server might not be active (e.g., build failed previously)
        }

        // Load the source to check if it exists and is ready
        const sources = this.getSourcesBySlugsForSession(managed, [sourceSlug])
        if (sources.length === 0) {
          sessionLog.warn(`Source ${sourceSlug} not found in workspace`)
          return false
        }

        const source = sources[0]

        // Check if source is usable (enabled and authenticated if auth is required)
        if (!isSourceUsable(source)) {
          sessionLog.warn(`Source ${sourceSlug} is not usable (disabled or requires authentication)`)
          return false
        }

        // Track whether we added this slug (for rollback on failure)
        const slugSet = new Set(managed.enabledSourceSlugs || [])
        const wasAlreadyEnabled = slugSet.has(sourceSlug)

        // Add to enabled sources if not already there
        if (!wasAlreadyEnabled) {
          slugSet.add(sourceSlug)
          managed.enabledSourceSlugs = Array.from(slugSet)
          sessionLog.info(`Added source ${sourceSlug} to session enabled sources`)
        }

        // Build server configs for all enabled sources
        const allEnabledSources = this.getSourcesBySlugsForSession(managed, managed.enabledSourceSlugs || [])
        // Pass session path so large API responses can be saved to session folder
        const sessionPath = getSessionStoragePath(workspaceRootPath, managed.id)
        const { mcpServers, apiServers, errors } = await buildServersFromSources(allEnabledSources, sessionPath, managed.tokenRefreshManager, managed.agent?.getSummarizeCallback())

        if (errors.length > 0) {
          sessionLog.warn(`Source build errors during auto-enable:`, errors)
        }

        // Check if our target source was built successfully
        const sourceBuilt = sourceSlug in mcpServers || sourceSlug in apiServers
        if (!sourceBuilt) {
          sessionLog.warn(`Source ${sourceSlug} failed to build`)
          // Only remove if WE added it (not if it was already there)
          if (!wasAlreadyEnabled) {
            slugSet.delete(sourceSlug)
            managed.enabledSourceSlugs = Array.from(slugSet)
          }
          return false
        }

        // Apply source servers to the agent
        const intendedSlugs = allEnabledSources
          .filter(isSourceUsable)
          .map(s => s.config.slug)

        // Update bridge-mcp-server config/credentials for backends that need it
        await applyBridgeUpdates(managed.agent!, sessionPath, allEnabledSources, mcpServers, managed.id, workspaceRootPath, 'source enable', managed.poolServer?.url)

        await managed.agent!.setSourceServers(mcpServers, apiServers, intendedSlugs)
        this.syncLiveSourceBoundary(managed)

        sessionLog.info(`Auto-enabled source ${sourceSlug} for session ${managed.id}`)

        // Persist session with updated enabled sources
        this.persistSession(managed)

        // Notify renderer of source change
        this.sendEvent({
          type: 'sources_changed',
          sessionId: managed.id,
          enabledSourceSlugs: managed.enabledSourceSlugs || [],
        }, managed.workspace.id)

        return true
      }

      // NOTE: Source reloading is now handled by ConfigWatcher callbacks
      // which detect filesystem changes and update all affected sessions.
      // See setupConfigWatcher() for the full reload logic.

      // Apply session-scoped permission mode to the newly created agent
      // This ensures the UI toggle state is reflected in the agent before first message
      if (managed.permissionMode) {
        setPermissionMode(managed.id, managed.permissionMode, { changedBy: 'restore' })
        if (managed.previousPermissionMode) {
          hydratePreviousPermissionMode(managed.id, managed.previousPermissionMode)
        }
        managed.agent!.setPermissionMode(managed.permissionMode)
        const diagnostics = getPermissionModeDiagnostics(managed.id)
        sessionLog.info('Applied permission mode to agent', {
          sessionId: managed.id,
          permissionMode: managed.permissionMode,
          modeVersion: diagnostics.modeVersion,
          changedBy: diagnostics.lastChangedBy,
          changedAt: diagnostics.lastChangedAt,
        })
      }
      managed.backendRuntimeSignature = runtimeSignature
      managed.backendRestartSignature = restartSignature
      end()
    }
    return managed.agent
  }

  async flagSession(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.isFlagged = true
      // Persist in-memory state directly to avoid race with pending queue writes
      this.persistSession(managed)
      await this.flushSession(managed.id)
      // Notify all windows for this workspace
      this.sendEvent({ type: 'session_flagged', sessionId }, managed.workspace.id)
      // Workaround: Bun's fs.watch({ recursive: true }) on Linux doesn't track
      // directories created after the watcher started.
      // https://github.com/oven-sh/bun/issues/15939
      const watcher = this.configWatchers.get(managed.workspace.rootPath)
      watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    }
  }

  async unflagSession(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.isFlagged = false
      // Persist in-memory state directly to avoid race with pending queue writes
      this.persistSession(managed)
      await this.flushSession(managed.id)
      // Notify all windows for this workspace
      this.sendEvent({ type: 'session_unflagged', sessionId }, managed.workspace.id)
      // Workaround: Bun's fs.watch({ recursive: true }) on Linux doesn't track
      // directories created after the watcher started.
      // https://github.com/oven-sh/bun/issues/15939
      const watcher = this.configWatchers.get(managed.workspace.rootPath)
      watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    }
  }

  async archiveSession(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      if (managed.isArchived) return
      managed.isArchived = true
      managed.archivedAt = Date.now()
      // Persist in-memory state directly to avoid race with pending queue writes
      this.persistSession(managed)
      await this.flushSession(managed.id)
      if (!managed.isProcessing && managed.messageQueue.length === 0) {
        await this.disposeManagedAgentRuntime(managed, 'session archived')
      }
      // Notify all windows for this workspace
      this.sendEvent({ type: 'session_archived', sessionId }, managed.workspace.id)
      this.emitUnreadSummaryChanged()
    }
  }

  async unarchiveSession(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.isArchived = false
      managed.archivedAt = undefined
      // Persist in-memory state directly to avoid race with pending queue writes
      this.persistSession(managed)
      await this.flushSession(managed.id)
      // Notify all windows for this workspace
      this.sendEvent({ type: 'session_unarchived', sessionId }, managed.workspace.id)
      this.emitUnreadSummaryChanged()
    }
  }

  async setSessionStatus(sessionId: string, sessionStatus: SessionStatus): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.sessionStatus = sessionStatus
      this.setMetadataWriteGuard(managed)
      // Persist in-memory state directly to avoid race with pending queue writes
      this.persistSession(managed)
      await this.flushSession(managed.id)
      // Notify all windows for this workspace
      this.sendEvent({ type: 'session_status_changed', sessionId, sessionStatus }, managed.workspace.id)
      // Workaround: Bun's fs.watch({ recursive: true }) on Linux doesn't track
      // directories created after the watcher started.
      // https://github.com/oven-sh/bun/issues/15939
      const watcher = this.configWatchers.get(managed.workspace.rootPath)
      watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    }
  }

  /**
   * Set the LLM connection for a session.
   * Lightweight pre-message connection selection. Started idle sessions switch
   * connection through updateSessionModel() so runtime handoff stays atomic.
   * This determines which LLM provider/backend will be used for this session.
   */
  async setSessionConnection(sessionId: string, connectionSlug: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`setSessionConnection: session ${sessionId} not found`)
      throw new Error(`Session ${sessionId} not found`)
    }

    // This command only covers the pre-start selector path.
    if (managed.messages && managed.messages.length > 0) {
      sessionLog.warn(`setSessionConnection: cannot change connection after session has started (${sessionId})`)
      throw new Error('Cannot change connection after session has started')
    }

    // Validate connection exists
    const { getLlmConnection } = await import('@craft-agent/shared/config/storage')
    const connection = getLlmConnection(connectionSlug)
    if (!connection) {
      sessionLog.warn(`setSessionConnection: connection "${connectionSlug}" not found`)
      throw new Error(`LLM connection "${connectionSlug}" not found`)
    }

    managed.llmConnection = connectionSlug
    // Persist in-memory state directly to avoid race with pending queue writes
    this.persistSession(managed)
    await this.flushSession(managed.id)
    sessionLog.info(`Set LLM connection for session ${sessionId} to ${connectionSlug}`)

    // Notify UI that connection changed (triggers capabilities refresh)
    this.sendEvent({
      type: 'connection_changed',
      sessionId,
      connectionSlug,
      supportsBranching: resolveSupportsBranching(managed),
    }, managed.workspace.id)
  }

  // ============================================
  // Pending Plan Execution (Accept & Compact)
  // ============================================

  /**
   * Set pending plan execution state.
   * Called when user clicks "Accept & Compact" to persist the plan path
   * so execution can resume after compaction (even if page reloads).
   */
  async setPendingPlanExecution(sessionId: string, planPath: string, draftInputSnapshot?: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      await setStoredPendingPlanExecution(managed.workspace.rootPath, sessionId, planPath, draftInputSnapshot)
      sessionLog.info(`Session ${sessionId}: set pending plan execution for ${planPath}`)
    }
  }

  /**
   * Mark compaction as complete for pending plan execution.
   * Called when compaction_complete event fires - allows reload recovery
   * to know that compaction finished and plan can be executed.
   */
  async markCompactionComplete(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      await markStoredCompactionComplete(managed.workspace.rootPath, sessionId)
      sessionLog.info(`Session ${sessionId}: compaction marked complete for pending plan`)
    }
  }

  /**
   * Mark pending plan execution as already dispatched from the UI.
   * This prevents reload recovery from double-submitting the same plan if
   * sending succeeded but cleanup failed due a reconnect/disconnect.
   */
  async markPendingPlanExecutionDispatched(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      await markStoredPendingPlanExecutionDispatched(managed.workspace.rootPath, sessionId)
      sessionLog.info(`Session ${sessionId}: marked pending plan execution as dispatched`)
    }
  }

  /**
   * Clear pending plan execution state.
   * Called after plan execution is triggered, on new user message,
   * or when the pending execution is no longer relevant.
   */
  async clearPendingPlanExecution(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      await clearStoredPendingPlanExecution(managed.workspace.rootPath, sessionId)
      sessionLog.info(`Session ${sessionId}: cleared pending plan execution`)
    }
  }

  /**
   * Get pending plan execution state for a session.
   * Used on reload/init to check if we need to resume plan execution.
   */
  getPendingPlanExecution(sessionId: string): { planPath: string; draftInputSnapshot?: string; awaitingCompaction: boolean; executionDispatched: boolean } | null {
    const managed = this.sessions.get(sessionId)
    if (!managed) return null
    return getStoredPendingPlanExecution(managed.workspace.rootPath, sessionId)
  }

  /**
   * Dispatch a plan approval for a session, equivalent to the desktop
   * "Accept plan" button. Switches the session out of Explore mode (safe)
   * into allow-all if needed so the plan can execute without per-tool
   * prompts, then sends the approval message through the normal sendMessage
   * path.
   */
  async acceptPlan(sessionId: string, _planPath?: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`acceptPlan: session ${sessionId} not found`)
      return
    }

    if (managed.permissionMode === 'safe') {
      this.setSessionPermissionMode(sessionId, 'allow-all')
    }

    await this.sendMessage(sessionId, PLAN_APPROVAL_MESSAGE)
  }

  // ============================================
  // Session Sharing
  // ============================================

  /**
   * Share session to the web viewer
   * Uploads session data and returns shareable URL
   */
  async shareToViewer(sessionId: string): Promise<import('@craft-agent/shared/protocol').ShareResult> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      return { success: false, error: 'Session not found' }
    }

    // Signal async operation start for shimmer effect
    managed.isAsyncOperationOngoing = true
    this.sendEvent({ type: 'async_operation', sessionId, isOngoing: true }, managed.workspace.id)

    try {
      // Load session directly from disk (already in correct format)
      const storedSession = loadStoredSession(managed.workspace.rootPath, sessionId)
      if (!storedSession) {
        return { success: false, error: 'Session file not found' }
      }

      const { VIEWER_URL } = await import('@craft-agent/shared/branding')
      const response = await fetch(`${VIEWER_URL}/s/api`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(storedSession)
      })

      if (!response.ok) {
        sessionLog.error(`Share failed with status ${response.status}`)
        if (response.status === 413) {
          return { success: false, error: 'Session file is too large to share' }
        }
        return { success: false, error: 'Failed to upload session' }
      }

      const data = await response.json() as { id: string; url: string }

      // Store shared info in session
      managed.sharedUrl = data.url
      managed.sharedId = data.id
      const workspaceRootPath = managed.workspace.rootPath
      await updateSessionMetadata(workspaceRootPath, sessionId, {
        sharedUrl: data.url,
        sharedId: data.id,
      })

      sessionLog.info(`Session ${sessionId} shared at ${data.url}`)
      // Notify all windows for this workspace
      this.sendEvent({ type: 'session_shared', sessionId, sharedUrl: data.url }, managed.workspace.id)
      return { success: true, url: data.url }
    } catch (error) {
      sessionLog.error('Share error:', error)
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    } finally {
      // Signal async operation end
      managed.isAsyncOperationOngoing = false
      this.sendEvent({ type: 'async_operation', sessionId, isOngoing: false }, managed.workspace.id)
    }
  }

  /**
   * Update an existing shared session
   * Re-uploads session data to the same URL
   */
  async updateShare(sessionId: string): Promise<import('@craft-agent/shared/protocol').ShareResult> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      return { success: false, error: 'Session not found' }
    }
    if (!managed.sharedId) {
      return { success: false, error: 'Session not shared' }
    }

    // Signal async operation start for shimmer effect
    managed.isAsyncOperationOngoing = true
    this.sendEvent({ type: 'async_operation', sessionId, isOngoing: true }, managed.workspace.id)

    try {
      // Load session directly from disk (already in correct format)
      const storedSession = loadStoredSession(managed.workspace.rootPath, sessionId)
      if (!storedSession) {
        return { success: false, error: 'Session file not found' }
      }

      const { VIEWER_URL } = await import('@craft-agent/shared/branding')
      const response = await fetch(`${VIEWER_URL}/s/api/${managed.sharedId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(storedSession)
      })

      if (!response.ok) {
        sessionLog.error(`Update share failed with status ${response.status}`)
        if (response.status === 413) {
          return { success: false, error: 'Session file is too large to share' }
        }
        return { success: false, error: 'Failed to update shared session' }
      }

      sessionLog.info(`Session ${sessionId} share updated at ${managed.sharedUrl}`)
      return { success: true, url: managed.sharedUrl }
    } catch (error) {
      sessionLog.error('Update share error:', error)
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    } finally {
      // Signal async operation end
      managed.isAsyncOperationOngoing = false
      this.sendEvent({ type: 'async_operation', sessionId, isOngoing: false }, managed.workspace.id)
    }
  }

  /**
   * Revoke a shared session
   * Deletes from viewer and clears local shared state
   */
  async revokeShare(sessionId: string): Promise<import('@craft-agent/shared/protocol').ShareResult> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      return { success: false, error: 'Session not found' }
    }
    if (!managed.sharedId) {
      return { success: false, error: 'Session not shared' }
    }

    // Signal async operation start for shimmer effect
    managed.isAsyncOperationOngoing = true
    this.sendEvent({ type: 'async_operation', sessionId, isOngoing: true }, managed.workspace.id)

    try {
      const { VIEWER_URL } = await import('@craft-agent/shared/branding')
      const response = await fetch(
        `${VIEWER_URL}/s/api/${managed.sharedId}`,
        { method: 'DELETE' }
      )

      if (!response.ok) {
        sessionLog.error(`Revoke failed with status ${response.status}`)
        return { success: false, error: 'Failed to revoke share' }
      }

      // Clear shared info
      delete managed.sharedUrl
      delete managed.sharedId
      const workspaceRootPath = managed.workspace.rootPath
      await updateSessionMetadata(workspaceRootPath, sessionId, {
        sharedUrl: undefined,
        sharedId: undefined,
      })

      sessionLog.info(`Session ${sessionId} share revoked`)
      // Notify all windows for this workspace
      this.sendEvent({ type: 'session_unshared', sessionId }, managed.workspace.id)
      return { success: true }
    } catch (error) {
      sessionLog.error('Revoke error:', error)
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    } finally {
      // Signal async operation end
      managed.isAsyncOperationOngoing = false
      this.sendEvent({ type: 'async_operation', sessionId, isOngoing: false }, managed.workspace.id)
    }
  }

  // ============================================
  // Session Sources
  // ============================================

  /**
   * Update session's enabled sources
   * If agent exists, builds and applies servers immediately.
   * Otherwise, servers will be built fresh on next message.
   */
  async setSessionSources(sessionId: string, sourceSlugs: string[]): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      throw new Error(`Session not found: ${sessionId}`)
    }

    const workspaceRootPath = managed.workspace.rootPath
    sessionLog.info(`Setting sources for session ${sessionId}:`, sourceSlugs)

    // Clean up credential cache for sources being disabled (security)
    // This removes decrypted tokens from disk when sources are no longer active
    const previousSlugs = new Set(managed.enabledSourceSlugs || [])
    const newSlugs = new Set(sourceSlugs)
    const disabledSlugs = [...previousSlugs].filter(prevSlug => !newSlugs.has(prevSlug))
    if (disabledSlugs.length > 0) {
      try {
        await cleanupSourceRuntimeArtifacts(workspaceRootPath, disabledSlugs)
      } catch (err) {
        sessionLog.warn(`Failed to clean up source runtime artifacts: ${err}`)
      }
    }

    // Store the selection
    managed.enabledSourceSlugs = sourceSlugs
    this.syncLiveSourceBoundary(managed)

    // If agent exists, build and apply servers immediately
    if (managed.agent) {
      const sources = this.getSourcesBySlugsForSession(managed, sourceSlugs)
      // Pass session path so large API responses can be saved to session folder
      const sessionPath = getSessionStoragePath(workspaceRootPath, sessionId)
      const { mcpServers, apiServers, errors } = await buildServersFromSources(sources, sessionPath, managed.tokenRefreshManager, managed.agent.getSummarizeCallback())
      if (errors.length > 0) {
        sessionLog.warn(`Source build errors:`, errors)
      }

      // Set all sources for context (agent sees full list with descriptions, including built-ins)
      const allSources = this.loadAllSourcesForSession(managed)
      managed.agent.setAllSources(allSources)

      // Set active source servers (tools are only available from these)
      const intendedSlugs = sources.filter(isSourceUsable).map(s => s.config.slug)

      // Update bridge-mcp-server config/credentials for backends that need it
      const usableSources = sources.filter(isSourceUsable)
      await applyBridgeUpdates(managed.agent, sessionPath, usableSources, mcpServers, managed.id, workspaceRootPath, 'source config change', managed.poolServer?.url)

      await managed.agent.setSourceServers(mcpServers, apiServers, intendedSlugs)

      sessionLog.info(`Applied ${Object.keys(mcpServers).length} MCP + ${Object.keys(apiServers).length} API sources to active agent (${allSources.length} total)`)
    }

    // Persist the session with updated sources
    this.persistSession(managed)

    // Notify renderer of the source change
    this.sendEvent({
      type: 'sources_changed',
      sessionId,
      enabledSourceSlugs: sourceSlugs,
    }, managed.workspace.id)

    sessionLog.info(`Session ${sessionId} sources updated: ${sourceSlugs.length} sources`)
  }

  /**
   * Get the enabled source slugs for a session
   */
  getSessionSources(sessionId: string): string[] {
    const managed = this.sessions.get(sessionId)
    return managed?.enabledSourceSlugs ?? []
  }

  /**
   * Get the last final assistant message ID from a list of messages
   * A "final" message is one where:
   * - role === 'assistant' AND
   * - isIntermediate !== true (not commentary between tool calls)
   * Returns undefined if no final assistant message exists
   */
  private getLastFinalAssistantMessageId(messages: Message[]): string | undefined {
    // Iterate backwards to find the most recent final assistant message
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (msg.role === 'assistant' && !msg.isIntermediate) {
        return msg.id
      }
    }
    return undefined
  }

  private getSpawnedSessionSummaries(parentSessionId: string): GoalSpawnedSessionSummary[] {
    return [...this.sessions.values()]
      .filter(session => session.parentSessionId === parentSessionId && session.parentSessionKind === 'spawn')
      .map(session => {
        this.refreshParentSpawnHandoffFromChild(session)
        const firstUserMessage = session.messages.find(message => message.role === 'user' && !message.isIntermediate)
        const finalAssistantMessage = [...session.messages].reverse().find(message =>
          message.role === 'assistant'
          && !message.isIntermediate
          && message.content.trim().length > 0
        )
        const spawnStatus = this.getSpawnStatus(session.id)

        return {
          id: session.id,
          name: session.name,
          messageCount: session.messages.length,
          hasFinalAssistant: Boolean(finalAssistantMessage),
          firstUserMessagePreview: firstUserMessage ? compactGoalSpawnPreview(firstUserMessage.content) : undefined,
          finalAssistantPreview: finalAssistantMessage ? compactGoalSpawnPreview(finalAssistantMessage.content) : undefined,
          taskId: spawnStatus?.taskId,
          reportPath: spawnStatus?.reportPath,
          reportPathExists: spawnStatus?.reportPathExists,
          reportSize: spawnStatus?.reportSize,
          handoffStatus: spawnStatus?.handoffStatus,
          handoffContent: spawnStatus?.handoffStatus === 'ready'
            ? this.getReportFileContent(spawnStatus.reportPath)
            : undefined,
        }
      })
  }

  private getSpawnStatus(sessionId: string): SessionSpawnStatus | null {
    const session = this.sessions.get(sessionId)
    if (!session) return null

    this.refreshParentSpawnHandoffFromChild(session)

    const parent = session.parentSessionId ? this.sessions.get(session.parentSessionId) : undefined
    const lifecycle = parent?.goalState?.orchestration?.subAgents.find(item => item.sessionId === session.id)
    const report = this.getReportFileState(lifecycle?.reportPath)
    const ready = isSpawnReportReady({
      reportExists: report.exists,
      reportSize: report.size,
      isProcessing: session.isProcessing,
      queueLength: session.messageQueue.length,
    })
    const failedHandoff = lifecycle?.status === 'needs_review' || lifecycle?.status === 'failed'
    const activityTimestamps = [session.lastMessageAt, lifecycle?.lastActivityAt, lifecycle?.updatedAt]
      .filter((value): value is number => typeof value === 'number')
    const lastActivityAt = session.isProcessing
      ? Date.now()
      : activityTimestamps.length > 0 ? Math.max(...activityTimestamps) : undefined
    const staleAfterMs = getSpawnActivityTimeoutMs(process.env.CRAFT_SPAWN_ACTIVITY_TIMEOUT_MS)
    const activityState = resolveSpawnActivityState({
      now: Date.now(),
      lastActivityAt,
      staleAfterMs,
      isProcessing: session.isProcessing,
      queueLength: session.messageQueue.length,
      reportReady: ready,
      failedLifecycle: failedHandoff,
      hasReportPath: Boolean(lifecycle?.reportPath),
      fallbackLifecycleStatus: lifecycle?.status ?? (session.parentSessionKind === 'spawn' ? 'started' : 'unknown'),
      restoredWithoutRuntime: session.restoredFromDisk === true
        && session.agent == null
        && !session.isProcessing
        && session.messageQueue.length === 0,
    })

    const handoffStatus = session.parentSessionKind !== 'spawn' ? 'not_applicable' : activityState.handoffStatus
    const parentAction = handoffStatus === 'not_applicable'
      ? 'not_applicable'
      : handoffStatus === 'ready'
        ? 'merge'
        : handoffStatus === 'pending'
          ? 'wait'
          : 'user_review'
    const takeoverAllowed = handoffStatus === 'missing' || handoffStatus === 'failed'

    return {
      sessionId: session.id,
      parentSessionId: session.parentSessionId,
      taskId: lifecycle?.taskId,
      lifecycleStatus: activityState.lifecycleStatus,
      isActive: session.agent != null,
      isProcessing: session.isProcessing,
      queueLength: session.messageQueue.length,
      userStatus: session.sessionStatus ?? 'todo',
      reportPath: lifecycle?.reportPath,
      reportPathExists: report.exists,
      reportSize: report.size,
      handoffStatus,
      parentAction,
      takeoverAllowed,
      lastActivityAt,
      idleMs: activityState.idleMs,
      staleAfterMs,
      isStale: activityState.isStale,
      briefPath: lifecycle?.briefPath,
    }
  }

  private getActiveSpawnHandoffCount(parentSessionId: string): number {
    return [...this.sessions.values()]
      .filter(session => session.parentSessionId === parentSessionId && session.parentSessionKind === 'spawn')
      .filter(session => {
        const status = this.getSpawnStatus(session.id)
        return Boolean(status && !status.isStale && (
          status.isProcessing
          || status.queueLength > 0
          || status.handoffStatus === 'pending'
        ))
      }).length
  }

  private readTenderStageBoardMaxConcurrency(managed: ManagedSession): number | undefined {
    if (managed.businessContext?.module !== 'tender') return undefined
    return readTenderStageBoardMaxConcurrency({
      workingDirectory: managed.workingDirectory,
      projectId: managed.businessContext.projectId,
      stageId: managed.businessContext.stageId,
    })
  }

  private evaluateSpawnMemoryGuard(): SpawnMemoryGuardDecision {
    const snapshot = this.runtimeMemoryProbe?.() ?? {
      mainRssBytes: process.memoryUsage().rss,
    }
    const limits = readSpawnMemoryGuardEnvLimits()
    const physicalMemoryBytes = snapshot.physicalMemoryBytes ?? totalmem()
    return decideSpawnMemoryGuard({
      mainRssBytes: snapshot.mainRssBytes,
      totalWorkingSetKb: snapshot.totalWorkingSetKb,
      totalPrivateKb: snapshot.totalPrivateKb,
      physicalMemoryBytes,
      platform: snapshot.platform ?? process.platform,
      mainRssLimitBytes: limits.mainRssLimitBytes,
      totalLimitKb: resolveSpawnTotalLimitKb({
        physicalMemoryBytes,
        explicitLimitKb: limits.explicitTotalLimitKb,
        memoryFraction: limits.memoryFraction,
      }),
    })
  }

  /** Soft memory gate shared by spawn_session and tender continueSession. */
  assertSpawnMemoryAvailable(): void {
    const decision = this.evaluateSpawnMemoryGuard()
    if (!decision.blocked) return
    sessionLog.warn(`Blocking spawn_session due to memory pressure: ${decision.reason}`)
    throw new Error(decision.message ?? `spawn_session blocked by memory guard (${decision.reason})`)
  }

  /**
   * Dispose idle agent backends (e.g. after OS sleep/wake). Processing sessions
   * are left alone; the next sendMessage will respawn a fresh subprocess.
   */
  async disposeIdleAgentRuntimes(reason = 'host resume'): Promise<number> {
    let disposed = 0
    for (const managed of this.sessions.values()) {
      if (managed.isProcessing || managed.messageQueue.length > 0) continue
      if (!managed.agent) continue
      try {
        await this.disposeManagedAgentRuntime(managed, reason)
        disposed += 1
      } catch (error) {
        sessionLog.warn(
          `Failed to dispose idle runtime for ${managed.id} (${reason}): ${error instanceof Error ? error.message : error}`,
        )
      }
    }
    if (disposed > 0) {
      sessionLog.info(`Disposed ${disposed} idle agent runtime(s) after ${reason}`)
    }
    return disposed
  }

  private getParentSpawnHandoffBarrierDecision(parent: ManagedSession): ParentSpawnHandoffBarrierContext {
    const tenderBarrier = resolveTenderStageParentBarrier({
      workingDirectory: parent.workingDirectory,
      parentSessionId: parent.id,
      businessContext: parent.businessContext,
    })
    if (tenderBarrier.action !== 'none') {
      const pendingSessionIds: string[] = []
      const reviewSessionIds = new Set(tenderBarrier.reviewSessionIds)
      const reportPaths = new Set(tenderBarrier.reportPaths)
      const markdownPaths = new Set(tenderBarrier.markdownPaths)
      const handoffArtifactPaths = new Set(tenderBarrier.handoffArtifactPaths)
      for (const sessionId of tenderBarrier.pendingSessionIds) {
        const runtime = this.getSpawnStatus(sessionId)
        if (!runtime) {
          pendingSessionIds.push(sessionId)
        } else if (runtime.handoffStatus === 'ready') {
          if (runtime.reportPath) {
            reportPaths.add(runtime.reportPath)
            handoffArtifactPaths.add(runtime.reportPath)
          }
          if (runtime.briefPath) {
            const markdownPath = readMarkdownPathFromBrief(runtime.briefPath)
            if (markdownPath) {
              markdownPaths.add(markdownPath)
              handoffArtifactPaths.add(markdownPath)
            }
            handoffArtifactPaths.add(runtime.briefPath)
          }
        } else if (runtime.handoffStatus === 'failed' || runtime.handoffStatus === 'missing') {
          reviewSessionIds.add(sessionId)
        } else {
          pendingSessionIds.push(sessionId)
        }
      }
      return {
        ...tenderBarrier,
        action: reviewSessionIds.size > 0
          ? 'review'
          : pendingSessionIds.length > 0
            ? 'wait'
            : 'resume',
        pendingSessionIds,
        reviewSessionIds: [...reviewSessionIds],
        reportPaths: [...reportPaths],
        markdownPaths: [...markdownPaths],
        handoffArtifactPaths: [...handoffArtifactPaths],
        source: 'tender_task_board',
      }
    }

    const orchestration = parent.goalState?.orchestration
    if (!orchestration) {
      return {
        action: 'none',
        pendingSessionIds: [],
        reviewSessionIds: [],
        reportPaths: [],
        markdownPaths: [],
        handoffArtifactPaths: [],
        source: 'none',
      }
    }
    const activeSubAgents = filterSupersededSubAgentHandoffs(orchestration.subAgents)
    const handoffStatuses = activeSubAgents.map(agent => {
      const runtime = this.getSpawnStatus(agent.sessionId)
      if (runtime) {
        return {
          sessionId: agent.sessionId,
          handoffStatus: runtime.handoffStatus,
          reportPath: runtime.reportPath ?? agent.reportPath,
          briefPath: runtime.briefPath ?? agent.briefPath,
        }
      }

      const report = this.getReportFileState(agent.reportPath)
      const persistedReady = (agent.status === 'handoff_received' || agent.status === 'completed')
        && report.exists
        && (report.size ?? 0) > 0
      return {
        sessionId: agent.sessionId,
        handoffStatus: persistedReady
          ? 'ready' as const
          : agent.status === 'needs_review' || agent.status === 'failed'
            ? 'failed' as const
            : 'missing' as const,
        reportPath: agent.reportPath,
        briefPath: agent.briefPath,
      }
    })

    const decision = resolveParentSpawnHandoffBarrier({
      requireStructuredHandoff: orchestration.policy.requireStructuredHandoff
        || activeSubAgents.some(agent => Boolean(agent.reportPath)),
      statuses: handoffStatuses,
    })
    const ready = handoffStatuses.filter((status) => status.handoffStatus === 'ready')
    const reportPaths = ready
      .map((status) => status.reportPath)
      .filter((path): path is string => Boolean(path))
    const markdownPaths = ready
      .map((status) => readMarkdownPathFromBrief(status.briefPath))
      .filter((path): path is string => Boolean(path))
    const handoffArtifactPaths = [
      ...reportPaths,
      ...markdownPaths,
      ...ready.map((status) => status.briefPath).filter((path): path is string => Boolean(path)),
    ].filter((path, index, all) => all.indexOf(path) === index && existsSync(path))
    return {
      ...decision,
      source: 'goal_orchestration',
      reportPaths,
      markdownPaths,
      handoffArtifactPaths,
    }
  }

  private enterSpawnHandoffWait(parent: ManagedSession, barrier: ParentSpawnHandoffBarrierContext): void {
    const firstWait = !parent.spawnHandoffWait
    const childSessionIds = [...barrier.pendingSessionIds, ...barrier.reviewSessionIds]
    const noticeKey = `${barrier.source}:${[...childSessionIds].sort().join(',')}`
    parent.spawnHandoffWait = {
      childSessionIds,
      startedAt: parent.spawnHandoffWait?.startedAt ?? Date.now(),
      resumeScheduled: false,
      source: barrier.source === 'tender_task_board' ? 'tender_task_board' : 'goal_orchestration',
      reportPaths: barrier.reportPaths,
      markdownPaths: barrier.markdownPaths,
      handoffArtifactPaths: barrier.handoffArtifactPaths,
      reviewNotified: parent.spawnHandoffWait?.reviewNotified,
    }

    if (firstWait && parent.lastSpawnHandoffNoticeKey !== noticeKey) {
      parent.lastSpawnHandoffNoticeKey = noticeKey
      const childCount = parent.spawnHandoffWait.childSessionIds.length
      const infoMessage: Message = {
        id: generateMessageId(),
        role: 'info',
        content: barrier.source === 'tender_task_board'
          ? `Waiting for ${childCount} tender batch handoff(s). The parent instruction is queued and will run after batch reports pass validation.`
          : `Waiting for ${childCount} structured child handoff(s). The parent is paused and will resume automatically after every child finishes.`,
        timestamp: this.monotonic(),
        infoLevel: 'info',
      }
      parent.messages.push(infoMessage)
      this.sendEvent({
        type: 'info',
        sessionId: parent.id,
        message: infoMessage.content,
        level: infoMessage.infoLevel,
        timestamp: infoMessage.timestamp,
      }, parent.workspace.id)
    }

    this.persistSession(parent)
    this.scheduleSpawnHandoffMonitor(parent)
  }

  /**
   * End the live parent model turn once structured work has been delegated.
   * The lightweight handoff monitor owns progress from this point; keeping the
   * model turn alive only causes repeated status-tool calls and unbounded memory
   * growth. A later runtime continuation resumes the parent after every report
   * is ready.
   */
  private scheduleParentPauseForSpawnHandoff(parent: ManagedSession): void {
    setImmediate(() => {
      const current = this.sessions.get(parent.id)
      if (current !== parent || !parent.spawnHandoffWait || !parent.isProcessing || !parent.agent) return

      sessionLog.info(`Yielding parent session ${parent.id} to the structured handoff monitor`)
      parent.agent.interruptForHandoff(AbortReason.SpawnHandoff)
      this.setProcessing(parent, false)
      parent.stopRequested = false

      void releaseBrowserOwnershipOnForcedStop(
        (sessionId) => this.getBrowserPaneManagerForSession(sessionId),
        parent.id,
      )
      this.sendEvent({
        type: 'complete',
        sessionId: parent.id,
        tokenUsage: parent.tokenUsage,
        hasUnread: parent.hasUnread,
      }, parent.workspace.id)
      this.persistSession(parent)
      this.scheduleIdleRuntimeDispose(parent)
    })
  }

  private clearSpawnHandoffWait(parent: ManagedSession): void {
    if (parent.spawnHandoffMonitorTimer) {
      clearTimeout(parent.spawnHandoffMonitorTimer)
      parent.spawnHandoffMonitorTimer = undefined
    }
    parent.spawnHandoffWait = undefined
  }

  private scheduleSpawnHandoffMonitor(parent: ManagedSession, delayMs = SPAWN_HANDOFF_MONITOR_INTERVAL_MS): void {
    if (!parent.spawnHandoffWait || parent.spawnHandoffMonitorTimer) return

    parent.spawnHandoffMonitorTimer = setTimeout(() => {
      parent.spawnHandoffMonitorTimer = undefined
      this.checkWaitingParentSpawnHandoffs(parent.id)
    }, delayMs)
    ;(parent.spawnHandoffMonitorTimer as { unref?: () => void }).unref?.()
  }

  private checkWaitingParentSpawnHandoffs(parentSessionId: string): void {
    const parent = this.sessions.get(parentSessionId)
    if (!parent?.spawnHandoffWait) return

    const decision = this.getParentSpawnHandoffBarrierDecision(parent)
    if (decision.action === 'wait') {
      parent.spawnHandoffWait.childSessionIds = decision.pendingSessionIds
      parent.spawnHandoffWait.reportPaths = decision.reportPaths
      parent.spawnHandoffWait.markdownPaths = decision.markdownPaths
      parent.spawnHandoffWait.handoffArtifactPaths = decision.handoffArtifactPaths
      this.scheduleSpawnHandoffMonitor(parent)
      return
    }
    if (decision.action === 'review') {
      this.pauseParentForSpawnHandoffReview(parent, decision.reviewSessionIds)
      return
    }
    if (decision.action !== 'resume') {
      this.clearSpawnHandoffWait(parent)
      if (!parent.isProcessing && parent.messageQueue.length > 0) {
        this.processNextQueuedMessage(parent.id)
      }
      return
    }

    if (parent.isProcessing) {
      this.scheduleSpawnHandoffMonitor(parent)
      return
    }
    if (parent.messageQueue.length > 0) {
      this.clearSpawnHandoffWait(parent)
      this.processNextQueuedMessage(parent.id)
      return
    }
    if (parent.spawnHandoffWait.source === 'tender_task_board') {
      if (parent.spawnHandoffWait.resumeScheduled) return
      parent.spawnHandoffWait.resumeScheduled = true
      const tenderReports = decision.reportPaths.map((path) => `- ${path}`).join('\n')
      const tenderMarkdown = decision.markdownPaths.map((path) => `- ${path}`).join('\n')
      const tenderArtifacts = decision.handoffArtifactPaths.map((path) => `- ${path}`).join('\n')
      const tenderPrompt = [
        '<tender-batches-ready>',
        'All tender batch subagents have finished and their reports passed runtime acceptance.',
        'Child deliverables are attached path-backed to this parent turn (JSON handoff + customer-facing Markdown + brief). Prefer the Markdown for customer-facing review; use JSON only for pack merge / machine checks.',
        'Do not repeat delegated analysis and do not rewrite or compress child Markdown — the runtime owns the deterministic pack merge.',
        'Accepted JSON reports:',
        tenderReports || '(No report paths were recorded.)',
        'Customer-facing Markdown:',
        tenderMarkdown || '(No markdown paths were recorded.)',
        'All attached handoff artifacts:',
        tenderArtifacts || '(No handoff artifact paths were recorded.)',
        'Then run the tender stage status/complete check for the current stage, surface any normalization warnings or unverified rates to the user for review, and continue the stage workflow.',
        '</tender-batches-ready>',
      ].join('\n')
      this.scheduleSpawnHandoffContinuation(parent, tenderPrompt, decision.handoffArtifactPaths)
      return
    }
    if (parent.spawnHandoffWait.resumeScheduled) return

    parent.spawnHandoffWait.resumeScheduled = true
    const reports = decision.reportPaths.map((path) => `- ${path}`).join('\n')
    const markdown = decision.markdownPaths.map((path) => `- ${path}`).join('\n')
    const artifacts = decision.handoffArtifactPaths.map((path) => `- ${path}`).join('\n')
    const prompt = [
      '<spawn-handoffs-ready>',
      'All delegated agents have finished and their structured handoffs are ready.',
      'Child deliverables are attached path-backed to this parent turn (JSON / Markdown / brief where available).',
      'Read and merge only the handoff artifacts listed below. Do not repeat delegated source analysis, calculations, searches, or child report writing.',
      'JSON / structured reports:',
      reports || '(No report paths were recorded.)',
      'Customer-facing Markdown:',
      markdown || '(No markdown paths were recorded.)',
      'All attached handoff artifacts:',
      artifacts || '(No handoff artifact paths were recorded.)',
      'Resolve any contradictions explicitly. If a handoff is incomplete or contradictory, pause for user review instead of substituting parent-generated data.',
      '</spawn-handoffs-ready>',
    ].join('\n')
    this.scheduleSpawnHandoffContinuation(parent, prompt, decision.handoffArtifactPaths)
  }

  private scheduleSpawnHandoffContinuation(
    parent: ManagedSession,
    prompt: string,
    handoffArtifactPaths: string[] = [],
  ): void {
    const iteration = parent.goalState?.iteration ?? 0
    const artifactPaths = [...handoffArtifactPaths]
    setImmediate(() => {
      this.runGoalContinuation(parent.id, prompt, iteration, 0, 'spawn_handoff', artifactPaths).catch(error => {
        sessionLog.error('spawn handoff continuation failed', {
          sessionId: parent.id,
          error: error instanceof Error ? error.message : String(error),
        })
        sessionRuntimeHooks.captureException(error, { errorSource: 'spawn-handoff-continuation', sessionId: parent.id })
        void this.onProcessingStopped(parent.id, 'error')
      })
    })
  }

  private pauseParentForSpawnHandoffReview(parent: ManagedSession, childSessionIds: string[]): void {
    this.clearSpawnHandoffWait(parent)
    const current = parent.goalState
    if (!current) {
      const reason = `Structured child handoff needs recovery: ${childSessionIds.join(', ')}. Retry the child session, continue with explicit missing-child gaps, or ask the user; do not fabricate child report files.`
      const infoMessage: Message = {
        id: generateMessageId(),
        role: 'info',
        content: reason,
        timestamp: this.monotonic(),
        infoLevel: 'warning',
      }
      parent.messages.push(infoMessage)
      this.persistSession(parent)
      this.sendEvent({
        type: 'info',
        sessionId: parent.id,
        message: reason,
        level: 'warning',
        timestamp: infoMessage.timestamp,
      }, parent.workspace.id)
      if (!parent.isProcessing && parent.messageQueue.length > 0) {
        this.processNextQueuedMessage(parent.id)
        return
      }
      this.sendEvent({
        type: 'complete',
        sessionId: parent.id,
        tokenUsage: parent.tokenUsage,
        hasUnread: parent.hasUnread,
      }, parent.workspace.id)
      this.scheduleIdleRuntimeDispose(parent)
      return
    }

    const now = Date.now()
    const pauseTransition = current.orchestration
      ? transitionOrchestrationPhase(current.orchestration, 'paused', { now })
      : undefined
    const nextGoalState: SessionGoalState = {
      ...current,
      status: 'needs_review',
      orchestration: pauseTransition?.ok ? pauseTransition.orchestration : current.orchestration,
      updatedAt: now,
    }
    parent.goalState = nextGoalState
    parent.agent?.updateSessionGoalState?.(nextGoalState)
    this.persistSession(parent)
    this.persistOrchestrationLedgerInBackground(parent)
    this.sendEvent({ type: 'goal_state_changed', sessionId: parent.id, goalState: nextGoalState }, parent.workspace.id)
    this.sendEvent({
      type: 'goal_needs_review',
      sessionId: parent.id,
      goalId: nextGoalState.id,
      goalState: nextGoalState,
      reason: `Structured child handoff needs recovery: ${childSessionIds.join(', ')}. Retry the child session, continue with explicit missing-child gaps, or ask the user; do not fabricate child report files.`,
    }, parent.workspace.id)
    if (!parent.isProcessing && parent.messageQueue.length > 0) {
      this.processNextQueuedMessage(parent.id)
      return
    }
    this.sendEvent({
      type: 'complete',
      sessionId: parent.id,
      tokenUsage: parent.tokenUsage,
      hasUnread: parent.hasUnread,
    }, parent.workspace.id)
    this.scheduleIdleRuntimeDispose(parent)
  }

  private refreshParentSpawnHandoffFromChild(child: ManagedSession): void {
    if (child.parentSessionKind !== 'spawn' || !child.parentSessionId) return

    const parent = this.sessions.get(child.parentSessionId)
    const orchestration = parent?.goalState?.orchestration
    if (!parent || !orchestration) return

    const lifecycle = orchestration.subAgents.find(item => item.sessionId === child.id)
    if (!lifecycle?.reportPath) return

    const now = Date.now()
    const report = this.getReportFileState(lifecycle.reportPath)
    const reportReady = isSpawnReportReady({
      reportExists: report.exists,
      reportSize: report.size,
      isProcessing: child.isProcessing,
      queueLength: child.messageQueue.length,
    })
    if (!reportReady) {
      const hasFinalAssistant = child.messages.some(message =>
        message.role === 'assistant'
        && !message.isIntermediate
        && message.content.trim().length > 0
      )
      const hasError = child.messages.some(message => message.role === 'error')
      const alreadyNeedsReview = lifecycle.status === 'needs_review' || lifecycle.status === 'failed'
      const childTurnFinished = !child.isProcessing && child.messageQueue.length === 0
      const activityTimestamps = [child.lastMessageAt, lifecycle.lastActivityAt, lifecycle.updatedAt]
        .filter((value): value is number => typeof value === 'number')
      const activityState = resolveSpawnActivityState({
        now,
        lastActivityAt: child.isProcessing
          ? now
          : activityTimestamps.length > 0 ? Math.max(...activityTimestamps) : undefined,
        staleAfterMs: getSpawnActivityTimeoutMs(process.env.CRAFT_SPAWN_ACTIVITY_TIMEOUT_MS),
        isProcessing: child.isProcessing,
        queueLength: child.messageQueue.length,
        reportReady: false,
        failedLifecycle: alreadyNeedsReview,
        hasReportPath: true,
        fallbackLifecycleStatus: lifecycle.status,
      })

      if (!alreadyNeedsReview && ((childTurnFinished && (hasFinalAssistant || hasError)) || activityState.isStale)) {
        const updatedOrchestration = markSubAgentHandoffNeedsReview(orchestration, {
          sessionId: child.id,
          now,
        })
        if (!updatedOrchestration || updatedOrchestration === orchestration) return

        parent.goalState = {
          ...parent.goalState!,
          orchestration: updatedOrchestration,
          updatedAt: updatedOrchestration.updatedAt,
        }
        parent.agent?.updateSessionGoalState?.(parent.goalState)
        this.persistSession(parent)
        this.persistOrchestrationLedgerInBackground(parent)
        this.sendEvent({
          type: 'goal_state_changed',
          sessionId: parent.id,
          goalState: parent.goalState,
        }, parent.workspace.id)
        this.scheduleSpawnHandoffMonitor(parent, 0)
      }
      return
    }

    const updatedOrchestration = markSubAgentHandoffReady(orchestration, {
      sessionId: child.id,
      reportPath: lifecycle.reportPath,
      reportSize: report.size,
      now,
    })
    if (!updatedOrchestration || updatedOrchestration === orchestration) return

    parent.goalState = {
      ...parent.goalState!,
      orchestration: updatedOrchestration,
      updatedAt: updatedOrchestration.updatedAt,
    }
    parent.agent?.updateSessionGoalState?.(parent.goalState)
    this.persistSession(parent)
    this.persistOrchestrationLedgerInBackground(parent)
    this.sendEvent({
      type: 'goal_state_changed',
      sessionId: parent.id,
      goalState: parent.goalState,
    }, parent.workspace.id)
    this.scheduleSpawnHandoffMonitor(parent, 0)
  }

  private getReportFileState(reportPath: string | undefined): { exists: boolean; size?: number } {
    if (!reportPath) return { exists: false }
    try {
      if (!existsSync(reportPath)) return { exists: false }
      const info = statSync(reportPath)
      return { exists: info.isFile(), size: info.size }
    } catch {
      return { exists: false }
    }
  }

  private getReportFileContent(reportPath: string | undefined): string | undefined {
    if (!reportPath) return undefined
    let descriptor: number | undefined
    try {
      descriptor = openSync(reportPath, 'r')
      const buffer = Buffer.alloc(48 * 1024)
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0)
      return buffer.toString('utf8', 0, bytesRead)
    } catch {
      return undefined
    } finally {
      if (descriptor !== undefined) closeSync(descriptor)
    }
  }

  /**
   * Set which session the user is actively viewing.
   * Called when user navigates to a session. Used to determine whether to mark
   * new messages as unread - if user is viewing, don't mark unread.
   */
  setActiveViewingSession(sessionId: string | null, workspaceId: string): void {
    if (sessionId) {
      this.activeViewingSession.set(workspaceId, sessionId)
      // When the user views a settled session, persist the latest read marker
      // even if hasUnread is already false. Older sessions can have hasUnread
      // cleared while lastReadMessageId is still missing, which makes legacy
      // unread checks come back after restart.
      const managed = this.sessions.get(sessionId)
      if (managed && !managed.isProcessing) {
        void this.markSessionRead(sessionId)
      }
    } else {
      this.activeViewingSession.delete(workspaceId)
    }
  }

  /**
   * Clear active viewing session for a workspace.
   * Called when all windows leave a workspace to ensure read/unread state is correct.
   */
  clearActiveViewingSession(workspaceId: string): void {
    this.activeViewingSession.delete(workspaceId)
  }

  /**
   * Check if a session is currently being viewed by the user
   */
  private isSessionBeingViewed(sessionId: string, workspaceId: string): boolean {
    return isSessionInsideViewedThread(
      sessionId,
      this.activeViewingSession.get(workspaceId),
      this.sessions,
    )
  }

  /**
   * Mark a session as read by setting lastReadMessageId and clearing hasUnread.
   * Called when user navigates to a session (and it's not processing).
   */
  async markSessionRead(sessionId: string): Promise<void> {
    if (!this.sessions.has(sessionId)) return

    let changed = false
    for (const threadSessionId of collectSessionThreadIds(sessionId, this.sessions.values())) {
      const managed = this.sessions.get(threadSessionId)
      if (!managed || managed.isProcessing) continue

      const lastFinalId = this.getLastFinalAssistantMessageId(managed.messages) ?? managed.lastFinalMessageId
      let dirty = false
      if (lastFinalId && managed.lastReadMessageId !== lastFinalId) {
        managed.lastReadMessageId = lastFinalId
        dirty = true
      }

      if (managed.hasUnread) {
        managed.hasUnread = false
        dirty = true
      }

      if (!dirty) continue
      changed = true
      this.pendingReadPersist.add(managed.id)
      void updateSessionMetadata(managed.workspace.rootPath, managed.id, {
        lastReadMessageId: managed.lastReadMessageId,
        hasUnread: managed.hasUnread,
      })
    }

    if (changed) this.emitUnreadSummaryChanged()
  }

  /**
   * Mark a session as unread by setting hasUnread flag.
   * Called when user manually marks a session as unread via context menu.
   */
  async markSessionUnread(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.hasUnread = true
      managed.lastReadMessageId = undefined
      // Persist to disk
      const workspaceRootPath = managed.workspace.rootPath
      await updateSessionMetadata(workspaceRootPath, sessionId, { hasUnread: true, lastReadMessageId: undefined })
      this.emitUnreadSummaryChanged()
    }
  }

  /**
   * Mark all non-hidden, non-archived sessions in a workspace as read.
   * Called from "Mark All Read" context menu on "All Sessions".
   */
  async markAllSessionsRead(workspaceId: string): Promise<void> {
    const updates: Promise<void>[] = []
    for (const managed of this.sessions.values()) {
      if (managed.workspace.id !== workspaceId) continue
      if (managed.hidden || managed.isArchived) continue
      if (managed.isProcessing) continue
      const metadataUpdates: { lastReadMessageId?: string; hasUnread?: boolean } = {}

      const lastFinalId = this.getLastFinalAssistantMessageId(managed.messages) ?? managed.lastFinalMessageId
      if (lastFinalId && managed.lastReadMessageId !== lastFinalId) {
        managed.lastReadMessageId = lastFinalId
        metadataUpdates.lastReadMessageId = lastFinalId
      }

      if (managed.hasUnread) {
        managed.hasUnread = false
        metadataUpdates.hasUnread = false
      }

      if (Object.keys(metadataUpdates).length === 0) continue

      updates.push(
        updateSessionMetadata(managed.workspace.rootPath, managed.id, metadataUpdates)
      )
    }
    if (updates.length > 0) {
      await Promise.all(updates)
      this.emitUnreadSummaryChanged()
    }
  }

  async renameSession(sessionId: string, name: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.name = name
      this.persistSession(managed)
      // Notify renderer of the name change
      this.sendEvent({ type: 'title_generated', sessionId, title: name }, managed.workspace.id)
      // Workaround: Bun's fs.watch({ recursive: true }) on Linux doesn't track
      // directories created after the watcher started.
      // https://github.com/oven-sh/bun/issues/15939
      const watcher = this.configWatchers.get(managed.workspace.rootPath)
      watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    }
  }

  /**
   * Regenerate the session title based on recent messages.
   * Uses the last few user messages to capture what the session has evolved into.
   * Automatically uses the same provider as the session (Claude or OpenAI).
   */
  async refreshTitle(sessionId: string): Promise<{ success: boolean; title?: string; error?: string }> {
    sessionLog.info(`refreshTitle called for session ${sessionId}`)
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`refreshTitle: Session ${sessionId} not found`)
      return { success: false, error: 'Session not found' }
    }

    // Ensure messages are loaded from disk (lazy loading support)
    await this.ensureMessagesLoaded(managed)

    // Select a spread of user messages (first, middle, last) to capture the session's purpose
    const allUserContents = managed.messages
      .filter((m) => m.role === 'user')
      .map((m) => m.content)
    const userMessages = selectSpreadMessages(allUserContents)

    sessionLog.info(`refreshTitle: Selected ${userMessages.length} spread messages from ${allUserContents.length} total`)

    if (userMessages.length === 0) {
      sessionLog.warn(`refreshTitle: No user messages found`)
      return { success: false, error: 'No user messages to generate title from' }
    }

    // Get the most recent assistant response
    const lastAssistantMsg = managed.messages
      .filter((m) => m.role === 'assistant' && !m.isIntermediate)
      .slice(-1)[0]

    const assistantResponse = lastAssistantMsg?.content ?? ''

    const titleLanguage = resolveTitleLanguageName()
    const titleOptions = { language: titleLanguage }
    sessionLog.info(`[refreshTitle] language at call time`, {
      sessionId,
      persistedUiLanguage: getPersistedUiLanguage() ?? null,
      resolvedLanguage: i18n.resolvedLanguage ?? null,
      titleLanguage: titleLanguage ?? null,
    })

    // Use existing agent or create temporary one
    let agent: AgentInstance | null = managed.agent
    let isTemporary = false

    if (!agent && managed.llmConnection) {
      try {
        const connection = getLlmConnection(managed.llmConnection)
        const resolvedMiniModel = connection ? (getMiniModel(connection) ?? connection.defaultModel) : undefined

        agent = createBackendFromConnection(managed.llmConnection, {
          workspace: managed.workspace,
          miniModel: resolvedMiniModel,
          session: {
            id: `title-${managed.id}`,
            workspaceRootPath: managed.workspace.rootPath,
            llmConnection: managed.llmConnection,
            createdAt: Date.now(),
            lastUsedAt: Date.now(),
          },
          isHeadless: true,
        }, buildBackendHostRuntimeContext()) as AgentInstance
        await agent.postInit()
        isTemporary = true
        sessionLog.info(`refreshTitle: Created temporary agent for session ${sessionId}`)
      } catch (error) {
        sessionLog.error(`refreshTitle: Failed to create temporary agent:`, error)
        return { success: false, error: 'Failed to create agent for title generation' }
      }
    }

    if (!agent) {
      sessionLog.warn(`refreshTitle: No agent and no connection for session ${sessionId}`)
      return { success: false, error: 'No agent available' }
    }

    sessionLog.info(`refreshTitle: Calling agent.regenerateTitle...`)


    // Notify renderer that title regeneration has started (for shimmer effect)
    managed.isAsyncOperationOngoing = true
    this.sendEvent({ type: 'async_operation', sessionId, isOngoing: true }, managed.workspace.id)
    // Keep legacy event for backward compatibility
    this.sendEvent({ type: 'title_regenerating', sessionId, isRegenerating: true }, managed.workspace.id)

    try {
      const title = await agent.regenerateTitle(userMessages, assistantResponse, titleOptions)
      sessionLog.info(`refreshTitle: regenerateTitle returned: ${title ? `"${title}"` : 'null'}`)
      if (title) {
        managed.name = title
        this.persistSession(managed)
        // title_generated will also clear isRegeneratingTitle via the event handler
        this.sendEvent({ type: 'title_generated', sessionId, title }, managed.workspace.id)
        sessionLog.info(`Refreshed title for session ${sessionId}: "${title}"`)
        return { success: true, title }
      }
      // Failed to generate - clear regenerating state
      this.sendEvent({ type: 'title_regenerating', sessionId, isRegenerating: false }, managed.workspace.id)
      return { success: false, error: 'Failed to generate title' }
    } catch (error) {
      // Error occurred - clear regenerating state
      this.sendEvent({ type: 'title_regenerating', sessionId, isRegenerating: false }, managed.workspace.id)
      const message = error instanceof Error ? error.message : 'Unknown error'
      sessionLog.error(`Failed to refresh title for session ${sessionId}:`, error)
      return { success: false, error: message }
    } finally {
      // Clean up temporary agent
      if (isTemporary && agent) {
        await disposeTemporaryAgentRuntime(agent, 'refreshTitle')
      }
      // Signal async operation end
      managed.isAsyncOperationOngoing = false
      this.sendEvent({ type: 'async_operation', sessionId, isOngoing: false }, managed.workspace.id)
    }
  }

  async optimizePrompt(sessionId: string, request: OptimizePromptRequest): Promise<OptimizePromptResult> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      throw new Error('Session not found')
    }

    const input = request.input.trim()
    if (!input) {
      throw new Error('Prompt is empty')
    }

    const workspaceConfig = loadWorkspaceConfig(managed.workspace.rootPath)
    const backendContext = resolveBackendContext({
      sessionConnectionSlug: managed.llmConnection,
      workspaceDefaultConnectionSlug: workspaceConfig?.defaults?.defaultLlmConnection,
      managedModel: request.model ?? managed.model,
    })
    const connection = backendContext.connection
    const connectionSlug = connection?.slug
    const selectedModel = request.model ?? managed.model ?? backendContext.resolvedModel
    const context: OptimizePromptRequest = {
      input,
      attachments: request.attachments,
      workingDirectory: request.workingDirectory ?? managed.workingDirectory,
      model: selectedModel,
      connectionName: request.connectionName ?? connection?.name,
    }
    const fallbackPrompt = createPromptOptimizationFallback(context)

    let agent: AgentInstance | null = managed.agent
    let isTemporary = false

    if (!agent && connectionSlug) {
      try {
        const resolvedMiniModel = selectedModel ?? (connection ? (getMiniModel(connection) ?? connection.defaultModel) : undefined)
        agent = createBackendFromConnection(connectionSlug, {
          workspace: managed.workspace,
          model: selectedModel,
          miniModel: resolvedMiniModel,
          session: {
            id: `prompt-optimize-${managed.id}`,
            workspaceRootPath: managed.workspace.rootPath,
            llmConnection: connectionSlug,
            createdAt: Date.now(),
            lastUsedAt: Date.now(),
          },
          isHeadless: true,
        }, buildBackendHostRuntimeContext()) as AgentInstance
        await agent.postInit()
        isTemporary = true
      } catch (error) {
        sessionLog.warn('optimizePrompt: failed to create temporary agent, using fallback:', error)
      }
    }

    try {
      if (!canQueryLlm(agent)) {
        sessionLog.warn('optimizePrompt: no model query backend available, using fallback', {
          sessionId,
          hasManagedAgent: !!managed.agent,
          connectionSlug,
          model: selectedModel,
        })
        return {
          optimizedPrompt: fallbackPrompt,
          changed: fallbackPrompt.trim() !== input,
          fallback: true,
        }
      }

      const instruction = buildPromptOptimizationInstruction(context)
      const queryResult = await agent.queryLlm({
        prompt: instruction,
        model: selectedModel,
        systemPrompt: '只输出优化后的提示词正文。不要解释，不要加标题说明，不要包裹代码块。',
        temperature: 0.2,
        maxTokens: 2400,
      })
      const modelResult = normalizeOptimizedPrompt(queryResult.text)
      const optimizedPrompt = modelResult || fallbackPrompt
      return {
        optimizedPrompt,
        changed: optimizedPrompt.trim() !== input,
        fallback: !modelResult,
      }
    } catch (error) {
      sessionLog.warn('optimizePrompt: model optimization failed, using fallback:', error)
      return {
        optimizedPrompt: fallbackPrompt,
        changed: fallbackPrompt.trim() !== input,
        fallback: true,
      }
    } finally {
      if (isTemporary && agent) {
        await disposeTemporaryAgentRuntime(agent, 'optimizePrompt')
      }
    }
  }

  async suggestKnowledgeBaseCategory(
    sessionId: string,
    request: SuggestKnowledgeBaseCategoryRequest
  ): Promise<SuggestKnowledgeBaseCategoryResult> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      throw new Error('Session not found')
    }

    const fileName = request.fileName.trim()
    if (!fileName) {
      throw new Error('File name is empty')
    }

    const fallbackCategory = buildKnowledgeBaseCategoryFallback({
      fileName,
      filePath: request.filePath,
      existingCategories: request.existingCategories,
    })

    const workspaceConfig = loadWorkspaceConfig(managed.workspace.rootPath)
    const backendContext = resolveBackendContext({
      sessionConnectionSlug: managed.llmConnection,
      workspaceDefaultConnectionSlug: workspaceConfig?.defaults?.defaultLlmConnection,
      managedModel: request.model ?? managed.model,
    })
    const connection = backendContext.connection
    const connectionSlug = connection?.slug
    const selectedModel = request.model ?? managed.model ?? backendContext.resolvedModel

    let agent: AgentInstance | null = managed.agent
    let isTemporary = false

    if (!agent && connectionSlug) {
      try {
        const resolvedMiniModel = selectedModel ?? (connection ? (getMiniModel(connection) ?? connection.defaultModel) : undefined)
        agent = createBackendFromConnection(connectionSlug, {
          workspace: managed.workspace,
          model: selectedModel,
          miniModel: resolvedMiniModel,
          session: {
            id: `kb-category-${managed.id}`,
            workspaceRootPath: managed.workspace.rootPath,
            llmConnection: connectionSlug,
            createdAt: Date.now(),
            lastUsedAt: Date.now(),
          },
          isHeadless: true,
        }, buildBackendHostRuntimeContext()) as AgentInstance
        await agent.postInit()
        isTemporary = true
      } catch (error) {
        sessionLog.warn('suggestKnowledgeBaseCategory: failed to create temporary agent, using fallback:', error)
      }
    }

    try {
      if (!canQueryLlm(agent)) {
        return { category: fallbackCategory, fallback: true }
      }

      const instruction = buildKnowledgeBaseCategorySuggestionInstruction({
        fileName,
        filePath: request.filePath,
        existingCategories: request.existingCategories,
        fallbackCategory,
      })
      const queryResult = await agent.queryLlm({
        prompt: instruction,
        model: selectedModel,
        systemPrompt: 'Return only compact JSON. No markdown fences. No explanation outside JSON.',
        temperature: 0.1,
        maxTokens: 600,
      })
      const suggestion = normalizeKnowledgeBaseCategorySuggestion(queryResult.text, fallbackCategory)
      return {
        category: suggestion.category,
        reason: suggestion.reason,
        fallback: false,
      }
    } catch (error) {
      sessionLog.warn('suggestKnowledgeBaseCategory: model suggestion failed, using fallback:', error)
      return { category: fallbackCategory, fallback: true }
    } finally {
      if (isTemporary && agent) {
        await disposeTemporaryAgentRuntime(agent, 'suggestKnowledgeBaseCategory')
      }
    }
  }

  /**
   * Update the working directory for a session.
   *
   * If no messages have been sent yet (no SDK interaction), also updates sdkCwd
   * so the SDK will use the new path for transcript storage. This prevents the
   * confusing "bash shell runs from a different directory" warning when the user
   * changes the working directory before their first message.
   */
  updateWorkingDirectory(sessionId: string, path: string): void {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      const validation = isValidWorkingDirectory(path)
      if (!validation.valid) {
        sessionLog.warn(`Session ${sessionId}: rejected working directory "${path}" — ${validation.reason}`)
        this.sendEvent({
          type: 'working_directory_error',
          sessionId,
          error: validation.reason!,
        }, managed.workspace.id)
        return
      }

      const lockDecision = getWorkingDirectoryLockDecision(managed.workingDirectory, path, {
        messages: managed.messages,
        messageCount: managed.messageCount,
        sdkSessionId: managed.sdkSessionId,
        hasAgent: !!managed.agent,
      })
      if (lockDecision.locked) {
        sessionLog.warn(`Session ${sessionId}: rejected working directory change "${managed.workingDirectory ?? '(none)'}" -> "${path}" — ${lockDecision.reason}`)
        this.sendEvent({
          type: 'working_directory_error',
          sessionId,
          error: lockDecision.reason ?? 'Working directory is locked for this session',
        }, managed.workspace.id)
        return
      }

      managed.workingDirectory = path
      void this.ensureProjectMemoryForWorkingDirectory(path, {
        sessionId: managed.id,
        businessContext: managed.businessContext,
      })

      // Invalidate filesystem caches that depend on working directory
      invalidateContextFileCache(path)
      invalidateSkillsCache()

      // Check if we can also update sdkCwd (safe if no SDK interaction yet)
      // Conditions: no messages sent AND no agent created yet (no SDK session)
      const shouldUpdateSdkCwd =
        managed.messages.length === 0 &&
        !managed.sdkSessionId &&
        !managed.agent

      if (shouldUpdateSdkCwd) {
        managed.sdkCwd = path
        sessionLog.info(`Session ${sessionId}: sdkCwd updated to ${path} (no prior interaction)`)
      }

      // Also update the agent's session config if agent exists
      if (managed.agent) {
        managed.agent.updateWorkingDirectory(path)
        // If agent exists but conditions still allow sdkCwd update (edge case),
        // update the agent's sdkCwd as well
        if (shouldUpdateSdkCwd) {
          managed.agent.updateSdkCwd(path)
        }
      }

      this.persistSession(managed)
      // Notify renderer of the working directory change
      this.sendEvent({ type: 'working_directory_changed', sessionId, workingDirectory: path }, managed.workspace.id)
    }
  }

  /**
   * Move a tender business session to another workflow stageId without creating
   * a new parent chat. Updates in-memory managed state, agent config, and disk.
   */
  async setBusinessContextStage(sessionId: string, stageId: string): Promise<boolean> {
    const managed = this.sessions.get(sessionId)
    if (managed?.businessContext?.module === 'tender') {
      const next = { ...managed.businessContext, stageId }
      managed.businessContext = next
      const agentSession = (managed.agent as { config?: { session?: { businessContext?: typeof next } } } | undefined)
        ?.config?.session
      if (agentSession) agentSession.businessContext = next
      await updateSessionMetadata(managed.workspace.rootPath, sessionId, { businessContext: next })
      return true
    }
    const workspaceRoot = managed?.workspace.rootPath
      ?? [...this.sessions.values()][0]?.workspace.rootPath
    if (!workspaceRoot) return false
    const updated = await setSessionBusinessStage(workspaceRoot, sessionId, stageId)
    return Boolean(updated)
  }

  /**
   * Update the model for a session
   * Pass null to clear the session-specific model (will use global config)
   * @param connection - Optional LLM connection slug. If the session is idle,
   * cross-connection switches are allowed and rebuild the backend runtime.
   */
  async updateSessionModel(sessionId: string, workspaceId: string, model: string | null, connection?: string): Promise<void> {
    sessionLog.info(`[updateSessionModel] sessionId=${sessionId}, model=${model}, connection=${connection}`)
    const managed = this.sessions.get(sessionId)
    if (managed) {
      await this.ensureMessagesLoaded(managed)

      const wsConfig = loadWorkspaceConfig(managed.workspace.rootPath)
      const currentConnection = resolveSessionConnection(managed.llmConnection, wsConfig?.defaults?.defaultLlmConnection)
      const requestedConnection = connection ? resolveSessionConnection(connection, undefined) : null
      const currentConnectionSlug = currentConnection?.slug ?? managed.llmConnection
      const isChangingConnection = Boolean(connection && connection !== currentConnectionSlug)

      if (connection && !requestedConnection) {
        throw new Error(`LLM connection not found: ${connection}`)
      }

      if (managed.isProcessing || managed.agent?.isProcessing()) {
        throw new Error('Cannot change model while the session is running. Stop the current response first, then switch models.')
      }

      const targetConnection = requestedConnection ?? currentConnection
      if (!connectionAllowsModel(targetConnection, model)) {
        throw new Error('Selected model is not configured on the active LLM connection.')
      }

      const switchCarryoverContext = isChangingConnection
        ? this.buildRuntimeSwitchCarryoverContext(
            managed,
            currentConnection?.name ?? currentConnectionSlug ?? 'previous connection',
            requestedConnection?.name ?? connection ?? 'new connection',
          )
        : null

      if (isChangingConnection) {
        if (managed.agent) {
          await this.disposeManagedAgentRuntime(managed, 'llm connection changed')
        }

        managed.llmConnection = connection
        managed.connectionLocked = true
        managed.sdkSessionId = undefined
        managed.branchFromSdkSessionId = undefined
        managed.branchFromSdkCwd = undefined
        managed.branchFromSdkTurnId = undefined

        if (switchCarryoverContext) {
          managed.transferredSessionSummary = switchCarryoverContext
          managed.transferredSessionSummaryApplied = false
        }
      }

      managed.model = model ?? undefined

      this.persistSession(managed)
      await this.flushSession(managed.id)

      // Update agent model if it already exists (takes effect on next query)
      if (managed.agent && !isChangingConnection) {
        // Fallback chain: session model > workspace default > connection default
        const sessionConn = resolveSessionConnection(managed.llmConnection, wsConfig?.defaults?.defaultLlmConnection)
        const effectiveModel = model ?? wsConfig?.defaults?.model ?? sessionConn?.defaultModel!
        sessionLog.info(`[updateSessionModel] Calling agent.setModel(${effectiveModel}) [agent exists=${!!managed.agent}, connectionLocked=${managed.connectionLocked}]`)
        managed.agent.setModel(effectiveModel)
      } else {
        sessionLog.info(`[updateSessionModel] No agent yet, model will apply on next agent creation`)
      }
      // Notify renderer of the model change
      this.sendEvent({ type: 'session_model_changed', sessionId, model }, managed.workspace.id)
      if (isChangingConnection && connection) {
        this.sendEvent({
          type: 'connection_changed',
          sessionId,
          connectionSlug: connection,
          supportsBranching: resolveSupportsBranching(managed),
        }, managed.workspace.id)
      }
      sessionLog.info(`Session ${sessionId} model updated to: ${model ?? '(global config)'}`)
    }
  }

  private buildRuntimeSwitchCarryoverContext(
    managed: ManagedSession,
    previousConnectionName: string,
    nextConnectionName: string,
  ): string | null {
    const messages = managed.messages
      .filter(m => (m.role === 'user' || m.role === 'assistant') && !m.isIntermediate)
      .slice(-12)

    if (messages.length === 0) return null

    const formatted = messages.map((message) => {
      const role = message.role === 'user' ? 'User' : 'Assistant'
      const content = message.content.length > 1200
        ? `${message.content.slice(0, 1200)}...[truncated]`
        : message.content
      return `[${role}]: ${content}`
    }).join('\n\n')

    return [
      `The user switched this existing conversation from ${previousConnectionName} to ${nextConnectionName}.`,
      'Continue from the prior conversation below. Preserve decisions, constraints, open tasks, project paths, and current working assumptions.',
      formatted,
    ].join('\n\n')
  }

  /**
   * Update the content of a specific message in a session
   * Used by preview window to save edited content back to the original message
   */
  updateMessageContent(sessionId: string, messageId: string, content: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`Cannot update message: session ${sessionId} not found`)
      return
    }

    const message = managed.messages.find(m => m.id === messageId)
    if (!message) {
      sessionLog.warn(`Cannot update message: message ${messageId} not found in session ${sessionId}`)
      return
    }

    // Update the message content
    message.content = content
    // Persist the updated session
    this.persistSession(managed)
    sessionLog.info(`Updated message ${messageId} content in session ${sessionId}`)
  }

  /**
   * Add an annotation to a message and persist the session.
   */
  addMessageAnnotation(sessionId: string, messageId: string, annotation: NonNullable<Message['annotations']>[number]): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`Cannot add annotation: session ${sessionId} not found`)
      return
    }

    const message = managed.messages.find(m => m.id === messageId)
    if (!message) {
      sessionLog.warn(`Cannot add annotation: message ${messageId} not found in session ${sessionId}`)
      return
    }

    if (!annotation?.id || !annotation?.target?.selectors?.length) {
      sessionLog.warn(`Cannot add annotation: invalid annotation payload for message ${messageId}`)
      return
    }

    if (annotation.target.source.messageId !== messageId) {
      sessionLog.warn(`Cannot add annotation: target source.messageId mismatch (${annotation.target.source.messageId} !== ${messageId})`)
      return
    }

    const safeAnnotation: NonNullable<Message['annotations']>[number] = {
      ...annotation,
      schemaVersion: 1,
      target: {
        ...annotation.target,
        source: {
          ...annotation.target.source,
          sessionId,
          messageId,
        },
      },
    }

    const annotationBytes = Buffer.byteLength(JSON.stringify(safeAnnotation), 'utf8')
    if (annotationBytes > MAX_ANNOTATION_JSON_BYTES) {
      sessionLog.warn(`Cannot add annotation: payload too large (${annotationBytes} bytes > ${MAX_ANNOTATION_JSON_BYTES}) on message ${messageId}`)
      return
    }

    const existing = message.annotations ?? []
    if (existing.some(a => a.id === safeAnnotation.id)) {
      sessionLog.warn(`Cannot add annotation: duplicate annotation id ${safeAnnotation.id} on message ${messageId}`)
      return
    }

    if (existing.length >= MAX_ANNOTATIONS_PER_MESSAGE) {
      sessionLog.warn(`Cannot add annotation: per-message limit reached (${MAX_ANNOTATIONS_PER_MESSAGE}) on message ${messageId}`)
      return
    }

    message.annotations = [...existing, safeAnnotation]
    this.persistSession(managed)
    this.sendEvent({ type: 'message_annotations_updated', sessionId, messageId, annotations: message.annotations }, managed.workspace.id)
  }

  /**
   * Patch an existing annotation on a message.
   */
  updateMessageAnnotation(
    sessionId: string,
    messageId: string,
    annotationId: string,
    patch: Partial<NonNullable<Message['annotations']>[number]>
  ): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`Cannot update annotation: session ${sessionId} not found`)
      return
    }

    const message = managed.messages.find(m => m.id === messageId)
    if (!message) {
      sessionLog.warn(`Cannot update annotation: message ${messageId} not found in session ${sessionId}`)
      return
    }

    const existing = message.annotations ?? []
    const idx = existing.findIndex(a => a.id === annotationId)
    if (idx === -1) {
      sessionLog.warn(`Cannot update annotation: annotation ${annotationId} not found on message ${messageId}`)
      return
    }

    if (patch.target?.source?.messageId && patch.target.source.messageId !== messageId) {
      sessionLog.warn(`Cannot update annotation: target source.messageId mismatch in patch (${patch.target.source.messageId} !== ${messageId})`)
      return
    }

    if (patch.target?.selectors && patch.target.selectors.length === 0) {
      sessionLog.warn(`Cannot update annotation: empty selectors patch for annotation ${annotationId} on message ${messageId}`)
      return
    }

    const current = existing[idx]!
    const updated = {
      ...current,
      ...patch,
      id: current.id,
      schemaVersion: current.schemaVersion,
      target: patch.target
        ? {
            ...current.target,
            ...patch.target,
            source: {
              ...current.target.source,
              ...(patch.target.source ?? {}),
              sessionId,
              messageId,
            },
          }
        : {
            ...current.target,
            source: {
              ...current.target.source,
              sessionId,
              messageId,
            },
          },
      updatedAt: Date.now(),
    }

    const updatedBytes = Buffer.byteLength(JSON.stringify(updated), 'utf8')
    if (updatedBytes > MAX_ANNOTATION_JSON_BYTES) {
      sessionLog.warn(`Cannot update annotation: payload too large (${updatedBytes} bytes > ${MAX_ANNOTATION_JSON_BYTES}) for annotation ${annotationId} on message ${messageId}`)
      return
    }

    const next = [...existing]
    next[idx] = updated
    message.annotations = next
    this.persistSession(managed)
    this.sendEvent({ type: 'message_annotations_updated', sessionId, messageId, annotations: message.annotations }, managed.workspace.id)
  }

  /**
   * Remove an annotation from a message and persist the session.
   */
  removeMessageAnnotation(sessionId: string, messageId: string, annotationId: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`Cannot remove annotation: session ${sessionId} not found`)
      return
    }

    const message = managed.messages.find(m => m.id === messageId)
    if (!message) {
      sessionLog.warn(`Cannot remove annotation: message ${messageId} not found in session ${sessionId}`)
      return
    }

    const existing = message.annotations ?? []
    if (!existing.some(a => a.id === annotationId)) {
      sessionLog.warn(`Cannot remove annotation: annotation ${annotationId} not found on message ${messageId}`)
      return
    }

    message.annotations = existing.filter(a => a.id !== annotationId)
    this.persistSession(managed)
    this.sendEvent({ type: 'message_annotations_updated', sessionId, messageId, annotations: message.annotations }, managed.workspace.id)
  }

  async deleteSession(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`Cannot delete session: ${sessionId} not found`)
      return
    }

    // Get workspace slug before deleting
    const workspaceRootPath = managed.workspace.rootPath

    // If processing is in progress, force-abort via Query.close() and wait for cleanup
    if (managed.isProcessing && managed.agent) {
      managed.agent.forceAbort(AbortReason.UserStop)
      // Brief wait for the query to finish tearing down before we delete session files.
      // Prevents file corruption from overlapping writes during rapid delete operations.
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    // Revoke share if session was shared (prevent orphaned viewer copies)
    if (managed.sharedId) {
      try {
        const { VIEWER_URL } = await import('@craft-agent/shared/branding')
        const response = await fetch(
          `${VIEWER_URL}/s/api/${managed.sharedId}`,
          { method: 'DELETE', signal: AbortSignal.timeout(5000) }
        )
        if (!response.ok) {
          sessionLog.warn(`Failed to revoke share for ${sessionId}: HTTP ${response.status}`)
        } else {
          sessionLog.info(`Revoked share for deleted session ${sessionId}`)
        }
      } catch (error) {
        sessionLog.warn(`Failed to revoke share for ${sessionId}:`, error)
      }
    }

    // Clean up delta flush timers to prevent orphaned timers
    const timer = this.deltaFlushTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      this.deltaFlushTimers.delete(sessionId)
    }
    this.pendingDeltas.delete(sessionId)
    this.clearAdminRememberApprovalsForSession(sessionId)
    this.clearPendingPermissionRequestsForSession(sessionId)
    this.clearSpawnHandoffWait(managed)

    // Cancel any pending persistence write (session is being deleted, no need to save)
    sessionPersistenceQueue.cancel(sessionId)

    // Clean up session-scoped tool callbacks to prevent memory accumulation
    unregisterSessionScopedToolCallbacks(sessionId)

    // Destroy browser instances bound to this session
    const sessionBpm = this.getBrowserPaneManagerForSession(sessionId)
    if (sessionBpm) {
      sessionBpm.destroyForSession(sessionId)
    }
    // Drop the per-session remote bridge + host-client pin on destroy.
    this.remoteBpms.delete(sessionId)
    this.browserHostByCanvas.delete(sessionId)

    // Dispose agent/runtime to clean up SDK subprocesses, ConfigWatchers,
    // event listeners, MCP connections, and pool servers.
    await this.disposeManagedAgentRuntime(managed, 'delete session')

    // Cancel any pending source-activation auto-retry timer (craft-agents-oss#804).
    if (managed.autoRetryTimer) {
      clearTimeout(managed.autoRetryTimer)
      managed.autoRetryTimer = undefined
    }
    managed.autoRetryPending = undefined

    this.sessions.delete(sessionId)

    // Clean up session metadata in AutomationSystem (prevents memory leak)
    const automationSystem = this.automationSystems.get(workspaceRootPath)
    if (automationSystem) {
      automationSystem.removeSessionMetadata(sessionId)
    }

    // Delete from disk too
    deleteStoredSession(workspaceRootPath, sessionId)

    // Notify all windows for this workspace that the session was deleted
    this.sendEvent({ type: 'session_deleted', sessionId }, managed.workspace.id)
    this.emitUnreadSummaryChanged()

    // Clean up attachments directory (handled by deleteStoredSession for workspace-scoped storage)
    sessionLog.info(`Deleted session ${sessionId}`)
  }

  async sendMessage(
    sessionId: string,
    message: string,
    attachments?: FileAttachment[],
    storedAttachments?: StoredAttachment[],
    options?: SendMessageOptions,
    existingMessageId?: string,
    _isAuthRetry?: boolean,
    /**
     * Internal hook fired after the user message has been pushed to
     * `managed.messages` and persisted to disk, but before the model-streaming
     * work begins. The RPC handler uses this to send a synchronous "accepted"
     * ack to the client so a crash mid-stream doesn't lose the user message
     * (#616). Pre-persist errors still reject the outer promise as before.
     */
    onAck?: (messageId: string) => void,
    /**
     * Optional transport context. The `sessions.sendMessage` RPC handler passes
     * `{ callerClientId: ctx.clientId }` so the SM can pin the desktop client
     * that should host this session's browser tools. Pass undefined when calling
     * directly (tests, intra-server flows) to leave the existing pin in place.
     */
    rpcContext?: { callerClientId?: string },
  ): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      throw new Error(`Session ${sessionId} not found`)
    }
    await this.ensureProjectMemoryForWorkingDirectory(managed.workingDirectory, {
      sessionId: managed.id,
      businessContext: managed.businessContext,
    })
    this.setLastMessageClientId(sessionId, rpcContext?.callerClientId)

    // Source-activation auto-retry dedup (craft-agents-oss#804). When the server
    // has just scheduled or committed a "[<slug> activated]" retry, drop a matching
    // duplicate that arrives from a legacy renderer still running the client-side
    // auto_retry. The first matching caller wins (server timer or legacy RPC,
    // whichever arrives first), subsequent matching calls within the deadline drop.
    if (claimAutoRetryPending(managed, message) === 'drop') {
      sessionLog.info(`sendMessage: dropped duplicate source-activation retry for ${sessionId}`)
      return
    }

    // Clear any pending plan execution state when a new user message is sent.
    // This acts as a safety valve - if the user moves on, we don't want to
    // auto-execute an old plan later.
    await clearStoredPendingPlanExecution(managed.workspace.rootPath, sessionId)

    // Ensure messages are loaded before we try to add new ones
    await this.ensureMessagesLoaded(managed)
    managed.restoredFromDisk = false
    this.captureUserQualityFeedback(managed, message)

    // If currently processing, behavior depends on the connection's
    // `midStreamBehavior` (resolved via {@link resolveMidStreamBehavior},
    // defaults to provider-appropriate value):
    //
    // - 'steer': try to deliver into the in-flight turn. Pi steers natively;
    //   Claude emulates via PreToolUse hook. If `redirect()` returns false
    //   (Claude with no live query, or backend can't steer), the backend has
    //   already called forceAbort(Redirect) and we queue for replay.
    // - 'queue': hold the message untouched; the current turn keeps running
    //   to natural completion; replay as a new turn afterwards. NO call to
    //   `agent.redirect()`, NO forceAbort, NO interruption.
    if (managed.isProcessing) {
      const connection = resolveSessionConnection(managed.llmConnection, undefined)
      // Fallback to 'steer' when no connection is resolvable — preserves
      // today's exact behavior (call redirect, take whatever it returns).
      const behavior = connection ? resolveMidStreamBehavior(connection) : 'steer'

      const agent = managed.agent
      let steered = false
      if (behavior === 'steer') {
        steered = agent?.redirect(message) ?? false
      }
      // For 'queue': skip redirect entirely. The current turn is undisturbed.

      sessionLog.info('mid-stream send', {
        sessionId,
        behavior,
        steered,
        queueLengthBefore: managed.messageQueue.length,
        backend: agent ? agent.constructor.name : 'none',
        connectionSlug: connection?.slug,
      })

      // Create user message for UI
      const userMessage: Message = {
        id: generateMessageId(),
        role: 'user',
        content: message,
        timestamp: this.monotonic(),
        attachments: storedAttachments,
        badges: options?.badges,
      }
      managed.messages.push(userMessage)

      // Emit to UI — 'accepted' iff a steer succeeded; 'queued' otherwise
      // (covers both queue-direct and queue-after-abort paths).
      this.sendEvent({
        type: 'user_message',
        sessionId,
        message: userMessage,
        status: steered ? 'accepted' : 'queued',
        optimisticMessageId: options?.optimisticMessageId
      }, managed.workspace.id)

      if (!steered) {
        // Push for FIFO replay on next onProcessingStopped tick. Same shape
        // for both queue-direct (current turn still running) and
        // queue-after-abort (backend already aborted) — the replay path in
        // processNextQueuedMessage is identical.
        managed.messageQueue.push({ message, attachments, storedAttachments, options, messageId: userMessage.id, optimisticMessageId: options?.optimisticMessageId })
        managed.wasInterrupted = true
      }

      this.persistSession(managed)
      // Force a synchronous flush so the user message is genuinely on disk
      // before we tell the renderer "accepted" — `persistSession` only
      // enqueues with a 500ms debounce. (#616 reliability fix.)
      await this.flushSession(managed.id)
      onAck?.(userMessage.id)
      return
    }

    // Add user message with stored attachments for persistence
    // Skip if existingMessageId is provided (message was already created when queued)
    let userMessage: Message
    if (existingMessageId) {
      // Find existing message (already added when queued)
      userMessage = managed.messages.find(m => m.id === existingMessageId)!
      if (!userMessage) {
        throw new Error(`Existing message ${existingMessageId} not found`)
      }
    } else {
      // Create new message
      userMessage = {
        id: generateMessageId(),
        role: 'user',
        content: message,
        timestamp: this.monotonic(),
        attachments: storedAttachments, // Include for persistence (has thumbnailBase64)
        badges: options?.badges,  // Include content badges (sources, skills with embedded icons)
      }
      managed.messages.push(userMessage)

      // Update lastMessageRole for badge display
      managed.lastMessageRole = 'user'

      // Persist + flush before announcing — the user message must be
      // genuinely on disk before we tell the renderer "accepted", and
      // `persistSession` is debounced (500ms). #616.
      this.persistSession(managed)
      await this.flushSession(managed.id)
      onAck?.(userMessage.id)

      // Emit user_message event so UI can confirm the optimistic message
      this.sendEvent({
        type: 'user_message',
        sessionId,
        message: userMessage,
        status: 'accepted',
        optimisticMessageId: options?.optimisticMessageId
      }, managed.workspace.id)

      // If this is the first user message and no title exists, set one immediately
      // AI generation will enhance it later, but we always have a title from the start
      // Automation sessions (triggeredBy set) already have a title and skip AI generation entirely
      const isFirstUserMessage = managed.messages.filter(m => m.role === 'user').length === 1
      if (isFirstUserMessage && !managed.name && !managed.triggeredBy) {
        // Replace bracket mentions with their display labels (e.g. [skill:ws:commit] -> "Commit")
        // so titles show human-readable names instead of raw IDs
        let titleSource = message
        if (options?.badges) {
          for (const badge of options.badges) {
            if (badge.rawText && badge.label) {
              titleSource = titleSource.replace(badge.rawText, badge.label)
            }
          }
        }
        // Sanitize: strip any remaining bracket mentions, XML blocks, tags
        const sanitized = sanitizeForTitle(titleSource)
        const initialTitle = sanitized.slice(0, 50) + (sanitized.length > 50 ? '…' : '')
        managed.name = initialTitle
        this.persistSession(managed)
        // Flush immediately so disk is authoritative before notifying renderer
        await this.flushSession(managed.id)
        this.sendEvent({
          type: 'title_generated',
          sessionId,
          title: initialTitle,
        }, managed.workspace.id)

        // Generate AI title asynchronously using agent's SDK
        // (waits briefly for agent creation if needed)
        this.generateTitle(managed, message)
      }

      this.maybeInitializeGoalStateForUserMessage(managed, message, storedAttachments, options)
    }

    const spawnBarrier = this.getParentSpawnHandoffBarrierDecision(managed)
    const isQueuedReviewRecovery = Boolean(existingMessageId) && spawnBarrier.action === 'review'
    const shouldQueueForSpawnBarrier = spawnBarrier.action === 'wait'
      || (spawnBarrier.action === 'review' && !isQueuedReviewRecovery)
    if (shouldQueueForSpawnBarrier) {
      userMessage.isQueued = true
      if (!managed.messageQueue.some((queued) => queued.messageId === userMessage.id)) {
        managed.messageQueue.push({
          message,
          attachments,
          storedAttachments,
          options,
          messageId: userMessage.id,
          optimisticMessageId: options?.optimisticMessageId,
        })
      }
      this.enterSpawnHandoffWait(managed, spawnBarrier)
      this.sendEvent({
        type: 'user_message',
        sessionId,
        message: userMessage,
        status: 'queued',
        optimisticMessageId: options?.optimisticMessageId,
      }, managed.workspace.id)
      this.persistSession(managed)
      await this.flushSession(managed.id)
      return
    }
    if (isQueuedReviewRecovery && managed.spawnHandoffWait) {
      // This is the explicit user recovery message replayed after a child failed.
      // Re-queueing it behind the same review barrier creates an infinite loop.
      this.clearSpawnHandoffWait(managed)
    }

    // Evaluate auto-label rules against the user message (common path for both
    // fresh and queued messages). Scans regex patterns configured on labels,
    // then merges any new matches into the session's label array.
    try {
      const labelTree = listLabels(managed.workspace.rootPath)
      const autoMatches = evaluateAutoLabels(message, labelTree)

      if (autoMatches.length > 0) {
        const existingLabels = managed.labels ?? []
        const newEntries = autoMatches
          .map(m => `${m.labelId}::${m.value}`)
          .filter(entry => !existingLabels.includes(entry))

        if (newEntries.length > 0) {
          managed.labels = [...existingLabels, ...newEntries]
          this.persistSession(managed)
          this.sendEvent({
            type: 'labels_changed',
            sessionId,
            labels: managed.labels,
          }, managed.workspace.id)
        }
      }
    } catch (e) {
      sessionLog.warn(`Auto-label evaluation failed for session ${sessionId}:`, e)
    }

    managed.lastMessageAt = Date.now()
    this.setProcessing(managed, true)
    managed.streamingText = ''
    managed.streamingTurnId = undefined
    managed.processingGeneration++
    managed.toolRecoveryRuntime = createToolRecoveryRuntime()
    managed.toolRecoveryInputs.clear()
    managed.turnStartFinalMessageId = this.getLastFinalAssistantMessageId(managed.messages)

    // Reset auth retry flag for this new message (allows one retry per message)
    // IMPORTANT: Skip reset if this is an auth retry call - the flag is already true
    // and resetting it would allow infinite retry loops
    // Note: authRetryInProgress is NOT reset here - it's managed by the retry logic
    if (!_isAuthRetry) {
      managed.authRetryAttempted = false
    }

    const qualityMode = normalizeSendDocumentQualityMode(options?.documentQualityMode)
      ?? managed.goalState?.taskContract?.documentQualityMode
    const genre = managed.goalState?.taskContract?.documentPlan?.editorialProfile?.genre
    const attached = attachWritingSkillToSend({
      message,
      skillSlugs: options?.skillSlugs ?? [],
      documentQualityMode: qualityMode,
      genre,
      module: managed.businessContext?.module,
      loadSkill: (slug) => loadSkillBySlug(managed.workspace.rootPath, slug, managed.workingDirectory),
    })
    message = attached.message
    options = { ...options, skillSlugs: attached.skillSlugs }
    if (
      attached.missing
      && (qualityMode === 'professional_document' || qualityMode === 'strict_delivery' || qualityMode === 'multi_agent_deep')
    ) {
      this.sendEvent({
        type: 'info',
        sessionId,
        message: i18n.t('chat.writingSkillUnavailable'),
        level: 'info',
      }, managed.workspace.id)
    }

    // Store message/attachments for potential retry after auth refresh
    // (SDK subprocess caches token at startup, so if it expires mid-session,
    // we need to recreate the agent and retry the message)
    managed.lastSentMessage = message
    managed.lastSentAttachments = attachments
    managed.lastSentStoredAttachments = storedAttachments
    managed.lastSentOptions = options

    // Capture the generation to detect if a new request supersedes this one.
    // This prevents the finally block from clobbering state when a follow-up message arrives.
    const myGeneration = managed.processingGeneration

    // Pre-enable sources required by invoked skills (Issue #249)
    // This eliminates the two-turn penalty where the agent discovers missing sources at runtime.
    // Uses targeted loadSkillBySlug() instead of loadAllSkills() to avoid O(N) filesystem scans.
    if (options?.skillSlugs?.length) {
      try {
        const workspaceRoot = managed.workspace.rootPath

        const requiredSources = new Set<string>()
        for (const slug of options.skillSlugs) {
          const skill = loadSkillBySlug(workspaceRoot, slug, managed.workingDirectory)
          if (skill?.metadata.requiredSources) {
            for (const src of skill.metadata.requiredSources) {
              requiredSources.add(src)
            }
          }
        }

        if (requiredSources.size > 0) {
          const currentSlugs = new Set(managed.enabledSourceSlugs || [])
          const toEnable: string[] = []
          const skipped: string[] = []
          const candidateSlugs = Array.from(requiredSources)
          const loadedSources = this.getSourcesBySlugsForSession(managed, candidateSlugs)
          const usableSources = new Set(
            loadedSources
              .filter(isSourceUsable)
              .map(source => source.config.slug)
          )

          for (const srcSlug of candidateSlugs) {
            if (currentSlugs.has(srcSlug)) continue
            if (usableSources.has(srcSlug)) {
              toEnable.push(srcSlug)
            } else {
              skipped.push(srcSlug)
            }
          }

          if (skipped.length > 0) {
            sessionLog.warn(`Skill requires sources that are not usable (missing or unauthenticated): ${skipped.join(', ')}`)
          }

          if (toEnable.length > 0) {
            managed.enabledSourceSlugs = [...(managed.enabledSourceSlugs || []), ...toEnable]
            sessionLog.info(`Pre-enabled sources for skill invocation: ${toEnable.join(', ')}`)
            this.syncLiveSourceBoundary(managed)
            this.persistSession(managed)
            this.sendEvent({
              type: 'sources_changed',
              sessionId,
              enabledSourceSlugs: managed.enabledSourceSlugs,
            }, managed.workspace.id)
          }
        }
      } catch (e) {
        sessionLog.warn(`Failed to pre-enable skill sources for session ${sessionId}:`, e)
      }
    }

    // Start perf span for entire sendMessage flow
    const sendSpan = perf.span('session.sendMessage', { sessionId })

    const workspaceRootPath = managed.workspace.rootPath
    const enabledSlugs = managed.enabledSourceSlugs ?? []
    const hasSources = enabledSlugs.length > 0
    // Align the frozen source-boundary snapshot before getOrCreateAgent so a
    // model-switch recreate does not inherit an anysearch-only fence.
    this.syncLiveSourceBoundary(managed)

    // Load enabled sources up-front so we can refresh tokens BEFORE getOrCreateAgent
    // runs its internal cold-session build. Otherwise that build sees stale tokens
    // and emits AUTH_REQUIRED, causing a brief "needs_auth" UI flicker before the
    // post-build refresh restores state (#710).
    const sources: LoadedSource[] = hasSources
      ? this.getSourcesBySlugsForSession(managed, enabledSlugs)
      : []

    if (hasSources && managed.tokenRefreshManager) {
      const refreshResult = await refreshExpiredCredentials(sources, managed.tokenRefreshManager)
      if (refreshResult.failedSources.length > 0) {
        sessionLog.warn('[OAuth] Some sources failed token refresh:', refreshResult.failedSources.map(f => f.slug))
      }
      if (refreshResult.refreshedCount > 0) {
        sendSpan.mark('oauth.refreshed')
      }
    }

    // Get or create the agent (lazy loading). Its internal cold-session build at
    // ~L2956 now sees fresh tokens (or correctly-needs_auth failed sources, since
    // ensureFreshToken mirrors the disk write to source.config in-memory).
    const agent = await this.getOrCreateAgent(managed)
    sendSpan.mark('agent.ready')

    // Always set all sources for context (even if none are enabled), including built-ins
    const allSources = this.loadAllSourcesForSession(managed)
    agent.setAllSources(allSources)
    sendSpan.mark('sources.loaded')

    // Apply source servers if any are enabled
    if (hasSources) {
      const sessionPath = getSessionStoragePath(workspaceRootPath, sessionId)
      // Single fresh build — tokens already refreshed above.
      const { mcpServers, apiServers, errors } = await buildServersFromSources(sources, sessionPath, managed.tokenRefreshManager, agent.getSummarizeCallback())
      if (errors.length > 0) {
        sessionLog.warn(`Source build errors:`, errors)
      }

      const mcpCount = Object.keys(mcpServers).length
      const apiCount = Object.keys(apiServers).length
      if (mcpCount > 0 || apiCount > 0 || enabledSlugs.length > 0) {
        const usableSources = sources.filter(isSourceUsable)
        const intendedSlugs = usableSources.map(s => s.config.slug)
        await agent.setSourceServers(mcpServers, apiServers, intendedSlugs)
        await applyBridgeUpdates(agent, sessionPath, usableSources, mcpServers, sessionId, workspaceRootPath, 'send message', managed.poolServer?.url)
        this.syncLiveSourceBoundary(managed)
        sessionLog.info(`Applied ${mcpCount} MCP + ${apiCount} API sources to session ${sessionId} (${allSources.length} total)`)
      }
      sendSpan.mark('servers.applied')
    }

    try {
      sessionLog.info('Starting chat for session:', sessionId)
      sessionLog.info('Workspace:', JSON.stringify(managed.workspace, null, 2))
      sessionLog.info('Message:', message)
      sessionLog.info('Agent model:', agent.getModel())
      sessionLog.info('process.cwd():', process.cwd())

      // Process the message through the agent
      sessionLog.info('Calling agent.chat()...')
      if (attachments?.length) {
        sessionLog.info('Attachments:', attachments.length)
      }

      // Skills mentioned via @mentions are handled by the SDK's Skill tool.
      // The UI layer (extractBadges in mentions.ts) injects fully-qualified names
      // in the rawText, and canUseTool in craft-agent.ts provides a fallback
      // to qualify short names. No transformation needed here.

      // Ensure main process reads tool metadata from the correct session directory.
      // This must be set before each chat() call since multiple sessions share the process.
      const chatSessionDir = getSessionStoragePath(workspaceRootPath, sessionId)
      toolMetadataStore.setSessionDir(chatSessionDir)

      // Inject interruption context so the LLM knows the previous turn was cut short.
      // Uses <system-reminder> tags so the LLM treats it as transient system guidance
      // rather than part of the user's message content. The original message is stored
      // in session JSONL (line ~3952); this only affects the SDK's in-process context.
      let effectiveMessage = message
      if (managed.wasInterrupted) {
        effectiveMessage = `${message}\n\n<system-reminder>The previous assistant response was interrupted by the user and may be incomplete. Do not repeat or continue the interrupted response unless asked. Focus on the new message above.</system-reminder>`
        managed.wasInterrupted = false
      }

      const messageBackendContext = resolveBackendContext({
        sessionConnectionSlug: managed.llmConnection,
        workspaceDefaultConnectionSlug: loadWorkspaceConfig(workspaceRootPath)?.defaults?.defaultLlmConnection,
        managedModel: managed.model,
      })
      if (managed.goalState?.taskContract?.documentQualityMode !== 'native_quick') {
        try {
          const harnessProfile = this.getHarnessExecutionProfile(managed, messageBackendContext.provider, messageBackendContext.resolvedModel)
          const routeHints = getReusableRouteHints(workspaceRootPath, {
            taskText: message,
            profile: harnessProfile,
            limit: 3,
          })
          const guidance = buildHarnessGuidance(routeHints, listApprovedHarnessPolicies(workspaceRootPath))
          if (guidance) effectiveMessage = `${effectiveMessage}\n\n${guidance}`
          this.updateHarnessState(managed, {
            matchedRouteIds: routeHints.map(hint => hint.id),
          })
        } catch (error) {
          sessionLog.warn(`Failed to load harness route hints for session ${sessionId}:`, error)
        }
      }
      const modelInputAttachments = filterAttachmentsForModelInput(
        attachments,
        messageBackendContext.connection,
        messageBackendContext.resolvedModel,
      )
      if (
        connectionUsesVisionBridge(messageBackendContext.connection)
        && modelInputAttachments.omittedImages.length > 0
      ) {
        const omitted = modelInputAttachments.omittedImages
        sessionLog.info(`Vision bridge: reading ${omitted.length} image attachment(s) for ${messageBackendContext.resolvedModel}`)
        this.sendEvent({
          type: 'info',
          sessionId,
          message: omitted.length === 1
            ? `Reading attached image (${omitted[0]!.name}) for ${messageBackendContext.resolvedModel}…`
            : `Reading ${omitted.length} attached images for ${messageBackendContext.resolvedModel}…`,
          level: 'info',
        }, managed.workspace.id)
        const visionKey = await getCredentialManager().getLlmVisionApiKey(messageBackendContext.connection!.slug) ?? ''
        effectiveMessage = await applyVisionBridgeToMessage({
          message: effectiveMessage,
          images: omitted,
          config: resolveVisionBridgeConfig(messageBackendContext.connection!.visionBridge),
          apiKey: visionKey,
        })
      } else if (modelInputAttachments.omittedImages.length > 0) {
        const omittedNames = modelInputAttachments.omittedImages.map(a => a.name).join(', ')
        sessionLog.info(`Omitting ${modelInputAttachments.omittedImages.length} image attachment(s) from model input for ${messageBackendContext.resolvedModel}: ${omittedNames}`)
        this.sendEvent({
          type: 'info',
          sessionId,
          message: `Image attachment${modelInputAttachments.omittedImages.length === 1 ? '' : 's'} not sent because image input is disabled for ${messageBackendContext.resolvedModel}.`,
          level: 'warning',
        }, managed.workspace.id)
      }

      sendSpan.mark('chat.starting')
      const chatIterator = agent.chat(effectiveMessage, modelInputAttachments.attachments)
      sessionLog.info('Got chat iterator, starting iteration...')

      for await (const event of chatIterator) {
        // Log events (skip noisy text_delta)
        if (event.type !== 'text_delta') {
          if (event.type === 'tool_start') {
            sessionLog.info(`tool_start: ${event.toolName} (${event.toolUseId})`)
          } else if (event.type === 'tool_result') {
            sessionLog.info(`tool_result: ${event.toolUseId} isError=${event.isError}`)
          } else {
            sessionLog.info('Got event:', event.type)
          }
        }

        // Process the event first
        await this.processEvent(managed, event)

        // Fallback: Capture SDK session ID if the onSdkSessionIdUpdate callback didn't fire.
        // Primary capture happens in getOrCreateAgent() via onSdkSessionIdUpdate callback,
        // which immediately flushes to disk. This fallback handles edge cases where the
        // callback might not fire (e.g., SDK version mismatch, callback not supported).
        if (!managed.sdkSessionId) {
          const sdkId = agent.getSessionId()
          if (sdkId) {
            managed.sdkSessionId = sdkId
            sessionLog.info(`Captured SDK session ID via fallback: ${sdkId}`)
            // Also flush here since we're in fallback mode
            this.persistSession(managed)
            sessionPersistenceQueue.flush(managed.id)
          }
        }

        // Handle complete event - SDK always sends this (even after interrupt)
        // This is the central place where processing ends
        if (event.type === 'complete') {
          // Skip normal completion handling if auth retry is in progress
          // The retry will handle its own completion
          if (managed.authRetryInProgress) {
            sessionLog.info('Chat completed but auth retry is in progress, skipping normal completion handling')
            sendSpan.mark('chat.complete.auth_retry_pending')
            sendSpan.end()
            return  // Exit function - retry will handle completion
          }

          // Auth/plan handoff paths already stopped processing and emitted a complete
          // event to the renderer. Ignore the backend's trailing complete to avoid
          // double cleanup and duplicate UI completion events.
          if (!managed.isProcessing) {
            sessionLog.info('Chat completed after explicit handoff/stop; skipping normal completion handling')
            sendSpan.mark('chat.complete.already_stopped')
            sendSpan.end()
            return
          }

          sessionLog.info('Chat completed via complete event')

          // Check if we got an assistant response in this turn
          // If not, the SDK may have hit context limits or other issues
          const lastAssistantMsg = [...managed.messages].reverse().find(m =>
            m.role === 'assistant' && !m.isIntermediate
          )
          const lastUserMsg = [...managed.messages].reverse().find(m => m.role === 'user')

          // If the last user message is newer than any assistant response, we got no reply
          // This can happen due to context overflow or API issues
          if (lastUserMsg && (!lastAssistantMsg || lastUserMsg.timestamp > lastAssistantMsg.timestamp)) {
            sessionLog.warn(`Session ${sessionId} completed without assistant response - possible context overflow or API issue`)

            // Check if there's a captured API error that explains the silent failure.
            // Pass explicit session path to avoid reading from the wrong session
            // (_sessionDir singleton can be clobbered by concurrent sessions).
            const sessionErrorPath = getSessionStoragePath(managed.workspace.rootPath, managed.id)
            const apiError = getLastApiError(sessionErrorPath)

            if (apiError && apiError.status === 400) {
              const isImageError = apiError.message?.includes('image exceeds')

              const errorMessage: Message = {
                id: generateMessageId(),
                role: 'error',
                content: isImageError
                  ? `Image Too Large: ${apiError.message}`
                  : `Request Error: ${apiError.message}`,
                timestamp: this.monotonic(),
                errorCode: isImageError ? 'image_too_large' : 'invalid_request',
                errorTitle: isImageError ? 'Image Too Large' : 'Invalid Request',
                errorDetails: isImageError
                  ? ['An image in the conversation exceeds the 5 MB API limit.',
                     'This session cannot recover — the image is embedded in the history.',
                     'Please start a new session to continue.']
                  : [apiError.message],
                errorCanRetry: false,
              }
              managed.messages.push(errorMessage)
              this.sendEvent({
                type: 'typed_error',
                sessionId,
                error: {
                  code: isImageError ? 'image_too_large' as const : 'invalid_request' as const,
                  title: errorMessage.errorTitle!,
                  message: apiError.message,
                  actions: [],
                  canRetry: false,
                  details: errorMessage.errorDetails,
                },
              }, managed.workspace.id)
            }
          }

          sendSpan.mark('chat.complete')
          sendSpan.end()
          this.onProcessingStopped(sessionId, 'complete')
          return  // Exit function, skip finally block (onProcessingStopped handles cleanup)
        }

        // NOTE: We no longer break early on !isProcessing or stopRequested.
        // After soft interrupt (forceAbort), the backend sets turnComplete=true which causes
        // the generator to yield remaining queued events and then complete naturally.
        // This ensures we don't lose in-flight messages.
      }

      // Loop exited - either via complete event (normal) or generator ended after soft interrupt
      if (!managed.isProcessing) {
        sessionLog.info('Chat loop exited after explicit handoff/stop')
        sendSpan.mark('chat.exit.already_stopped')
        sendSpan.end()
      } else if (managed.stopRequested) {
        sessionLog.info('Chat loop completed after stop request - events drained successfully')
        this.onProcessingStopped(sessionId, 'interrupted')
      } else {
        sessionLog.info('Chat loop exited unexpectedly')
      }
    } catch (error) {
      // Check if this is an abort error (expected when interrupted)
      const isAbortError = error instanceof Error && (
        error.name === 'AbortError' ||
        error.message === 'Request was aborted.' ||
        error.message.includes('aborted')
      )

      if (isAbortError) {
        // Extract abort reason if available (safety net for unexpected abort propagation)
        const reason = (error as DOMException).cause as AbortReason | undefined

        sessionLog.info(`Chat aborted (reason: ${reason || 'unknown'})`)
        sendSpan.mark('chat.aborted')
        sendSpan.setMetadata('abort_reason', reason || 'unknown')
        sendSpan.end()

        // UI handoff paths (plan submission, auth request) handle their own cleanup
        // by setting isProcessing = false directly. All other abort reasons route
        // through onProcessingStopped for queue draining.
        if (reason === AbortReason.UserStop || reason === AbortReason.Redirect || reason === undefined) {
          this.onProcessingStopped(sessionId, 'interrupted')
        }
      } else {
        sessionLog.error('Error in chat:', error)
        sessionLog.error('Error message:', error instanceof Error ? error.message : String(error))
        sessionLog.error('Error stack:', error instanceof Error ? error.stack : 'No stack')

        // Report chat/SDK errors via runtime hooks (Electron can forward to Sentry)
        sessionRuntimeHooks.captureException(error, { errorSource: 'chat', sessionId })

        sendSpan.mark('chat.error')
        sendSpan.setMetadata('error', error instanceof Error ? error.message : String(error))
        sendSpan.end()
        this.sendEvent({
          type: 'error',
          sessionId,
          error: error instanceof Error ? error.message : 'Unknown error'
        }, managed.workspace.id)
        // Handle error via centralized handler
        this.onProcessingStopped(sessionId, 'error')
      }
    } finally {
      // Only handle cleanup for unexpected exits (loop break without complete event)
      // Normal completion returns early after calling onProcessingStopped
      // Errors are handled in catch block
      if (managed.isProcessing && managed.processingGeneration === myGeneration) {
        sessionLog.info('Finally block cleanup - unexpected exit')
        sendSpan.mark('chat.unexpected_exit')
        sendSpan.end()
        this.onProcessingStopped(sessionId, 'interrupted')
      }
    }
  }

  async cancelProcessing(sessionId: string, silent = false): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed?.isProcessing) {
      return // Not processing, nothing to cancel
    }

    sessionLog.info('Cancelling processing for session:', sessionId, silent ? '(silent)' : '')

    // Collect queued message text for input restoration before clearing
    const queuedTexts = managed.messageQueue.map(q => q.message)

    // Collect queued message IDs so we can remove them from the messages array
    // (they were added when sendMessage was called during processing)
    const queuedMessageIds = new Set(
      managed.messageQueue.map(q => q.messageId).filter((id): id is string => !!id)
    )

    // Clear queue - user explicitly stopped, don't process queued messages
    managed.messageQueue = []

    // Remove queued user messages from the persisted messages array
    if (queuedMessageIds.size > 0) {
      managed.messages = managed.messages.filter(m => !queuedMessageIds.has(m.id))
    }

    // Signal intent to stop - let the event loop drain remaining events before clearing isProcessing
    // This prevents losing in-flight messages after soft interrupt
    managed.stopRequested = true

    // Track interruption so the next user message gets a context note
    // telling the LLM the previous response was cut short
    managed.wasInterrupted = true

    // Force-abort via Query.close() - sends soft interrupt to the backend
    if (managed.agent) {
      managed.agent.forceAbort(AbortReason.UserStop)
    }

    // Only show "Response interrupted" message when user explicitly clicked Stop
    // Silent mode is used when redirecting (sending new message while processing)
    if (!silent) {
      const interruptedMessage: Message = {
        id: generateMessageId(),
        role: 'info',
        content: 'Response interrupted',
        timestamp: this.monotonic(),
      }
      managed.messages.push(interruptedMessage)
      this.sendEvent({
        type: 'interrupted',
        sessionId,
        message: interruptedMessage,
        // Include queued texts so the UI can restore them to the input field
        ...(queuedTexts.length > 0 ? { queuedMessages: queuedTexts } : {}),
      }, managed.workspace.id)
    } else {
      // Still send interrupted event but without the message (for UI state update)
      this.sendEvent({
        type: 'interrupted',
        sessionId,
        // Include queued texts so the UI can restore them to the input field
        ...(queuedTexts.length > 0 ? { queuedMessages: queuedTexts } : {}),
      }, managed.workspace.id)
    }

    // Safety timeout: if event loop doesn't complete within 5 seconds, force cleanup
    // This handles cases where the generator gets stuck
    setTimeout(() => {
      if (managed.stopRequested && managed.isProcessing) {
        sessionLog.warn('Generator did not complete after stop request, forcing cleanup')
        this.onProcessingStopped(sessionId, 'timeout')
      }
    }, 5000)

    // NOTE: We don't clear isProcessing or send complete event here anymore.
    // The event loop will drain remaining events and call onProcessingStopped when done.
  }

  /**
   * Attempt auth retry: refresh token, destroy agent, resend last message.
   * Shared by both typed_error and plain error auth-retry paths.
   * Returns true if retry was initiated, false if conditions not met.
   */
  private attemptAuthRetry(
    sessionId: string,
    managed: ManagedSession,
    workspaceId: string,
    failureErrorCode?: string,
  ): boolean {
    if (managed.authRetryAttempted || !managed.lastSentMessage) return false

    sessionLog.info(`Auth error detected, attempting token refresh and retry for session ${sessionId}`)
    managed.authRetryAttempted = true
    managed.authRetryInProgress = true

    // Emit lightweight info so the user sees progress instead of a scary red error
    this.sendEvent({
      type: 'info',
      sessionId,
      message: 'Token expired, refreshing session…',
      timestamp: this.monotonic(),
    }, workspaceId)

    setImmediate(async () => {
      try {
        // 1. Reset summarization client so it picks up fresh credentials
        sessionLog.info(`[auth-retry] Resetting summarization client for session ${sessionId}`)
        resetSummarizationClient()

        // 2. Destroy the agent — the new agent's postInit() will refresh auth
        sessionLog.info(`[auth-retry] Destroying agent for session ${sessionId}`)
        managed.agent = null

        // 3. Retry the message
        const retryMessage = managed.lastSentMessage
        const retryAttachments = managed.lastSentAttachments
        const retryStoredAttachments = managed.lastSentStoredAttachments
        const retryOptions = managed.lastSentOptions

        if (retryMessage) {
          sessionLog.info(`[auth-retry] Retrying message for session ${sessionId}`)
          this.setProcessing(managed, false)

          // Remove the user message that was added for this failed attempt
          // so we don't get duplicate messages when retrying
          const lastUserMsgIndex = managed.messages.findLastIndex(m => m.role === 'user')
          if (lastUserMsgIndex !== -1) {
            managed.messages.splice(lastUserMsgIndex, 1)
          }

          managed.authRetryInProgress = false

          await this.sendMessage(
            sessionId,
            retryMessage,
            retryAttachments,
            retryStoredAttachments,
            retryOptions,
            undefined,  // existingMessageId
            true        // _isAuthRetry - prevents infinite retry loop
          )
          sessionLog.info(`[auth-retry] Retry completed for session ${sessionId}`)
        } else {
          managed.authRetryInProgress = false
        }
      } catch (retryError) {
        managed.authRetryInProgress = false
        sessionLog.error(`[auth-retry] Failed to retry after auth refresh for session ${sessionId}:`, retryError)
        sessionRuntimeHooks.captureException(retryError, { errorSource: 'auth-retry', sessionId })
        const failedMessage: Message = {
          id: generateMessageId(),
          role: 'error',
          content: 'Authentication failed. Please check your credentials.',
          timestamp: this.monotonic(),
          errorCode: failureErrorCode,
        }
        managed.messages.push(failedMessage)
        this.sendEvent({
          type: 'error',
          sessionId,
          error: 'Authentication failed. Please check your credentials.',
          timestamp: failedMessage.timestamp,
        }, workspaceId)
        this.onProcessingStopped(sessionId, 'error')
      }
    })

    return true
  }

  /**
   * Central handler for when processing stops (any reason).
   * Single source of truth for cleanup and queue processing.
   *
   * @param sessionId - The session that stopped processing
   * @param reason - Why processing stopped ('complete' | 'interrupted' | 'error')
   */
  private async onProcessingStopped(
    sessionId: string,
    reason: 'complete' | 'interrupted' | 'error' | 'timeout'
  ): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) return

    const stoppedGeneration = managed.processingGeneration
    if (managed.lastStoppedProcessingGeneration === stoppedGeneration) {
      sessionLog.debug(`Ignoring duplicate processing-stop callback for session ${sessionId}, generation ${stoppedGeneration}`)
      return
    }
    managed.lastStoppedProcessingGeneration = stoppedGeneration

    sessionLog.info(`Processing stopped for session ${sessionId}: ${reason}`)

    // 1. Cleanup state
    this.setProcessing(managed, false)
    managed.stopRequested = false  // Reset for next turn
    this.refreshParentSpawnHandoffFromChild(managed)

    const turnStartFinalMessageId = managed.turnStartFinalMessageId
    managed.turnStartFinalMessageId = undefined

    // Clear agent control overlay between turns. The session keeps browser
    // ownership (boundSessionId) — only the visual overlay is removed.
    // Full unbind happens below when the queue is empty (session truly done).
    const turnBpm = this.getBrowserPaneManagerForSession(sessionId)
    if (turnBpm) {
      await turnBpm.clearVisualsForSession(sessionId)
    }

    // 2. Handle unread state based on whether user is viewing this session
    //    This is the explicit state machine for NEW badge:
    //    - If user is viewing: mark as read (they saw it complete)
    //    - If user is NOT viewing: mark as unread (they have new content)
    //    IMPORTANT: only apply this when the turn produced a NEW final assistant message.
    const isViewing = this.isSessionBeingViewed(sessionId, managed.workspace.id)
    const currentFinalMessageId = this.getLastFinalAssistantMessageId(managed.messages)
    const didReceiveNewFinalMessage = !!currentFinalMessageId && currentFinalMessageId !== turnStartFinalMessageId

    if (reason === 'complete' && didReceiveNewFinalMessage) {
      if (isViewing) {
        // User is watching - mark as read immediately
        await this.markSessionRead(sessionId)
      } else {
        // User is not watching - mark as unread for NEW badge
        if (!managed.hasUnread) {
          managed.hasUnread = true
          await updateSessionMetadata(managed.workspace.rootPath, sessionId, { hasUnread: true })
          this.emitUnreadSummaryChanged()
        }
      }
    }

    // 3. Auto-complete mini agent sessions to avoid session list clutter
    //    Mini agents are spawned from EditPopovers for quick config edits
    //    and should automatically move to 'done' when finished
    if (reason === 'complete' && managed.systemPromptPreset === 'mini' && managed.sessionStatus !== 'done') {
      sessionLog.info(`Auto-completing mini agent session ${sessionId}`)
      await this.setSessionStatus(sessionId, 'done')
    }

    // 4. Apply deferred external metadata updates captured while processing.
    if (managed.pendingExternalMetadata) {
      const pendingHeader = managed.pendingExternalMetadata
      managed.pendingExternalMetadata = undefined
      sessionLog.info(`Applying deferred external metadata for session ${sessionId} after processing stop`)
      this.applyExternalSessionMetadata(managed, pendingHeader)
    }

    // Cleanup above may await browser or metadata work. If a newer turn started
    // in the meantime, this callback belongs to the old generation and must not
    // drain its queue, audit it, or schedule a continuation over the new turn.
    if (managed.processingGeneration !== stoppedGeneration || managed.isProcessing) {
      sessionLog.info(`Skipping stale processing-stop cleanup for session ${sessionId}, generation ${stoppedGeneration}`)
      this.persistSession(managed)
      return
    }

    // 5. Check queue and process or complete
    if (managed.messageQueue.length > 0) {
      // Has queued messages - process next
      this.processNextQueuedMessage(sessionId)
    } else {
      // Session is truly done — release browser ownership.
      // The window stays alive (hidden) and becomes reusable by future sessions.
      // On the next turn, getOrCreateForSession() will re-bind it.
      const doneBpm = this.getBrowserPaneManagerForSession(sessionId)
      if (doneBpm) {
        await doneBpm.clearVisualsForSession(sessionId)
        doneBpm.unbindAllForSession(sessionId)
      }

      if (reason === 'complete') {
        const spawnBarrier = this.getParentSpawnHandoffBarrierDecision(managed)
        if (spawnBarrier.action === 'wait') {
          this.enterSpawnHandoffWait(managed, spawnBarrier)
          this.sendEvent({
            type: 'complete',
            sessionId,
            tokenUsage: managed.tokenUsage,
            hasUnread: managed.hasUnread,
          }, managed.workspace.id)
          this.scheduleIdleRuntimeDispose(managed)
          this.persistSession(managed)
          return
        }
        if (spawnBarrier.action === 'review') {
          this.pauseParentForSpawnHandoffReview(managed, spawnBarrier.reviewSessionIds)
          this.persistSession(managed)
          return
        }
        if (spawnBarrier.action === 'resume' && managed.spawnHandoffWait) {
          this.clearSpawnHandoffWait(managed)
        }
      }

      const goalStateBeforeAudit = managed.goalState
      let goalStateForAudit = goalStateBeforeAudit
      let auditTransitionBlockReason: string | undefined
      if (goalStateBeforeAudit && goalStateBeforeAudit.mode !== 'off') {
        const auditStartedAt = Date.now()
        const auditTransition = goalStateBeforeAudit.orchestration
          ? transitionOrchestrationPhase(goalStateBeforeAudit.orchestration, 'audit', { now: auditStartedAt })
          : undefined
        if (auditTransition && !auditTransition.ok) {
          const blockers = auditTransition.blockingTaskIds.length > 0
            ? ` (${auditTransition.blockingTaskIds.join(', ')})`
            : ''
          auditTransitionBlockReason = `Orchestration audit transition blocked: ${auditTransition.reason}${blockers}.`
        }
        const auditPhaseOrchestration = auditTransition?.ok ? auditTransition.orchestration : goalStateBeforeAudit.orchestration
        const auditingOrchestration = auditTransition?.ok
          ? updateOrchestrationTaskStatus(auditPhaseOrchestration, 'main-session-audit', 'running', {
              currentTaskId: 'main-session-audit',
              now: auditStartedAt,
            })
          : auditPhaseOrchestration
        goalStateForAudit = {
          ...goalStateBeforeAudit,
          orchestration: auditingOrchestration,
        }
        const auditingGoalState: SessionGoalState = {
          ...goalStateForAudit,
          status: 'auditing',
          iteration: goalStateBeforeAudit.iteration + 1,
          updatedAt: auditStartedAt,
        }
        managed.goalState = auditingGoalState
        managed.agent?.updateSessionGoalState?.(managed.goalState)
        this.persistSession(managed)
        this.persistOrchestrationLedgerInBackground(managed)
        this.sendEvent({
          type: 'goal_audit_started',
          sessionId,
          goalId: auditingGoalState.id,
          iteration: auditingGoalState.iteration,
          mode: auditingGoalState.mode,
        }, managed.workspace.id)
      }

      const expectedOutputDirectory = getSessionOutputPath(managed.workspace.rootPath, sessionId, managed.workingDirectory)
      let goalDecision = await this.goalController.onTurnStopped(goalStateForAudit, {
        messages: managed.messages,
        turnStartFinalMessageId,
        stoppedReason: reason,
        reviewer: this.buildGoalReviewer(managed),
        evidencePackageWriter: this.buildGoalEvidencePackageWriter(managed),
        fileVerifier: this.buildGoalFileVerifier(),
        expectedOutputDirectory,
        spawnedSessions: this.getSpawnedSessionSummaries(sessionId),
        contextPressure: {
          enabledSourceCount: managed.enabledSourceSlugs?.length ?? 0,
          contextWindow: managed.tokenUsage?.contextWindow,
          inputTokens: managed.tokenUsage?.inputTokens,
        },
      })
      let completionArtifactReady = goalDecision.action === 'complete'
      let completionArtifactPath: string | undefined
      if (goalDecision.action === 'complete') {
        const artifactReadiness = verifyDocumentArtifactReadiness({
          goalState: goalDecision.goalState,
          sessionPath: getSessionStoragePath(managed.workspace.rootPath, sessionId),
          expectedOutputDirectory,
          currentOutputPaths: goalDecision.verifiedOutputPaths ?? [],
        })
        completionArtifactReady = artifactReadiness.ready
        completionArtifactPath = artifactReadiness.finalPath
        goalDecision = enforceGoalCompletionGates(goalDecision, [
          auditTransitionBlockReason,
          artifactReadiness.ready ? undefined : artifactReadiness.reason,
        ].filter((reason): reason is string => Boolean(reason)), Date.now())
      }
      if (goalDecision.action !== 'skip' && goalDecision.goalState.orchestration) {
        const artifacts = goalDecision.goalState.orchestration.artifacts
          ?? buildOrchestrationArtifactPaths(managed.workspace.rootPath, managed.id)
        const finalAssistant = [...managed.messages].reverse().find(message => (
          message.role === 'assistant'
          && !message.isIntermediate
          && message.content.trim().length > 0
        ))
        try {
          const packageEvidence = await writeGoalEvidencePackage({
            artifacts,
            goalState: goalDecision.goalState,
            result: goalDecision.result,
            messages: managed.messages,
            finalAssistant,
          })
          if (!goalDecision.result.evidence.some(item => (
            item.label === packageEvidence.label && item.detail === packageEvidence.detail
          ))) {
            goalDecision.result.evidence.push(packageEvidence)
            const latestAudit = goalDecision.goalState.auditHistory.at(-1)
            if (latestAudit && latestAudit !== goalDecision.result) latestAudit.evidence.push(packageEvidence)
          }
        } catch (error) {
          const reason = `Final orchestration evidence package could not be written: ${error instanceof Error ? error.message : String(error)}`
          if (goalDecision.action === 'complete') {
            goalDecision = enforceGoalCompletionGates(goalDecision, [reason], Date.now())
          } else {
            sessionLog.warn(reason)
          }
        }
      }
      if (goalDecision.action !== 'skip') {
        const evidencePackagePath = goalDecision.result.evidence.find(item => item.label === 'orchestration_evidence_package')?.detail
        const auditFinishedAt = Date.now()
        const auditTaskUpdated = goalDecision.goalState.orchestration
          ? updateOrchestrationTaskStatus(
            goalDecision.goalState.orchestration,
            'main-session-audit',
            goalDecision.action === 'complete' ? 'completed' : goalDecision.action === 'needs_review' ? 'blocked' : 'needs_review', {
              currentTaskId: 'main-session-audit',
              evidencePackagePath,
              needsUserConfirmation: goalDecision.action === 'needs_review',
              now: auditFinishedAt,
            },
          )
          : undefined
        let nextOrchestration = auditTaskUpdated
        if (auditTaskUpdated) {
          if (goalDecision.action === 'complete') {
            const mergeTransition = transitionOrchestrationPhase(auditTaskUpdated, 'merge', {
              artifactReady: completionArtifactReady,
              now: auditFinishedAt,
            })
            if (mergeTransition.ok) {
              const mergeCompleted = updateOrchestrationTaskStatus(
                mergeTransition.orchestration,
                'main-session-merge',
                'completed',
                {
                  currentTaskId: 'main-session-merge',
                  artifactPaths: completionArtifactPath ? [completionArtifactPath] : undefined,
                  now: auditFinishedAt,
                },
              )
              const doneTransition = transitionOrchestrationPhase(mergeCompleted, 'done', {
                artifactReady: completionArtifactReady,
                now: auditFinishedAt,
              })
              nextOrchestration = doneTransition.ok ? doneTransition.orchestration : mergeCompleted
            }
          } else if (goalDecision.action === 'needs_review') {
            const pauseTransition = transitionOrchestrationPhase(auditTaskUpdated, 'paused', { now: auditFinishedAt })
            nextOrchestration = pauseTransition.ok ? pauseTransition.orchestration : auditTaskUpdated
          } else {
            const repairTransition = transitionOrchestrationPhase(auditTaskUpdated, 'plan', { now: auditFinishedAt })
            nextOrchestration = repairTransition.ok ? repairTransition.orchestration : auditTaskUpdated
          }
        }
        const goalStateAfterAudit: SessionGoalState = {
          ...goalDecision.goalState,
          orchestration: nextOrchestration ?? goalDecision.goalState.orchestration,
          updatedAt: auditFinishedAt,
        }
        managed.goalState = goalStateAfterAudit
        managed.agent?.updateSessionGoalState?.(managed.goalState)
        this.persistSession(managed)
        this.persistOrchestrationLedgerInBackground(managed)
        this.recordGoalAuditInProjectMemoryInBackground(managed, goalDecision.result, goalStateAfterAudit)
        this.sendEvent({
          type: 'goal_audit_result',
          sessionId,
          goalId: goalStateAfterAudit.id,
          result: goalDecision.result,
          goalState: goalStateAfterAudit,
        }, managed.workspace.id)

        if (goalDecision.action === 'complete') {
          this.sendEvent({
            type: 'goal_completed',
            sessionId,
            goalId: goalStateAfterAudit.id,
            goalState: goalStateAfterAudit,
          }, managed.workspace.id)
        } else if (goalDecision.action === 'needs_review') {
          this.sendEvent({
            type: 'goal_needs_review',
            sessionId,
            goalId: goalStateAfterAudit.id,
            goalState: goalStateAfterAudit,
            reason: goalDecision.reason,
          }, managed.workspace.id)
        } else {
          this.scheduleGoalContinuation(sessionId, goalDecision.prompt, goalDecision.result.iteration)
          this.persistSession(managed)
          return
        }
      }

      // No queue - emit complete to UI (include tokenUsage and hasUnread for state updates)
      this.sendEvent({
        type: 'complete',
        sessionId,
        tokenUsage: managed.tokenUsage,
        hasUnread: managed.hasUnread,  // Propagate unread state to renderer
      }, managed.workspace.id)
      this.scheduleIdleRuntimeDispose(managed)
    }

    // 6. Always persist
    this.persistSession(managed)
  }

  /**
   * Process the next message in the queue.
   * Called by onProcessingStopped when queue has messages.
   */
  private buildGoalReviewer(managed: ManagedSession): ((input: GoalReviewInput) => Promise<GoalReviewResult>) | undefined {
    if (!managed.agent || !managed.goalState?.criteria.some(criterion => criterion.required)) {
      return undefined
    }

    const agent = managed.agent
    const workspaceConfig = loadWorkspaceConfig(managed.workspace.rootPath)
    const qualityMode = normalizeWorkspaceGoalLoopQualityMode(workspaceConfig?.defaults?.goalLoop?.qualityMode)
    const reviewerModels = normalizeWorkspaceGoalLoopReviewerModels(workspaceConfig?.defaults?.goalLoop?.reviewerModels)
    const maxExtraReviewers = normalizeWorkspaceGoalLoopMaxExtraReviewers(workspaceConfig?.defaults?.goalLoop?.maxExtraReviewers)
    if (qualityMode !== 'standard' && canQueryLlm(agent)) {
      return async (input) => withTimeout(
        runGoalQualityCouncilReview({
          input: {
            ...input,
            reviewerPerformanceMemory: await loadProjectMemoryReviewerPerformanceSummary(
              managed.workingDirectory,
              8,
              { sessionId: managed.id, businessContext: managed.businessContext },
            ),
          },
          queryLlm: agent.queryLlm.bind(agent),
          route: {
            reviewerModels,
            maxExtraReviewers,
          },
        }),
        GOAL_REVIEW_TIMEOUT_MS,
        `Goal quality council timed out after ${Math.floor(GOAL_REVIEW_TIMEOUT_MS / 1000)}s`,
      )
    }

    return async (input) => {
      const reviewerPerformanceMemory = await loadProjectMemoryReviewerPerformanceSummary(
        managed.workingDirectory,
        8,
        { sessionId: managed.id, businessContext: managed.businessContext },
      )
      const response = await withTimeout(
        managed.agent!.runMiniCompletion(buildGoalReviewPrompt({
          ...input,
          reviewerPerformanceMemory,
        })),
        GOAL_REVIEW_TIMEOUT_MS,
        `Goal reviewer timed out after ${Math.floor(GOAL_REVIEW_TIMEOUT_MS / 1000)}s`,
      )
      return parseGoalReviewResult(response)
    }
  }

  private buildGoalFileVerifier(): GoalFileVerifier {
    return async (filePath) => {
      try {
        const info = await stat(filePath)
        const isFile = info.isFile()
        if (!isFile) {
          return {
            exists: true,
            readable: true,
            isFile: false,
            sizeBytes: info.size,
          }
        }

        try {
          await access(filePath, FS_CONSTANTS.R_OK)
        } catch (error) {
          return {
            exists: true,
            readable: false,
            isFile: true,
            sizeBytes: info.size,
            error: summarizeGoalFileVerifierError(error),
          }
        }

        const preview = await readGoalFilePreview(filePath, info.size)
        let templateProfile
        if (/\.docx$/i.test(filePath)) {
          try {
            templateProfile = extractDocxTemplateProfile(await readFile(filePath), {
              sourcePath: basename(filePath),
              strictLayout: true,
            })
          } catch {
            // The regular verifier still reports the file; strict template audit fails closed without a DOCX profile.
          }
        }

        return {
          exists: true,
          readable: true,
          isFile: true,
          sizeBytes: info.size,
          preview: preview?.content,
          previewTruncated: preview?.truncated,
          auditContent: preview?.auditContent,
          auditContentOversized: preview?.auditContentOversized,
          templateProfile,
        }
      } catch (error) {
        const code = getErrorCode(error)
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          return {
            exists: false,
            readable: false,
          }
        }

        return {
          exists: true,
          readable: false,
          error: summarizeGoalFileVerifierError(error),
        }
      }
    }
  }

  private buildOrchestrationStateForGoal(
    managed: ManagedSession,
    input: {
      objective: string
      taskContract: SessionGoalState['taskContract']
      enabledSourceSlugs?: string[]
      now: number
      existing?: SessionOrchestrationState
    },
  ): SessionOrchestrationState | undefined {
    const rebuilt = buildSessionOrchestrationState({
      objective: input.objective,
      taskContract: input.taskContract,
      enabledSourceSlugs: input.enabledSourceSlugs,
      now: input.now,
    })
    const orchestration = mergeSessionOrchestrationState(input.existing, rebuilt, input.now)
    if (!orchestration) return undefined

    const artifacts = input.existing?.artifacts ?? buildOrchestrationArtifactPaths(managed.workspace.rootPath, managed.id)
    return attachOrchestrationArtifacts(orchestration, artifacts, input.now)
  }

  private persistOrchestrationLedgerInBackground(managed: ManagedSession): void {
    const orchestration = managed.goalState?.orchestration
    const artifacts = orchestration?.artifacts
    if (!orchestration || !artifacts) return
    writeOrchestrationProgressLedger({
      artifacts,
      sessionId: managed.id,
      orchestration,
    }).catch(error => {
      sessionLog.warn(`Failed to write orchestration progress ledger for session ${managed.id}: ${error instanceof Error ? error.message : error}`)
    })
  }

  private buildGoalEvidencePackageWriter(managed: ManagedSession): GoalEvidencePackageWriter | undefined {
    if (!managed.goalState?.orchestration) return undefined
    return async (input) => {
      const artifacts = input.goalState.orchestration?.artifacts
        ?? buildOrchestrationArtifactPaths(managed.workspace.rootPath, managed.id)
      const evidence = await writeGoalEvidencePackage({
        artifacts,
        goalState: input.goalState,
        result: input.result,
        messages: input.messages,
        finalAssistant: input.finalAssistant,
      })
      return evidence
    }
  }

  private maybeInitializeGoalStateForUserMessage(
    managed: ManagedSession,
    message: string,
    storedAttachments: StoredAttachment[] | undefined,
    options: SendMessageOptions | undefined,
  ): void {
    if (managed.hidden || managed.systemPromptPreset === 'mini') {
      return
    }

    const documentQualityMode = normalizeSendDocumentQualityMode(options?.documentQualityMode)
    if (documentQualityMode === 'native_quick') {
      return
    }

    if (managed.goalState) {
      this.maybeUpdateGoalStateForUserMessage(managed, message, storedAttachments, options)
      return
    }

    const requestedMode = normalizeSendGoalLoopMode(options?.goalLoopMode)
    if (requestedMode === 'off') {
      return
    }

    if (!requestedMode && !isWorkLikeGoalMessage(message, storedAttachments, options)) {
      return
    }

    const now = Date.now()
    const criteria = buildGoalCriteriaFromMessage({
      message,
      storedAttachments,
      badges: options?.badges,
      documentQualityMode,
    }).map(criterion => ({
      id: randomUUID(),
      ...criterion,
    }))
    const policy = buildGoalExecutionPolicyFromMessage({
      message,
      storedAttachments,
      badges: options?.badges,
      documentQualityMode,
    })
    const taskContract = hydrateTaskContractTemplateProfile(buildTaskContractFromMessage({
      message,
      storedAttachments,
      badges: options?.badges,
      documentQualityMode,
      workingDirectory: managed.workingDirectory,
    }), storedAttachments)
    const workspaceConfig = loadWorkspaceConfig(managed.workspace.rootPath)
    const workspaceDefaultMode = normalizeWorkspaceGoalLoopDefaultMode(workspaceConfig?.defaults?.goalLoop?.defaultMode)
    const explicitDocumentWorkflowMode = Boolean(documentQualityMode && documentQualityMode !== 'quick')
    const mode = requestedMode ?? (explicitDocumentWorkflowMode ? policy.mode : workspaceDefaultMode ?? policy.mode)
    if (mode === 'off') {
      return
    }

    const goalState: SessionGoalState = {
      id: randomUUID(),
      objective: message.trim().slice(0, 4000),
      mode,
      status: 'running',
      createdAt: now,
      updatedAt: now,
      iteration: 0,
      maxIterations: mode === 'check_only' ? 1 : policy.maxIterations,
      criteria,
      taskContract,
      orchestration: this.buildOrchestrationStateForGoal(managed, {
        objective: message.trim().slice(0, 4000),
        taskContract,
        enabledSourceSlugs: managed.enabledSourceSlugs,
        now,
      }),
      auditHistory: [],
      budgets: {
        maxWallClockMs: policy.maxWallClockMs,
      },
    }
    managed.goalState = goalState
    managed.agent?.updateSessionGoalState?.(managed.goalState)
    this.persistSession(managed)
    this.persistOrchestrationLedgerInBackground(managed)
    this.sendEvent({ type: 'goal_state_changed', sessionId: managed.id, goalState }, managed.workspace.id)
    this.sendEvent({ type: 'session_metadata_changed', sessionId: managed.id }, managed.workspace.id)
  }

  private maybeUpdateGoalStateForUserMessage(
    managed: ManagedSession,
    message: string,
    storedAttachments: StoredAttachment[] | undefined,
    options: SendMessageOptions | undefined,
  ): void {
    const current = managed.goalState
    if (!current || current.mode === 'off' || current.status === 'cancelled') {
      return
    }

    const documentQualityMode = normalizeSendDocumentQualityMode(options?.documentQualityMode)
    if (documentQualityMode === 'native_quick') {
      return
    }

    if (!isWorkLikeGoalMessage(message, storedAttachments, options)) {
      return
    }

    const existingCriteria = new Set(current.criteria.map(criterion => `${criterion.kind}\u0000${criterion.text}`))
    const newCriteria = buildGoalCriteriaUpdateFromMessage({
      message,
      storedAttachments,
      badges: options?.badges,
      documentQualityMode,
    })
      .filter(criterion => !existingCriteria.has(`${criterion.kind}\u0000${criterion.text}`))
      .map(criterion => ({
        id: randomUUID(),
        ...criterion,
      }))
    const policy = buildGoalExecutionPolicyFromMessage({
      message,
      storedAttachments,
      badges: options?.badges,
      documentQualityMode,
    })
    const taskContract = buildTaskContractFromMessage({
      message,
      storedAttachments,
      badges: options?.badges,
      documentQualityMode,
      workingDirectory: managed.workingDirectory,
    })
    const existingTaskContract = current.taskContract ?? buildTaskContractFromMessage({
      message: current.objective,
      workingDirectory: managed.workingDirectory,
    })
    const now = Date.now()
    const elapsedWallClockMs = Math.max(0, now - current.createdAt)
    const nextObjective = appendGoalObjectiveFollowUp(current.objective, message)
    const mergedTaskContract = hydrateTaskContractTemplateProfile(
      mergeTaskContracts(existingTaskContract, taskContract),
      storedAttachments,
    )
    const resumedOrchestration = resumeSessionOrchestrationForFollowUp(this.buildOrchestrationStateForGoal(managed, {
      objective: nextObjective,
      taskContract: mergedTaskContract,
      enabledSourceSlugs: managed.enabledSourceSlugs,
      now,
      existing: current.orchestration,
    }), now) ?? current.orchestration
    const goalState: SessionGoalState = {
      ...current,
      objective: nextObjective,
      status: 'running',
      updatedAt: now,
      maxIterations: Math.max(current.maxIterations, current.iteration + policy.maxIterations),
      criteria: [...current.criteria, ...newCriteria],
      taskContract: mergedTaskContract,
      orchestration: resumedOrchestration,
      budgets: {
        ...current.budgets,
        maxWallClockMs: Math.max(current.budgets?.maxWallClockMs ?? 0, elapsedWallClockMs + policy.maxWallClockMs),
      },
    }

    managed.goalState = goalState
    managed.agent?.updateSessionGoalState?.(managed.goalState)
    this.persistSession(managed)
    this.persistOrchestrationLedgerInBackground(managed)
    this.sendEvent({ type: 'goal_state_changed', sessionId: managed.id, goalState }, managed.workspace.id)
    this.sendEvent({ type: 'session_metadata_changed', sessionId: managed.id }, managed.workspace.id)
  }

  private scheduleGoalContinuation(sessionId: string, prompt: string, iteration: number): void {
    setImmediate(() => {
      this.runGoalContinuation(sessionId, prompt, iteration).catch(err => {
        sessionLog.error('goal continuation failed', {
          sessionId,
          iteration,
          error: err instanceof Error ? err.message : String(err),
        })
        sessionRuntimeHooks.captureException(err, { errorSource: 'goal-continuation', sessionId })
        void this.onProcessingStopped(sessionId, 'error').catch(stopError => {
          sessionLog.error('failed to stop processing after goal continuation failure', {
            sessionId,
            iteration,
            error: stopError instanceof Error ? stopError.message : String(stopError),
          })
        })
      })
    })
  }

  private getGoalContinuationAttachments(managed: ManagedSession): FileAttachment[] {
    if (managed.lastSentAttachments && managed.lastSentAttachments.length > 0) {
      return managed.lastSentAttachments
    }

    const storedAttachments = managed.lastSentStoredAttachments && managed.lastSentStoredAttachments.length > 0
      ? managed.lastSentStoredAttachments
      : [...managed.messages].reverse().find(message => message.role === 'user' && message.attachments?.length)?.attachments

    if (!storedAttachments?.length) {
      return []
    }

    const attachments: FileAttachment[] = []
    for (const stored of storedAttachments) {
      try {
        const attachment = readFileAttachment(stored.storedPath, { allowPathBackedLargeFile: true })
        if (attachment) {
          attachment.storedPath = stored.storedPath
          attachment.markdownPath = stored.markdownPath
          attachment.extractionManifestPath = stored.extractionManifestPath
          if (stored.resizedBase64) attachment.base64 = stored.resizedBase64
          attachments.push(attachment)
        }
      } catch (error) {
        sessionLog.warn('Failed to restore stored attachment for goal continuation', {
          sessionId: managed.id,
          path: stored.storedPath,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return attachments
  }

  private buildPathBackedHandoffAttachments(paths: string[]): FileAttachment[] {
    const attachments: FileAttachment[] = []
    const seen = new Set<string>()
    for (const path of paths) {
      if (!path?.trim()) continue
      const key = path.replace(/\\/g, '/').toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      try {
        const attachment = readFileAttachment(path, {
          allowPathBackedLargeFile: true,
          pathBackedOnly: true,
        })
        if (!attachment) continue
        attachment.storedPath = attachment.path
        attachments.push(attachment)
      } catch (error) {
        sessionLog.warn('Failed to attach child handoff artifact to parent continuation', {
          path,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return attachments
  }

  private async runGoalContinuation(
    sessionId: string,
    prompt: string,
    iteration: number,
    activeRetryCount = 0,
    continuationKind: 'goal' | 'spawn_handoff' = 'goal',
    handoffArtifactPaths: string[] = [],
  ): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) return

    if (managed.messageQueue.length > 0) {
      sessionLog.info(`${continuationKind} continuation yielded to queued user work`, {
        sessionId,
        iteration,
        queueLength: managed.messageQueue.length,
      })
      if (continuationKind === 'spawn_handoff') this.clearSpawnHandoffWait(managed)
      this.processNextQueuedMessage(sessionId)
      return
    }

    const validGoalContinuation = continuationKind === 'goal'
      && managed.goalState?.status === 'improving'
      && managed.goalState.iteration === iteration
    const validSpawnContinuation = continuationKind === 'spawn_handoff'
      && managed.spawnHandoffWait?.resumeScheduled === true
    if (!validGoalContinuation && !validSpawnContinuation) {
      sessionLog.info(`${continuationKind} continuation skipped because state changed`, {
        sessionId,
        iteration,
        goalIteration: managed.goalState?.iteration,
        goalStatus: managed.goalState?.status,
      })
      this.sendEvent({
        type: 'complete',
        sessionId,
        tokenUsage: managed.tokenUsage,
        hasUnread: managed.hasUnread,
      }, managed.workspace.id)
      this.scheduleIdleRuntimeDispose(managed)
      return
    }

    if (managed.isProcessing) {
      if (continuationKind === 'spawn_handoff') {
        if (managed.spawnHandoffWait) managed.spawnHandoffWait.resumeScheduled = false
        this.scheduleSpawnHandoffMonitor(managed)
        return
      }
      if (activeRetryCount < GOAL_CONTINUATION_MAX_ACTIVE_RETRIES) {
        sessionLog.warn('goal continuation delayed because the session is still active', {
          sessionId,
          iteration,
          activeRetryCount,
          queueLength: managed.messageQueue.length,
        })
        setTimeout(() => {
          this.runGoalContinuation(
            sessionId,
            prompt,
            iteration,
            activeRetryCount + 1,
            continuationKind,
            handoffArtifactPaths,
          ).catch(err => {
            sessionLog.error('goal continuation retry failed', {
              sessionId,
              iteration,
              error: err instanceof Error ? err.message : String(err),
            })
            sessionRuntimeHooks.captureException(err, { errorSource: 'goal-continuation-retry', sessionId })
            void this.onProcessingStopped(sessionId, 'error').catch(stopError => {
              sessionLog.error('failed to stop processing after goal continuation retry failure', {
                sessionId,
                iteration,
                error: stopError instanceof Error ? stopError.message : String(stopError),
              })
            })
          })
        }, GOAL_CONTINUATION_ACTIVE_RETRY_MS)
        return
      }

      const errorMessage = 'Goal continuation could not start because the session stayed active.'
      sessionLog.error(errorMessage, {
        sessionId,
        iteration,
        activeRetryCount,
      })
      this.sendEvent({
        type: 'error',
        sessionId,
        error: errorMessage,
      }, managed.workspace.id)
      await this.onProcessingStopped(sessionId, 'error')
      return
    }

    const resolvedHandoffArtifactPaths = continuationKind === 'spawn_handoff'
      ? (handoffArtifactPaths.length > 0
        ? handoffArtifactPaths
        : [...(managed.spawnHandoffWait?.handoffArtifactPaths ?? [])])
      : []
    const handoffAttachments = continuationKind === 'spawn_handoff'
      ? this.buildPathBackedHandoffAttachments(resolvedHandoffArtifactPaths)
      : []

    const infoMessage: Message = {
      id: generateMessageId(),
      role: 'info',
      content: continuationKind === 'spawn_handoff'
        ? handoffAttachments.length > 0
          ? `All structured child handoffs are ready (${handoffAttachments.length} path-backed artifact(s) attached). Resuming the parent for audited merge only.`
          : 'All structured child handoffs are ready. Resuming the parent for audited merge only.'
        : `Goal audit requested improvement pass ${iteration + 1}.`,
      timestamp: this.monotonic(),
      infoLevel: 'info',
    }
    managed.messages.push(infoMessage)
    this.sendEvent({
      type: 'info',
      sessionId,
      message: infoMessage.content,
      level: infoMessage.infoLevel,
      timestamp: infoMessage.timestamp,
    }, managed.workspace.id)

    if (continuationKind === 'spawn_handoff') this.clearSpawnHandoffWait(managed)

    if (handoffAttachments.length > 0) {
      const handoffUserMessage: Message = {
        id: generateMessageId(),
        role: 'user',
        content: [
          'Child batch deliverables attached for this parent turn (path-backed).',
          'Prefer customer-facing Markdown for review; use JSON handoffs for pack merge only.',
          ...handoffAttachments.map((attachment) => `- ${attachment.path}`),
        ].join('\n'),
        timestamp: this.monotonic(),
        attachments: handoffAttachments.map((attachment) => ({
          id: randomUUID(),
          name: attachment.name,
          mimeType: attachment.mimeType,
          size: attachment.size,
          storedPath: attachment.storedPath ?? attachment.path,
          type: attachment.type,
        })),
      }
      managed.messages.push(handoffUserMessage)
      this.sendEvent({
        type: 'user_message',
        sessionId,
        message: handoffUserMessage,
        status: 'accepted',
      }, managed.workspace.id)
      managed.lastSentAttachments = handoffAttachments
    }

    managed.lastMessageAt = Date.now()
    this.setProcessing(managed, true)
    managed.streamingText = ''
    managed.streamingTurnId = undefined
    managed.processingGeneration++
    managed.turnStartFinalMessageId = this.getLastFinalAssistantMessageId(managed.messages)
    const myGeneration = managed.processingGeneration
    this.persistSession(managed)

    const workspaceRootPath = managed.workspace.rootPath

    try {
      const chatSessionDir = getSessionStoragePath(workspaceRootPath, sessionId)
      toolMetadataStore.setSessionDir(chatSessionDir)
      const agent = await this.getOrCreateAgent(managed)

      sessionLog.info(`Starting ${continuationKind} continuation for session:`, sessionId)
      const continuationAttachments = handoffAttachments.length > 0
        ? handoffAttachments
        : this.getGoalContinuationAttachments(managed)
      const chatIterator = agent.chat(prompt, continuationAttachments)

      for await (const event of chatIterator) {
        if (event.type !== 'text_delta') {
          sessionLog.info('Goal continuation event:', event.type)
        }

        await this.processEvent(managed, event)

        if (!managed.sdkSessionId) {
          const sdkId = agent.getSessionId()
          if (sdkId) {
            managed.sdkSessionId = sdkId
            this.persistSession(managed)
            sessionPersistenceQueue.flush(managed.id)
          }
        }

        if (event.type === 'complete') {
          if (!managed.isProcessing) {
            sessionLog.info('Goal continuation completed after explicit handoff/stop')
            return
          }

          await this.onProcessingStopped(sessionId, 'complete')
          return
        }
      }

      if (managed.isProcessing && managed.processingGeneration === myGeneration) {
        await this.onProcessingStopped(sessionId, managed.stopRequested ? 'interrupted' : 'error')
      }
    } catch (error) {
      const isAbortError = error instanceof Error && (
        error.name === 'AbortError' ||
        error.message === 'Request was aborted.' ||
        error.message.includes('aborted')
      )

      if (isAbortError) {
        await this.onProcessingStopped(sessionId, 'interrupted')
        return
      }

      sessionLog.error('Error in goal continuation:', error)
      sessionRuntimeHooks.captureException(error, { errorSource: 'goal-continuation', sessionId })
      this.sendEvent({
        type: 'error',
        sessionId,
        error: error instanceof Error ? error.message : 'Unknown error',
      }, managed.workspace.id)
      await this.onProcessingStopped(sessionId, 'error')
    }
  }

  private processNextQueuedMessage(sessionId: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed || managed.messageQueue.length === 0) return

    void this.ensureProjectMemoryForWorkingDirectory(managed.workingDirectory, {
      sessionId: managed.id,
      businessContext: managed.businessContext,
    })

    const next = managed.messageQueue.shift()!
    sessionLog.info('replay queued', {
      sessionId,
      messageId: next.messageId,
      queueLengthAfterShift: managed.messageQueue.length,
    })

    // Update UI: queued → processing
    if (next.messageId) {
      const existingMessage = managed.messages.find(m => m.id === next.messageId)
      if (existingMessage) {
        // Clear isQueued flag and persist - prevents re-queueing if crash during processing
        existingMessage.isQueued = false
        this.persistSession(managed)

        this.sendEvent({
          type: 'user_message',
          sessionId,
          message: existingMessage,
          status: 'processing',
          optimisticMessageId: next.optimisticMessageId
        }, managed.workspace.id)
      }
    }

    // Process message (use setImmediate to allow current stack to clear)
    setImmediate(() => {
      this.sendMessage(
        sessionId,
        next.message,
        next.attachments,
        next.storedAttachments,
        next.options,
        next.messageId
      ).catch(err => {
        sessionLog.error('replay failed', {
          sessionId,
          messageId: next.messageId,
          error: err instanceof Error ? err.message : String(err),
        })
        // Report queued message failures via runtime hooks
        sessionRuntimeHooks.captureException(err, { errorSource: 'chat-queue', sessionId })
        // Surface a typed error so the UI can show a clear, actionable banner
        // instead of a generic "Unknown error" (#616).
        this.sendEvent({
          type: 'typed_error',
          sessionId,
          error: {
            code: 'queued_message_replay_failed',
            title: 'Queued message could not be sent',
            message: 'A message you sent while the agent was running could not be re-sent automatically. Tap retry to send it now.',
            actions: [{ key: 'r', label: 'Retry', action: 'retry' }],
            canRetry: true,
            originalError: err instanceof Error ? err.message : String(err),
          },
        }, managed.workspace.id)
        // Call onProcessingStopped to handle cleanup and check for more queued messages
        this.onProcessingStopped(sessionId, 'error')
      })
    })
  }

  async killShell(sessionId: string, shellId: string): Promise<{ success: boolean; error?: string }> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      return { success: false, error: 'Session not found' }
    }

    sessionLog.info(`Killing shell ${shellId} for session: ${sessionId}`)

    // Try to kill the actual process using the stored command
    const command = managed.backgroundShellCommands.get(shellId)
    if (command) {
      try {
        // Use pkill to find and kill processes matching the command
        // The -f flag matches against the full command line
        const { exec } = await import('child_process')
        const { promisify } = await import('util')
        const execAsync = promisify(exec)

        // Escape the command for use in pkill pattern
        // We search for the unique command string in process args
        const escapedCommand = command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

        sessionLog.info(`Attempting to kill process with command: ${command.slice(0, 100)}...`)

        // Use pgrep first to find the PID, then kill it
        // This is safer than pkill -f which can match too broadly
        try {
          const { stdout } = await execAsync(`pgrep -f "${escapedCommand}"`)
          const pids = stdout.trim().split('\n').filter(Boolean)

          if (pids.length > 0) {
            sessionLog.info(`Found ${pids.length} process(es) to kill: ${pids.join(', ')}`)
            // Kill each process
            for (const pid of pids) {
              try {
                await execAsync(`kill -TERM ${pid}`)
                sessionLog.info(`Sent SIGTERM to process ${pid}`)
              } catch (killErr) {
                // Process may have already exited
                sessionLog.warn(`Failed to kill process ${pid}: ${killErr}`)
              }
            }
          } else {
            sessionLog.info(`No processes found matching command`)
          }
        } catch (pgrepErr) {
          // pgrep returns exit code 1 when no processes found, which is fine
          sessionLog.info(`No matching processes found (pgrep returned no results)`)
        }

        // Clean up the stored command
        managed.backgroundShellCommands.delete(shellId)
      } catch (err) {
        sessionLog.error(`Error killing shell process: ${err}`)
      }
    } else {
      sessionLog.warn(`No command stored for shell ${shellId}, cannot kill process`)
    }

    // Always emit shell_killed to remove from UI regardless of process kill success
    this.sendEvent({
      type: 'shell_killed',
      sessionId,
      shellId,
    }, managed.workspace.id)

    return { success: true }
  }

  /**
   * Get output from a background task
   *
   * Looks up the output file stored when a task_completed event was received,
   * reads its contents, and returns them. Falls back to the SDK-provided summary
   * if the file cannot be read.
   *
   * @param taskId - The task or shell ID
   * @returns Task output content, or null if task not found
   */
  async getTaskOutput(taskId: string): Promise<string | null> {
    // O(1) lookup via taskOutputIndex
    const sessionId = this.taskOutputIndex.get(taskId)
    if (!sessionId) {
      sessionLog.info(`No output found for task: ${taskId} (task may still be running)`)
      return null
    }

    const managed = this.sessions.get(sessionId)
    const info = managed?.backgroundTaskOutputs.get(taskId)
    if (!info) {
      // Index out of sync — clean up stale entry
      this.taskOutputIndex.delete(taskId)
      return null
    }

    sessionLog.info(`Found output for task ${taskId}: file=${info.outputFile}, status=${info.status}`)
    try {
      const content = await readFile(info.outputFile, 'utf-8')
      // Delete after successful read to prevent memory leak
      managed!.backgroundTaskOutputs.delete(taskId)
      this.taskOutputIndex.delete(taskId)
      return content
    } catch (err) {
      sessionLog.error(`Failed to read task output file: ${info.outputFile}`, err)
      // Fall back to SDK-provided summary
      return info.summary || null
    }
  }

  /**
   * Respond to a pending permission request
   * Returns true if the response was delivered, false if agent/session is gone
   */
  respondToPermission(
    sessionId: string,
    requestId: string,
    allowed: boolean,
    alwaysAllow: boolean,
    options?: import('@craft-agent/shared/protocol').PermissionResponseOptions,
  ): boolean {
    const managed = this.sessions.get(sessionId)
    if (managed?.agent) {
      const requestMeta = this.pendingPermissionRequests.get(requestId)
      this.pendingPermissionRequests.delete(requestId)

      if (requestMeta?.type === 'admin_approval') {
        const brokerResult = this.privilegedExecutionBroker.resolveApproval(requestId, allowed, {
          expectedCommandHash: requestMeta.commandHash,
        })
        if (!brokerResult.ok) {
          sessionLog.warn(`Admin approval rejected by broker for ${requestId}: ${brokerResult.reason}`)
          // Broker rejection should fail closed.
          managed.agent.respondToPermission(requestId, false, false)
          return false
        }

        if (allowed && requestMeta.commandHash && options?.rememberForMinutes) {
          this.storeAdminRememberApproval(sessionId, requestMeta.commandHash, requestId, options.rememberForMinutes)
        }
      }

      sessionLog.info(`Permission response for ${requestId}: allowed=${allowed}, alwaysAllow=${alwaysAllow}`)
      managed.agent.respondToPermission(requestId, allowed, alwaysAllow)
      return true
    } else {
      sessionLog.warn(`Cannot respond to permission - no agent for session ${sessionId}`)
      return false
    }
  }

  /**
   * Respond to a pending credential request
   * Returns true if the response was delivered, false if no pending request found
   *
   * Supports both:
   * - New unified auth flow (via handleCredentialInput)
   * - Legacy callback flow (via pendingCredentialResolvers)
   */
  async respondToCredential(sessionId: string, requestId: string, response: import('@craft-agent/shared/protocol').CredentialResponse): Promise<boolean> {
    // First, check if this is a new unified auth flow request
    const managed = this.sessions.get(sessionId)
    if (managed?.pendingAuthRequest && managed.pendingAuthRequest.requestId === requestId) {
      sessionLog.info(`Credential response (unified flow) for ${requestId}: cancelled=${response.cancelled}`)
      await this.handleCredentialInput(sessionId, requestId, response)
      return true
    }

    // Fall back to legacy callback flow
    const resolver = this.pendingCredentialResolvers.get(requestId)
    if (resolver) {
      sessionLog.info(`Credential response (legacy flow) for ${requestId}: cancelled=${response.cancelled}`)
      resolver(response)
      this.pendingCredentialResolvers.delete(requestId)
      return true
    } else {
      sessionLog.warn(`Cannot respond to credential - no pending request for ${requestId}`)
      return false
    }
  }

  /**
   * Set the permission mode for a session ('safe', 'ask', 'allow-all')
   */
  setSessionPermissionMode(sessionId: string, mode: PermissionMode): void {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      const previousManagedMode = managed.permissionMode ?? 'ask'
      const diagnosticsBefore = getPermissionModeDiagnostics(sessionId)
      const previousEffectiveMode = diagnosticsBefore.permissionMode

      // No-op only when BOTH managed state and mode-manager state already match.
      // If managed state matches but diagnostics drifted, heal authoritative mode state.
      if (previousManagedMode === mode && previousEffectiveMode === mode) {
        return
      }

      if (previousManagedMode === mode && previousEffectiveMode !== mode) {
        sessionLog.warn('Permission mode drift detected on same-mode update; reconciling authoritative mode state', {
          sessionId,
          managedMode: previousManagedMode,
          diagnosticsMode: previousEffectiveMode,
          targetMode: mode,
          modeVersion: diagnosticsBefore.modeVersion,
          changedBy: diagnosticsBefore.lastChangedBy,
        })
      }

      // Update in-memory managed mode first
      managed.permissionMode = mode

      // Reconcile mode-manager state for this specific session.
      if (previousEffectiveMode !== mode) {
        const changedBy = previousManagedMode === mode ? 'restore' : 'user'
        setPermissionMode(sessionId, mode, { changedBy })
      }

      const diagnostics = getPermissionModeDiagnostics(sessionId)
      managed.previousPermissionMode = diagnostics.previousPermissionMode
      sessionLog.info('Permission mode changed', {
        sessionId,
        permissionMode: mode,
        modeVersion: diagnostics.modeVersion,
        changedBy: diagnostics.lastChangedBy,
        changedAt: diagnostics.lastChangedAt,
      })

      // Forward to the agent instance so backends can propagate mode changes downstream.
      if (managed.agent) {
        managed.agent.setPermissionMode(mode)
      }

      this.sendEvent({
        type: 'permission_mode_changed',
        sessionId: managed.id,
        permissionMode: mode,
        modeVersion: diagnostics.modeVersion,
        changedBy: diagnostics.lastChangedBy,
        changedAt: diagnostics.lastChangedAt,
        previousPermissionMode: diagnostics.previousPermissionMode,
        transitionDisplay: diagnostics.transitionDisplay,
      }, managed.workspace.id)
      // Persist to disk
      this.persistSession(managed)
    }
  }

  /**
   * Get authoritative permission mode diagnostics for a session.
   * Used by renderer to reconcile optimistic/stale mode state.
   */
  getSessionPermissionModeState(sessionId: string): {
    permissionMode: PermissionMode
    previousPermissionMode?: PermissionMode
    transitionDisplay?: string
    modeVersion: number
    changedAt: string
    changedBy: 'user' | 'system' | 'restore' | 'automation' | 'unknown'
  } | null {
    const managed = this.sessions.get(sessionId)
    if (!managed) return null

    let diagnostics = getPermissionModeDiagnostics(sessionId)

    // Hydrate persisted transition context when mode-manager has been reset (e.g. app restart).
    if (managed.previousPermissionMode && !diagnostics.previousPermissionMode) {
      hydratePreviousPermissionMode(sessionId, managed.previousPermissionMode)
      diagnostics = getPermissionModeDiagnostics(sessionId)
    }

    // Heal restore races where mode-manager still has default state while
    // session metadata already has a persisted non-default mode.
    if (managed.permissionMode && diagnostics.permissionMode !== managed.permissionMode) {
      sessionLog.warn('Permission mode diagnostics mismatch, reconciling to managed session mode', {
        sessionId,
        managedMode: managed.permissionMode,
        diagnosticsMode: diagnostics.permissionMode,
        modeVersion: diagnostics.modeVersion,
        changedBy: diagnostics.lastChangedBy,
      })
      setPermissionMode(sessionId, managed.permissionMode, { changedBy: 'restore' })
      if (managed.previousPermissionMode) {
        hydratePreviousPermissionMode(sessionId, managed.previousPermissionMode)
      }
      diagnostics = getPermissionModeDiagnostics(sessionId)
    }

    managed.previousPermissionMode = diagnostics.previousPermissionMode

    return {
      permissionMode: diagnostics.permissionMode,
      previousPermissionMode: diagnostics.previousPermissionMode,
      transitionDisplay: diagnostics.transitionDisplay,
      modeVersion: diagnostics.modeVersion,
      changedAt: diagnostics.lastChangedAt,
      changedBy: diagnostics.lastChangedBy,
    }
  }

  /**
   * Set the goal loop mode for an existing session goal.
   * Sessions without a goal keep legacy behavior until work-like auto-init creates one.
   */
  setSessionGoalMode(sessionId: string, mode: SessionGoalMode): void {
    const managed = this.sessions.get(sessionId)
    if (!managed?.goalState) {
      return
    }

    const current = managed.goalState
    const nextStatus = mode === 'off'
      ? 'cancelled'
      : current.status === 'cancelled'
      ? 'running'
      : current.status

    managed.goalState = {
      ...current,
      mode,
      status: nextStatus,
      updatedAt: Date.now(),
    }
    managed.agent?.updateSessionGoalState?.(managed.goalState)

    sessionLog.info('Session goal mode changed', {
      sessionId,
      mode,
      status: managed.goalState.status,
    })

    this.sendEvent({
      type: 'goal_state_changed',
      sessionId: managed.id,
      goalState: managed.goalState,
    }, managed.workspace.id)
    this.persistSession(managed)
  }

  /**
   * Update the active goal objective and acceptance criteria.
   */
  updateSessionGoal(sessionId: string, update: SessionGoalUpdate): void {
    const managed = this.sessions.get(sessionId)
    const current = managed?.goalState
    if (!managed || !current || current.mode === 'off') {
      return
    }
    if (managed.isProcessing) {
      throw new Error('Cannot edit a goal while the session is processing')
    }

    const objective = update.objective === undefined
      ? current.objective
      : update.objective.trim()
    if (!objective) {
      throw new Error('Goal objective is required')
    }

    const criteria = update.criteria === undefined
      ? current.criteria
      : update.criteria
        .map(criterion => ({
          id: criterion.id?.trim() || randomUUID(),
          text: criterion.text.trim(),
          kind: isSessionGoalCriterionKind(criterion.kind) ? criterion.kind : 'user_constraint',
          required: criterion.required ?? true,
        }))
        .filter(criterion => criterion.text.length > 0)
    if (criteria.length === 0) {
      throw new Error('At least one goal criterion is required')
    }

    managed.goalState = {
      ...current,
      objective,
      status: 'needs_review',
      updatedAt: Date.now(),
      criteria,
    }
    managed.agent?.updateSessionGoalState?.(managed.goalState)

    this.sendEvent({
      type: 'goal_state_changed',
      sessionId: managed.id,
      goalState: managed.goalState,
    }, managed.workspace.id)
    this.persistSession(managed)
  }

  /**
   * Mark the current goal as accepted by the user.
   */
  acceptSessionGoal(sessionId: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed?.goalState || managed.goalState.mode === 'off') {
      return
    }
    if (managed.isProcessing) {
      throw new Error('Cannot accept a goal while the session is processing')
    }

    managed.goalState = {
      ...managed.goalState,
      status: 'passed',
      updatedAt: Date.now(),
    }
    managed.agent?.updateSessionGoalState?.(managed.goalState)

    this.sendEvent({
      type: 'goal_state_changed',
      sessionId: managed.id,
      goalState: managed.goalState,
    }, managed.workspace.id)
    this.sendEvent({
      type: 'goal_completed',
      sessionId: managed.id,
      goalId: managed.goalState.id,
      goalState: managed.goalState,
    }, managed.workspace.id)
    this.persistSession(managed)
  }

  /**
   * Run one explicit hidden improvement pass from a manual review state.
   */
  runSessionGoalImprovement(sessionId: string): void {
    const managed = this.sessions.get(sessionId)
    const current = managed?.goalState
    if (!managed || !current || current.mode === 'off') {
      return
    }
    if (managed.isProcessing) {
      throw new Error('Cannot run a goal improvement while the session is processing')
    }
    if (current.status !== 'needs_review' && current.status !== 'failed') {
      return
    }

    const prompt = buildManualGoalImprovementPrompt(current)
    managed.goalState = {
      ...current,
      status: 'improving',
      maxIterations: current.iteration + 1,
      updatedAt: Date.now(),
    }
    managed.agent?.updateSessionGoalState?.(managed.goalState)

    this.sendEvent({
      type: 'goal_state_changed',
      sessionId: managed.id,
      goalState: managed.goalState,
    }, managed.workspace.id)
    this.persistSession(managed)
    this.scheduleGoalContinuation(sessionId, prompt, current.iteration)
  }

  /**
   * Set labels for a session (additive tags, many-per-session).
   * Labels are IDs referencing workspace labels/config.json.
   */
  async setSessionLabels(sessionId: string, labels: string[]): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      managed.labels = labels
      this.setMetadataWriteGuard(managed)

      this.sendEvent({
        type: 'labels_changed',
        sessionId: managed.id,
        labels: managed.labels,
      }, managed.workspace.id)
      // Persist in-memory state directly to avoid race with pending queue writes
      this.persistSession(managed)
      await this.flushSession(managed.id)
      // Workaround: Bun's fs.watch({ recursive: true }) on Linux doesn't track
      // directories created after the watcher started.
      // https://github.com/oven-sh/bun/issues/15939
      const watcher = this.configWatchers.get(managed.workspace.rootPath)
      watcher?.notifyFileChange(`sessions/${sessionId}/session.jsonl`)
    }
  }

  /**
   * Set the thinking level for a session. See {@link ThinkingLevel} for valid values.
   * This is sticky and persisted across messages.
   */
  setSessionThinkingLevel(sessionId: string, level: ThinkingLevel): void {
    const managed = this.sessions.get(sessionId)
    if (managed) {
      // Update thinking level in managed session
      managed.thinkingLevel = level

      // Update the agent's thinking level if it exists
      if (managed.agent) {
        managed.agent.setThinkingLevel(level)
      }

      sessionLog.info(`Session ${sessionId}: thinking level set to ${level}`)
      // Persist to disk
      this.persistSession(managed)
    }
  }

  /**
   * Generate an AI title for a session from the user's first message.
   * Uses the agent's generateTitle() method which handles provider-specific SDK calls.
   * If no agent exists, creates a temporary one using the session's connection.
   */
  private async generateTitle(managed: ManagedSession, userMessage: string): Promise<void> {
    sessionLog.info(`[generateTitle] Starting for session ${managed.id}`)

    // Use existing agent or create temporary one
    let agent: AgentInstance | null = managed.agent
    let isTemporary = false

    // Wait briefly for agent to be created (it's created concurrently)
    if (!agent) {
      let attempts = 0
      while (!managed.agent && attempts < 10) {
        await new Promise(resolve => setTimeout(resolve, 100))
        attempts++
      }
      agent = managed.agent
    }

    // If still no agent, create a temporary one using the session's connection
    if (!agent && managed.llmConnection) {
      try {
        const connection = getLlmConnection(managed.llmConnection)

        agent = createBackendFromConnection(managed.llmConnection, {
          workspace: managed.workspace,
          miniModel: connection ? (getMiniModel(connection) ?? connection.defaultModel) : undefined,
          session: {
            id: `title-${managed.id}`,
            workspaceRootPath: managed.workspace.rootPath,
            llmConnection: managed.llmConnection,
            createdAt: Date.now(),
            lastUsedAt: Date.now(),
          },
          isHeadless: true,
        }, buildBackendHostRuntimeContext()) as AgentInstance
        await agent.postInit()
        isTemporary = true
        sessionLog.info(`[generateTitle] Created temporary agent for session ${managed.id}`)
      } catch (error) {
        sessionLog.error(`[generateTitle] Failed to create temporary agent:`, error)
        return
      }
    }

    if (!agent) {
      sessionLog.warn(`[generateTitle] No agent and no connection for session ${managed.id}`)
      return
    }

    try {
      const titleLanguage = resolveTitleLanguageName()
      sessionLog.info(`[generateTitle] language at call time`, {
        sessionId: managed.id,
        persistedUiLanguage: getPersistedUiLanguage() ?? null,
        resolvedLanguage: i18n.resolvedLanguage ?? null,
        titleLanguage: titleLanguage ?? null,
      })
      const title = await agent.generateTitle(userMessage, { language: titleLanguage })
      if (title) {
        managed.name = title
        this.persistSession(managed)
        // Flush immediately to ensure disk is up-to-date before notifying renderer.
        // This prevents race condition where lazy loading reads stale disk data
        // (the persistence queue has a 500ms debounce).
        await this.flushSession(managed.id)
        // Now safe to notify renderer - disk is authoritative
        this.sendEvent({ type: 'title_generated', sessionId: managed.id, title }, managed.workspace.id)
        sessionLog.info(`Generated title for session ${managed.id}: "${title}"`)
      } else {
        sessionLog.warn(`Title generation returned null for session ${managed.id}`)
      }
    } catch (error) {
      sessionLog.error(`Failed to generate title for session ${managed.id}:`, error)

      // Surface quota/auth errors to the user — these indicate the main chat call will also fail
      const errorMsg = error instanceof Error ? error.message : String(error)
      if (errorMsg.includes('quota') || errorMsg.includes('429') || errorMsg.includes('401') || errorMsg.includes('insufficient')) {
        this.sendEvent({
          type: 'typed_error',
          sessionId: managed.id,
          error: {
            code: 'provider_error',
            title: 'API Error',
            message: `API error: ${errorMsg.slice(0, 200)}`,
            actions: [{ key: 'r', label: 'Retry', action: 'retry' }],
            canRetry: true,
          }
        }, managed.workspace.id)
      }
    } finally {
      // Clean up temporary agent
      if (isTemporary && agent) {
        await disposeTemporaryAgentRuntime(agent, 'generateTitle')
      }
    }
  }

  private async processEvent(managed: ManagedSession, event: AgentEvent): Promise<void> {
    const sessionId = managed.id
    const workspaceId = managed.workspace.id

    switch (event.type) {
      case 'text_delta':
        managed.streamingText += event.text
        managed.streamingTurnId = event.turnId
        // Queue delta for batched sending (performance: reduces IPC from 50+/sec to ~20/sec)
        this.queueDelta(sessionId, workspaceId, event.text, event.turnId)
        break

      case 'text_discard':
        // Discard, NEVER flush, the failed attempt's batch before announcing
        // backoff. Otherwise a delayed failed token can arrive after retry start.
        this.discardDelta(sessionId, event.turnId)
        if (managed.streamingTurnId === event.turnId) {
          managed.streamingText = ''
          managed.streamingTurnId = undefined
        }
        this.sendEvent({ ...event, sessionId }, workspaceId)
        break

      case 'retry':
        // Retry progress is transient; do not persist it as transcript history.
        this.sendEvent({ ...event, sessionId }, workspaceId)
        break

      case 'text_complete': {
        // Flush any pending deltas before sending complete (ensures renderer has all content)
        this.flushDelta(sessionId, workspaceId)

        const assistantMessage: Message = {
          id: generateMessageId(),
          role: 'assistant',
          content: event.text,
          timestamp: this.monotonic(),
          isIntermediate: event.isIntermediate,
          turnId: event.turnId,
          parentToolUseId: event.parentToolUseId,
        }
        managed.messages.push(assistantMessage)
        managed.streamingText = ''
        managed.streamingTurnId = undefined

        // Update lastMessageRole and lastFinalMessageId for badge/unread display (only for final messages)
        if (!event.isIntermediate) {
          managed.lastMessageRole = 'assistant'
          managed.lastFinalMessageId = assistantMessage.id

          const sessionPath = getSessionStoragePath(managed.workspace.rootPath, sessionId)

          // Claude branch-cutoff support: persist message UUID + SDK session lineage in sidecar.
          // Used to guard resumeSessionAt so we only send anchors valid for the parent SDK session.
          if (event.turnId && managed.sdkSessionId && isClaudeMessageUuid(event.turnId)) {
            try {
              await saveClaudeTurnAnchor(sessionPath, assistantMessage.id, managed.sdkSessionId, event.turnId)
            } catch (error) {
              sessionLog.warn(`Failed to persist Claude turn anchor for session ${sessionId}:`, error)
            }
          }

          // Pi branch-cutoff support: remember the SDK message id → Craft
          // assistant message id mapping. The actual anchor arrives as a
          // separate `pi_turn_anchor` event one microtask later — the SDK
          // updates its leaf only AFTER firing message_end (see #782).
          if (event.sdkMessageId) {
            let cache = managed.piSdkMessageToCraftMessage
            if (!cache) {
              cache = new Map()
              managed.piSdkMessageToCraftMessage = cache
            }
            cache.set(event.sdkMessageId, assistantMessage.id)
            // Prune oldest entries when over the cap. Map preserves insertion
            // order, so the first key is the oldest.
            if (cache.size > PI_SDK_MESSAGE_ID_CACHE_LIMIT) {
              const oldest = cache.keys().next().value
              if (oldest !== undefined) cache.delete(oldest)
            }
          }
        }

        this.sendEvent({ type: 'text_complete', sessionId, text: event.text, isIntermediate: event.isIntermediate, turnId: event.turnId, parentToolUseId: event.parentToolUseId, timestamp: assistantMessage.timestamp, messageId: assistantMessage.id }, workspaceId)

        // Persist session after complete message to prevent data loss on quit
        this.persistSession(managed)
        break
      }

      case 'pi_turn_anchor': {
        // Follow-up to a `text_complete` from the Pi backend, carrying the
        // correct leaf id captured AFTER the SDK appended its assistant entry
        // (the synchronous `message_end` listener could not see it — #782).
        // Look up the Craft assistant message id by SDK message id and
        // persist the anchor to the sidecar.
        const cache = managed.piSdkMessageToCraftMessage
        const craftMessageId = cache?.get(event.sdkMessageId)
        if (!craftMessageId) {
          sessionLog.debug(`pi_turn_anchor for unknown sdkMessageId=${event.sdkMessageId}; ignoring`)
          break
        }
        const sessionPath = getSessionStoragePath(managed.workspace.rootPath, sessionId)
        try {
          await savePiTurnAnchor(sessionPath, craftMessageId, event.sdkTurnAnchor)
        } catch (error) {
          sessionLog.warn(`Failed to persist Pi turn anchor for session ${sessionId}:`, error)
        }
        break
      }

      case 'tool_start': {
        if (event.input && Object.keys(event.input).length > 0) {
          managed.toolRecoveryInputs.set(event.toolUseId, {
            toolName: event.toolName,
            input: event.input,
          })
        }
        // Format tool input paths to relative for better readability
        const formattedToolInput = formatToolInputPaths(event.input)

        // Resolve call_llm model for TurnCard badge display.
        // Resolve call_llm model short names to full IDs for display.
        // Note: Pi sessions override the model in PiEventAdapter (call_llm always uses miniModel).
        if (event.toolName === 'mcp__session__call_llm' && formattedToolInput?.model) {
          const shortName = String(formattedToolInput.model)
          const modelDef = MODEL_REGISTRY.find(m => m.id === shortName)
            || MODEL_REGISTRY.find(m => m.shortName.toLowerCase() === shortName.toLowerCase())
            || MODEL_REGISTRY.find(m => m.name.toLowerCase() === shortName.toLowerCase())
          if (modelDef) {
            formattedToolInput.model = modelDef.id
          }
        }

        // Resolve tool display metadata (icon, displayName) for skills/sources
        // Only resolve when we have input (second event for SDK dual-event pattern)
        const workspaceRootPath = managed.workspace.rootPath
        let toolDisplayMeta: ToolDisplayMeta | undefined
        if (formattedToolInput && Object.keys(formattedToolInput).length > 0) {
          const allSources = this.loadAllSourcesForSession(managed)
          toolDisplayMeta = await resolveToolDisplayMeta(event.toolName, formattedToolInput, workspaceRootPath, allSources)
        }

        // Check if a message with this toolUseId already exists FIRST
        // SDK sends two events per tool: first from stream_event (empty input),
        // second from assistant message (complete input)
        const existingStartMsg = managed.messages.find(m => m.toolUseId === event.toolUseId)
        const isDuplicateEvent = !!existingStartMsg

        // Use parentToolUseId directly from the event — CraftAgent resolves this
        // from SDK's parent_tool_use_id (authoritative, handles parallel Tasks correctly).
        // No stack or map needed; the event carries the correct parent from the start.
        const parentToolUseId = event.parentToolUseId

        // Track if we need to send an event to the renderer
        // Send on: first occurrence OR when we have new input data to update
        let shouldSendEvent = !isDuplicateEvent

        if (existingStartMsg) {
          // Update existing message with complete input (second event has full input)
          if (formattedToolInput && Object.keys(formattedToolInput).length > 0) {
            const hadInputBefore = existingStartMsg.toolInput && Object.keys(existingStartMsg.toolInput).length > 0
            existingStartMsg.toolInput = formattedToolInput
            // Send update event if we're adding input that wasn't there before
            if (!hadInputBefore) {
              shouldSendEvent = true
            }
          }
          // Also set parent if not already set
          if (parentToolUseId && !existingStartMsg.parentToolUseId) {
            existingStartMsg.parentToolUseId = parentToolUseId
          }
          // Set toolDisplayMeta if not already set (has base64 icon for viewer)
          if (toolDisplayMeta && !existingStartMsg.toolDisplayMeta) {
            existingStartMsg.toolDisplayMeta = toolDisplayMeta
          }
          // Update toolIntent if not already set (second event has intent from complete input)
          if (event.intent && !existingStartMsg.toolIntent) {
            existingStartMsg.toolIntent = event.intent
          }
          // Update toolDisplayName if not already set
          if (event.displayName && !existingStartMsg.toolDisplayName) {
            existingStartMsg.toolDisplayName = event.displayName
          }
        } else {
          // Add tool message immediately (will be updated on tool_result)
          // This ensures tool calls are persisted even if they don't complete
          const toolStartMessage: Message = {
            id: generateMessageId(),
            role: 'tool',
            content: `Running ${event.toolName}...`,
            timestamp: this.monotonic(),
            toolName: event.toolName,
            toolUseId: event.toolUseId,
            toolInput: formattedToolInput,
            toolStatus: 'executing',
            toolIntent: event.intent,
            toolDisplayName: event.displayName,
            toolDisplayMeta,  // Includes base64 icon for viewer compatibility
            turnId: event.turnId,
            parentToolUseId,
          }
          managed.messages.push(toolStartMessage)
        }

        // Activate browser agent control overlay on actionable browser tool starts.
        // Skip browser_tool help/release commands to avoid pointless overlay flashes.
        const shouldActivateOverlay = shouldActivateBrowserOverlay(
          event.toolName,
          formattedToolInput,
        )

        const overlayBpm = this.getBrowserPaneManagerForSession(sessionId)
        if (overlayBpm && shouldActivateOverlay) {
          // Ensure first browser action in a turn gets an instance before overlay activation.
          overlayBpm.getOrCreateForSession(sessionId, { workspaceId })

          const resolvedDisplayName = toolDisplayMeta?.displayName
            ?? event.displayName
            ?? event.toolName
          overlayBpm.setAgentControl(
            sessionId,
            { displayName: resolvedDisplayName, intent: event.intent },
            { workspaceId },
          )
        }

        // Send event to renderer on first occurrence OR when input data is updated
        if (shouldSendEvent) {
          const timestamp = existingStartMsg?.timestamp ?? this.monotonic()
          this.sendEvent({
            type: 'tool_start',
            sessionId,
            toolName: event.toolName,
            toolUseId: event.toolUseId,
            toolInput: formattedToolInput ?? {},
            toolIntent: event.intent,
            toolDisplayName: event.displayName,
            toolDisplayMeta,  // Includes base64 icon for viewer compatibility
            turnId: event.turnId,
            parentToolUseId,
            timestamp,
          }, workspaceId)
        }
        break
      }

      case 'tool_result': {
        // toolName comes directly from CraftAgent (resolved via ToolIndex)
        const toolName = event.toolName || 'unknown'

        // Format absolute paths to relative paths for better readability
        const rawFormattedResult = event.result ? formatPathsToRelative(event.result) : ''

        // Safety net: prevent massive tool results from bloating session JSONL (protects all backends)
        const MAX_PERSISTED_RESULT_CHARS = 200_000 // ~50K tokens
        const formattedResult = rawFormattedResult.length > MAX_PERSISTED_RESULT_CHARS
          ? rawFormattedResult.slice(0, MAX_PERSISTED_RESULT_CHARS) +
            `\n\n[Truncated for storage: ${rawFormattedResult.length.toLocaleString()} chars total]`
          : rawFormattedResult

        // Some backends omit explicit isError but still prefix with [ERROR].
        const inferredError = event.isError === true || /^\s*(\[ERROR\]|Error:|error:)/.test(formattedResult)

        // Update existing tool message (created on tool_start) instead of creating new one
        const existingToolMsg = managed.messages.find(m => m.toolUseId === event.toolUseId)
        // Track if already completed to avoid sending duplicate events
        const wasAlreadyComplete = existingToolMsg?.toolStatus === 'completed'

        sessionLog.info(`RESULT MATCH: toolUseId=${event.toolUseId}, found=${!!existingToolMsg}, toolName=${existingToolMsg?.toolName || toolName}, wasComplete=${wasAlreadyComplete}`)

        // parentToolUseId comes from CraftAgent (SDK-authoritative) or existing message
        const parentToolUseId = existingToolMsg?.parentToolUseId || event.parentToolUseId

        const recoveryCall = managed.toolRecoveryInputs.get(event.toolUseId)
        const recoveryInput = recoveryCall?.input ?? existingToolMsg?.toolInput ?? {}
        if (inferredError) {
          const observation = registerToolFailure(managed.toolRecoveryRuntime, {
            toolName: recoveryCall?.toolName ?? toolName,
            input: recoveryInput,
            result: rawFormattedResult,
          })
          this.updateHarnessState(managed, {
            currentFailure: {
              toolName: observation.toolName,
              category: observation.category,
              attempts: observation.attempts,
              decision: observation.decision,
              updatedAt: observation.lastFailedAt,
            },
          })
        } else {
          const recovered = registerToolSuccess(managed.toolRecoveryRuntime, {
            toolName: recoveryCall?.toolName ?? toolName,
            input: recoveryInput,
          })
          if (recovered) {
            try {
              const profile = this.getHarnessExecutionProfile(managed)
              const route = recordRecoveredToolRoute(managed.workspace.rootPath, {
                sessionId: managed.id,
                taskText: managed.lastSentMessage ?? managed.goalState?.objective ?? '',
                profile,
                toolName: recovered.toolName,
                category: recovered.category,
                failedInputShape: recovered.failedInputShape,
                successfulInputShape: recovered.successfulInputShape,
                failedAttempts: recovered.failedAttempts,
                traceRef: event.toolUseId,
                now: recovered.recoveredAt,
              })
              this.updateHarnessState(managed, {
                currentFailure: undefined,
                lastRecoveredRouteId: route.id,
              }, true)
            } catch (error) {
              sessionLog.warn(`Failed to persist recovered tool route for session ${sessionId}:`, error)
            }
          }
        }
        managed.toolRecoveryInputs.delete(event.toolUseId)

        if (existingToolMsg) {
          // Keep lightweight status text in `content` and store full payload in `toolResult` only.
          existingToolMsg.toolResult = formattedResult
          existingToolMsg.toolStatus = inferredError ? 'error' : 'completed'
          existingToolMsg.isError = inferredError
          // If message doesn't have parent set, use event's parentToolUseId
          if (!existingToolMsg.parentToolUseId && event.parentToolUseId) {
            existingToolMsg.parentToolUseId = event.parentToolUseId
          }
        } else {
          // No matching tool_start found — create message from result.
          // This is normal for background subagent child tools where tool_result arrives
          // without a prior tool_start. If tool_start arrives later, findToolMessage will
          // locate this message by toolUseId and update it with input/intent/displayMeta.
          sessionLog.info(`RESULT WITHOUT START: toolUseId=${event.toolUseId}, toolName=${toolName} (creating message from result)`)
          const fallbackWorkspaceRootPath = managed.workspace.rootPath
          const fallbackSources = this.loadAllSourcesForSession(managed)
          const fallbackToolDisplayMeta = await resolveToolDisplayMeta(toolName, undefined, fallbackWorkspaceRootPath, fallbackSources)

          const toolMessage: Message = {
            id: generateMessageId(),
            role: 'tool',
            content: '',
            timestamp: this.monotonic(),
            toolName: toolName,
            toolUseId: event.toolUseId,
            toolResult: formattedResult,
            toolStatus: inferredError ? 'error' : 'completed',
            toolDisplayMeta: fallbackToolDisplayMeta,
            parentToolUseId,
            isError: inferredError,
          }
          managed.messages.push(toolMessage)
        }

        // Send event to renderer if: (a) first completion, or (b) result content changed
        // (e.g., safety net auto-completed with empty result, then real result arrived later)
        const resultChanged = wasAlreadyComplete && formattedResult && existingToolMsg?.toolResult !== formattedResult
        if (!wasAlreadyComplete || resultChanged) {
          // Use existing tool message timestamp, or fallback message timestamp for ordering
          const toolResultTimestamp = existingToolMsg?.timestamp ?? (managed.messages.find(m => m.toolUseId === event.toolUseId)?.timestamp)
          this.sendEvent({
            type: 'tool_result',
            sessionId,
            toolUseId: event.toolUseId,
            toolName: toolName,
            result: formattedResult,
            turnId: event.turnId,
            parentToolUseId,
            isError: inferredError,
            timestamp: toolResultTimestamp,
          }, workspaceId)
        }

        // Safety net: when a parent Task completes, mark all its still-pending child tools as completed.
        // This handles the case where child tool_result events never arrive (e.g., subagent internal tools
        // whose results aren't surfaced through the parent stream).
        if (isParentTaskTool(toolName) || toolName === 'TaskOutput') {
          const pendingChildren = managed.messages.filter(
            m => m.parentToolUseId === event.toolUseId
              && m.toolStatus !== 'completed'
              && m.toolStatus !== 'error'
          )
          for (const child of pendingChildren) {
            child.toolStatus = 'completed'
            child.toolResult = child.toolResult || ''
            sessionLog.info(`CHILD AUTO-COMPLETED: toolUseId=${child.toolUseId}, toolName=${child.toolName} (parent ${toolName} completed)`)
            this.sendEvent({
              type: 'tool_result',
              sessionId,
              toolUseId: child.toolUseId!,
              toolName: child.toolName || 'unknown',
              result: child.toolResult || '',
              turnId: child.turnId,
              parentToolUseId: event.toolUseId,
            }, workspaceId)
          }
        }

        // Persist session after tool completes to prevent data loss on quit
        this.persistSession(managed)
        break
      }

      case 'status':
        this.sendEvent({
          type: 'status',
          sessionId,
          message: event.message,
          statusType: event.message.includes('Compacting') ? 'compacting' : undefined
        }, workspaceId)
        break

      case 'info': {
        const isCompactionComplete = event.message.startsWith('Compacted')
        const infoTimestamp = this.monotonic()

        // Persist compaction messages so they survive reload
        // Other info messages are transient (just sent to renderer)
        if (isCompactionComplete) {
          const compactionMessage: Message = {
            id: generateMessageId(),
            role: 'info',
            content: event.message,
            timestamp: infoTimestamp,
            statusType: 'compaction_complete',
          }
          managed.messages.push(compactionMessage)

          // Mark compaction complete in the session state.
          // This is done here (backend) rather than in the renderer so it's
          // not affected by CMD+R during compaction. The frontend reload
          // recovery will see awaitingCompaction=false and trigger execution.
          void markStoredCompactionComplete(managed.workspace.rootPath, sessionId)
          sessionLog.info(`Session ${sessionId}: compaction complete, marked pending plan ready`)

          // Emit usage_update so the context count badge refreshes immediately
          // after compaction, without waiting for the next message
          if (managed.tokenUsage) {
            this.sendEvent({
              type: 'usage_update',
              sessionId,
              tokenUsage: {
                inputTokens: managed.tokenUsage.inputTokens,
                contextWindow: managed.tokenUsage.contextWindow,
              },
            }, workspaceId)
          }
        }

        this.sendEvent({
          type: 'info',
          sessionId,
          message: event.message,
          statusType: isCompactionComplete ? 'compaction_complete' : undefined,
          timestamp: infoTimestamp,
        }, workspaceId)
        break
      }

      case 'error': {
        // Skip errors after handoff (plan submission, auth request) — the SDK may emit
        // an error from the interrupted query after we've already stopped processing.
        if (!managed.isProcessing) {
          sessionLog.info('Skipping error event after handoff/stop:', event.message)
          break
        }

        // Skip abort errors - these are expected when force-aborting via Query.close()
        if (event.message.includes('aborted') || event.message.includes('AbortError')) {
          sessionLog.info('Skipping abort error event (expected during interrupt)')
          break
        }

        // Defensive: detect auth-expiry text in plain errors that weren't classified
        // as typed_error (e.g. Pi SDK error path or future provider changes).
        const lowerErr = event.message.toLowerCase()
        const isPlainAuthError =
          lowerErr.includes('token is expired') ||
          lowerErr.includes('authentication token is expired') ||
          lowerErr.includes('please try signing in again') ||
          (lowerErr.includes('401') && (lowerErr.includes('unauthorized') || lowerErr.includes('auth')))

        if (isPlainAuthError && this.attemptAuthRetry(sessionId, managed, workspaceId)) {
          break
        }

        // AgentEvent uses `message` not `error`
        const errorMessage: Message = {
          id: generateMessageId(),
          role: 'error',
          content: event.message,
          timestamp: this.monotonic()
        }
        managed.messages.push(errorMessage)
        this.sendEvent({ type: 'error', sessionId, error: event.message, timestamp: errorMessage.timestamp }, workspaceId)
        break
      }

      case 'typed_error':
        // Skip errors after handoff (plan submission, auth request)
        if (!managed.isProcessing) {
          sessionLog.info('Skipping typed_error event after handoff/stop:', event.error.message || event.error.title)
          break
        }

        // Skip abort errors - these are expected when force-aborting via Query.close()
        const typedErrorMsg = event.error.message || event.error.title || ''
        if (typedErrorMsg.includes('aborted') || typedErrorMsg.includes('AbortError')) {
          sessionLog.info('Skipping typed abort error event (expected during interrupt)')
          break
        }
        // Typed errors have structured information - send both formats for compatibility
        sessionLog.info('typed_error:', JSON.stringify(event.error, null, 2))

        // Check for auth errors that can be retried by refreshing the token
        // The SDK subprocess caches the token at startup, so if it expires mid-session,
        // we get invalid_api_key errors. We can fix this by:
        // 1. Resetting the summarization client cache
        // 2. Destroying the agent (new agent's postInit() refreshes the token)
        // 3. Retrying the message
        const isAuthError = event.error.code === 'invalid_api_key' ||
          event.error.code === 'expired_oauth_token'

        if (isAuthError && this.attemptAuthRetry(sessionId, managed, workspaceId, event.error.code)) {
          // Don't add error message or send to renderer - we're handling it via retry
          break
        }

        // Build rich error message with all diagnostic fields for persistence and UI display
        const typedErrorMessage: Message = {
          id: generateMessageId(),
          role: 'error',
          // Combine title and message for content display (handles undefined gracefully)
          content: [event.error.title, event.error.message].filter(Boolean).join(': ') || 'An error occurred',
          timestamp: this.monotonic(),
          // Rich error fields for diagnostics and retry functionality
          errorCode: event.error.code,
          errorTitle: event.error.title,
          errorDetails: event.error.details,
          errorOriginal: event.error.originalError,
          errorCanRetry: event.error.canRetry,
        }
        managed.messages.push(typedErrorMessage)
        // Send typed_error event with full structure for renderer to handle
        this.sendEvent({
          type: 'typed_error',
          sessionId,
          error: {
            code: event.error.code,
            title: event.error.title,
            message: event.error.message,
            actions: event.error.actions,
            canRetry: event.error.canRetry,
            details: event.error.details,
            originalError: event.error.originalError,
          },
          timestamp: typedErrorMessage.timestamp,
        }, workspaceId)
        break

      case 'task_backgrounded':
      case 'task_progress':
        // Forward background task events directly to renderer
        this.sendEvent({
          ...event,
          sessionId,
        }, workspaceId)
        break

      case 'task_completed':
        // Store output for later retrieval via getTaskOutput()
        if (managed) {
          managed.backgroundTaskOutputs.set(event.taskId, {
            outputFile: event.outputFile || '',
            summary: event.summary || '',
            status: event.status,
            completedAt: Date.now(),
          })
          // O(1) index for getTaskOutput() — avoids scanning all sessions
          this.taskOutputIndex.set(event.taskId, sessionId)
          sessionLog.info(`Background task ${event.taskId} completed (status=${event.status})`)

          // Evict stale entries older than 1 hour to bound memory growth
          const ONE_HOUR = 3_600_000
          const now = Date.now()
          for (const [tid, info] of managed.backgroundTaskOutputs) {
            if (now - info.completedAt > ONE_HOUR) {
              managed.backgroundTaskOutputs.delete(tid)
              this.taskOutputIndex.delete(tid)
            }
          }
        }
        // Forward to renderer for UI update
        this.sendEvent({
          ...event,
          sessionId,
        }, workspaceId)
        break

      case 'shell_backgrounded':
        // Store the command for later process killing
        if (event.command && managed) {
          managed.backgroundShellCommands.set(event.shellId, event.command)
          sessionLog.info(`Stored command for shell ${event.shellId}: ${event.command.slice(0, 50)}...`)
        }
        // Forward to renderer
        this.sendEvent({
          ...event,
          sessionId,
        }, workspaceId)
        break

      case 'source_activated': {
        // A source was auto-activated mid-turn. The server schedules a re-send of the
        // original message with a "[<slug> activated]" suffix so headless deployments
        // (WebUI, docker server) chain activations the same way the renderer used to.
        // The renderer still receives the event to render activation feedback, but no
        // longer fires its own auto_retry (see processor.ts).
        sessionLog.info(`Source "${event.sourceSlug}" activated for session ${sessionId}, scheduling auto-retry`)

        this.sendEvent({
          type: 'source_activated',
          sessionId,
          sourceSlug: event.sourceSlug,
          originalMessage: event.originalMessage,
        }, workspaceId)

        if (!managed) break

        const originalMessage = event.originalMessage ?? ''
        if (!originalMessage.trim()) {
          sessionLog.warn(`Source "${event.sourceSlug}" activated for session ${sessionId}, but originalMessage was empty; skipping auto-retry`)
          break
        }

        const messageWithSuffix = `${originalMessage}\n\n[${event.sourceSlug} activated]`
        const messageCountAtSchedule = managed.messages.length

        // Stash the retry payload so a duplicate sendMessage from a legacy renderer
        // (mixed-version rollout: new server + v0.9.5 Electron client) gets deduped.
        // 2s window covers WS latency tail on flaky mobile / proxy links.
        managed.autoRetryPending = {
          content: messageWithSuffix,
          deadlineMs: Date.now() + 2000,
          committed: false,
        }

        if (managed.autoRetryTimer) clearTimeout(managed.autoRetryTimer)
        managed.autoRetryTimer = setTimeout(() => {
          const current = this.sessions.get(sessionId)
          if (!current) return
          current.autoRetryTimer = undefined

          // If a user follow-up arrived in the 100ms window, skip — they preempted us.
          if (current.messages.length > messageCountAtSchedule) {
            sessionLog.info(`Auto-retry skipped for ${sessionId}: follow-up message arrived first`)
            current.autoRetryPending = undefined
            return
          }

          // Note: do NOT clear autoRetryPending here — sendMessage() needs to see it
          // so a legacy renderer's duplicate RPC arriving ~50ms later gets dropped.
          // The pending slot is cleared by the deadline check in sendMessage, by the
          // next matching sendMessage that drops as a duplicate, or by session deletion.
          this.sendMessage(sessionId, messageWithSuffix).catch(err => {
            sessionLog.error(`Auto-retry sendMessage failed for ${sessionId}:`, err)
          })
        }, 100)
        break
      }

      case 'complete':
        // Complete event from CraftAgent - accumulate usage from this turn
        // Actual 'complete' sent to renderer comes from the finally block in sendMessage
        if (event.usage) {
          // Initialize tokenUsage if not set
          if (!managed.tokenUsage) {
            managed.tokenUsage = {
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              contextTokens: 0,
              costUsd: 0,
            }
          }
          // inputTokens = current context size (full conversation sent this turn), NOT accumulated
          // Each API call sends the full conversation history, so we use the latest value
          managed.tokenUsage.inputTokens = event.usage.inputTokens
          // outputTokens and costUsd are accumulated across all turns (total session usage)
          managed.tokenUsage.outputTokens += event.usage.outputTokens
          managed.tokenUsage.totalTokens = managed.tokenUsage.inputTokens + managed.tokenUsage.outputTokens
          managed.tokenUsage.costUsd += event.usage.costUsd ?? 0
          // Cache tokens reflect current state, not accumulated
          managed.tokenUsage.cacheReadTokens = event.usage.cacheReadTokens ?? 0
          managed.tokenUsage.cacheCreationTokens = event.usage.cacheCreationTokens ?? 0
          // Update context window (use latest value - may change if model switches)
          if (event.usage.contextWindow) {
            managed.tokenUsage.contextWindow = event.usage.contextWindow
          }
        }
        break

      case 'usage_update':
        // Real-time usage update for context display during processing
        // Update managed session's tokenUsage with latest context size
        if (event.usage) {
          if (!managed.tokenUsage) {
            managed.tokenUsage = {
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              contextTokens: 0,
              costUsd: 0,
            }
          }
          // Update only inputTokens (current context size) - other fields accumulate on complete
          managed.tokenUsage.inputTokens = event.usage.inputTokens
          if (event.usage.contextWindow) {
            managed.tokenUsage.contextWindow = event.usage.contextWindow
          }

          // Send to renderer for immediate UI update
          this.sendEvent({
            type: 'usage_update',
            sessionId: managed.id,
            tokenUsage: {
              inputTokens: event.usage.inputTokens,
              contextWindow: event.usage.contextWindow,
            },
          }, workspaceId)
        }
        break

      case 'steer_undelivered':
        // Steer message was not delivered (no PreToolUse fired before turn ended).
        // Re-queue it so it's sent as a normal message on the next turn.
        sessionLog.info(`Steer message undelivered, re-queuing for session ${sessionId}`)
        managed.messageQueue.push({ message: event.message })
        managed.wasInterrupted = true
        break

      // Note: working_directory_changed is user-initiated only (via updateWorkingDirectory),
      // the agent no longer has a change_working_directory tool
    }
  }

  private sendEvent(event: SessionEvent, workspaceId?: string): void {
    if (!this.eventSink) {
      sessionLog.warn('Cannot send event - no event sink')
      return
    }

    if (!workspaceId) {
      sessionLog.warn(`Cannot send ${event.type} event - no workspaceId`)
      return
    }

    this.eventSink(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId }, event)
  }

  /**
   * Queue a text delta for batched sending (performance optimization)
   * Instead of sending 50+ IPC events per second, batches deltas and flushes every 50ms
   */
  private queueDelta(sessionId: string, workspaceId: string, delta: string, turnId?: string): void {
    const existing = this.pendingDeltas.get(sessionId)
    if (existing) {
      // Append to existing batch
      existing.delta += delta
      // Keep the latest turnId (should be the same, but just in case)
      if (turnId) existing.turnId = turnId
    } else {
      // Start new batch
      this.pendingDeltas.set(sessionId, { delta, turnId })
    }

    // Schedule flush if not already scheduled
    if (!this.deltaFlushTimers.has(sessionId)) {
      const timer = setTimeout(() => {
        this.flushDelta(sessionId, workspaceId)
      }, DELTA_BATCH_INTERVAL_MS)
      this.deltaFlushTimers.set(sessionId, timer)
    }
  }

  /** Remove a failed assistant's unsent batch without affecting another stream. */
  private discardDelta(sessionId: string, turnId: string): void {
    if (this.pendingDeltas.get(sessionId)?.turnId !== turnId) return
    const timer = this.deltaFlushTimers.get(sessionId)
    if (timer) clearTimeout(timer)
    this.deltaFlushTimers.delete(sessionId)
    this.pendingDeltas.delete(sessionId)
  }

  /**
   * Flush any pending deltas for a session (sends batched IPC event)
   * Called on timer or when streaming ends (text_complete)
   */
  private flushDelta(sessionId: string, workspaceId: string): void {
    // Clear the timer
    const timer = this.deltaFlushTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      this.deltaFlushTimers.delete(sessionId)
    }

    // Send batched delta if any
    const pending = this.pendingDeltas.get(sessionId)
    if (pending && pending.delta) {
      this.sendEvent({
        type: 'text_delta',
        sessionId,
        delta: pending.delta,
        turnId: pending.turnId
      }, workspaceId)
      this.pendingDeltas.delete(sessionId)
    }
  }

  /**
   * Execute a prompt automation by creating a new session and sending the prompt.
   *
   * The options-object form replaced the previous positional-args signature
   * once the param list outgrew readability — `thinkingLevel` was the trigger.
   * When `thinkingLevel` is omitted, `createSession` falls back to the
   * workspace default (then DEFAULT_THINKING_LEVEL).
   */
  async executePromptAutomation(
    input: ExecutePromptAutomationInput,
  ): Promise<{ sessionId: string }> {
    const {
      workspaceId,
      workspaceRootPath,
      prompt,
      labels,
      permissionMode,
      mentions,
      llmConnection,
      model,
      thinkingLevel,
      automationName,
      telegramTopic,
    } = input

    // Warn if llmConnection was specified but doesn't resolve
    if (llmConnection) {
      const connection = resolveSessionConnection(llmConnection)
      if (!connection) {
        sessionLog.warn(`[Automations] llmConnection "${llmConnection}" not found, using default`)
      }
    }

    // Resolve @mentions to source/skill slugs
    const resolved = mentions ? this.resolveAutomationMentions(workspaceRootPath, mentions) : undefined

    // Ensure labels exist in workspace config before assigning to session
    const resolvedLabels = labels?.length
      ? ensureLabelsExist(workspaceRootPath, labels)
      : labels

    // Use automation name if provided, otherwise fall back to prompt snippet
    const fallback = `Automation: ${prompt.slice(0, 50)}${prompt.length > 50 ? '...' : ''}`
    const sessionName = automationName || fallback

    // Create a new session for this automation
    const session = await this.createSession(workspaceId, {
      name: sessionName,
      labels: resolvedLabels,
      permissionMode: permissionMode || 'safe',
      enabledSourceSlugs: resolved?.sourceSlugs,
      llmConnection,
      model,
      thinkingLevel,
    })

    // Populate triggeredBy metadata so title generation is explicitly skipped
    // and the session is identifiable as automation-initiated after reload
    const managed = this.sessions.get(session.id)
    if (managed) {
      managed.triggeredBy = { automationName, timestamp: Date.now() }
      this.persistSession(managed)
    }

    // Notify renderer to hydrate full session metadata (including title)
    // before streaming events arrive. Without this, the renderer may create
    // a synthetic empty session and temporarily show "New chat".
    this.sendEvent({ type: 'session_created', sessionId: session.id }, workspaceId)

    // Bind the new session to its Telegram forum topic if the matcher
    // declared `telegramTopic`. Done before `sendMessage` so the first
    // assistant tokens already route through the bound topic. Failure
    // is logged inside the binder; the session continues unbound.
    if (this.automationBinder && telegramTopic && telegramTopic.trim().length > 0) {
      try {
        await this.automationBinder({
          workspaceId,
          sessionId: session.id,
          topicName: telegramTopic.trim(),
        })
      } catch (err) {
        sessionLog.warn('[Automations] automation binder threw', {
          sessionId: session.id,
          telegramTopic,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // Send the prompt
    await this.sendMessage(session.id, prompt, undefined, undefined, {
      skillSlugs: resolved?.skillSlugs,
    })

    return { sessionId: session.id }
  }

  /**
   * Resolve @mentions in automation prompts to source and skill slugs
   */
  private resolveAutomationMentions(workspaceRootPath: string, mentions: string[]): { sourceSlugs: string[]; skillSlugs: string[] } | undefined {
    const sources = loadWorkspaceSources(workspaceRootPath)
    const skills = loadAllSkills(workspaceRootPath)
    const sourceSlugs: string[] = []
    const skillSlugs: string[] = []

    for (const mention of mentions) {
      if (sources.some(s => s.config.slug === mention)) {
        sourceSlugs.push(mention)
      } else if (skills.some(s => s.slug === mention)) {
        skillSlugs.push(mention)
      } else {
        sessionLog.warn(`[Automations] Unknown mention: @${mention}`)
      }
    }

    return (sourceSlugs.length > 0 || skillSlugs.length > 0) ? { sourceSlugs, skillSlugs } : undefined
  }

  // ============================================
  // Export / Import / Dispatch
  // ============================================

  private async generateRemoteTransferSummary(managed: ManagedSession): Promise<string | null> {
    await this.ensureMessagesLoaded(managed)

    const messages = managed.messages
      .filter(m => m.role === 'user' || m.role === 'assistant')
      .filter(m => !m.isIntermediate)
      .map(m => ({
        type: m.role as 'user' | 'assistant',
        content: m.content,
      }))

    if (messages.length === 0) return null

    const workspaceRootPath = managed.workspace.rootPath
    const wsConfig = loadWorkspaceConfig(workspaceRootPath)
    const defaultModel = wsConfig?.defaults?.model
    const backendContext = resolveBackendContext({
      sessionConnectionSlug: managed.llmConnection,
      workspaceDefaultConnectionSlug: wsConfig?.defaults?.defaultLlmConnection,
      managedModel: managed.model || defaultModel,
    })

    const miniModel = backendContext.connection
      ? (getMiniModel(backendContext.connection) ?? backendContext.connection.defaultModel ?? getDefaultSummarizationModel())
      : getDefaultSummarizationModel()

    const envOverrides: Record<string, string> = {
      CRAFT_WORKSPACE_PATH: workspaceRootPath,
      ...(miniModel ? { ANTHROPIC_DEFAULT_HAIKU_MODEL: miniModel } : {}),
    }

    const agent = createBackendFromResolvedContext({
      context: backendContext,
      hostRuntime: buildBackendHostRuntimeContext(),
      coreConfig: {
        workspace: managed.workspace,
        session: {
          id: `${managed.id}-remote-transfer-summary`,
          workspaceRootPath,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
          workingDirectory: managed.workingDirectory,
          sdkCwd: managed.sdkCwd,
          model: managed.model,
          llmConnection: managed.llmConnection,
          permissionMode: managed.permissionMode,
          previousPermissionMode: managed.previousPermissionMode,
        },
        miniModel,
        envOverrides,
        isHeadless: true,
      },
      providerOptions: { piAuthProvider: backendContext.connection?.piAuthProvider },
    })

    try {
      return await generateConversationSummary(messages, agent.runMiniCompletion.bind(agent))
    } finally {
      await disposeTemporaryAgentRuntime(agent, 'generateConversationSummary')
    }
  }

  async exportRemoteSessionTransfer(sessionId: string, workspaceId: string): Promise<RemoteSessionTransferPayload | null> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`[dispatch] Cannot export remote transfer: ${sessionId} not found`)
      return null
    }

    if (managed.workspace.id !== workspaceId) {
      sessionLog.warn(`[dispatch] Session ${sessionId} does not belong to workspace ${workspaceId}`)
      return null
    }

    if (managed.isProcessing) {
      sessionLog.warn(`[dispatch] Cannot export remote transfer ${sessionId}: still processing`)
      return null
    }

    this.persistSession(managed)
    await sessionPersistenceQueue.flush(sessionId)

    const summary = await this.generateRemoteTransferSummary(managed)
    if (!summary) {
      sessionLog.warn(`[dispatch] Failed to generate remote transfer summary for ${sessionId}`)
      return null
    }

    return {
      sourceSessionId: managed.id,
      name: managed.name,
      sessionStatus: managed.sessionStatus,
      labels: managed.labels,
      permissionMode: managed.permissionMode,
      summary,
    }
  }

  async importRemoteSessionTransfer(
    workspaceId: string,
    payload: RemoteSessionTransferPayload,
  ): Promise<ImportRemoteSessionTransferResult> {
    if (!payload || typeof payload !== 'object' || typeof payload.summary !== 'string' || !payload.summary.trim()) {
      throw new Error('Invalid remote session transfer payload')
    }

    const session = await this.createSession(workspaceId, {
      name: payload.name,
      permissionMode: payload.permissionMode,
      sessionStatus: payload.sessionStatus,
      labels: payload.labels,
    })

    const managed = this.sessions.get(session.id)
    if (!managed) {
      throw new Error(`Transferred session ${session.id} was not created`)
    }

    managed.transferredSessionSummary = payload.summary.trim()
    managed.transferredSessionSummaryApplied = false
    this.persistSession(managed)
    await sessionPersistenceQueue.flush(session.id)

    return { sessionId: session.id }
  }

  /**
   * Export a session as a portable SessionBundle.
   *
   * Steps:
   * 1. Validate session exists and resolve its workspace
   * 2. If session is processing, refuse (caller must stop it first)
   * 3. Flush pending persistence writes
   * 4. Serialize session directory into a bundle
   */
  async exportSession(sessionId: string, workspaceId: string): Promise<SessionBundle | null> {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      sessionLog.warn(`[dispatch] Cannot export session: ${sessionId} not found`)
      return null
    }

    if (managed.workspace.id !== workspaceId) {
      sessionLog.warn(`[dispatch] Session ${sessionId} does not belong to workspace ${workspaceId}`)
      return null
    }

    if (managed.isProcessing) {
      sessionLog.warn(`[dispatch] Cannot export session ${sessionId}: still processing`)
      return null
    }

    // Flush pending writes to ensure JSONL is up to date
    this.persistSession(managed)
    await sessionPersistenceQueue.flush(sessionId)

    const bundle = serializeSession(managed.workspace.rootPath, sessionId)
    if (!bundle) {
      sessionLog.error(`[dispatch] Failed to serialize session ${sessionId}`)
      return null
    }

    return bundle
  }

  /**
   * Import a session bundle into a target workspace.
   *
   * Steps:
   * 1. Validate bundle structure and target workspace
   * 2. Generate new session ID (fork) or use original (move)
   * 3. Create session directory and write JSONL + files
   * 4. Register session in-memory
   * 5. Emit session_created event
   * 6. Return new session ID and compatibility warnings
   */
  async importSession(
    workspaceId: string,
    bundle: SessionBundle,
    mode: DispatchMode,
  ): Promise<{ sessionId: string; warnings?: string[] }> {
    sessionLog.info(`[import] Starting import: workspaceId=${workspaceId}, mode=${mode}, bundleSessionId=${bundle?.session?.header?.id ?? 'unknown'}, files=${bundle?.files?.length ?? 0}`)

    if (!validateBundle(bundle)) {
      throw new Error('Invalid session bundle')
    }

    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) {
      throw new Error(`Workspace ${workspaceId} not found`)
    }

    sessionLog.info(`[import] Target workspace: "${workspace.name}" at ${workspace.rootPath}`)

    const warnings: string[] = []
    const workspaceRootPath = workspace.rootPath

    // Determine session ID
    const sessionId = mode === 'move'
      ? bundle.session.header.id
      : generateSessionId(workspaceRootPath)

    // Check for ID collision on move
    if (mode === 'move' && this.sessions.has(sessionId)) {
      throw new Error(`Session ${sessionId} already exists in target workspace`)
    }

    // Create session directory with all subdirectories
    const sessionDir = ensureSessionDir(workspaceRootPath, sessionId)

    // Build the stored session from bundle data
    const header = bundle.session.header
    const storedSession: StoredSession = {
      id: sessionId,
      workspaceRootPath,
      sdkSessionId: header.sdkSessionId, // Preserved initially; fork logic below may clear it
      // Always regenerate sdkCwd for the target workspace.
      // The source sdkCwd points to a path on the originating server
      // which doesn't exist here (cross-server transfer).
      sdkCwd: getSessionStoragePath(workspaceRootPath, sessionId),
      name: header.name,
      createdAt: header.createdAt,
      lastUsedAt: Date.now(),
      lastMessageAt: header.lastMessageAt,
      isFlagged: header.isFlagged,
      permissionMode: header.permissionMode,
      previousPermissionMode: header.previousPermissionMode,
      sessionStatus: header.sessionStatus,
      labels: header.labels,
      enabledSourceSlugs: header.enabledSourceSlugs,
      workingDirectory: header.workingDirectory,
      model: header.model,
      llmConnection: header.llmConnection,
      connectionLocked: header.connectionLocked,
      thinkingLevel: header.thinkingLevel,
      hidden: header.hidden,
      transferredSessionSummary: header.transferredSessionSummary,
      transferredSessionSummaryApplied: header.transferredSessionSummaryApplied,
      messages: bundle.session.messages,
      tokenUsage: header.tokenUsage ?? DEFAULT_TOKEN_USAGE,
    }

    // Fork-specific: set up SDK branching if branchInfo provided
    if (mode === 'fork' && bundle.branchInfo) {
      storedSession.branchFromSdkSessionId = bundle.branchInfo.sdkSessionId
      storedSession.branchFromSdkTurnId = bundle.branchInfo.sdkTurnId
      storedSession.branchFromSdkCwd = bundle.branchInfo.sdkCwd
    }

    // Fork-specific: clear sharing state and attempt resume-first strategy
    if (mode === 'fork') {
      storedSession.sharedUrl = undefined
      storedSession.sharedId = undefined

      // Resume-first: try to find a compatible LLM connection on the target workspace.
      // If found and the session has an sdkSessionId, preserve it for API-level resume.
      // If not, clear SDK state and fall back to transferred session summary.
      const sourceProviderType = header.llmConnection
        ? getLlmConnection(header.llmConnection)?.providerType
        : undefined
      const compatibleConnection = sourceProviderType
        ? this.findCompatibleLlmConnection(workspaceRootPath, sourceProviderType)
        : null

      if (compatibleConnection && storedSession.sdkSessionId) {
        // Resume path: compatible credentials exist — preserve SDK session ID
        sessionLog.info(`[import] Fork: compatible ${sourceProviderType} connection "${compatibleConnection}" found — preserving sdkSessionId for resume`)
        storedSession.llmConnection = compatibleConnection
        storedSession.connectionLocked = false
      } else {
        // Summary path: no compatible connection or no SDK session — clear for fresh start
        if (storedSession.llmConnection) {
          sessionLog.info(`[import] Fork: no compatible ${sourceProviderType ?? 'unknown'} connection — clearing, will use summary context`)
        }
        storedSession.sdkSessionId = undefined
        storedSession.llmConnection = undefined
        storedSession.connectionLocked = false
      }
      // Clear thinking level so the session inherits the workspace default
      storedSession.thinkingLevel = undefined
      // Clear working directory — the source path won't exist on a different server.
      // The user can set a new cwd after the session is transferred.
      storedSession.workingDirectory = undefined
    }

    // Check source compatibility (before writing JSONL so fixes are persisted)
    if (storedSession.enabledSourceSlugs?.length) {
      const availableSources = loadWorkspaceSources(workspaceRootPath)
      const availableSlugs = new Set(availableSources.map(s => s.config.slug))
      const missingSources = storedSession.enabledSourceSlugs.filter(s => !availableSlugs.has(s))
      if (missingSources.length > 0) {
        sessionLog.warn(`[import] Sources not available: ${missingSources.join(', ')}`)
        warnings.push(`Sources not available in target workspace: ${missingSources.join(', ')}`)
      }
    }

    // Check LLM connection compatibility for move mode (fork already cleared above)
    if (mode === 'move' && storedSession.llmConnection) {
      sessionLog.info(`[import] Checking LLM connection: "${storedSession.llmConnection}"`)
      const conn = resolveSessionConnection(storedSession.llmConnection, undefined)
      if (!conn) {
        sessionLog.warn(`[import] LLM connection "${storedSession.llmConnection}" not found — clearing to use default`)
        warnings.push(`LLM connection "${storedSession.llmConnection}" not found in target — session will use default`)
        storedSession.llmConnection = undefined
        storedSession.connectionLocked = false
      } else {
        sessionLog.info(`[import] LLM connection "${storedSession.llmConnection}" resolved OK`)
      }
    } else if (mode === 'move' && !storedSession.llmConnection) {
      sessionLog.info('[import] No LLM connection in bundle — will use default')
    }

    // Write JSONL file (after compatibility checks so remapped values are persisted)
    const sessionFile = getSessionFilePath(workspaceRootPath, sessionId)
    sessionLog.info(`[import] Writing JSONL: ${sessionFile} (llmConnection=${storedSession.llmConnection ?? 'default'}, messages=${storedSession.messages.length})`)
    writeSessionJsonl(sessionFile, storedSession)

    // Write all bundle files (attachments, plans, data, downloads, etc.)
    // Uses restoreFiles() for path traversal, size, and base64 validation.
    restoreFiles(sessionDir, bundle.files)

    // Register in-memory — pass session metadata without messages to avoid
    // StoredMessage[] vs Message[] type mismatch, then convert messages separately
    const { messages: bundleMessages, ...sessionMeta } = storedSession
    const managed = createManagedSession(sessionMeta, workspace, {
      messagesLoaded: true,
      workingDirectory: storedSession.workingDirectory,
    })
    managed.messages = bundleMessages.map(storedToMessage)

    setPermissionMode(sessionId, managed.permissionMode ?? 'ask', { changedBy: 'restore' })
    if (managed.previousPermissionMode) {
      hydratePreviousPermissionMode(sessionId, managed.previousPermissionMode)
    }

    this.sessions.set(sessionId, managed)

    // Initialize automation metadata
    const automationSystem = this.automationSystems.get(workspaceRootPath)
    if (automationSystem) {
      automationSystem.setInitialSessionMetadata(sessionId, {
        permissionMode: storedSession.permissionMode,
        labels: storedSession.labels,
        isFlagged: storedSession.isFlagged,
        sessionStatus: storedSession.sessionStatus,
        sessionName: managed.name,
      })
    }

    // Emit session_created so renderer picks it up
    this.sendEvent({ type: 'session_created', sessionId }, workspaceId)

    sessionLog.info(`[import] Complete: sessionId=${sessionId}, transferredSummary=${managed.transferredSessionSummary ? `${managed.transferredSessionSummary.length} chars` : 'none'}, applied=${managed.transferredSessionSummaryApplied}, warnings=${warnings.length > 0 ? warnings.join('; ') : 'none'}`)
    return { sessionId, warnings: warnings.length > 0 ? warnings : undefined }
  }

  /**
   * Find an LLM connection on this server that matches the given provider type.
   * Checks workspace default first, then falls back to any matching connection.
   */
  private findCompatibleLlmConnection(workspaceRootPath: string, providerType: string): string | null {
    const wsConfig = loadWorkspaceConfig(workspaceRootPath)
    const defaultSlug = wsConfig?.defaults?.defaultLlmConnection
    if (defaultSlug) {
      const conn = getLlmConnection(defaultSlug)
      if (conn?.providerType === providerType) return defaultSlug
    }
    // Fall back: any connection with matching provider type
    const connections = getLlmConnections()
    const match = connections.find(c => c.providerType === providerType)
    return match?.slug ?? null
  }

  /**
   * Clean up all resources held by the SessionManager.
   * Should be called on app shutdown to prevent resource leaks.
   */
  async cleanup(): Promise<void> {
    sessionLog.info('Cleaning up resources...')

    // Dispose all active backend runtimes first. This stops Pi/Claude SDK
    // subprocesses, MCP pool servers, and source transports before timers and
    // watchers are torn down.
    await Promise.all([...this.sessions.values()].map(async (managed) => {
      try {
        this.clearSpawnHandoffWait(managed)
        if (managed.autoRetryTimer) {
          clearTimeout(managed.autoRetryTimer)
          managed.autoRetryTimer = undefined
        }
        managed.autoRetryPending = undefined
        await this.disposeManagedAgentRuntime(managed, 'session manager shutdown')
      } catch (error) {
        sessionLog.warn(`Failed to dispose runtime for ${managed.id} during shutdown: ${error instanceof Error ? error.message : error}`)
      }
    }))

    // Stop all ConfigWatchers (file system watchers)
    for (const [path, watcher] of this.configWatchers) {
      watcher.stop()
      sessionLog.info(`Stopped config watcher for ${path}`)
    }
    this.configWatchers.clear()

    // Dispose all AutomationSystems (includes scheduler, handlers, and event loggers)
    for (const [workspacePath, automationSystem] of this.automationSystems) {
      try {
        automationSystem.dispose()
        sessionLog.info(`Disposed AutomationSystem for ${workspacePath}`)
      } catch (error) {
        sessionLog.error(`Failed to dispose AutomationSystem for ${workspacePath}:`, error)
      }
    }
    this.automationSystems.clear()

    // Clear all pending delta flush timers
    for (const [sessionId, timer] of this.deltaFlushTimers) {
      clearTimeout(timer)
    }
    this.deltaFlushTimers.clear()
    this.pendingDeltas.clear()

    // Clear pending credential resolvers (they won't be resolved, but prevents memory leak)
    this.pendingCredentialResolvers.clear()
    this.pendingPermissionRequests.clear()
    this.adminRememberApprovals.clear()

    // Clean up session-scoped tool callbacks for all sessions
    for (const sessionId of this.sessions.keys()) {
      unregisterSessionScopedToolCallbacks(sessionId)
    }

    sessionLog.info('Cleanup complete')
  }
}

