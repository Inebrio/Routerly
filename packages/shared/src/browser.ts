/**
 * Browser-safe entry point for @routerly/shared.
 * Exports only static JSON data and type-only definitions — no Node.js APIs.
 */

// Static configuration data (JSON, safe in any environment)
import providersConf from './conf/providers.json' with { type: 'json' };
export { providersConf };
import mcpCatalogConf from './conf/mcp-catalog.json' with { type: 'json' };
export const mcpCatalog = mcpCatalogConf as unknown as import('./types/mcp-gateway.js').McpCatalogEntry[];

// Static notification event list and secret-field map (safe for browser — plain data)
export {
  RANKING_ALGORITHMS, RANKING_DECISION_MIN_CONFIDENCE, DECISION_POLICY_MIN_CONFIDENCE, DECISION_POLICY_MODES, ROUTING_POLICY_TYPES, ORCHESTRATOR_POLICY_TYPES, supportsRoutingProfile, QUOTA_RESERVE_DEFAULT_PERCENT, DEFAULT_RANKING_ALGORITHM, SELECTOR_TYPES, NOTIFICATION_EVENTS, CHANNEL_SECRET_FIELDS, OPTIONAL_CHANNEL_SECRET_FIELDS, DEFAULT_ROUTER_TIMEOUT_MS, LOCAL_SLOW_PROVIDERS, RECOMMENDED_LOCAL_TIMEOUT_MS, slowProviderTimeoutWarning, isLowTimeoutMs, isLocalSlowModel, PASSTHROUGH_MODEL_ID, CALL_TYPES, CALL_SETTINGS, CALL_TIERS, CALL_MAX_OUTPUT_TOKENS_MIN, CALL_MAX_OUTPUT_TOKENS_MAX, CALL_DEFAULT_THRESHOLDS, validateCallConfig, CALL_POLICY_TYPES, ROUTING_PURPOSES, CALL_POLICY_DEFAULT_TIMEOUT_MS, effectiveCallPolicies, callConfigInactiveReason, callPolicyWeights, effectiveCallThresholds, callTierFor, callConfigWarnings, CALL_POLICY_MODES, CALL_MODEL_POLICY_TYPES, CALL_LEVEL_RANK, callLevelOf, callValueRanges, callSettingsFromSimple, simpleFromCallSettings, customCallSettings, normalizeProposedValue, combineCallValues, requestedOutputTokens, callSettingSupport, defaultCallSettingSupport, isCompletionCall, blocksResponseStreaming,
  suggestConnectionLabel, isConnectionLabelTaken, suggestRouterSlug, CAPABILITY_KEYS, normalizeCapabilities, isDecisionModel, isEmbeddingModel, hasPrice,
  isModelRoutable, modelStatus, MODEL_STATUSES, routerUsesModel, modelHasPromptCache, CATALOG_SYNC_DEFAULT_OFF, API_KEY_REQUIRED_PROVIDERS,
  UPDATE_CHANNELS, normalizeUpdateChannel,
  isValidUpdateChannel, UPDATE_CHANNEL_ERROR, LOG_LEVELS,
} from './types/config.js';
// The one definition of a quota model (ROUT-1059): pure, so the dashboard asks the same question as the service.
export { SUBSCRIPTION_PROVIDERS, quotaModelReason, isQuotaModel, isSubscriptionModel, quotaRemainingShare } from './quota-model.js';
export type { QuotaModelReason } from './quota-model.js';
// Time-of-day prices (ROUT-1041): pure, so the dashboard reads the same window as the service.
export { activeWindow, nextPriceChange, validatePricingSchedule, usableSchedule, windowLabel, isUsableTier } from './pricing-schedule.js';
export type { PricingScheduleIssue } from './pricing-schedule.js';
export { PRICE_WINDOW_DAYS } from './types/config.js';
export type { PriceWindow, PriceWindowDay } from './types/config.js';
// The gateway address rule (ROUT-1282): pure, so the dashboard judges loopback the same way as the service.
export { resolveGatewayUrl, isLoopbackUrl } from './gateway-url.js';
export type { GatewayUrl } from './gateway-url.js';
export type { QuotaCost } from './types/config.js';
export type { CapabilityKey, ModelCapabilities, NotificationEvent, RankingAlgorithmId, RankingDecisionConfig, DecisionPolicyConfig, DecisionPolicyMode, UpdateChannel, NormalizedUpdateChannel, CatalogSyncSummary, ModelUsage, ModelStatus } from './types/config.js';

