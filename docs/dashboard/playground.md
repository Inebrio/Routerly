---
title: Playground
sidebar_position: 9
---

# Dashboard: Playground

The Playground lets you send chat requests directly from the browser without writing any code. It is useful for testing models, verifying routing behaviour, and debugging prompt changes.

---

## Getting started

![Playground empty state showing the Token field, chat area, and Debug panel](../assets/screenshot-playground.png)

1. Open **Playground** from the sidebar. Router pages have no Playground button: the Playground always starts without a router
2. Enter a **Router token** in the Token field (top right): paste an `sk-rt-...` token from any router you have access to. The Playground never picks a token for you and never reads one from the URL: it sends only the token you paste. Without a token nothing is sent, and the page asks you to enter one. The router, its models and its presets are loaded from the token you paste. An **experiment token** works the same way: the Playground names the experiment, offers the models of its variant routers and sends the request to the experiment, which picks the variant and its model
3. Type a message in the input box at the bottom and press **Send** (or `Enter`)

---

## Interface

### Message history

Messages are displayed in a conversational thread. Each message shows:
- The role (`user` / `assistant`)
- The content (with Markdown rendering for assistant responses)
- For image inputs: a thumbnail

The conversation history is maintained for the duration of the browser session and sent with each request as `messages` context.

### Mode

Use the **Single** / **Compare** toggle (top right) to switch between a single-model chat and a side-by-side comparison view.

### Model selector

