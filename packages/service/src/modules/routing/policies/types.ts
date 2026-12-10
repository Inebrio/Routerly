import type { AuxiliaryKind, ChatCompletionRequest, BudgetThresholds, ModelConfig, PrivacyRequirements, RouterToken, RoutingPolicyType } from '@routerly/shared';
import type { TraceEntry } from '@routerly/shared';

/** Rappresenta un modello candidato con il peso accumulato durante la pipeline */
export interface CandidateModel {
  model: ModelConfig;
  /** Prompt specifico del progetto per questo modello (opzionale) */
  prompt?: string;
  /** Soglie di budget per-progetto (opzionale) */
  thresholds?: BudgetThresholds;
  /** Set by the resilience pre-filter: connection breaker open, so the router sends it last (demoted, never removed). */
  resilienceDemoted?: boolean;
}

/** Singola voce nel risultato standard di una policy */
export interface PolicyRoutingEntry {
  model: string;   // model ID
  point: number;   // punteggio assegnato da questa policy (0.0 – 1.0)
  /** Facts behind the point, copied verbatim into the `policy:result` trace entry (ROUT-572). */
  detail?: Record<string, string | number | boolean>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  [key: string]: any; // campi extra opzionali specifici della policy
}

type Logger = {
  info: (obj: object, msg?: string) => void;
  warn: (obj: object, msg?: string) => void;
  error: (obj: object, msg?: string) => void;
};

/** Input ricevuto da ogni policy */
export interface PolicyInput {
  /** Payload originale della richiesta del client */
  request: ChatCompletionRequest;
  /** Lista dei modelli candidati */
  candidates: CandidateModel[];
  /** Configurazione specifica della policy (da RouterConfig.policies[n].config) */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  config?: any;
  /** True when the router has a compactor that can run (mode other than never, at least one enabled policy) */
  compactorActive?: boolean;
  /** Logger opzionale (da Fastify request.log) */
  log?: Logger;
  /** Emette una entry di trace in real-time sullo stream SSE */
  emit?: (entry: TraceEntry) => void;
  /** ID del progetto che ha originato la richiesta (per tracciare le chiamate di routing) */
  routerId?: string;
  /** Token del progetto che ha originato la richiesta (per rispettare gli override per-token) */
  token?: RouterToken;
  /** ID della traccia corrente, da propagare alle chiamate LLM interne alla policy */
  traceId?: string;
  /** Kind of an accessory request (ROUT-1110): a policy that asks a model must not send it the request's text. */
  auxiliary?: AuxiliaryKind;
  /** ID della conversazione (da header x-routerly-conversation-id), usato per recuperare le decisioni di routing precedenti */
  conversationId?: string;
  /** Present only when the effective profile has an enabled `inertia` policy: its config. The llm policy then tells its routing model what the conversation holds in cache (ROUT-1202). */
  inertia?: { config: unknown };
  /** Effective privacy requirements of the call (router + profile + orchestrator); present only when active. Policies that send content to a model must honour them. */
  privacy?: PrivacyRequirements;
  /** Start of the request (ROUT-1323): every policy prices models at the time-of-day window active then. Absent = now. */
  at?: Date;
}

/** Output standard restituito da ogni policy */
export interface PolicyOutput {
  routing: PolicyRoutingEntry[];
  /** Models excluded by this policy (hard filter — removed from candidate pool) */
  excludes?: string[];
  /** Candidates the policy has nothing to say about (no data): not in `routing`, so no point and no penalty. `reason` goes in the trace. */
  unscored?: { model: string; reason: string; detail?: Record<string, string | number | boolean> }[];
  /** Models moved after all the others in the final order, never removed from the pool (they stay a last resort). Excludes win over demotes. */
  demotes?: string[];
  /**
   * The excludes are a soft hard-filter (ROUT-895): when they would remove every candidate together with the other
   * policies' excludes, the engine ignores them and says so (`router:excludes-ignored`), never failing the request.
   */
  yieldingExcludes?: boolean;
  /** Epoch ms at which an exclusion ends on its own (ROUT-1001), per excluded model; absent when it does not end with time. */
  excludedUntil?: Record<string, number>;
}

/** Interfaccia che ogni policy deve implementare */
export type PolicyFn = (input: PolicyInput) => Promise<PolicyOutput>;

/**
 * Whether a policy answers from local data or asks a model (or an embedding) to decide. `inertia` in `always` mode runs only the local
 * ones while it holds a model (ROUT-1214). A `Record`, so a policy added to `ROUTING_POLICY_TYPES` does not compile until it is classified.
 */
export const POLICY_KIND: Record<RoutingPolicyType, 'local' | 'remote'> = {
  context: 'local', cheapest: 'local', health: 'local', performance: 'local', capability: 'local', 'rate-limit': 'local', fairness: 'local',
  'budget-remaining': 'local', 'window-pacing': 'local', 'model-preference': 'local', 'quota-first': 'local', 'quota-reserve': 'local', inertia: 'local', 'quota-throttle': 'local',
  llm: 'remote', decision: 'remote', 'semantic-intent': 'remote',
};
export const REMOTE_POLICY_TYPES: readonly string[] = Object.entries(POLICY_KIND).filter(([, k]) => k === 'remote').map(([t]) => t);
