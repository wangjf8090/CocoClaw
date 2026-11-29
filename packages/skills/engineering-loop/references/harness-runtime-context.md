# Runtime, Context, and Flow-Run Harness Reference

Read this reference when designing a pluggable agent runtime, a high-tool/high-context harness, subagent orchestration, or a readiness-gated recurring Agentic Run.

## Source stance

The attached DSH and Cursor analyses are **design inputs, not universal product guarantees**. Keep the transferable properties below; verify vendor-specific claims, APIs, limits, and lifecycle behavior against the installed version before depending on them. Do not infer safety or durability from a product name such as DSH, Cursor, OpenClaw, or Hermes.

The transferable synthesis is:

- A product harness can use a small static context plus dynamic discovery to control token pressure.
- A microkernel runtime can make loop, model, tools, storage, sandbox, scheduler, and UI replaceable behind explicit contracts.
- Neither capability removes the need for application-level role design, memory policy, authority policy, evidence gates, or human approval.

## 1. Three distinct state planes

Do not call all persistence “memory.” Keep these planes separate and link them by immutable references:

| Plane | Purpose | Authority |
|---|---|---|
| **Event history** | Append-only record of user input, model-visible injections, model/tool calls and results, policy decisions, approvals, state transitions, and external receipts. | The source of truth for replay and trajectory review. |
| **Derived context pack** | A versioned, budgeted projection supplied to one model step. | Rebuildable from event history plus referenced artifacts; never the only record. |
| **Operational state** | Current task/run state, resource claims, timers, idempotency keys, schedules, and receipts. | The source of truth for controller recovery and external coordination. |

A model-visible fact must have an event or immutable artifact reference. A summary, UI transcript, cache, vector hit, or in-memory conversation is a projection, not evidence. Forks create a new lineage pointing to a common immutable prefix; they never mutate an original run.

## 2. Compile a context pack; do not accumulate chat

Before each model step, the controller compiles a context pack from the contract and durable references instead of appending indiscriminately to a conversation. Record at least:

```text
context_pack_id, run_id, step_id, event_range, instruction_refs + hashes,
contract_version, selected_artifact_refs + hashes, capability_catalog_version,
retrieval query/result refs, token_budget by bucket, estimated/actual token use,
compaction_refs, model/provider/config fingerprint, created_at
```

Use four buckets with explicit quotas appropriate to the model window:

1. **Invariants** — only concise, non-negotiable instructions and the active contract.
2. **Task evidence** — the minimum code, docs, receipts, diffs, logs, and decisions needed for the next action.
3. **Capability index** — short names, side-effect labels, and locations of tools/skills; not every full schema or manual.
4. **Conversation working set** — the recent exchange and only those tool results needed to decide the next step.

Prefer retrieval by stable artifact reference, hash, line range, freshness, and authority rank over a generic “memory” blob. Deduplicate static rules, record why each retrieved item was included, and exclude unrelated history even if it is available.

### Dynamic capability discovery

Use progressive disclosure:

| Capability type | Context default | Expansion rule |
|---|---|---|
| Small stable primitives | Full schema may be static. | Keep schema concise and versioned. |
| Tool/MCP family | Include a grouped index: server/capability name, summary, authority, side-effect tier, and descriptor location. | Read the full descriptor only after the task needs that family. |
| Skill/playbook | Include name and routing description. | Read the relevant section only when selected. |
| Long command/tool output | Return a concise result plus immutable artifact reference. | Retrieve a bounded excerpt/line range or search the artifact on demand. |
| Subagent investigation | Return a structured receipt and evidence references. | Pull raw artifacts only to challenge a claim or continue its work. |

Do not treat an ignore rule as a universal isolation boundary. File-index exclusions do not necessarily constrain shell, MCP, or remote tools. Every execution capability needs its own authority and data-access policy.

### Long outputs and compaction

Store long output once as an immutable artifact with content hash, producer, command/tool version, time, access classification, and retention policy. The model gets a short summary and a retrievable handle, not an unbounded transcript.

When nearing the context budget, compact in this order:

1. drop/retrieve bulky tool output that has an immutable artifact reference;
2. retain contract decisions, approvals, state changes, errors, and evidence handles;
3. create a versioned summary with source event/artifact ranges and unresolved items;
4. retry only if compaction materially changes the context surface and the attempt budget permits it.

A summary is lossy and may never replace original evidence. Compaction must be observable: record trigger, input ranges, removed/retrievable artifacts, summary version, and whether the next attempt progressed. If not, preserve the overflow/failure and quench or escalate instead of retrying the same prompt.

## 3. Bounded subagents and policy interceptors

Use subagents to isolate noisy exploration, terminal output, browser state, or independent review—not to hide authority. A parent sends a minimal task packet:

```text
objective, non-goals, allowed capabilities/scopes, evidence needed,
input artifact refs, budget, stop rule, output receipt schema
```

