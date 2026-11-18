# @worklite/agent-loop

A standalone, provider-independent loop for one Agent turn. It follows the reference
`rex-hub/services/agent-service/src/loop/agent-loop.ts` boundary: the caller supplies
history, the Loop calls an injected model and tools, and returns only the new
assistant/tool messages plus a final reply. The package has no runtime dependencies.

```sh
pnpm --filter @worklite/agent-loop demo
pnpm --filter @worklite/agent-loop test
pnpm --filter @worklite/agent-loop typecheck
```

The demo uses a deterministic model and an addition tool, without credentials or
network calls. The TypeScript demo requires Node.js 22.6+ with type stripping
(or Node.js 24). See `examples/basic.ts` for a complete model/tool implementation.

## Contract

- `new AgentLoop({ instructions, tools }, model, limits?)` captures a definition.
- `run(messages, { signal }?)` owns all mutable turn state. Concurrent invocations
  do not share histories or counters; injected model/tool implementations must also
  support the concurrency their caller permits.
- `model.generate()` performs exactly one model step. It receives tool metadata,
  never executable handlers, and returns `{ text, toolCalls }`. Tool inputs are JSON
  strings; a step without tools is the final reply.
- A tool declares JSON Schema metadata for the adapter and a synchronous
  `parseInput` validator for actual enforcement. Keep these aligned. All calls in
  a batch are resolved and validated before any execute; execution is sequential.
- Results are JSON-encoded and paired with tool call IDs before the next model step.
- Defaults are eight model steps (including the final response) and eight tools per
  step. Exhaustion, invalid responses/arguments, unknown tools, duplicate call IDs,
  and model/tool errors fail the turn. Nothing retries automatically.
- Cancellation is cooperative: the signal reaches models/tools and is checked at
  operation boundaries. Adapters must honor it to stop pending work promptly.
  Cancelling cannot roll back tool effects, and the Loop cannot stop arbitrary code
  that ignores its signal.
- Input history and model requests are copied. A successful result contains only
  new messages; the caller decides whether/how to commit them with the user input.
  A failed turn returns no partial history; external tool effects may still exist.

This initial package adds no sessions, persistence, Runtime implementation, provider
adapter, streaming, hooks, automatic context compaction, or HTTP/UI integration.
Existing Chat execution, Codex and Claude paths do not import it.
