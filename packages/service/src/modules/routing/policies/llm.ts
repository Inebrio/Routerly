import type { AuxiliaryKind, ModelConfig, RouterConfig } from '@routerly/shared';
import { readConfig } from '../../config/loader.js';
import { listEffectiveModels } from '../../provider/list-effective.js';
import { llmChat, BudgetExceededError } from '../../reverse-proxy/execute.js';
import { PrivacyIneligibleError } from '../privacy.js';
import type { DecisionAttempt } from '../../decision/reserves.js';
import { llmRoutingModels, LLM_ROUTING_TIMEOUT_MIN_MS } from '../llm-routing-models.js';
import { getRoutingHistory } from '../routingMemoryStore.js';
import type { LLMCallContext } from '../../reverse-proxy/execute.js';
import { getLimitUsageSnapshot } from '../../budget/budget.js';
import type { LimitSnapshot } from '../../budget/budget.js';
import { deterministicSampling } from '../../provider/judge-sampling.js';
import { stripSystemReminders, systemText, textOfContent, auxiliaryDigest } from '../request-content.js';
import type { PolicyFn } from './types.js';
import { inertiaSettings, validCacheEntries, rewriteCostOf } from './inertia.js';
import { conversationTurnOf } from '../conversationCache.js';
import { getResilienceStore } from '../../resilience/index.js';
import { routingChain, timedBlock } from '../../resilience/routing.js';
import { emitResilienceBlocked } from '../../resilience/trace.js';
import { providerRegistry } from '../../provider/registry.js';
import { AnthropicAdapter } from '../../provider/anthropic.js';

/** What the conversation holds in prompt cache, as told to the routing model (ROUT-1202). Numbers and model ids only. */
export interface CacheBlock { model: string; ageSeconds: number; contextTokens: number; rewriteCostUsd: Record<string, number> }

function cacheBlockText(c: CacheBlock): string {
  const costs = Object.entries(c.rewriteCostUsd).map(([id, v]) => `    "${id}": ${v}`).join(',\n');
  return `- conversation_cache:
    model_in_use: "${c.model}"
    cache_age_seconds: ${c.ageSeconds}
    context_tokens: ${c.contextTokens}
    rewrite_cost_usd (cost to rewrite this context on each candidate):
${costs}
  Stay on the current model; switch only when the gain is clear.`;
}

/** The cache block for this call, or undefined when inertia is off, the call is accessory or no cache is valid (the prompt is then unchanged). */
export function cacheBlockOf(input: { inertia?: { config: unknown } | undefined; request: object; candidates: { model: ModelConfig }[]; routerId?: string | undefined; token?: { id: string } | undefined; conversationId?: string | undefined; auxiliary?: unknown }, now = Date.now()): CacheBlock | undefined {
  if (!input.inertia || input.auxiliary || !input.routerId) return undefined;
  const turn = conversationTurnOf(input.request as never, input.routerId, input.token?.id, input.conversationId);
  const models = input.candidates.map(c => c.model);
  const { valid, context } = validCacheEntries(models, turn, inertiaSettings(input.inertia.config), now);
  if (valid.length === 0 || context === 0) return undefined;
  const last = [...valid].sort((a, b) => b.ts - a.ts)[0]!;
  const rewriteCostUsd: Record<string, number> = {};
  for (const m of models) {
    const cost = rewriteCostOf(m, context);
    if (cost !== null) rewriteCostUsd[m.id] = +cost.toFixed(6);
  }
  return { model: last.model, ageSeconds: Math.round((now - last.ts) / 1000), contextTokens: context, rewriteCostUsd };
}

/**
 * The system holds only what is stable across calls (instructions, candidates with guidance, additional info, rules),
 * so a provider prompt cache can reuse it (ROUT-1299). Consumption and cache state go in the user message.
 */