A subagent returns a receipt plus references, not a narrative dump. It cannot silently widen scope, claim the parent’s resource lock, or approve a remote action. The controller declares nesting, concurrency, and token/time budgets in the contract; no vendor-specific nesting limit is assumed.

Put policy outside model reasoning and make it non-bypassable:

```text
before_authorize -> before_execute -> execute -> finalize immutable result
  -> post_execute / observe -> append receipt
```

Each interceptor records its allow/deny/ask decision, policy version, effective authority, and any injected context. If a required approval responder or policy evaluator is unavailable, fail closed to `unavailable`/`awaiting_human`; do not leave a run indefinitely waiting or silently broaden permission.

## 4. Replaceable runtime components without unsafe hot swaps

Use definition–provider–consumer contracts for model, tool registry, session store, memory/retrieval, sandbox, loop driver, scheduler, and UI. A component descriptor declares schema, dependencies, authority, owned state, side effects, compatibility range, migration, health check, and cleanup/rollback limitations.

For a live change, use this lifecycle:

```text
propose -> compatibility/authority review -> checkpoint + config fingerprint
  -> quiesce affected capability -> migrate or drain -> activate canary
  -> health/evidence gate -> promote | rollback | retain read-only evidence
```

Pin every active run to compatible component and policy versions. Swap only at a step boundary after its tool calls settle; never change a provider in the middle of an external action. A component may reverse only the effects it explicitly owns and proves reversible. Remote submissions, notifications, data writes, and permission changes remain irreversible unless their target offers a verified rollback.

## 5. Phase-I Magibook Flow Run: readiness-gated Agentic Run

This is the narrow first-stage contract for a request like: “Every 10 minutes, check whether a Book upstream has yesterday’s data; when ready, start the run.” It is a **deterministic controller plus bounded tools**, not an LLM prompt rerun on every scheduler tick.

### Contract compilation and confirmation

Parse natural language once into a versioned `ScheduleContract`, show its resolved values to the owner, and require the existing start confirmation before enabling the schedule:

```text
schedule_id, contract_version, cadence, timezone, logical_date rule,
upstream sources[], source semantics (all|any), Hive partition predicates,
Fengshen/Aeolus output predicates, freshness/quality rule, Book target,
Dorado/run_with_agent authority, idempotency key format, owner, expiry,
side-effect tier, observation rule, iteration cap, quench/notification policy
```

Resolve “yesterday” to an immutable `logical_date` for a given run lineage. Do not recompute it after midnight. If a source, target, timezone, quality condition, or all/any semantics are missing, retain `invalid` and request correction; never scan a broad production environment to guess.

At the default cap, a 10-minute cadence permits at most **20 readiness evaluations (about 200 minutes)**. Every evaluation consumes an iteration. The owner must explicitly approve a different cap or a renewed run after self-quench.

### Tool boundaries and state machine

`readiness_check(spec)` is read-only, idempotent, least-privilege, and adapter based. It may call named Hive and Fengshen/Aeolus adapters, but it never calls Dorado or mutates Book. It returns:

```text
status: ready | not_ready | unknown | invalid
logical_date, checked_at, source_results[], evidence_refs[], reason,
retry_after, data_freshness, tool_version, adapter_versions
```

`ready` requires the declared quality predicate for every required source. `not_ready` schedules the next tick. `unknown` preserves access/transport evidence and enters read-only diagnosis; it is not permission to submit or probe more broadly. `invalid` requires a contract change.

Only the controller, holding a short single-owner lease, may transition from ready to submission:

```text
scheduled -> waiting_upstream -> ready -> submitting -> submitted -> running
  -> verifying_output -> done
waiting_upstream -> not_ready -> waiting_upstream
waiting_upstream/submitting -> unknown -> read_only_diagnosis | awaiting_human
```

Use `(book_target, logical_date, upstream_spec_version)` or an equally strong stable idempotency key. Under the lease, `run_with_agent` passes the confirmed contract, readiness evidence, idempotency key, and trace ID to Dorado, which submits the Book run. Persist the remote submission identifier before observing completion. A timeout during submission is `unknown`; first query the remote run/idempotency key, then escalate rather than resubmitting.

### Phase-I delivery order and acceptance

1. Implement fixture-backed `readiness_check` and Hive/Fengshen(Aeolus) adapters with source-specific evidence.
2. Persist the schedule contract, checkpoint, state machine, iteration counter, lease, and idempotency key; verify restart/resume.
3. Run in observe-only mode: create receipts but do not call Dorado.
4. Enable one confirmed Book target behind the ready gate; verify no duplicate submission under concurrent ticks or restart.
5. Add completion and output verification, bounded waiting, self-quench, and owner notification before broadening automation.

Acceptance evidence must show: a fixed logical date across midnight, no submission for missing/unknown source data, one submission at most for one idempotency key, reconstructable state after interruption, and separate receipts for upstream-ready, run-accepted, run-completed, and output-verified.