Offers the chat targets of the token's router that receive traffic. With no choice (**Auto**), the request
asks for `routerly/ada` on a router, so the router chooses; on a passthrough router it names the first
target. Choosing a model makes it the request's model, and so the
[price ceiling](../concepts/routing.md#no-promotion-beyond-the-requested-model) of a router that inhibits
costlier models. When no target receives traffic the page says so and **Send** is disabled.

### Model display

The model actually used is shown above each assistant response. If routing assigned a different model than expected, this is where you'll see it.

### Streaming

Responses stream in real time when the selected router's routing configuration supports streaming. A stop button (⏹) appears while a response is in progress - click it to abort.

**Streaming disabled notice:** When the router has one or more guardrail rules that judge responses (Response flag enabled), streaming is automatically disabled because the entire response must be buffered before the block decision is made. You will see a banner at the top of the chat area explaining this, and the stream toggle will be disabled.

### Image attachments

Click the **Attach image** button (or paste an image) to include image content in your message. This requires the routed model to have the `vision` capability.

### Reasoning

When the model reasons, the Playground shows its reasoning in a **Reasoning** block above the answer, never mixed with it. The block is open while the answer streams and folds once the answer is complete; the answer is always in view. It reads the field of any endpoint (`reasoning_content`, `reasoning` or `thinking`) and, for models that write it inside the answer, a leading `<think>…</think>` (shown apart in the Playground only; what the client receives is unchanged). With the router's **Hide from the client** the service sends no reasoning, so the block does not appear; with **Standard field** it shows. Set it in [Router → General](routers.md#general-tab). The reasoning of the stored call is on its [Usage](usage.md) page whatever the setting.

### Raw view

Under each finished answer, **raw** switches from the rendered text to the technical view, and **rendered** switches back. It works the same in Single and Compare mode, for streamed and non-streamed replies.

The raw view shows **one object**, the answer as a non-streaming call would have returned it, indented and coloured: the whole text, tool calls with their arguments, `finish_reason` and token usage (the Playground asks the stream to report usage; a value the provider did not send is absent, never zero). Line breaks inside text and code are drawn as line breaks and long lines wrap. **Copy** puts the object on the clipboard as valid JSON.

For a streamed reply a second view, **Chunks (N)**, lists the `data:` payloads as received, each with its position and the time it arrived after the request was sent, 50 per page; **Copy** there copies one chunk per line. Chunks are never the default view and exist only for the current browser session; on the [call page](usage.md) the trace keeps them when the router captures content.

A reply that is stopped, cut by a closed connection or ends with an error keeps what had arrived, marked **Interrupted**; the raw view says so above the object. A turn cut before any text is not sent back as history with the next message.

---

## Guardrail block indicator

When a judged guardrail rule (topic/moderation with Request or Response flag) triggers, the block message is displayed as a normal assistant message in the chat (not a red box). The message shown is the judge model's own explanation, in the same language as the user's latest message. If the judge fails or returns no explanation, a built-in default is used.

The wire response seen by your application is a standard `finish_reason: "content_filter"` (OpenAI) or `stop_reason: "refusal"` (Anthropic) HTTP 200 response, not an error. Empty content is returned. The Playground displays the block message here for convenience, but it is stored only in the trace, not in the wire response sent to API consumers.

## Debug

The **Debug** sidebar (right side of the screen) shows one card per conversation
turn, newest first: the turn you just sent is open at the top, the earlier ones
folded under it. Each card reads on two levels: the **summary** in the card
itself, and the **trace log** it holds one click deeper. Same two levels the
[Usage trace view](usage.md) uses, on the same data. Clicking the turn
header folds the whole card away.

![Playground Debug panel showing the turn summary card above the collapsed trace log](../assets/screenshot-playground-trace.png)

### Resizing and collapsing the panel

Drag the thin handle between the conversation and the Debug sidebar to widen or
narrow it. With the handle focused, use `Left`/`Right` (16 px, `Shift` for 64 px),
`Home`/`End` for the minimum and maximum, and `Enter` (or a double click) to
restore the default 380 px. The width is always between 280 and 720 px, and the
conversation keeps at least 360 px; on narrow windows the panel takes at most
half of the row. Long trace lines wrap inside the panel instead of being cut.

The chevron in the panel header collapses the sidebar into a slim rail; the
chevron on the rail expands it again at the width it had. Collapsing keeps the
turns collected so far. Width and collapsed state are remembered per browser and
brought back within the limits if the window has become smaller. In compare mode
each column keeps its own inline Debug section.

### Summary card

Built from the `trace:recap` entry the service writes when the request finishes.
It carries the outcome (`ok`, `blocked`, `error`), the model and provider, the
duration and cost, the token counts, and one section each for guardrails, PII,
optimizers and router overhead -- each shown only when that part of the pipeline
did something. The cost shows `n/a` (muted, with the reason on hover) when the model has no price, never `$0.000`; a model priced at `0` shows `$0.000`. Each message footer and the A/B totals use the same figure as this card, and show no cost estimate. Router overhead counts every call Routerly made on its own
(routing and guardrail models, decision models) and shows `n/a` as cost when one
of them has no known price. A blocked turn is never empty: there is no completion, but the
card still reports which rule blocked it and what the judge calls cost.

### Trace log

**Turn #N trace log** opens the detail level: every entry the pipeline emitted,
grouped by phase (Ingress, Request · Preprocess, Routing · Prepare, Routing ·
Execute, Response · Postprocess, Finalize), each stamped with its offset from the
start of the request. Phases start folded so the log never pushes the
conversation off screen.

This is where you see the individual guardrail rules with their scores and
thresholds, the PII scan on both sides of the call, every optimizer step, the
policy scores behind the routing decision, and the payload actually sent
upstream. The full list of entries is documented in the
[Usage trace view](usage.md).

:::note
Trace data never travels on the LLM wire. The Playground picks a correlation id, sends it on the request as `x-routerly-trace`, and reads the entries live from the management side channel (`GET /api/traces/stream`). The response returned to your application is exactly what the provider sent.
:::

Entries arrive as they happen, so the log fills in while the answer is still
streaming: PII and guardrail checks first, then the routing decision, then the
upstream call. The summary card appears at the end, when the recap is written --
the Playground then reloads the stored trace, so the block you are left with is
the same one the Usage page will show. Prompts and answers appear on the trace
only for routers with **Trace content** enabled (Router → General); otherwise
the trace is metadata only.

The same two levels are shown in the Playground for the router whose token you paste.

---

## Clearing the conversation

Click **Clear** to reset the message history. The system prompt (if any) is preserved.

---

## Limitations

- The Playground does not save conversations after a page refresh.
- Tools cannot be defined from the Playground. A reply made of tool calls shows no text; the [raw view](#raw-view) shows the calls.
- Audio and document inputs are not supported via the Playground UI.