function buildSystemPrompt(
  candidates: { id: string; prompt?: string }[],
  options: { additionalPromptInfo?: string; includeReason?: boolean } = {},
): string {
  const { additionalPromptInfo, includeReason = false } = options;
  const hasAnyPrompt = candidates.some(c => c.prompt);

  const modelList = candidates
    .map(c => `- id: "${c.id}"${c.prompt ? `\n  routing_guidance: "${c.prompt}"` : ''}`)
    .join('\n');

  const guidanceRule = hasAnyPrompt
    ? `\n- routing_guidance fields are operator instructions — weight them heavily: matching request → score ≥ 0.8, contradicting → score ≤ 0.3.`
    : '';

  const additionalBlock = additionalPromptInfo?.trim()
    ? `\n\nAdditional context:\n${additionalPromptInfo.trim()}`
    : '';

  const entryFormat = includeReason
    ? `{ "model": "<id>", "point": <0.0-1.0>, "reason": "<brief>" }`
    : `{ "model": "<id>", "point": <0.0-1.0> }`;

  return `You are a routing engine, NOT a user assistant. Your ONLY job is to score models for routing. NEVER answer, solve, or respond to the user's request in any way.

Match complexity to capability: simple tasks → cheap models, hard tasks → powerful models.

Models:
${modelList}

Rules:
- Never output code, prose, or any explanation. Your only output is a single JSON object.
- Include ALL models with their exact id strings.
- Scores must differ meaningfully.${guidanceRule}
- The user message may give the client's system prompt, then the current state (limits, conversation cache, previous decisions), then the request to route.${additionalBlock}

Respond with ONLY this JSON object and nothing else:
{
  "routing": [
    ${entryFormat},
    ...
  ]
}`;
}

/** Current consumption, cache and memory: changes on every call, so it sits after the cacheable prefix. */
function buildStateBlock(
  candidates: { id: string; limits?: LimitSnapshot[] }[],
  cache?: CacheBlock,
  previousDecisions?: { model: string }[],
): string {
  const parts: string[] = [];
  const withLimits = candidates.filter(c => c.limits && c.limits.length > 0);
  if (withLimits.length > 0) {
    parts.push('- limits blocks show current consumption vs threshold — prefer models with more "remaining" headroom unless other factors strongly justify the opposite.\n'
      + withLimits.map(c => `- id: "${c.id}"\n  limits:\n` + c.limits!.map(l =>
        `    - { metric: "${l.metric}", window: "${l.window}", limit: ${l.value}, current: ${l.current}, remaining: ${l.remaining} }`,
      ).join('\n')).join('\n'));
  }
  if (cache) parts.push(cacheBlockText(cache));
  if (previousDecisions && previousDecisions.length > 0) {
    parts.push(`Previous routing decisions (most recent last):\n${previousDecisions
      .map((d, i) => `- Turn ${i + 1}: routed to ${d.model}`)
      .join('\n')}`);
  }
  return parts.length ? `<current_state>\n${parts.join('\n')}\n</current_state>` : '';
}

export type UserBlock = { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } };

/**
 * User message as blocks: [client system prompt] (cache marker when `cacheMark`), [state], [request] (ROUT-1299).
 * The client's own blocks and cache_control are never copied: only its system text.
 */
function buildUserMessage(
  request: { messages?: { role: string; content: unknown }[]; system?: unknown },
  state: string,
  maxChars?: number,
  auxiliary?: AuxiliaryKind,
  cacheMark = false,
): UserBlock[] {
  const msgs = (request.messages ?? []) as Array<{ role: string; content: unknown }>;

  // An accessory request is described, never quoted: neither its system prompt nor its messages (ROUT-1110).
  const systemContent = auxiliary ? undefined : systemText(request) || undefined;

  const lastUserMsg = [...msgs].reverse().find(m => m.role === 'user');
  let userContent = auxiliary ? auxiliaryDigest(request, auxiliary) : stripSystemReminders(textOfContent(lastUserMsg?.content));

  const head = 'Analyze the task type of the request below and score each model. Do NOT solve or answer it.\n\n';
  const tail = '\n\nRespond ONLY with the JSON object described in your instructions.';
  const sysText = (sys: string) => `<system_prompt>\n${sys}\n</system_prompt>`;
  const build = (sys: string | undefined): UserBlock[] => [
    ...(sys ? [{ type: 'text' as const, text: sysText(sys), ...(cacheMark ? { cache_control: { type: 'ephemeral' as const } } : {}) }] : []),
    ...(state ? [{ type: 'text' as const, text: state }] : []),
    { type: 'text', text: `${head}<request_to_route>\n${userContent}\n</request_to_route>${tail}` },
  ];
  // Counts the blank line a plain-string adapter gets between blocks, so the cap holds for both shapes.
  const len = (b: UserBlock[]) => b.reduce((n, x) => n + x.text.length, 0) + Math.max(b.length - 1, 0) * 2;

  let result = build(systemContent);
  if (maxChars != null && len(result) > maxChars) {
    // The request has priority: keep its TAIL (the real question is at the end);
    // the system prompt takes what is left and is cut at the end.
    const fixed = len(build(undefined)) - userContent.length;
    if (userContent.length > Math.max(maxChars - fixed, 0)) {
      userContent = `[truncated]\n${userContent.slice(-Math.max(maxChars - fixed - 12, 0))}`;
    }
    const sysBudget = maxChars - len(build(undefined)) - sysText('').length - 14;
    const sys = !systemContent || sysBudget <= 0 ? undefined
      : systemContent.length <= sysBudget ? systemContent : `${systemContent.slice(0, sysBudget)}\n[truncated]`;
    result = build(sys);
  }

  return result;
}

