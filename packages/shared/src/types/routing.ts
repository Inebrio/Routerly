// ─── Routing model response type ─────────────────────────────────────────────

export interface RoutingCandidate {
  /** Model ID as registered in models.json */
  model: string;
  /** Priority weight (higher = preferred). Not probabilistic. */
  weight: number;
  /** Optional per-router system prompt override for this model */
  prompt?: string;
  /** Demoted as unhealthy (health policy or open breaker): last resort, never retried by `retry-after-cooldown`. */
  unhealthy?: true;
}

export interface RoutingResponse {
  models: RoutingCandidate[];
}