export { MODEL_KINDS, MODEL_TEST_CODES, SELECTABLE_KINDS, isUsableKind, kindFromId, modelKind, servingKind, kindConflict, capabilitiesForKind, classifyById } from './types/model-kind.js';
export type { ModelKind, ModelTestCode, ModelTestResult, SelectableKind } from './types/model-kind.js';

// Readable catalog for those events (T51) — plain data plus pure functions
export {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_EVENT_CATALOG,
  notificationTitle,
  notificationCategory,
  notificationCause,
} from './types/notifications.js';
export type { NotificationCategory, NotificationEventMeta } from './types/notifications.js';

// Usage request types (T60) — plain data plus pure functions
export { ACCESS_TOKEN_PREFIX, API_TOKEN_MAX_DAYS, ACCESS_TOKEN_WARN_DAYS, SCOPE_PRESETS, permissionArea, scopeFromPreset } from './types/access-tokens.js';
export type { TokenAudience, ScopePreset } from './types/access-tokens.js';
export { REQUEST_TYPES, requestTypeFromPath, requestTypeLabel, AUXILIARY_KINDS, AUXILIARY_FILTERS, isAuxiliaryFilter, matchesAuxiliary, countAuxiliary, auxiliaryKindLabel } from './types/usage.js';
export type {
  RequestType, AuxiliaryKind, AuxiliaryFilter, SavingsBaseline, SavingsOptimizerEntry, SavingsSummary, UsageSeries, UsageSeriesPoint, CacheQuotaMetrics, CacheQuotaSummary,
} from './types/usage.js';

// Unified call timeline (ROUT-563) — plain data plus types
export { TIMELINE_EVENT_KINDS } from './types/timeline.js';
export type {
  TimelineEventKind, ActivityKind, ActivityOutcome, ActivityRecord, TimelineEvent, TimelineGroup, InFlightRequest,
} from './types/timeline.js';

// Experiments (T70) — plain data plus pure functions
export {
  EXPERIMENT_ROTATIONS,
  EXPERIMENT_PICK_REASONS,
  STICKY_KEYS,
  ROTATION_CATALOG,
  STICKY_KEY_CATALOG,
  DEFAULT_MIN_SAMPLES_PER_VARIANT,
  rotationLabel,
  rotationDescription,
  variantShares,
} from './types/experiments.js';
export type {
  ExperimentConfig,
  ExperimentRotation,
  ExperimentPickReason,
  ExperimentRotationMeta,
  ExperimentStickyKey,
  ExperimentVariant,
  ExperimentJudge,
  ExperimentJudgeTally,
  ExperimentVariantMetrics,
  ExperimentMetrics,
} from './types/experiments.js';

// Spend groups: a shared ceiling over several routers (ROUT-625)
export { SPEND_GROUP_METRICS, SPEND_LIMIT_METRICS } from './types/spend-groups.js';
export type {
  SpendGroupConfig, SpendGroupUsage, SpendLimitConfig, SpendLimitView,
  SpendGroupPace, SpendGroupDashboardLimit, SpendGroupSeries, SpendGroupBreakdownRow, SpendGroupDashboard,
} from './types/spend-groups.js';