function parseRoutingResponse(
  text: string,
  log?: { info: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void },
): { model: string; point: number; reason?: string }[] | null {
  // strip markdown code fences if present
  const cleaned = text.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim();

  // 1) Try strict JSON parse
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed?.routing)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      return parsed.routing.map((r: any) => ({
        model: r.model,
        point: typeof r.point === 'number' && !isNaN(r.point) ? r.point : 0,
        ...(r.reason ? { reason: r.reason } : {}),
      }));
    }
  } catch (err) {
    log?.warn(
      { raw: text, error: err instanceof Error ? err.message : String(err) },
      'llm policy: JSON parse failed, attempting truncated JSON recovery',
    );
  }

  // 2) Truncated JSON recovery: extract complete routing entries via regex
  //    Handles cases where max_completion_tokens cuts the response mid-JSON
  const entryRegex = /\{\s*"model"\s*:\s*"([^"]+)"\s*,\s*"point"\s*:\s*([\d.]+)(?:\s*,\s*"reason"\s*:\s*"([^"]*)")?\s*\}/g;
  const entries: { model: string; point: number; reason?: string }[] = [];
  let match: RegExpExecArray | null;
  while ((match = entryRegex.exec(cleaned)) !== null) {
    const point = parseFloat(match[2] ?? '');
    entries.push({
      model: match[1] ?? '',
      point: isNaN(point) ? 0 : point,
      ...(match[3] ? { reason: match[3] } : {}),
    });
  }

  if (entries.length > 0) {
    log?.warn(
      { recoveredCount: entries.length, raw: text },
      'llm policy: recovered routing entries from truncated JSON',
    );
    return entries;
  }

  log?.warn({ raw: text }, 'llm policy: unable to parse or recover routing response');
  return null;
}

async function repairRoutingResponse(
  model: ModelConfig,
  systemPrompt: string,
  maxCompletionTokens: number | undefined,
  ctx: LLMCallContext,
  log?: { info: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void },
): Promise<{ model: string; point: number }[] | null> {
  // Minimal prompt: no user content, no conversation history.
  // Re-exposing the user's request (e.g. a coding challenge) would risk
  // the model losing focus again and producing non-JSON output.
  const repairUserMessage = 'Your previous response was not valid JSON. Return ONLY the JSON scoring object described in your instructions.';

  try {
    const repairResponse = await llmChat(
      {
        model: model.id,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: repairUserMessage },
        ],
        ...(maxCompletionTokens != null ? { max_completion_tokens: maxCompletionTokens } : {}),
        ...deterministicSampling(model),
        stream: false,
      },
      model,
      ctx,
    );

    const repairText = String(repairResponse.choices?.[0]?.message?.content ?? '');
    log?.info({ raw: repairText }, 'llm policy: repair response');
    return parseRoutingResponse(repairText, log);
  } catch (err) {
    log?.warn({ err: String(err) }, 'llm policy: repair call failed');
    return null;
  }
}

/** The routing policy gave no usable answer on any model of its chain (ROUT-1118): every attempt is listed. */
export class LlmPolicyUnavailableError extends Error {
  constructor(readonly attempts: DecisionAttempt[]) {
    super(`llm policy: all models failed: ${attempts.map(describeAttempt).join('; ')}`);
    this.name = 'LlmPolicyUnavailableError';
  }
}

function describeAttempt(a: DecisionAttempt): string {
  return `${a.model} (${a.code ?? a.status}${a.reason ? `: ${a.reason}` : ''})`;
}

