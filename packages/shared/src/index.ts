// Types
export type {
  Provider,
  ProviderId,
  ProviderConnection,
  ModelInstance,
  ModelUnavailable,
  ModelStatus,
  PricingTier,
  TokenCost,
  CatalogField,
  CatalogDefaults,
  Limit,
  LimitMetric,
  LimitPeriod,
  LimitsMode,
  RollingUnit,
  BudgetThresholds,
  ModelCapabilities,
  CapabilityKey,
  ModelConfig,
  EffectiveModel,
  RouterModelRef,
  RouterConfig,
  PassthroughException,
  RouterKind,
  OrchestratorCandidateRef,
  PlaygroundPreset,
  RouterToken,
  RouterMember,
  RouterRole,
  GuardrailConfig,
  GuardrailRule,
  GuardrailRuleType,
  GuardrailScope,
  GuardrailTarget,
  RegexGuardConfig,
  SemanticGuardConfig,
  TopicGuardConfig,
  ModerationGuardConfig,
  PiiConfig,
  PiiEntity,
  PiiPolicy,
  PiiMode,
  TokenModelRef,
  RoutingPolicy,
  RoutingPolicyType,
  ProfileKind,
  ProfileBase,
  RoutingProfile,
  OptimizerProfile,
  SecurityProfile,
  Profile,
  ProfileOfKind,
  SelectorType,
  FallbackStrategyType,
  IntentDefinition,
  SemanticIntentConfig,
  IntentClassification,
  UserConfig,
  AccessToken,
  RoleConfig,
  ModuleRecord,
  Permission,
  Settings,
  UsageRetentionConfig,
  SweepStatus,
  UsageFileStats,
  UsageStorage,
  ProviderRepo,
  UpdateChannel,
  UpdateChannelSetting,
  NormalizedUpdateChannel,
  NotificationsConfig,
  NotificationSeverity,
  NotificationInboxItem,
  NotificationIncidentEvent,
  EmailConfig,
  EmailProvider,
  SmtpEmailConfig,
  SesEmailConfig,
  SendGridEmailConfig,
  AzureEmailConfig,
  GoogleEmailConfig,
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
  DashboardChannelConfig,
  ChannelTargets,
  NativeProvider,
  ChannelProvider,
  NotificationChannel,
  CallOutcome,
  CallType,
  TraceEntry,
  UsageRecord,
  ModelHealth,
  ToolRequestHealth,
  UsageByModelEntry,
  CacheSwitchStat,
  RoutingMemoryStat,
  UsageQuotaReading,
  RoutingPurpose,
  UpdateInfo,
  UpdateErrorCode,
  AvailableReleases,
  Integration,
  IntegrationType,
  PrometheusIntegration,
  OtelIntegration,
  DatadogIntegration,
  GrafanaIntegration,
  InfluxDBIntegration,
  WebhookIntegration,
  IntegrationTraces,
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

export * from './types/access-tokens.js';
export type { McpTool, McpToolResult, McpAuthContext, McpManagementApi, McpHttpMethod, McpToolAccessKind } from './types/mcp.js';

export type {
  OptimizerClass,
  OptimizerCacheSafety,
  OptimizerCacheMode,
  OptimizerCachePreview,
  RouterCacheSettings,
  OptimizerId,
  OptimizerEstimate,
  OptimizerResult,
  OptimizerStep,
  OptimizerConfig,
  OptimizerCallStat,
  OptimizerThresholdSpec,
  OptimizerMeta,
  LlmLinguaCheckpoint,
} from './types/optimizers.js';

// Readable catalog for the built-in optimizers: label, class, threshold spec (T63)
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

// Compactor contract (ROUT-729)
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

// Synthetic preview conversations. Routerly never records real prompts, so these
// are the only sample material the dashboard and the CLI offer.
export { OPTIMIZER_FIXTURES, optimizerFixture } from './optimizer-fixtures.js';
export { SUPPORTED_LANGUAGE_CODES } from './languages.js';
export type { OptimizerFixture } from './optimizer-fixtures.js';

export type {
  ResilienceLevel,
  ResilienceState,
  ResilienceFault,
  ResilienceKey,
  ResilienceEntry,
  ResilienceSnapshot,
  ResilienceStore,
  ResiliencePauseReason,
  ResiliencePauseOrigin,
  ResilienceLimitInfo,
  ConnectionPause,
} from './types/resilience.js';

export type { SupportState, WireFormat, ConnectMode, ClientMeta } from './clients/index.js';
export { AUTO_MODEL, CLIENT_REGISTRY, buildSnippet, buildMcpSnippet, CLAUDE_CODE_ENV, mcpAddressReach, needsAllowHttp } from './clients/index.js';
export type { AddressReach } from './clients/index.js';
export type { ExampleLanguage, ExampleVariant, ExampleOptions } from './clients/index.js';
export { EXAMPLE_LANGUAGES, EXAMPLE_VARIANTS, EXAMPLE_PLACEHOLDER_TOKEN, buildExample } from './clients/index.js';

// Notification event taxonomy (runtime value + derived type)
export {
  RANKING_ALGORITHMS, RANKING_DECISION_MIN_CONFIDENCE, DECISION_POLICY_MIN_CONFIDENCE, DECISION_POLICY_MODES, ROUTING_POLICY_TYPES, ORCHESTRATOR_POLICY_TYPES, supportsRoutingProfile, QUOTA_RESERVE_DEFAULT_PERCENT, DEFAULT_RANKING_ALGORITHM, SELECTOR_TYPES, NOTIFICATION_EVENTS, CHANNEL_SECRET_FIELDS, OPTIONAL_CHANNEL_SECRET_FIELDS, DEFAULT_ROUTER_TIMEOUT_MS, LOCAL_SLOW_PROVIDERS, RECOMMENDED_LOCAL_TIMEOUT_MS, slowProviderTimeoutWarning, isLowTimeoutMs, isLocalSlowModel, PASSTHROUGH_MODEL_ID, CALL_TYPES, isCompletionCall, blocksResponseStreaming,
  suggestConnectionLabel, isConnectionLabelTaken, suggestRouterSlug, CAPABILITY_KEYS, normalizeCapabilities, isDecisionModel, isEmbeddingModel, hasPrice,
  isModelRoutable, modelStatus, MODEL_STATUSES, routerUsesModel, modelHasPromptCache, CATALOG_SYNC_DEFAULT_OFF, API_KEY_REQUIRED_PROVIDERS,
} from './types/config.js';
export type { CatalogSyncSummary, ModelUsage } from './types/config.js';
export type { QuotaReserveConfig } from './types/config.js';
export type { QuotaCost, ConnectionQuota, ProviderQuotaReadConfig, ProviderReadError, ProviderReadState, ProviderReadStatus, QuotaWeights, QuotaWeightOrigin, EffectiveQuotaWeight, EffectiveQuotaWeights, DeclaredQuotaWindow, QuotaOrigin, QuotaWindowKind, QuotaUnit, QuotaReading, QuotaWindowStatus } from './types/config.js';
export { isPeriodQuotaKind, quotaWindowKind } from './types/config.js';
export { AUXILIARY_SERVE_WITH } from './types/config.js';
export type { AuxiliaryRequestsConfig, AuxiliaryServeWith } from './types/config.js';
export { WINDOW_PACING_KINDS, WINDOW_PACING_DEFAULTS, WINDOW_PACING_RANGES, windowPacingConfigIssues } from './types/window-pacing.js';
export type { WindowPacingIssue, WindowPacingIssueCode } from './types/window-pacing.js';
export { QUOTA_THROTTLE_DEFAULTS, QUOTA_THROTTLE_RANGES, quotaThrottleConfigIssues } from './types/quota-throttle.js';
export type { QuotaThrottleIssue, QuotaThrottleIssueCode } from './types/quota-throttle.js';
export { policyConfigIssues } from './types/policy-config.js';
export type { PolicyConfigIssue } from './types/policy-config.js';
export { INERTIA_DEFAULTS, INERTIA_RANGES, INERTIA_MODES, PIN_RELEASE_REASONS, inertiaConfigIssues, inertiaModeOf, inertiaPolicyIssues, inertiaStrength } from './types/inertia.js';
export type { InertiaIssue, InertiaIssueCode, InertiaMode, PinReleaseReason } from './types/inertia.js';
export { PROVIDERS } from './types/config.js';

// Call configuration (effort / max output tokens / verbosity by request complexity)
export {
  CALL_SETTINGS, CALL_TIERS, CALL_MAX_OUTPUT_TOKENS_MIN, CALL_MAX_OUTPUT_TOKENS_MAX, CALL_DEFAULT_THRESHOLDS,
  validateCallConfig, CALL_POLICY_TYPES, ROUTING_PURPOSES, CALL_POLICY_DEFAULT_TIMEOUT_MS, effectiveCallPolicies, callConfigInactiveReason, callPolicyWeights, effectiveCallThresholds, callTierFor, callConfigWarnings, CALL_POLICY_MODES, CALL_MODEL_POLICY_TYPES, CALL_LEVEL_RANK, callLevelOf, callValueRanges, callSettingsFromSimple, simpleFromCallSettings, customCallSettings, normalizeProposedValue, combineCallValues, requestedOutputTokens, callSettingSupport, defaultCallSettingSupport,
} from './types/config.js';
export type {
  CallPolicy, CallPolicyType, CallSettingId, CallTier, CallLevel, CallClientPolicy, CallSettings, CallConfig,
  CallSkipReason, CallEffortReason, CallSimple, CallSettingSkip, AppliedCallConfig, CallConfigIssue, CallConfigIssueCode, CallConfigWarning, CallConfigInactiveReason, CallPolicyMode, CallValueRanges, CallValueAdjust,
} from './types/config.js';
export type { NotificationEvent, RankingAlgorithmId, RankingDecisionConfig, DecisionPolicyConfig, DecisionPolicyMode, ConformanceResult, ConformanceCaseResult, RouterEffectiveRouting, RouterRoutingWarning, RouterProfileRef } from './types/config.js';
export type { PermissionCheckStatus } from './types/config.js';

// Privacy metadata and routing requirements
export { PRIVACY_CLAIM_DEFAULT_VALIDITY_DAYS } from './types/config.js';
export type {
  PrivacyProperty, PrivacySource, PrivacyClaim, PrivacyMetadata, PrivacyRequirements,
  PrivacyReason, PrivacyClaimView, RouterPrivacyDiagnostics,
} from './types/config.js';

// Update channel vocabulary: 'latest' | 'current' | 'next' | 'stable' | 'develop'
export {
  UPDATE_CHANNELS, normalizeUpdateChannel,
  isValidUpdateChannel, UPDATE_CHANNEL_ERROR, LOG_LEVELS,
} from './types/config.js';

// Readable catalog for those events: title, category, cause line (T51)
export {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_EVENT_CATALOG,
  notificationTitle,
  notificationCategory,
  notificationCause,
} from './types/notifications.js';
export type { NotificationCategory, NotificationEventMeta } from './types/notifications.js';

// Usage request types: what a call asked for, derived from its path (T60)
export { REQUEST_TYPES, requestTypeFromPath, requestTypeLabel, AUXILIARY_KINDS, AUXILIARY_FILTERS, isAuxiliaryFilter, matchesAuxiliary, countAuxiliary, auxiliaryKindLabel } from './types/usage.js';
export type {
  RequestType, AuxiliaryKind, AuxiliaryFilter, SavingsBaseline, SavingsOptimizerEntry, SavingsSummary, UsageSeries, UsageSeriesPoint, CacheQuotaMetrics, CacheQuotaSummary, CacheSwitchSummary,
} from './types/usage.js';

// Prompt-cache accounting of usage records (ROUT-1135)
export { hasCacheData, uncachedInputTokens, cacheTotals, mergeCacheTotals, emptyCacheTotals } from './types/cache-usage.js';
export type { CacheTokenFields, CacheTotals } from './types/cache-usage.js';

// Unified call timeline (ROUT-563)
export { TIMELINE_EVENT_KINDS } from './types/timeline.js';
export type {
  TimelineEventKind, ActivityKind, ActivityOutcome, ActivityRecord, TimelineEvent, TimelineGroup, TimelineSummary, InFlightRequest,
} from './types/timeline.js';

// Experiments: A/B tests that pick a whole router per request (T70)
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

// Static configuration data
import providersConf from './conf/providers.json' with { type: 'json' };
export { providersConf };
import mcpCatalogConf from './conf/mcp-catalog.json' with { type: 'json' };
export const mcpCatalog = mcpCatalogConf as unknown as import('./types/mcp-gateway.js').McpCatalogEntry[];
export { API_ERROR_CODES, API_ERROR_MESSAGES, API_ERROR_REASONS, LEGACY_API_ERROR_CODES, SESSION_ENDED_CODES } from './types/api-errors.js';
export { cloneName, sameNameScope, routerClonePermissions } from './types/router-clone.js';
export { ROUTER_TOKEN_PREFIX, INTERNAL_KEY_PREFIX, ROUTER_TOKEN_RESERVED_PREFIXES, ROUTER_TOKEN_MIN_BODY, ROUTER_TOKEN_MAX_LENGTH, ROUTER_TOKEN_MIN_ENTROPY_BITS, ROUTER_TOKEN_MIN_DISTINCT, ROUTER_TOKEN_MAX_RUN, ROUTER_TOKEN_ISSUE_MESSAGE, routerTokenIssue } from './router-token.js';
export type { RouterTokenIssue } from './router-token.js';
export type { ApiErrorCode, ApiErrorMessageCode, ApiErrorReason, ApiErrorPlaceholder, ApiErrorParams, ApiErrorField, ApiErrorBody } from './types/api-errors.js';

export { usesCompletionTokens, isReasoningModel, supportsVerbosity } from './types/openai-models.js';
export { MODEL_KINDS, MODEL_TEST_CODES, SELECTABLE_KINDS, isUsableKind, kindFromId, modelKind, servingKind, kindConflict, capabilitiesForKind, classifyById } from './types/model-kind.js';
export type { ModelKind, ModelTestCode, ModelTestResult, SelectableKind } from './types/model-kind.js';

export type { McpGatewayToolScope, McpGatewayToolConfig, McpDiscoveredTool, McpServerConfig, McpServerView, McpOAuthConfig, McpOAuthState, McpOAuthStatus, McpOAuthStatusView, McpGatewaySecret, McpGatewayAccess, McpGatewayConfig, McpGatewaySecretView, McpGatewayView, McpCatalogEntry, McpTransport, McpStdioConfig, McpStdioView } from './types/mcp-gateway.js';
export { MCP_GATEWAY_DEFAULT_TIMEOUT_MS, MCP_GATEWAY_DEFAULT_MAX_RESPONSE_BYTES, MCP_GATEWAY_TOOL_SEPARATOR, MCP_GATEWAY_SECRET_PREFIX } from './types/mcp-gateway.js';
export { INTEGRATION_TEST_CODES, CATALOG_ERROR_CODES } from './types/config.js';
export type { CatalogErrorCode, CatalogErrorCause } from './types/config.js';
export type { IntegrationTestCode, IntegrationTestResult } from './types/config.js';

export { formatBudgetUsd } from './money.js';
export { oauthTokenHasInnerWhitespace } from './oauth-token.js';
export { resolveGatewayUrl, isLoopbackUrl } from './gateway-url.js';
export type { GatewayUrl, GatewayUrlInput } from './gateway-url.js';
export { USAGE_GROUP_BY } from './types/usage-aggregate.js';
export type { UsageGroupBy, UsageAggregateFigures, UsageAggregateRow, UsageAggregateResponse } from './types/usage-aggregate.js';
export type { QuotaConsumptionAlert, UsageAlertsConfig, UsageAlertStatus, UsageAlertReadout, UsageAlertsReadout, QuotaAlertState, TokenTotals, QuotaConsumptionRow, QuotaConsumptionPoint, QuotaConsumptionSeries, QuotaAlertStatus, QuotaConsumptionResponse } from './types/quota-consumption.js';
export { SUBSCRIPTION_PROVIDERS, quotaModelReason, isQuotaModel, isSubscriptionModel, quotaRemainingShare } from './quota-model.js';
// Time-of-day prices (ROUT-1041): pure, so the dashboard reads the same window as the service.
export { activeWindow, nextPriceChange, validatePricingSchedule, usableSchedule, windowLabel, isUsableTier, currentPrice } from './pricing-schedule.js';
export type { PricingScheduleIssue } from './pricing-schedule.js';
export { PRICE_WINDOW_DAYS } from './types/config.js';
export type { PriceWindow, PriceWindowDay } from './types/config.js';
export type { QuotaModelReason } from './quota-model.js';

// Single sign-on catalogue (ROUT-626)
export { SSO_PROVIDER_TYPES, SSO_TYPE_GROUPS, ssoTypeOf, normalizeSsoParams, ssoIdentityKeys, ssoPlaceholderEmail, isSsoPlaceholderEmail, isSsoAccount, ssoProviderIdOf, isDeviceLoginOn, parseDomains, SSO_SESSION_MAX_HOURS_DEFAULT, SSO_MAX_HOURS_RANGE, SSO_EMAIL, SSO_TEST_MESSAGES } from './types/sso.js';
export type { SsoProtocol, SsoTypeId, SsoTypeGroup, SsoGroupMapping, SsoFieldSpec, SsoTypeDescriptor, SsoProvider, SsoProviderView, SsoPublicProvider, SsoDeviceRequest, LegacySsoConfig, SsoParamIssue, SsoTestResult, SsoTestReason } from './types/sso.js';

// Recomposition of a streamed answer into one object (ROUT-892)
export { createResponseAssembler, createChunkRecorder, TRACE_CHUNK_LIMIT, REASONING_FIELDS, reasoningTextOf } from './response-assembly.js';
export type { AssembledResponse, ResponseAssembler, ReceivedStreamChunk } from './response-assembly.js';
export type { PromotionGuardTrace } from './types/config.js';
export type { LegacyRouterSwitches } from './types/config.js';
export * from './llm-routing-models.js';
export { FORWARDED_FORMATS, FORWARDED_UNREAD_REASONS, forwardedFormat, isForwardedPathAlias } from './forwarded-formats.js';
export type { ForwardedUnreadReason,ForwardedFormat, ForwardedTextField, ForwardedNotInspected } from './forwarded-formats.js';
export { outputTokensPerSec, streamedTtftMs, SPEED_UNAVAILABLE, REASONING_TOKENS_SOURCES, ANSWER_TTFT_UNAVAILABLE, splitReasoningTokens, reasoningUsage } from './call-speed.js';
export type { SpeedUnavailable, CallSpeedInput, ReasoningTokensSource, AnswerTtftUnavailable, ReasoningUsageInput } from './call-speed.js';
export { CONFIG_EXPORT_FORMAT, CONFIG_EXPORT_VERSION, CONFIG_EXPORT_SECTIONS, CONFIG_PASSPHRASE_MIN_LENGTH, CONFIG_IMPORT_MAX_BYTES, CONFIG_IMPORT_CONFLICT_CODES, CONFIG_SECTION_PERMISSION, configPassphraseLength } from './types/config-transfer.js';
export type { ConfigExportSection, ConfigExportRequest, ConfigExportSecrets, ConfigExportSecretPayload, ConfigExportDocument, ExportedToken, FieldChange, ConfigImportPreviewRequest, ConfigImportRef, ConfigImportAction, ConfigImportConflictCode, ConfigImportNote, ConfigImportItem, ConfigImportPreview, ConfigImportRequest, ConfigImportSkipReason, ConfigImportResult } from './types/config-transfer.js';
export { THINKING_LEVELS, DETECT_FAILURES, ollamaThinkingLevels, thinkingAllowed, thinkingLevelAllowed, reasoningSettingError, effectiveReasoning } from './types/reasoning.js';
export type { ThinkingLevel, DetectedDefaults, DetectFailure, ReasoningDetectSummary, EffectiveReasoning, ReasoningOrigin, ReasoningDefaultOrigin } from './types/reasoning.js';