// Optimizer catalog (T63) — plain data plus pure functions
export {
  OPTIMIZER_CATALOG,
  optimizerLabel,
  optimizerCacheMode,
  optimizerSkippedByCache,
  optimizerThreshold,
  LLMLINGUA_CHECKPOINTS,
  DEFAULT_LLMLINGUA_CHECKPOINT,
  llmLinguaCheckpoint,
} from './types/optimizers.js';
export type {
  OptimizerClass,
  OptimizerCacheSafety,
  OptimizerCacheMode,
  OptimizerCachePreview,
  RouterCacheSettings,
  OptimizerId,
  OptimizerResult,
  OptimizerStep,
  OptimizerConfig,
  OptimizerCallStat,
  OptimizerThresholdSpec,
  OptimizerMeta,
  LlmLinguaCheckpoint,
} from './types/optimizers.js';

// Compactor contract (ROUT-729) — plain data
export { CALL_DECISION_REASONS } from './types/call-summary.js';
export type { CallSummary, CallDecisionReason, CallSummaryGap, CallSummaryRoutingCall } from './types/call-summary.js';
export { REWRITE_VERSION, REWRITE_BACKENDS, REWRITE_INTENSITIES, REWRITE_DEFAULTS, REWRITE_SKIP_REASONS, REWRITE_FALLBACK_REASONS } from './types/rewrite.js';
export type { RewriteConfig, RewriteBackendId, RewriteIntensity, RewriteSkipReason, RewriteFallbackReason } from './types/rewrite.js';
export {
  COMPACTOR_POLICY_IDS, COMPACTOR_CATALOG, CONTEXT_POLICY_DEFAULTS, activeCompactor,
  COMPACTOR_DEFAULT_TARGET_PERCENT, COMPACTOR_CACHE_TRIGGER_PERCENT, compactorTriggerTokens, compactorCacheTriggerPercent,
} from './types/compactor.js';
export type {
  CompactorMode,
  CompactorPolicyId,
  CompactorPolicyStep,
  CompactorConfig,
  CompactorPolicyMeta,
  CompactorCallStat,
  ContextPolicyConfig,
} from './types/compactor.js';

// Shipped preview conversations — plain data, no real prompt is ever recorded.
export { OPTIMIZER_FIXTURES, optimizerFixture } from './optimizer-fixtures.js';
export type { OptimizerFixture } from './optimizer-fixtures.js';

// Client registry: plain data plus pure string builders, no Node.js APIs.
export { AUTO_MODEL, CLIENT_REGISTRY, CLAUDE_CODE_ENV, buildSnippet, buildMcpSnippet, mcpAddressReach, needsAllowHttp } from './clients/index.js';
export type { AddressReach } from './clients/index.js';
export type { ExampleLanguage, ExampleVariant, ExampleOptions } from './clients/index.js';
export { EXAMPLE_LANGUAGES, EXAMPLE_VARIANTS, EXAMPLE_PLACEHOLDER_TOKEN, buildExample } from './clients/index.js';
export type { SupportState, WireFormat, ConnectMode, ClientMeta } from './clients/index.js';

// Re-export all types (erased at compile time, no runtime cost)
export type {
  Provider,
  PricingTier,
  TokenCost,
  BudgetThresholds,
  ModelConfig,
  RouterModelRef,
  RouterConfig,
  PassthroughException,
  RouterToken,
  RouterMember,
  RouterRole,
  TokenModelRef,
  RoutingPolicy,
  RoutingPolicyType,
  SelectorType,
  FallbackStrategyType,
  IntentDefinition,
  SemanticIntentConfig,
  IntentClassification,
  UserConfig,
  AccessToken,
  RoleConfig,
  Permission,
  Settings,
  CallOutcome,
  UsageRecord,
  UsageByModelEntry,
  UsageQuotaReading,
  RoutingPurpose,
  // Notification channel types (U5)
  EmailProvider,
  NativeProvider,
  ChannelProvider,
  ChannelTargets,
  NotificationsConfig,
  NotificationChannel,
  NotificationInboxItem,
  NotificationIncidentEvent,
  NotificationSeverity,
  DashboardChannelConfig,
  SmtpChannelConfig,
  SesChannelConfig,
  SendGridChannelConfig,
  AzureChannelConfig,
  GoogleChannelConfig,
  WebhookChannelConfig,
  SlackChannelConfig,
  TeamsChannelConfig,
  PagerDutyChannelConfig,
  DiscordChannelConfig,
} from './types/config.js';

