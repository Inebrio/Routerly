---
title: Timeline
sidebar_position: 14
---

# Dashboard: Timeline

The Timeline page shows each client request as one ordered sequence: the routing call, guardrail and judge calls, every upstream attempt (including fallbacks), plus MCP tool calls and proxied routes that are not model calls. It is the **Timeline** tab of [Usage](usage.md) (`/dashboard/usage/timeline`; the old `/dashboard/timeline` address redirects there) and requires the `report:read` permission; without it the entry is hidden and the page shows a permission message.

---

## Filters

| Filter | Meaning |
|--------|---------|
| **Period**, **Router**, **Token**, **Status**, **Session ID**, **End user** | The same controls as Usage, and the same saved selection: a filter set on one tab applies to the other. Router and token accept several values |
| **Event kind** | Requests holding at least one event of this kind: attempt, routing, guardrail, judge, MCP, proxy |
Session ID and End user are exact matches. MCP and proxy events carry neither, so these two filters leave them out. Status *Error* includes timeouts and budget refusals, as in Usage.

The cards above the list show the requests, events and cost for every matching request, not only the current page. When successful calls have no known cost, the cost card says how many are not counted.

---

## Reading the list

Newest request first, 25 per page. Each row shows the start time, router, outcome, number of attempts, a **Fallback** marker when more than one attempt was needed, duration and cost. Click a row to expand its events: kind, model or tool name, outcome, duration and time to first token, tokens, cost, and the block reason or error message when there is one. The link on an event opens its [usage record](usage.md).

A cost of **—** means the cost is unknown; it is never shown as zero. Events without a trace id are shown alone and marked **Not correlated**, they are never merged into another request.

Totals count successful calls only, like [Usage](usage.md), so the two pages agree for the same filters. API: [Timeline](../api/management.md#timeline).