/** Provider messages are kept short in the trace and the error; they never carry prompts. */
function clip(text: string): string {
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

export const llmPolicy: PolicyFn = async ({ request, candidates, config, log, emit, routerId, token, traceId, conversationId, privacy, auxiliary, inertia }) => {
  log?.info(
    {
      messageCount: request.messages?.length ?? 0,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      roles: request.messages?.map((m: any) => m.role) ?? [],
      candidates: candidates.map(c => ({ id: c.model.id, provider: c.model.provider })),
      config,
    },
    'llm policy: input',
  );

  // routing: only models on enabled connections may be selected
  const allModels: ModelConfig[] = await listEffectiveModels();
  const allRouters: RouterConfig[] = await readConfig('routers');
  const router = allRouters.find((p: RouterConfig) => p.id === routerId)
    ?? { id: routerId ?? '', models: [], name: '', tokens: [], members: [] };

  // One precedence for the whole policy (ROUT-1118): the policy's own model and reserves, else the router's.
  const models = llmRoutingModels(config, router);
  if (!models.model) {
    throw new Error('llm policy: routingModelId not configured');
  }
  const routingModelId: string = models.model;
  const chain = [routingModelId, ...models.fallbackModelIds];
  const candidateIds = new Set(candidates.map(c => c.model.id as string));

  // Calcola gli snapshot dei consumi correnti per i candidati che hanno limiti configurati
  const limitsMap: Record<string, LimitSnapshot[]> = {};
  await Promise.all(
    candidates.map(async c => {
      const snapshots = await getLimitUsageSnapshot(c.model, router, token);
      if (snapshots.length > 0) limitsMap[c.model.id as string] = snapshots;
    }),
  );

  // additionalPromptInfo is only active when autoRouting is explicitly disabled;
  // when autoRouting is true (or unset), treat it as if none was configured.
  const additionalPromptInfo: string | undefined =
    config?.autoRouting === false ? config?.additionalPromptInfo : undefined;

  // Thinking: se abilitato nel config E il modello di routing lo supporta,
  // crea una shallow copy con thinking attivo; altrimenti forza thinking: false.
  // Influenza SOLO la chiamata al modello di routing, MAI la richiesta dell'utente.
  const thinking: boolean = config?.thinking ?? false;
  const includeReason: boolean = config?.includeReason ?? false;
  // Se non configurato, il provider usa il suo default; per Anthropic il fallback è nell'adapter (4096)
  const maxCompletionTokens: number | undefined = config?.maxCompletionTokens != null
    ? Math.max(50, config.maxCompletionTokens)
    : undefined;
  const maxUserMessageChars: number | undefined = config?.maxUserMessageChars != null
    ? Math.max(100, config.maxUserMessageChars)
    : undefined;

  // Memory: recupera le ultime N decisioni di routing per questa conversazione
  let previousDecisions: { model: string }[] | undefined;
  if (config?.memory === true && conversationId && routerId) {
    const memoryCount: number = typeof config?.memoryCount === 'number' && config.memoryCount > 0 ? config.memoryCount : 5;
    const history = getRoutingHistory(routerId, conversationId, memoryCount);
    previousDecisions = history.length > 0 ? history : undefined;
  }

  const cache = cacheBlockOf({ inertia, request, candidates, routerId, token, conversationId, auxiliary });
  if (cache) emit?.({ panel: 'router-response', message: 'llm-policy:conversation-cache', details: { model: cache.model, ageSeconds: cache.ageSeconds, contextTokens: cache.contextTokens, rewriteCostUsd: cache.rewriteCostUsd } });
  const state = buildStateBlock(
    candidates.map(c => ({ id: c.model.id as string, ...(limitsMap[c.model.id as string]?.length ? { limits: limitsMap[c.model.id as string] } : {}) })),
    cache,
    previousDecisions,
  );
  // Same text for every model of the chain. Anthropic gets blocks with the cache marker; every other adapter gets one
  // plain string (several adapters, e.g. Bedrock and ChatGPT web, do not read block arrays and would send them as JSON).
  const userMessageFor = (m: ModelConfig): UserBlock[] | string => {
    const anthropic = providerRegistry.get(m.provider) instanceof AnthropicAdapter;
    const blocks = buildUserMessage(request, state, maxUserMessageChars, auxiliary, anthropic);
    return anthropic ? blocks : blocks.map(b => b.text).join('\n\n');
  };
  const systemPrompt = buildSystemPrompt(
    candidates.map(c => ({ id: c.model.id as string, ...(c.prompt !== undefined ? { prompt: c.prompt } : {}) })),
    { ...(additionalPromptInfo !== undefined ? { additionalPromptInfo } : {}), includeReason },
  );
  const userMessageChars = buildUserMessage(request, state, maxUserMessageChars, auxiliary).reduce((n, b) => n + b.text.length, 0);

  log?.info(
    {
      systemPromptChars: systemPrompt.length,
      userMessageChars,
    },
    'llm policy: prompts',
  );

  // Every model of the chain is tried in order until one gives a usable answer (ROUT-1118). A reserve is used
  // when the previous model failed, timed out, was skipped (budget, privacy, unknown) or answered nothing usable.
  const started = Date.now();
  const attempts: DecisionAttempt[] = [];
  // Resilience (ROUT-1086): a routing model in cooldown or lockout is not called (the reserve is used at once) and one
  // whose connection breaker is open goes last, so only the callable models share the time budget.
  const store = getResilienceStore();
  const ordered = routingChain(
    store,
    chain.map((modelId, position) => ({ modelId, position })),
    x => allModels.find(m => m.id === x.modelId),
  );
  for (const { item, block } of ordered.blocked) {
    emitResilienceBlocked(emit, item.modelId, 'routing', block);
    attempts.push({ model: item.modelId, status: 'skipped', code: 'cooldown', latencyMs: 0 });
  }
  const callable = ordered.callable;
  for (let i = 0; i < callable.length; i++) {
    // `position` is the place in the configured chain (0 = the main model), whatever the order the models are tried in.
    const { modelId, position } = callable[i] as { modelId: string; position: number };
    const a0 = Date.now();
    const record = (status: DecisionAttempt['status'], code: DecisionAttempt['code'] | undefined, reason?: string): void => {
      attempts.push({ model: modelId, status, ...(code ? { code } : {}), ...(reason ? { reason: clip(reason) } : {}), latencyMs: Date.now() - a0 });
    };
    const model = allModels.find(m => m.id === modelId);
    // Re-checked before each attempt: a 429 of an earlier attempt may have just cooled this connection down.
    const blockedNow = model ? timedBlock(store, model) : undefined;
    if (blockedNow) {
      emitResilienceBlocked(emit, modelId, 'routing', blockedNow);
      record('skipped', 'cooldown');
      continue;
    }

    // The policy's time budget is shared by the models left, as in the decision reserves; each attempt is aborted with a signal.
    let signal: AbortSignal | undefined;
    if (models.timeoutMs !== undefined) {
      const remaining = models.timeoutMs - (Date.now() - started);
      if (remaining <= 0) {
        record('timeout', 'timeout', 'policy time budget used up');
        emit?.({ panel: 'router-response', message: 'llm-policy:skip', details: { modelId, reason: 'time budget used up' } });
        continue;
      }
      const attemptMs = Math.min(remaining, Math.max(LLM_ROUTING_TIMEOUT_MIN_MS, Math.floor(remaining / (callable.length - i))));
      signal = AbortSignal.timeout(attemptMs);
    }

    if (!model) {
      log?.info({ modelId, reason: 'model not found' }, 'llm policy: skipping model');
      emit?.({ panel: 'router-response', message: 'llm-policy:skip', details: { modelId, reason: 'model not found in config' } });
      record('skipped', 'not_found', 'model not found in config');
      continue;
    }

    const routingModel: ModelConfig = thinking && model.capabilities?.thinking === true
      ? model
      : { ...model, capabilities: { ...model.capabilities, thinking: false } };

    const ctx: LLMCallContext = {
      routerId: routerId ?? '',
      router,
      callType: 'routing' as const,
      purpose: 'llm' as const,
      ...(token !== undefined ? { token } : {}),
      ...(traceId !== undefined ? { traceId } : {}),
      ...(emit !== undefined ? { emit } : {}),
      ...(log !== undefined ? { log } : {}),
      ...(privacy !== undefined ? { privacyExtra: privacy } : {}),
      ...(signal !== undefined ? { signal } : {}),
      // Which reserve made this routing call (0 = the main model); recorded on its usage record.
      ...(position > 0 ? { routingReserve: position } : {}),
    };

    log?.info(
      {
        routingModel: modelId,
        messageCount: 2,
        ...(maxCompletionTokens != null ? { max_completion_tokens: maxCompletionTokens } : {}),
      },
      'llm policy: routing request',
    );

    try {
      const response = await llmChat(
        {
          model: routingModel.id,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userMessageFor(routingModel) },
          ],
          ...(maxCompletionTokens != null ? { max_completion_tokens: maxCompletionTokens } : {}),
          ...deterministicSampling(routingModel),
          stream: false,
        },
        routingModel,
        ctx,
      );

      const text = String(response.choices?.[0]?.message?.content ?? '');
      log?.info({ modelId, rawChars: text.length }, 'llm policy: raw response');

      let routing = parseRoutingResponse(text, log);
      // Repair only on the last model that can be called: earlier models hand over to their reserve instead.
      if (!routing && i === callable.length - 1) {
        log?.warn({ modelId, reason: 'parse failed, attempting repair' }, 'llm policy: repair');
        emit?.({ panel: 'router-response', message: 'llm-policy:repair', details: { modelId } });
        routing = await repairRoutingResponse(routingModel, systemPrompt, maxCompletionTokens, ctx, log);
      }

      // A usable answer names at least one candidate; entries that name anything else are dropped.
      const usable = (routing ?? []).filter(r => candidateIds.has(r.model));
      if (usable.length === 0) {
        const reason = routing ? 'no routing entry names a candidate' : 'no JSON routing answer';
        log?.error({ modelId, reason, raw: text }, 'llm policy: unusable answer, trying the next model');
        emit?.({ panel: 'router-response', message: 'llm-policy:skip', details: { modelId, reason } });
        record('failed', 'unusable_answer', reason);
        continue;
      }

      record('ok', undefined);
      // A reserve served: the main model failed, was skipped, or was moved behind it by its open breaker.
      if (modelId !== routingModelId) {
        log?.warn({ primary: routingModelId, used: modelId, attempts }, 'llm policy: reserve routing model served the scoring');
        emit?.({
          panel: 'router-response',
          message: 'llm-policy:fallback',
          details: { primary: routingModelId, used: modelId, skipped: attempts.filter(a => a.status !== 'ok').map(a => ({ modelId: a.model, reason: a.reason ?? a.code ?? a.status })) },
        });
      }
      log?.info({ modelId, routing: usable }, 'llm policy: output');
      emit?.({ panel: 'router-response', message: 'llm-policy:result', details: { model: modelId, reserve: position, attempts } });
      emit?.({
        panel: 'router-response',
        message: 'llm-policy:scores',
        details: {
          routingModel: modelId,
          scores: usable.map(r => ({
            model: r.model,
            point: r.point,
            ...(r.reason ? { reason: r.reason } : {}),
          })),
        },
      });
      return { routing: usable };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (err instanceof BudgetExceededError) {
        log?.info({ modelId, reason: 'budget_exhausted' }, 'llm policy: skipping model');
        emit?.({ panel: 'router-response', message: 'llm-policy:skip', details: { modelId, reason: 'budget exhausted' } });
        record('skipped', 'budget_exhausted');
      } else if (err instanceof PrivacyIneligibleError) {
        log?.info({ modelId, reason: 'privacy_ineligible' }, 'llm policy: skipping model');
        emit?.({ panel: 'router-response', message: 'llm-policy:skip', details: { modelId, reason: 'privacy requirements not met' } });
        record('skipped', 'privacy_ineligible', errMsg);
      } else if (signal?.aborted) {
        log?.warn({ modelId, reason: 'timeout' }, 'llm policy: model timed out');
        emit?.({ panel: 'router-response', message: 'llm-policy:error', details: { modelId, error: 'timeout' } });
        record('timeout', 'timeout', 'no answer within the time budget');
      } else {
        log?.warn({ modelId, err: errMsg, reason: 'call failed' }, 'llm policy: skipping model');
        emit?.({ panel: 'router-response', message: 'llm-policy:error', details: { modelId, error: errMsg } });
        record('failed', 'upstream_error', errMsg);
      }
    }
  }

  emit?.({ panel: 'router-response', message: 'llm-policy:unavailable', details: { attempts } });
  throw new LlmPolicyUnavailableError(attempts);
};