export type {
  Role,
  ContentPart,
  Message,
  ToolCall,
  ToolDefinition,
  ToolCallDelta,
  ChatCompletionRequest,
  UsageInfo,
  Choice,
  ChatCompletionResponse,
  ChoiceDelta,
  StreamChoice,
  StreamChunk,
  ModelObject,
  ModelsListResponse,
} from './types/openai.js';

export type {
  AnthropicRole,
  AnthropicTextBlock,
  AnthropicImageSource,
  AnthropicImageBlock,
  AnthropicContentBlock,
  AnthropicToolUseBlock,
  AnthropicToolResultBlock,
  AnthropicTool,
  AnthropicToolChoice,
  AnthropicSystem,
  AnthropicMessage,
  MessagesRequest,
  AnthropicUsage,
  AnthropicStopReason,
  MessagesResponse,
} from './types/anthropic.js';

export type { RoutingCandidate, RoutingResponse } from './types/routing.js';
export { API_ERROR_CODES, API_ERROR_MESSAGES, API_ERROR_REASONS, LEGACY_API_ERROR_CODES, SESSION_ENDED_CODES } from './types/api-errors.js';
export { cloneName, sameNameScope, routerClonePermissions } from './types/router-clone.js';
export { ROUTER_TOKEN_PREFIX, INTERNAL_KEY_PREFIX, ROUTER_TOKEN_RESERVED_PREFIXES, ROUTER_TOKEN_MIN_BODY, ROUTER_TOKEN_MAX_LENGTH, ROUTER_TOKEN_MIN_ENTROPY_BITS, ROUTER_TOKEN_MIN_DISTINCT, ROUTER_TOKEN_MAX_RUN, ROUTER_TOKEN_ISSUE_MESSAGE, routerTokenIssue } from './router-token.js';
export type { RouterTokenIssue } from './router-token.js';
export type { ApiErrorCode, ApiErrorMessageCode, ApiErrorReason, ApiErrorPlaceholder, ApiErrorParams, ApiErrorField, ApiErrorBody } from './types/api-errors.js';
export { SUPPORTED_LANGUAGE_CODES } from './languages.js';

export type { McpGatewayToolScope, McpGatewayToolConfig, McpDiscoveredTool, McpServerConfig, McpServerView, McpOAuthConfig, McpOAuthState, McpOAuthStatus, McpOAuthStatusView, McpGatewaySecret, McpGatewayAccess, McpGatewayConfig, McpGatewaySecretView, McpGatewayView, McpCatalogEntry, McpTransport, McpStdioConfig, McpStdioView } from './types/mcp-gateway.js';
export { MCP_GATEWAY_DEFAULT_TIMEOUT_MS, MCP_GATEWAY_DEFAULT_MAX_RESPONSE_BYTES, MCP_GATEWAY_TOOL_SEPARATOR, MCP_GATEWAY_SECRET_PREFIX } from './types/mcp-gateway.js';
export { INTEGRATION_TEST_CODES, CATALOG_ERROR_CODES } from './types/config.js';
export type { CatalogErrorCode, CatalogErrorCause } from './types/config.js';
export type { IntegrationTestCode, IntegrationTestResult } from './types/config.js';

export { WINDOW_PACING_KINDS, WINDOW_PACING_DEFAULTS, WINDOW_PACING_RANGES, windowPacingConfigIssues } from './types/window-pacing.js';
export type { WindowPacingIssue, WindowPacingIssueCode } from './types/window-pacing.js';
export { QUOTA_THROTTLE_DEFAULTS, QUOTA_THROTTLE_RANGES, quotaThrottleConfigIssues } from './types/quota-throttle.js';
export type { QuotaThrottleIssue, QuotaThrottleIssueCode } from './types/quota-throttle.js';
export { policyConfigIssues } from './types/policy-config.js';
export type { PolicyConfigIssue } from './types/policy-config.js';
export { INERTIA_DEFAULTS, INERTIA_RANGES, INERTIA_MODES, PIN_RELEASE_REASONS, inertiaConfigIssues, inertiaModeOf, inertiaPolicyIssues, inertiaStrength } from './types/inertia.js';
export type { InertiaIssue, InertiaIssueCode, InertiaMode, PinReleaseReason } from './types/inertia.js';

