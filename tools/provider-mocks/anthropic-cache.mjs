/**
 * Simulation of the Anthropic prompt cache, shared by the cache-prefix regression of the service
 * (reverse-proxy/cache-prefix/fake-anthropic.ts) and by the `mock-cache` credential of the
 * provider mocks (tools/cache-bench --dry-run). One place holds the rules:
 * a prefix is cached per model, a hit needs the same units from the start, and an entry expires
 * after the TTL (5 minutes; the 1-hour TTL is not simulated). Tokens are a rough 4 characters each.
 * It also holds the check of what a policy must not do to a task: rewrite its cached prefix or change model.
 */

export const CACHE_TTL_MS = 5 * 60_000;

/** A unit without its cache_control marker. The marker moves with the client's breakpoint, so it is not content. */
function keyOf(unit) {
  const parsed = JSON.parse(unit);
  if (parsed.block) delete parsed.block.cache_control;
  else delete parsed.cache_control;
  return JSON.stringify(parsed);
}

/** Cache units of a request in Anthropic order: tools, system blocks, message blocks; bytes as sent. */
export function unitsOf(body) {
  const units = [];
  for (const tool of body.tools ?? []) units.push(JSON.stringify(tool));
  const system = body.system;
  if (typeof system === 'string') units.push(JSON.stringify({ system }));
  else for (const block of system ?? []) units.push(JSON.stringify(block));
  for (const message of body.messages ?? []) {
    if (typeof message.content === 'string') units.push(JSON.stringify({ role: message.role, content: message.content }));
    else for (const block of message.content) units.push(JSON.stringify({ role: message.role, block }));
  }
  let breakpoint = -1;
  units.forEach((u, i) => { if (u.includes('"cache_control"')) breakpoint = i; });
  return { units, keys: units.map(keyOf), breakpoint };
}

/** Tokens of a span of units, estimated as the rest of the service does. */
const tokensOf = (units) => Math.ceil(units.reduce((n, u) => n + u.length, 0) / 4);

export function createPromptCache() {
  let entries = [];
  return {
    /** Serves one request at time `now` (ms): looks the prefix up, then stores it up to the breakpoint. */
    use(body, now) {
      const { units, keys, breakpoint } = unitsOf(body);
      const model = String(body.model);
      // The longest common prefix with a live entry of the same model, up to the breakpoint.
      entries = entries.filter((e) => now - e.lastUsed <= CACHE_TTL_MS);
      const limit = breakpoint + 1;
      let shared = 0;
      let hit;
      for (const e of entries) {
        if (e.model !== model) continue;
        let n = 0;
        while (n < limit && n < e.keys.length && e.keys[n] === keys[n]) n++;
        if (n > shared) { shared = n; hit = e; }
      }
      const usage = {
        cache_read_input_tokens: tokensOf(keys.slice(0, shared)),
        cache_creation_input_tokens: breakpoint >= 0 ? tokensOf(keys.slice(shared, limit)) : 0,
        input_tokens: tokensOf(keys.slice(Math.max(limit, shared))),
      };
      // A read refreshes the entry it came from, as the provider does.
      if (hit) hit.lastUsed = now;
      if (breakpoint >= 0) entries.push({ model, keys: keys.slice(0, limit), lastUsed: now });
      return { units, keys, breakpoint, usage };
    },
  };
}

/**
 * Compares each request of one task with the one before it. A request must start with every unit the earlier
 * one cached (up to its breakpoint), byte for byte, cache_control included, except the marker of that
 * breakpoint, which the client moves to its new last block; the model must not change between the requests.
 *
 * The whole list is one task. The task is not recognised from the upstream bytes: a policy that drops or
 * condenses the first message would then look like a new task and go unreported.
 */
export function prefixViolations(seen) {
  const out = [];
  for (let index = 1; index < seen.length; index++) {
    const prev = seen[index - 1];
    const cur = seen[index];
    if (prev.model !== cur.model) out.push({ kind: 'model-switch', index });
    const bp = prev.breakpoint;
    for (let i = 0; i <= bp; i++) {
      const moved = i === bp;
      const before = moved ? prev.keys[i] : prev.units[i];
      const after = moved ? cur.keys[i] : cur.units[i];
      if (after !== before) { out.push({ kind: 'prefix-rewritten', index, at: i }); break; }
    }
  }
  return out;
}