export { formatBudgetUsd } from './money.js';
export { oauthTokenHasInnerWhitespace } from './oauth-token.js';

// Single sign-on catalogue (ROUT-626)
export { SSO_PROVIDER_TYPES, SSO_TYPE_GROUPS, ssoTypeOf, normalizeSsoParams, ssoIdentityKeys, ssoPlaceholderEmail, isSsoPlaceholderEmail, isSsoAccount, ssoProviderIdOf, parseDomains, SSO_SESSION_MAX_HOURS_DEFAULT, SSO_MAX_HOURS_RANGE, SSO_EMAIL, SSO_TEST_MESSAGES } from './types/sso.js';
export type { SsoProtocol, SsoTypeId, SsoTypeGroup, SsoGroupMapping, SsoFieldSpec, SsoTypeDescriptor, SsoProvider, SsoProviderView, SsoPublicProvider, LegacySsoConfig, SsoParamIssue, SsoTestResult, SsoTestReason } from './types/sso.js';

// Recomposition of a streamed answer into one object (ROUT-892)
export { createResponseAssembler, createChunkRecorder, TRACE_CHUNK_LIMIT } from './response-assembly.js';
export type { AssembledResponse, ResponseAssembler, ReceivedStreamChunk } from './response-assembly.js';
export type { PromotionGuardTrace } from './types/config.js';

// Prompt-cache accounting of usage records (ROUT-1135)
export { hasCacheData, uncachedInputTokens, cacheTotals, mergeCacheTotals, emptyCacheTotals } from './types/cache-usage.js';
export type { CacheTokenFields, CacheTotals } from './types/cache-usage.js';

// The one precedence of the AI routing policy, read by the dashboard editor too (ROUT-1120)
export { llmRoutingModels, LLM_ROUTING_TIMEOUT_MIN_MS, LLM_ROUTING_TIMEOUT_MAX_MS } from './llm-routing-models.js';
export type { LlmRoutingModels } from './llm-routing-models.js';
export { THINKING_LEVELS, DETECT_FAILURES, ollamaThinkingLevels, thinkingAllowed, thinkingLevelAllowed, reasoningSettingError, effectiveReasoning } from './types/reasoning.js';
export type { ThinkingLevel, DetectedDefaults, DetectFailure, ReasoningDetectSummary, EffectiveReasoning, ReasoningOrigin, ReasoningDefaultOrigin } from './types/reasoning.js';

// Configuration export and import (ROUT-1311): the dashboard applies the same limits and permissions as the service.
export { CONFIG_EXPORT_FORMAT, CONFIG_EXPORT_VERSION, CONFIG_EXPORT_SECTIONS, CONFIG_PASSPHRASE_MIN_LENGTH, CONFIG_IMPORT_MAX_BYTES, CONFIG_SECTION_PERMISSION, configPassphraseLength } from './types/config-transfer.js';
export type { ConfigExportSection, ConfigExportRequest, ConfigExportDocument, ConfigImportRef, ConfigImportPreviewRequest, ConfigImportAction, ConfigImportConflictCode, ConfigImportNote, ConfigImportItem, ConfigImportPreview, ConfigImportRequest, ConfigImportSkipReason, ConfigImportResult } from './types/config-transfer.js';
export { FORWARDED_FORMATS, FORWARDED_UNREAD_REASONS, forwardedFormat } from './forwarded-formats.js';
export type { ForwardedUnreadReason, ForwardedFormat, ForwardedTextField, ForwardedNotInspected } from './forwarded-formats.js';
