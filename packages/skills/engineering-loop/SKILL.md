---
name: engineering-loop
description: Operate evidence-gated engineering loops, durable runtime/context and CLI recovery. Use for delivery, incidents or recurring work; preserve unrelated changes, honor explicit delegation and keep Claude Code paused.
---

# Engineering Loop

## 用户执行边界

不自动执行 Git、删除文件或运行单元测试；脚本与命令示例只有在用户授权对应操作后才可执行。默认不运行 pytest、flake8。不得以 Skill 工作流代替用户授权。环境和 Python 版本按目标分支的已验证约束选择，不把区域或旧版本示例推广为默认值。Aeolus 后端新增或更新 API 契约需同步 `dp/aeolus_fe` 的 master 后再合并。


Turn an agent interaction into a reliable operating system: an explicit state machine that accepts events, gathers context, dispatches bounded work, verifies evidence, asks humans only for decisions, and learns from the result.

A loop is **not** a long autonomous prompt. It is a productized feedback system with a clear owner, durable state, bounded authority, and observable outcomes.

## Non-negotiable principles

1. **Evidence moves state.** A task never becomes `verified`, `released`, or `done` because an agent says so. Attach the test, review, deployment, metric, or human-approval evidence that permits the transition.
2. **Human on the loop, not in the loop.** Automate execution and routine recovery; reserve humans for priority, ambiguous product judgment, irreversible action, exception handling, and acceptance at declared stage or goal boundaries.
3. **Meet users where they already work.** Receive and report work in existing surfaces—issue tracker, CI, IM group/topic, on-call room, PR/MR—not a new dashboard that people must remember to visit.
4. **One decision, one owner, one receipt.** Keep each loop small enough to own. Every handoff has an accountable owner and an inspectable record.
5. **Autonomy is earned.** Start assisted, measure outcomes, then automate the next safe transition. Do not begin with an end-to-end autonomous multi-agent system.
6. **Separate control from execution.** The controller routes and governs; workers make changes; independent checkers challenge claims. Do not let one unreviewed agent both change and certify a risky result.
7. **Interaction sessions are identity-bound.** A CLI/agent session may receive input only when its durable `task_id`, `goal_id`, `subtask_id` when applicable, role, `cmux_window_lease`, host/remote target, and canonical project root match. Same task-and-goal subtask sessions may share one window only while their repository root and branch/ref also match; each still has its own bound session. A different task or goal receives a dedicated new cmux window and new session, whether it runs locally or remotely; never route from the focused or most-recent window.
8. **Use a harness proportional to risk.** A tiny factual edit needs a light evidence gate; a multi-file, correctness-sensitive change needs clarification, a pressure-tested plan, isolated execution, and independent review. A high-reasoning model is not a reason to choose a heavier harness.
9. **Challenge assumptions before code; challenge claims after code.** Search the codebase before asking avoidable questions. Review the plan before implementation, and review the diff against both the plan and acceptance criteria after implementation.
10. **Stop at sufficient evidence.** Add code, tests, abstractions, fallbacks, retries, configs, documents, or adjacent changes only when the request/contract, an observed failure, a real security/data boundary, or acceptance evidence requires them.
11. **Confirm managed autonomous runs; cap iteration.** Subject to the Light-mode exception below, before dispatching a loop, the user must confirm its resolved contract and iteration cap. The default cap is 20 iterations; reaching it self-quenches the loop and requires a new user confirmation to continue.
12. **Compile context and authority; do not accumulate chat.** Every model step receives a bounded, traceable context pack and only the capability metadata it needs. Full tool descriptions, long outputs, and raw subagent work stay retrievable outside the active window; policy interceptors—not model assertions—enforce authority.
13. **Human ownership is non-delegable.** An agent may publish an explicitly labeled automated receipt, but it must not masquerade as a human decision or reply. A person who endorses, explains, or responds to feedback on AI-assisted work must understand and own it, state the conclusion and evidence in accountable words, and surface material trade-offs or open risk; “the model wrote it” is never a rationale.
14. **Owner acceptance gates stage and goal outcomes.** Every task produces evidence and an inspectable receipt, but the controller may advance intermediate tasks within an owner-accepted plan, scope, authority, side-effect tier, DAG, and budget. At each predeclared stage boundary or goal completion that yields a feature/patch, design conclusion, user-facing outcome, or next-stage decision, the designated user/owner must inspect the compact receipt and material artifacts, then explicitly record `accept`, `rework`, or `reject`. `verified` means evidence passed; it does not mean the owner accepted the stage or goal. Do not represent that stage/goal as done, or begin a next stage with new scope or authority, before the verdict. A narrowly preconfirmed deterministic recurring action may follow its exact contract, but its receipt remains automated evidence—not a human endorsement.
15. **Make the smallest, simplest change; reuse before adding.** Reuse existing code, APIs, helpers, dependencies, and configuration when they satisfy the current requirement; add only the missing behavior. Limit the diff to the requested feature or confirmed defect. Do not bundle unrelated formatting, import reordering, comment cleanup, refactoring, or speculative improvements. Required formatting must stay within task-related changes; report a gate conflict instead of reformatting unrelated files. Before acceptance, check each hunk for necessity and remove only incidental edits made by this task, preserving all pre-existing work. Broader changes require concrete necessity for the current task or an explicit user request, not aesthetic preference.

## Harness selection

Choose the smallest harness that can reliably produce the required evidence. Do not impose an expensive multi-agent pipeline on a one-line, low-risk change.

| Mode | Use when | Minimum gates |
|---|---|---|
| **Light** | Local, reversible change with clear acceptance and bounded impact. | Reuse the shortest realistic input or session that exercises the changed behavior and distinguishes success from a plausible wrong result. Record the expectation, case, observed evidence, and verdict. |
| **Grill** | Requirement, design choice, dependency, or success condition is ambiguous. | Inspect authoritative context and existing implementations; ask one decision-focused question at a time with a recommended answer; resolve blockers into a short decision record. |
| **Harnessed delivery** | Multi-file feature/refactor, integration, correctness-sensitive or high-risk work. | Clarify → design → executable plan → preflight → task loop → independent review → final verification. |
| **Explore** | Unknown, creative, or research-heavy problem with no stable specification. | Time-box discovery; generate and test hypotheses; convert the selected direction to Grill or Harnessed delivery before production changes. |

`Grill` is not a ritual. Stop when the remaining uncertainty cannot change scope, interface, risk, or acceptance evidence. `Harnessed delivery` is not permission to run unattended across risk gates. The model's reasoning setting never upgrades a task automatically: select the mode from the contract, observed risk, and evidence gap.

Choose collaboration separately from harness strength; a difficult problem, parallelizable work, and a long project need different coordination. Use the smallest supported arrangement permitted by the host and the user's authorization:

| Task shape | Collaboration |
|---|---|
| Small, clear change | One agent with risk-matched checks. |
| One independent side task | Delegate that task and return a bounded receipt. |
| Competing explanations or a hard reasoning bottleneck | Investigate distinct hypotheses and compare discriminating evidence before selecting a change. |
| Independent, ready work items | Parallel workers with disjoint resource claims and combined verification. |
| Multiple milestones or context-heavy work | Durable milestone plan and checkpoint-based handoffs; parallelize only ready, independent work. |

These are arrangements, not additional workflow stages or instructions to spawn agents. Team size follows useful independence, available resources, and verification capacity, not elapsed time or a fixed worker/checker ratio. If coordination costs exceed the benefit, stay sequential. See the multi-agent protocol for handoffs and waiting.

## Proportionality gate

Before expanding a task, name the **specific new obligation**. The expansion is allowed only if it is required by one of these sources:

- the explicit user request or accepted contract;
- an observed/reproduced failure or an acceptance criterion that would otherwise be untested;
- a real security, authentication, billing, data-loss, migration, destructive-action, or compatibility boundary;
- an existing repository/dependency constraint that makes the smaller route invalid.

Otherwise, do not add the change. Prefer reuse in this order: existing repository implementation → declared dependency → standard library → official toolchain → only the unsupported edge. Tool unavailability is a discovery task, not proof that a replacement framework is needed.

Apply a verification ladder instead of chasing generic coverage:

| Risk/evidence | Sufficient validation |
|---|---|
| Local deterministic behavior | Check the output, persisted state, or rendered artifact at the affected entry point. Add a boundary case only for a distinct failure that this example cannot expose. |
| Reproduced defect | Focused regression test that fails before and passes after the fix. |
| External boundary or integration | Targeted contract/integration check at that boundary. |
| Security, migration, billing, destructive action, or policy-required path | The required higher-assurance checks and explicit approval. |
| ML/GPU/numerical behavior | Planned seeds, tolerances, paired deltas, or confidence intervals; investigate only differences that exceed tolerance or alter the decision. |

For a prompt or context change, check the final artifact and inspect retrieved inputs or tool arguments when the mechanism matters. Use direct assertions for objective claims and a concrete human rubric for subjective ones. Expand to affected consumers when shared defaults, models, contracts, or state change. Repeat paired cases if variability could change the decision. A grader change calls for known good and bad examples held out from tuning. A coverage threshold may be a project-specific DoD, but is never a global default.

Do not add test-only production branches, implementation-detail mocks, silent fallbacks, speculative guards, future extension points, or adjacent refactors merely to make the harness look thorough.

## Reference architecture

```text
Event / request / alert / schedule
  -> Intake: classify, deduplicate, prioritize, risk-score
  -> Context pack: repo + issue + prior receipts + runtime evidence
  -> Controller: choose loop, budget, roles, approval gates
  -> Worker(s): investigate, implement, test, draft, or operate
  -> Independent checker: reproduce, review, compare to acceptance criteria
  -> Human decision gate when required
  -> Release / notify / hand off
  -> Post-action observation: metrics, logs, recurrence, feedback
  -> Receipt + durable state + improvement candidate
```

When using a dedicated **controller/supervisor**, keep it focused on state, dispatch, and escalation; Light work does not require a separate controller. Workers should use isolated workspaces or sessions when parallelism matters. Checkers receive the acceptance criteria and evidence, not merely the worker's conclusion.

### Layer boundaries

Separate four concerns when their cadence, authority, or evidence differ: **event** decides when a bounded task starts and deduplicates it; **agent** plans and executes within the contract; **verification** independently decides whether evidence satisfies acceptance; **improvement** aggregates verified receipts and proposes a versioned policy, harness, or tool change. A small loop may keep these in one controller and one checker; do not instantiate four agents or recursive loops merely because the layers are named. The improvement layer never changes a live policy, model route, or authority without the normal review and approval gate.

## The loop contract

Write this before automation. Omit nothing critical.

| Field | Define |
|---|---|
| Trigger | Message, issue, CI failure, alert, schedule, webhook, or explicit command. |
| Goal | Observable outcome and acceptance criteria. |
| Scope | Repositories, services, environments, time window, and forbidden actions. |
| Workspace policy | When a task may reuse an existing workspace, when a stage/goal receives an isolated worktree lease, bootstrap/teardown rules, allowed copied assets, and environment/resource claims. |
| Interaction-session policy | The `cmux_window_lease` identity (`task_id`, `goal_id`, canonical root, branch/ref, host/remote target, and cmux window) plus the `interaction_session_lease` identity (`subtask_id`, role, CLI/session reference, and pane cwd); persisted window-to-session registry; exact same-subtask reuse; same-task/goal subtask session sharing; and the new-window/new-session rule for every other task or goal. |
| Context sources | Authoritative docs, code, tickets, conversations, dashboards, prior receipts. |
| Context and capability policy | Context-pack budget/buckets, allowed retrieval sources, compaction/recovery rule, capability catalog version, model profile/fingerprint and, when profiles may change, the switch/fallback policy, tool authority, data classification, and subagent isolation. |
| Roles | Controller, worker(s), checker, human owner; no ambiguous handoffs. |
| Authority | Read/write/deploy permissions, spending limit, retry and time budgets. |
| Iteration cap and start confirmation | Maximum controller iteration count (20 by default) and the user's recorded confirmation before dispatch. |
| Side-effect tier | Classify every planned action as read-only, local reversible, or remote irreversible. |
| Dry-run and rollback | Required preview, exact target, rollback path, and the approval that authorizes a remote action. |
| Evidence | Exact artifacts required for each state transition. |
| Owner acceptance boundaries | The stage or goal outcomes requiring personal `accept`/`rework`/`reject`, and which intermediate verified task receipts may advance automatically within the accepted contract. |
| Escalation | Who decides priority, product ambiguity, security risk, or rollback. |
| Quench policy | Failure/time/budget thresholds, downgrade action, notification owner, and resume condition. |
| Stop rule | Success, bounded failure, budget exhaustion, or explicit human decision. |
| Observation | Post-release metric/log/feedback window and rollback signal. |
| Learning | What repeated friction becomes a Skill, tool, hook, policy, or template. |

## Start-confirmation and iteration gate

Light work reuses existing authorization for the same outcome and actions. It needs acceptance evidence and a concise result, not a new contract ceremony, arbitrary iteration budget, milestone ledger, or an `accept`/`rework`/`reject` checkpoint. The managed-run start, iteration, and owner-acceptance gates elsewhere in this skill do not impose those steps on Light work. Honor any explicit user limits, requested owner gate, and material unresolved decision; this exception grants no external-action authority.

⚠️ DEPRECATED: applying “confirm before the first tool-driven action” or a default 20-iteration contract to every small local task. Use the Light exception above; retain the gates below for managed autonomous runs.

Before the controller dispatches the first worker/model step or tool-driven action, present the resolved goal, scope, side-effect tier, stop rule, iteration cap, and owner-acceptance boundaries to the user and obtain an explicit confirmation. A stored schedule may authorize only the exact recurring contract that the user confirmed; a prior conversation or generic request to “keep going” is not a confirmation for a newly resolved or materially changed run.

An **iteration** is one controller-directed attempt to advance a task, including the associated worker/model step and its follow-up tool actions. A pure passive wait or status refresh does not consume an iteration, but a readiness check, retry, diagnosis, implementation attempt, or external action does. Set the cap explicitly for the task; if none is chosen, use **20**.

At the cap, record the final checkpoint and evidence, transition to `awaiting_human`/self-quench, and do not silently extend the budget. Continuing requires a new user confirmation that states the revised cap and any changed scope, evidence, or authority.

## Side-effect tiers, dry-runs, and approvals

Classify each action before dispatch. The controller may not infer that a write is safe merely because a worker proposes it.

| Tier | Examples | Default controller behavior |
|---|---|---|
| **Read-only** | Inspect code, query logs, calculate a plan. | Run within granted read authority and retain evidence. |
| **Local reversible** | Edit an isolated workspace, create a patch, generate a local artifact. | Require a baseline, scoped ownership, and a rollback/revert path; run automatically only inside the approved scope. |
| **Remote irreversible** | Push or merge shared code, change production/shared data or permissions, deploy, publish, spend, or notify external users. | Require an exact target, dry-run or equivalent preview, rollback plan, and explicit human confirmation unless a narrowly scoped preapproved policy covers that exact action. |

`dry-run` is the default prerequisite for a remote action whenever the target system supports it. If no equivalent preview exists, state that gap explicitly and treat it as escalation evidence rather than silently executing. A successful dry-run is not authorization to perform the real action.

## Harnessed development loop

For substantial engineering work, use this explicit pipeline:

```text
clarify -> grill -> design -> executable plan -> preflight
  -> [implement -> task review -> bounded rework] per task
  -> whole-change review -> verification -> delivery/observation -> receipt
```

### 1. Clarify and grill

Separate the requested artifact, the outcome it serves, and the proposed means. Describe the outcome as an observable change for a user or operator; check whether the proposed means can produce it. Preserve explicit user choices. A higher-level opportunity is a proposal, not permission to widen scope, replace acceptance criteria, or start a recurring service. Within the authorized outcome, seek a stronger method before adding more work. A stretch target is an experimental hypothesis; measurement, feasibility, and the agreed acceptance criteria still govern delivery.

Before writing implementation code, inspect the relevant repository, interfaces, tests, operational constraints, and reusable implementations. Then pressure-test only decisions that could change the result:

- Which user-visible behavior, invariant, failure mode, and non-goal define success?
- Which existing file, API, schema, permission, migration, or rollout contract is authoritative?
- What is the smallest safe change, and what would make rollback necessary?
- What evidence would falsify the chosen approach?

Ask focused questions sequentially, not a giant questionnaire. Every question must include a recommended default and the evidence behind it. If the answer is available in authoritative code or docs, find it rather than asking. Record resolved, material decisions in the plan or ledger.

For uncertainty that can change the design, identify the assumption, the rawest accessible evidence, a discriminating method, and an external result that would falsify the claim. Keep verified facts, user decisions, and unresolved assumptions distinct, with traceable sources. Use professional instruments when they resolve the uncertainty: a profiler, raw trace, fault injection, statistical analysis, or usability observation rather than a more confident narrative. Borrow methods from other fields only when their outputs can change the decision; expert personas and extra agents are not evidence. Reuse these answers in the existing decision record rather than introducing a mandatory questionnaire for small tasks.

### 2. Write an executable plan

A plan is a runnable argument from the approved design—not a to-do list. It must include:

```text
goal, non-goals, acceptance criteria, risk/rollback, authoritative context;
for each task: task ID, dependencies, exact files/resources owned, interfaces
consumed/produced, ordered steps, verification command with expected result,
and handoff dependency.
```

Make tasks independently testable and small enough that a reviewer can accept or reject one without re-reviewing its neighbors. Model the plan as a DAG, not an assumed linear checklist: a task may start only after its dependencies have the required evidence. Declare mutable resource ownership (for example files, schemas, environments, deployment targets, or shared documents) and atomically claim it before writing. Read-only work may run in parallel; concurrent writers must have disjoint claims. On a claim conflict or unclear dependency, the controller serializes the work or escalates rather than letting agents overwrite each other. Ban placeholders such as “handle edge cases”, “add tests”, or “follow existing pattern” without naming the exact behavior, file, or command. For every task, state why each nontrivial file, abstraction, test, or configuration change is required by the contract or risk. Run a plan self-review for spec coverage, missing verification, interface mismatches, resource conflicts, and duplicated/unnecessary work before execution.

Choose a primary verification seam: the highest practical public boundary that stably observes the required behavior. Reuse an existing seam; add an auxiliary one only for a material failure path it cannot cover. Record input, observable output, environment/data, coverage limits, and alternative evidence. A changed or deliberately broken behavior should make a regression assertion fail when such a probe is meaningful and safe; avoid tests that merely repeat implementation details.

Slice tasks vertically through the layers needed for one observable result, rather than into frontend/backend/test batches. Map each slice to its acceptance behavior and seam; keep the ready frontier equal to tasks whose real dependencies are satisfied. Evidence must match the code/configuration and environment tested; reuse earlier results only with an explicit applicability check. Bind final verification to the final candidate and rerun affected checks after changes.

Check delivery reachability as well as DAG topology. A prerequisite for releasing a candidate cannot require that candidate's own release, live traffic, or post-release waiting. Put rollout observation in durable follow-up with an owner, trigger, signal, and escalation threshold. If the requested outcome itself requires production evidence, split release enablement and production validation into separately tracked stages with reachable acceptance; do not claim the final outcome from pre-release checks.

### 3. Preflight

Before the first change, verify the canonical project root, workspace/worktree policy and lease, clean baseline or pre-existing state, test entry point, and required tools. Record the baseline commit and existing failures so later evidence is attributable. Confirm the side-effect tier for the next action; for any remote action, capture the dry-run/equivalent preview, exact target, rollback path, and required approval before dispatch. Preserve unrelated user changes; never use cleanup as a substitute for isolation.

### Workspace and worktree lifecycle

A worktree is an isolation and concurrency mechanism, not a per-Agent-run ritual. Do not create one merely because an Agent starts. Grant a `workspace_lease` to a declared stage or goal and reuse it for that stage's sequential tasks. Choose an existing approved workspace only for a single writer with a known baseline and no conflicting environment/dependency needs. Mint a new isolated worktree when parallel writers need disjoint ownership, the baseline is dirty or unsafe to share, dependencies or services conflict, the work is long-lived and independently reviewable, or the owner explicitly requests isolation.

Record `workspace_lease`, canonical repository and worktree path, branch/ref, baseline, controller/owner, bootstrap profile/version, environment/port/container claims, managed-process references, and cleanup status in the durable state. Its lifecycle is `allocate -> baseline -> bootstrap -> execute -> verify -> stage/goal owner acceptance -> release -> cleanup`. Reassigning a lease to a new stage, or keeping it after a rejected stage, requires an explicit owner decision.

A worktree manager may provide status views, lifecycle hooks, process tracking, deterministic environment names, and cache sharing, but does not replace the lease or evidence protocol. Treat blocking lifecycle hooks as gates with recorded command/result; retain background hook output as artifacts. Copy ignored files only from an explicit allowlist of rebuildable dependencies or caches, preferably after a preview; never default-copy credentials, tokens, private keys, or environment files containing secrets. Reflink/shared-cache behavior is an optional setup optimization that must be detected and measured on the actual filesystem, not assumed.

**Optional Worktrunk adapter.** On a project that has opted in and whose installed version is verified, use `wt switch --create <stage-branch>` to allocate a stage worktree and `wt switch <stage-branch>` to reuse it; use `wt list --format json` as a workspace-inventory input. For allowlisted cache transfer, first run `wt step copy-ignored --require-include --dry-run` and inspect its result before the non-dry copy. Do not have an agent automatically run `wt config shell install`, add project hooks, or invoke `wt remove`, `--force`, `--force-delete`, or `--reap`; each remains subject to the lifecycle and owner-acceptance gate above.

Cleanup is a side effect. Stop/reap processes, destroy isolated environments, remove worktrees, or delete branches only after the workspace/controller leases are released, the exact target is verified, user work is clean or deliberately preserved, and the owner has accepted the stage/goal or a narrowly scoped preapproved policy authorizes that cleanup. Otherwise preserve the workspace and transition to `awaiting_human` rather than treating cleanup as housekeeping.

### Interaction-session and cmux window isolation

A cmux window is an allocation container; an agent/CLI session is the dispatch endpoint. Allocate two linked leases:

- `cmux_window_lease` binds parent `task_id`, `goal_id`, canonical repository root, branch/ref, local host and remote target when applicable, cmux window reference, and creation time.
- `interaction_session_lease` binds a specific `subtask_id`/DAG node and role to that window lease, controller/run lineage, agent/CLI session reference or name, pane cwd, and lifecycle state.

Persist an `interaction_session_registry` in the run ledger/checkpoint. It maps `(task_id, goal_id, subtask_id, role)` to `cmux_window_lease` and `interaction_session_lease`; update it at allocation, session creation, bind, resume, dispatch, acknowledgement, release, and recovery. The registry, rather than a window title or focus state, is the only authority to receive the next input.

1. An exact subtask-and-role may reuse only its own session after preflight confirms every session and window lease field still matches. A task that adds a genuinely new goal is a new goal for this rule, even when it uses the same repository, branch, host, or model.
2. Subtasks of the same parent task and goal may create separate agent/CLI sessions in the same cmux window only when the canonical repository root, branch/ref, local host, and remote target all match the existing `cmux_window_lease`. They inherit the window lease but receive their own `interaction_session_lease`; do not send subtask input to another subtask's session.
3. For every different task **or** goal, create a dedicated new cmux window first, then create the agent/CLI session inside that window before sending any input. This applies equally to local work and a remote target: a remote connection must receive its own local cmux window and its own remote session where the target runtime supports sessions. Do not reuse an existing pane merely because it is already connected to the same host or checkout.
4. Parallel worker, checker, or read-only-diagnosis roles receive separate session leases. They may share the same window lease only under rule 2; never share a mutable worker session with a checker.
5. Before every send/resume, resolve the requested task, goal, subtask, and role through `interaction_session_registry`, then compare the resolved window, host/remote target, canonical root, branch/ref, and session reference with the live metadata. Do not route by active/focused window, tab order, similar/truncated title, most-recent activity, or a bare host name.
6. If the registry entry, live metadata, or creation result is missing or ambiguous, do not fall back to any live session. Preserve the pending input in the task record and move to `queued` or `awaiting_human`; create a new session in an existing window only when rule 2 is proven.

This rule isolates human and agent input without requiring a new worktree for every run. A cmux window or terminal session remains an interaction surface; the checkpoint and receipt remain the authoritative record.

### 4. Run the task microcycle

For each task, use this closed loop:

```text
brief -> implement minimal scoped change -> worker self-check -> review package
  -> independent task review (spec compliance + code quality)
  -> verified task receipt | bounded rework | escalate/rule -> ledger update
```

Give a worker a task brief, exact constraints, relevant interfaces, and a report contract—not accumulated chat history. Give the checker the brief, diff/review package, acceptance evidence, and fresh context; do not let the worker's confidence substitute for review. Use a fresh worker or checker only where the harness and platform support it; otherwise simulate the separation with a deliberate fresh-context review pass.

Within the owner-accepted plan, a verified task receipt may unlock the next task without a human check at every step. At a declared stage or goal boundary, transition to `awaiting_owner_acceptance`: the owner checks the receipt plus the material diff, artifact, test result, or decision record and records `accept`, `rework`, or `reject`. Only `accept` unlocks the next stage or a completion claim. Bound rework. Before a retry, rollback, or session reset, record the failed action, external observation, and either a confirmed cause or explicit hypothesis. Apply that learning by changing the evidence, task decomposition, context, or capability; do not repeat the same prompt indefinitely. Escalate to a human only for irreversible/destructive actions, security-sensitive work, external side effects requiring consent, a plan so under-specified that every path is guesswork, or the required stage/goal acceptance verdict. Record other bounded rulings and continue. Checkpoint before and after every side-effecting action, after each task gate, and whenever a long-running operation changes phase.

When diagnosis stalls, name the competing explanations and choose the next bounded observation that would distinguish them. Record expected outcomes before running it and update confidence from the result. Repeating the same failure without new evidence calls for a different probe, not another cosmetic patch. Do not weaken assertions, skip failures, or change expected results to manufacture success; change an expectation only when the accepted requirement or authoritative evidence establishes that it is obsolete.

### 5. Finish as a whole change

Run a whole-change review after task gates: inspect cross-task interfaces, acceptance coverage, unwanted scope expansion, test quality, operational notes, and only documentation required by the changed contract. At the declared final stage or goal boundary, present the consolidated receipt to the owner for an explicit `accept`, `rework`, or `reject` verdict before delivery. For released work, observe the defined signal window and attach the result to the receipt.

### 6. Review Skills and SOPs

After completing feature development, testing, or a bug fix:

1. List only the Skills and SOPs that were actually used.
2. Compare their instructions with verified execution evidence, including failed commands, missing gates, stale paths, unsafe defaults, and reusable troubleshooting conclusions.
3. Recommend an update only when the evidence shows a repeatable gap or a material accuracy, safety, or efficiency improvement. Do not manufacture a documentation task merely because work completed.
4. Present each recommendation with the target file, exact proposed change, evidence, expected benefit, and compatibility risk.
5. Keep the product/task delivery result separate from the playbook recommendation. A completed implementation does not authorize changing shared guidance.
6. Wait for explicit human approval before editing any Skill or SOP. Approval to develop, test, fix, commit, deploy, or clean up does not imply approval to update playbooks.
7. After approval, make the smallest scoped update, verify the effective loaded copy, synchronize only explicitly required mirrors, and record the changed files and validation evidence.

When no evidence-backed improvement is needed, record `Skill/SOP update: none` rather than proposing speculative changes.

## Checkpoint, resume, and self-quench

### Checkpoint and resume

A long-running loop must persist a recoverable checkpoint after design approval, before and after each side-effecting action, after every accepted task, and on failure or handoff. At minimum record:

```text
checkpoint_id, phase, current_step, task_dag_ref, completed_task_evidence,
controller_lease, workspace_lease, cmux_window_lease, interaction_session_lease,
interaction_session_registry_ref, local_host, remote_target, cmux_window_ref,
agent_cli_session_ref, pane_cwd,
workspace path/branch/ref/baseline,
environment-resource claims, resource_claims, artifact refs, remaining budget, next action,
verification/evidence refs, rollback status, last_error, updated_at
```

To resume, read the latest checkpoint first, then re-validate the canonical project root, workspace path/branch/baseline, actual repository/environment/deployment state, cmux-window and interaction-session lease identities, `interaction_session_registry`, environment-resource claims, active resource and controller/lease claims, current access authorization, remaining budget, and approvals. Resume only when reality matches the checkpoint; otherwise preserve the evidence and transition to replan, read-only diagnosis, or `awaiting_human`. Do not replay completed writes from chat memory or assume an interrupted remote operation failed—establish its actual state first.

### Durable remote controller

Use this pattern when a controller must survive a local terminal, IDE, or cmux
window closing:

```text
remote TraeCLI process -> named tmux session -> cmux or SSH attach
```

- Run the sole controller inside a named `tmux` session on the selected remote
  development host. Keep source worktrees, checkpoints, and evidence on that
  same host.
- Treat cmux as an interaction surface only. Closing or restarting cmux must
  not own or terminate the controller process.
- Reattach with `ssh -t <host> 'tmux attach-session -t <session>'`. If another
  client is stale, use `tmux attach-session -d -t <session>`; do not start a
  second TraeCLI writer.
- Before migration, freeze repository heads, dirty-file allowlists, content
  manifests, runtime versions, authentication route, and pending approval
  gates. Prefer a fresh controller initialized from this handoff over copying
  an active rollout containing obsolete host paths.
- Align the remote TraeCLI version before starting the controller. Set required
  credential-cache environment variables in the tmux process itself so later
  reconnects inherit the same authentication route.
- Verify persistence with:

```bash
tmux list-panes -t <session> -F \
  'session=#{session_name} pid=#{pane_pid} dead=#{pane_dead} command=#{pane_current_command} cwd=#{pane_current_path}'
```

Expected: one live pane, the intended controller command, and the canonical
remote workspace.

> ⚠️ **DEPRECATED assumption:** keeping TraeCLI open in an IDE terminal or cmux
> tab is sufficient persistence. The UI process and its PTY can exit together.
> Use tmux as the process owner and cmux only to attach.

### Lost CLI/tmux/cmux interaction session

A terminal pane or cmux window is an interaction surface, not the loop's durable state. For long-running CLI/tmux/cmux work, checkpoint the `cmux_window_lease`, `interaction_session_lease`, and `interaction_session_registry`: host and remote target, exact project root and branch/ref, cmux window reference, subtask/role, session name, pane cwd, controller lease, last credential-free status receipt, and any in-flight external operation ID. A disconnected SSH client, a missing tmux server, an unavailable cmux window, and an unavailable host are different conditions; none proves that an external write failed.

Use a metadata-only check on the selected host before recovery:

```bash
hostname
uptime -s
tmux list-sessions -F '#{session_name}'
tmux list-panes -a -F '#{session_name} #{pane_id} #{pane_current_path} #{pane_current_command}'
```

If the host is reachable but tmux reports `no server running` or `no sessions`, preserve every worktree and evidence file. Check current repository heads and status, the latest durable checkpoint, controller ownership, and the authoritative state of any interrupted external action. Expire time-limited plans and approvals; never replay a write or reuse an old plan hash because the pane disappeared. Treat the cause as unknown unless system or process evidence identifies it.

When the exact task/goal/subtask/role/project/session pair and authority remain valid, recreate that interaction session at most once and bootstrap it from the checkpoint. A same-task/goal replacement may be created in its existing verified `cmux_window_lease`; a different task or goal requires a new dedicated window. Do not attach to or type into an unrelated live session, locally or remotely. Record the new session lineage; a same-name tmux session does not restore the old conversation or terminal history. Require a credential-free acknowledgement and phase receipt before marking the loop resumed. If acknowledgement does not arrive within the contract's timeout, quench to read-only diagnosis instead of repeatedly restarting or resending prompts.

Raw pane capture and scrollback can expose tokens. If credential exposure is possible, inspect only session/pane/process metadata and explicitly sanitized status receipts; do not retrieve the same raw output through another channel.

### Self-quench (circuit breaker)

Every autonomous loop needs explicit failure, time, and budget thresholds. Set them in the contract; use a conservative default of three materially repeated failed attempts when no stricter policy exists. When a threshold is reached, the controller must:

1. stop dispatching further writes, deploys, retries, or other side effects;
2. preserve the checkpoint, evidence, error signature, and resource-claim state;
3. downgrade to read-only diagnosis only, without mutation;
4. report the concise diagnosis, risk, and recovery options to the owner; and
5. resume write-capable execution only after an explicit human decision or materially new evidence/context changes the plan.

Do not force-stop an already-started external operation merely to satisfy the breaker. First determine and record its actual state, then follow the approved rollback or escalation path.

### Timeout scopes

Where time is a material risk or resource bound, define separate deadlines for a tool/action, an iteration, and the whole run. On a timeout, checkpoint and preserve evidence, determine the actual state of any external action, then follow the contract's transition to observation, `read_only_diagnosis`, or `awaiting_human`; never treat a timeout as a failed remote action or resubmit blindly. Choose thresholds per task; this skill sets no universal timeout number.

## Runtime architecture: replaceable components, durable events

Treat a DSH-like microkernel runtime as **runtime infrastructure**, not as a finished agent application. It solves a different problem from an OpenClaw- or Hermes-like application framework: the runtime should make the model, tools, sessions, memory, sandbox, agent loop, scheduler, and UI replaceable behind stable contracts; the application supplies the role behavior, prompts, memory policy, and product workflow.

Do not make a specific framework, Cordis, or hot reload a hard dependency. Instead, require the following properties whenever a loop needs frequent component changes, resilient role continuity, or deep debugging:

1. **Definition–provider–consumer contracts.** Depend on capability interfaces rather than framework internals. A component change must declare its input/output schema, authority, state ownership, side effects, migration/rollback, and compatibility with existing consumers.
2. **Event log as the authoritative history.** Persist append-only events for model calls, tool calls, state changes, approvals, component lifecycle changes, and external-effect receipts. Snapshots, working memory, and UI state are projections that can be rebuilt; they are never the only source of truth.
3. **Stable identity and replay.** Preserve task/session/role identity independently from any particular memory or model plugin. Checkpoints and event replay must support diagnosis and continuation. Forking a conversation/run creates a new lineage; it must not mutate the original history.
4. **Controlled hot swap.** Permit plugin replacement or removal only after compatibility checks and a lifecycle record. A plugin may claim reversible cleanup only for effects it explicitly tracks and can actually reverse; otherwise drain, migrate, or retain its state and require an approval gate. Never promise that hot-unload makes arbitrary remote side effects reversible.
5. **Trajectory observability.** Correlate model invocation, tool invocation, state transition, plugin version, resource claim, and external receipt under one run/trace ID. Debug role drift, missing memory, or bad execution by replaying evidence, not by guessing from a current snapshot.

Runtime modularity reduces coupling and recovery cost; it does **not** solve role prompt design, memory distillation quality, persona consistency, or unsafe autonomy. Keep those as explicit, testable application-level policies with the same evidence and human gates as any other loop behavior.

## Context and capability harness

A harness should compile a **bounded context pack** from the event log, task contract, and immutable artifacts for each model step. Keep concise invariants and the active contract static; discover full skill text, tool/MCP descriptors, code, and long results dynamically through versioned references. Long output belongs in immutable artifacts with a short result and a retrievable handle, not in every subsequent prompt. Summaries and cached/vector material are derived context, never evidence or the sole state record.

### Capability admission and context bill of materials

Treat every default-enabled Skill, MCP, plugin, prompt extension, or tool family as both a context-cost and authority change. Before admitting one globally or to a profile, record its `capability_id`, source/owner, version or hash, static-context contribution (measured when available, otherwise estimated), data/tool authority, intended task class and activation trigger, validation evidence, and removal or migration path. Default to an allowlisted capability index plus dynamic descriptor retrieval; do not enable a capability globally merely because it might be useful. A change to prompt material, descriptor, authority, or tool contract requires a new capability-catalog version and compatibility/authority review.

When a design, Spec, or runbook is an authoritative context source, give it a version, owner, and freshness rule. After an accepted material implementation or contract change, update it or explicitly supersede it before reuse; do not feed a stale planning artifact into a later run. Keep the implementation, diff, or receipt reference that validates its current meaning.

Record the context-pack lineage, token budget, selected evidence, compaction, capability-catalog version, and model/config fingerprint. Give subagents minimal task packets and require evidence-backed receipts rather than their full chat history. Enforce `before_authorize -> before_execute -> execute -> immutable result -> observe` outside the model; missing policy/approval responders fail closed. For the detailed context schema, compaction, subagent, and plugin lifecycle rules, read [the runtime/context reference](references/harness-runtime-context.md).

### Model routing and switching

Do not add model routing to a simple or fixed-profile loop. When a long-running or multi-agent loop has a model choice that materially changes cost, latency, or outcome, record a versioned route per task or phase: role, model/config fingerprint, task class, selection reason/evidence, budgets, escalation trigger, and any permitted fallback or switch policy.

Pin one profile for an execution segment. A profile change requires a checkpoint, a route-change receipt, and a fresh context pack compiled from durable evidence; do not silently switch models mid-segment or treat prior chat as transferable state. A fallback that changes the model is allowed only if the recorded policy permits that exact route; otherwise move to read-only diagnosis or `awaiting_human` rather than continue under a different model.

For candidate and production route measurement, persist a comparable receipt containing the runner/client, profile/model/config fingerprint, context/capability-catalog fingerprint and static-context estimate, task class, input/output/cache tokens when reported, wall-clock latency, total cost, verification result, rework, and human intervention. Treat cache-hit rate only as a cost/latency signal: it never makes a session transcript authoritative or substitutes for a verified result. When a provider supports prefix caching, stable invariants and capability indexes may remain stable, but current task evidence must still be rebuilt from durable state.

Use external benchmarks only to shortlist candidate profiles with comparable task shape, Agent harness, tools, and final-state verifier. Promote a route using internally verified outcomes: safety, rework, human intervention, latency, and cost per verified result, not a provider ranking alone. A stronger model never changes authority or substitutes for independent verification.

## Two-sided quality gates

Prevent both underwork and overbuild. Convert shortcut reasoning and speculative expansion into observable gates:

| Claim or impulse | Required response |
|---|---|
| “This is too small to plan/test.” | Use Light mode, but name the acceptance evidence and run it. |
| “The requirement is obvious.” | State the inferred behavior and non-goal; Grill any decision that changes scope or interface. |
| “Existing tests are enough.” | Map each acceptance criterion to a test, inspection, or explicitly justified gap. |
| “It works locally.” | Preserve the command, result, environment-relevant constraint, and independent review verdict. |
| “The reviewer will catch it.” | Perform worker self-check and give the reviewer a concrete brief and diff. |
| “We can fix it later.” | Record as a deliberate deferred risk with owner/trigger, or keep the task open. |
| “Add a fallback/retry/abstraction/config just in case.” | Identify the concrete failure or boundary it addresses; otherwise omit it. |
| “Add more mocks/fixtures/coverage to be safe.” | Follow the verification ladder for the affected public behavior; mock only a real external boundary. |
| “While here, refactor/update adjacent artifacts.” | Show how it changes the requested outcome; otherwise propose it separately and stop. |

## Durable state and receipts

Do not use chat history as the source of truth. Persist a small external record (issue fields, database, Base/table, or run ledger):

```text
task_id, loop_type, harness_mode, status, priority, risk, owner, assignee,
context_refs, design_ref, plan_ref, baseline_commit, task_dag_ref,
controller_lease, workspace_lease, workspace_path, branch_ref, workspace_bootstrap_ref,
cmux_window_lease, interaction_session_lease, interaction_session_registry_ref,
local_host, remote_target, cmux_window_ref, agent_cli_session_ref, pane_cwd,
environment_resource_claims, managed_process_refs, resource_claims, task_id/current_step,
acceptance_criteria, attempt/rework_round,
budget, quench_policy, checkpoint_ref, started_at, evidence_refs, review_refs,
ruling_log, decision, owner_acceptance, owner_identity, owner_accepted_at, evidence_inspected,
next_trigger, release_ref, observation_window, last_error,
updated_at
```

Recommended state machine:

```text
new -> triaged -> needs_decision -> planned -> executing -> verifying
  -> executing (next task in accepted stage)
  -> awaiting_owner_acceptance (stage / goal boundary)
       -> executing (next accepted stage) | released -> observing -> done
       \-> rework / rejected / quenching -> read_only_diagnosis -> blocked / awaiting_human / cancelled
```

A **receipt** is the minimal auditable handoff:

```text
claim: what is now true
changes: links to code/config/deployment artifacts
evidence: commands, test IDs, screenshots, logs, metrics, reviewer verdict
risk: remaining uncertainty and rollback path
next: required action, owner, and trigger
owner acceptance: stage/goal `accept` | `rework` | `reject`; owner, timestamp, inspected evidence
```

An automated message to a human work surface must identify itself as automated and link a compact receipt; it must not be represented as a human judgment or a stage/goal-completion claim before owner acceptance. For human-authored delivery or review replies, do not paste raw model output: state the answer or decision, supporting evidence, and remaining material risk in the owner's own words.

## Role model and multi-agent protocol

| Role | Responsibility | Must not do alone |
|---|---|---|
| Controller | Triage, choose loop, maintain state, budget, routing, escalation. | Silently change production or mark its own work verified. |
| Worker / maker | Investigate and make a scoped change. | Self-certify a risk-matched change. |
| Checker | Independently verify acceptance criteria and challenge assumptions. | Expand scope without owner approval. |
| Human owner | Decide product tradeoffs and high-risk transitions; resolve exceptions. | Manually relay routine context between agents. |
| Connector / bridge | Preserve session identity and expose control in existing work surfaces. | Invent workflow state that is not persisted externally. |

Use the existing run ledger/event store for task briefs, material interface decisions, blockers, verification, and rework; a new board or dashboard is optional. Exchange structured packets rather than narrative-only chat:

```text
task_id, sender, recipient, event_type, contract_version,
objective, constraints, inputs, completed work, claim, evidence_refs,
open questions, risk, required_action, owner, wake_condition
```

Briefs state ownership, forbidden changes, and acceptance. Keep material worker-to-worker decisions in the shared record, while giving each agent only its relevant context and evidence references, not the entire transcript. For changed requirements, the controller records a new contract version, pauses affected dispatch, reconciles any in-flight work at a safe boundary, and obtains acknowledgement from affected workers before they continue under it; recheck old outputs and evidence for applicability. Unaffected work may continue. This propagates authorized changes without granting new scope or authority.

Each parallel writer needs a disjoint resource claim and a DAG-ready task; shared files, schemas, build outputs, databases, or services require serialization or isolation. File boundaries prevent collisions but do not replace vertical behavior slices. Cap change streams at available verification capacity; queued or cursory review is not independent verification. A different checker model may add diversity but never replaces acceptance evidence. Preserve work and receipts before retiring a worker; retirement does not authorize deleting its workspace or unpublished changes.

For each mutable run or workspace, grant one active controller a durable `controller_lease`. A second session may attach as read-only diagnosis, checker, or an explicitly isolated worktree, but it must not dispatch equivalent writes. When controller or review capacity is exhausted, persist `queued` with an owner and wake condition rather than launch a duplicate controller or session.

Distinguish agent activity from task completion. Waiting records identify the dependency, running operation, permission/decision, or retry condition and how it will wake. Prefer native event waits; otherwise use bounded waits under the timeout policy, without repeated unchanged polls or duplicate checks. Do not assume sleeping is token-free on every runtime. If unfinished work has no active execution and no viable wake event, inspect dependency cycles, missed handoffs, expired ownership, and paused/quota-limited workers before diagnosing a stall. Prefer runtime events or deterministic checks to a standing monitor agent; recover within the existing authority and quench policy, preserving in-flight operations and escalating only unresolved decisions or limits.

## Temporary direct-execution override

Claude Code delegation is paused at the owner's explicit request on 2026-11-06. Do not select, resume, create, or call CC sessions. Execute the authorized work directly, retaining scope and evidence gates. The preserved instructions below are inactive until the owner explicitly restores CC delegation.

## Coding executor: TraeX

For concrete coding tasks assigned to an external CLI worker, use TraeX as the default executor when the user has authorized delegation and the host supports it. Start a new task-bound session in the verified project root; the locally verified interactive entry point is `traex -C <absolute-project-root>`. Resolve the executable and check `traex --help` on the target host before use; availability on one machine does not establish remote availability. Record the actual CLI, workspace, session identity, model/profile when observable, authority and receipt. If TraeX is unavailable or cannot meet the task's authority or isolation requirements, report the blocker rather than silently switching to Claude.

For an existing TraeX/TRAE session, first focus the target project root, then match the full session title and verify its workspace/cwd exactly before sending or resuming. If metadata is missing, ambiguous, or mismatched, do not send. These requirements supplement the session lease and registry rules above; never use `--last` or a focused window as identity evidence.

Claude Code dispatch is disabled by default for this route. Its previous session-selection instructions are retained below as an inactive reference; re-enable Claude only upon an explicit user request and follow the applicable project/session verification rules.

<!-- Inactive Claude Code reference:
## CC session approval gate

Treat CC session selection and creation as a human decision gate, not routine controller routing.

Before opening, selecting, resuming, switching to, or creating any CC session:

1. Present the canonical absolute project directory.
2. Present the complete existing session name, or the exact proposed name for a new session.
3. Ask the human owner to confirm that exact directory-and-name pair.
4. Do not click, create, resume, switch, or send a message until the confirmation is received.
5. After confirmation, verify the actual session metadata still matches both values before sending. If either value differs, stop and request confirmation again.

Prior conversation context, durable state, a recently used window, a similar title, or a previous confirmation does not authorize a new selection or creation action. When more than one candidate exists, list the candidate directory-and-name pairs and let the human choose; never infer the intended session from focus order, a truncated title, or project similarity.

-->

## Standard loop patterns

### 1. Feedback-to-outcome loop

`feedback -> classify/deduplicate -> recover context -> product decision -> build -> verify -> release -> observe day 1/7/30 -> retain, adjust, or retire`

Keep the user feedback, decision rationale, release, and observed result connected by one task ID. The product is not done at merge; it is done after a measured outcome or an explicit decision to stop.

### 2. Delivery loop

`intent -> clarify/grill -> design -> executable plan + acceptance + instrumentation + rollback -> preflight -> task microcycles -> independent whole-change review -> merge/release gate -> online behavior/log/metric verification -> receipt`

Risk-match the gates. A documentation edit may need lint and owner review; a permission, billing, data, or production change needs stronger tests, human approval, and an observation window. Treat an implementation plan as a first-class artifact and a task review as a mandatory state transition, not an optional suggestion.

### 3. Incident loop

`alert/cluster -> evidence collection -> reproduce or bound impact -> confidence/scope gate -> failing regression test -> repair -> delivery loop -> rerun original signal -> recurrence observation`

Do not auto-repair merely because a plausible cause was found. Require a predeclared confidence threshold, bounded blast radius, rollback plan, and regression evidence.

### 4. Recurring analysis loop

`schedule/webhook -> collect fresh data -> analyze against explicit question -> publish concise receipt in the owning channel -> request decision only on anomaly -> record action and outcome`

This is appropriate for alert triage, issue summaries, health checks, stale-task nudges, and post-release reviews.

### 5. Readiness-gated scheduled Agentic Run (Book / Dorado / Hive / Fengshen)

Use this pattern for the confirmed recurring contract: “Every 10 minutes, check whether the named Book upstream has yesterday's data; when it is ready, start the run.” The user confirmation must bind the cadence, timezone, upstream predicate, target run, side-effect tier, stop rule, and iteration cap. Compile it into durable state rather than letting an agent reinterpret the request on every tick. Phase I is a deterministic controller plus bounded adapters; the LLM may help compile or diagnose the contract, but it does not reinterpret it on each tick. Read [Phase-I Magibook Flow Run](references/harness-runtime-context.md#5-phase-i-magibook-flow-run-readiness-gated-agentic-run) for the contract, tool boundary, rollout, and acceptance rules:

```text
schedule tick (10 min) -> readiness_check (read-only) -> ready gate
  -> run_with_agent -> Dorado submission -> Book run observation -> receipt
```

**Resolve time once.** At controller creation, turn “yesterday” into an immutable `logical_date` using the confirmed timezone and record it in the task. Do not recalculate it on each tick or after midnight. The contract must specify the upstream source(s), exact Hive table and partition predicate and/or Fengshen (Aeolus) data/output task, freshness/quality predicate, `all` versus `any` source semantics, Book target, owner, expiry, and stop rule. Missing or ambiguous source identifiers are `invalid`, not a reason to probe a broad environment.

**Make readiness a tool, not prompt-only reasoning.** `readiness_check` is a read-only, idempotent tool that accepts the resolved upstream specification and returns a structured result:

```text
status: ready | not_ready | unknown | invalid
logical_date, checked_at, source_results[], evidence_refs[], reason,
retry_after, data_freshness, tool_version
```

For a Hive source, evidence identifies the exact table, partition specification, and relevant production/output metadata. For a Fengshen (Aeolus) source, it identifies the exact producing task/data artifact and terminal state. `ready` requires the declared predicate for every required source. `not_ready` is a normal wait; `unknown` carries the access/error evidence; `invalid` requires contract correction. The tool never submits, retries, or mutates a Book run.

**Submit exactly once.** The controller owns the schedule, durable state, and idempotency key, for example `(book_target, logical_date, upstream_spec_version)`. It holds a short lease/resource claim during evaluation and submission so concurrent ticks or restarts cannot create duplicate Agentic Runs. Only `ready` unlocks `run_with_agent`; pass the resolved contract, run/trace ID, idempotency key, readiness evidence, and approved authority to it. `run_with_agent` invokes Dorado to submit the Book run and returns the remote submission identifier and receipt. A transport timeout is `unknown`, not permission to resubmit.

**State and recovery.** Use this state path and preserve checkpoints for every transition:

```text
scheduled -> waiting_upstream -> ready -> submitting -> submitted -> running
  -> verifying_output -> done
waiting_upstream -> not_ready (next scheduled check)
waiting_upstream/submitting -> unknown -> read_only_diagnosis | awaiting_human
```

Checkpoint the resolved date, latest readiness result, next check time, iteration count, lease/claim, submission idempotency key, Dorado/Book identifiers, and final output evidence. Each readiness check consumes an iteration; at the confirmed cap (20 by default), self-quench and request a renewed confirmation before further checks or submission. A final receipt distinguishes **upstream ready**, **run accepted**, **run completed**, and **output verified**—they are separate claims.

**Phase-I build order:**

1. Compile and confirm a versioned schedule contract; fixture-test `readiness_check` plus adapters for the named Hive partitions and Fengshen (Aeolus) outputs.
2. Persist the readiness-gated state machine, immutable logical date, iteration counter, idempotency key, single-owner lease, and context/event references; first run observe-only.
3. Integrate `run_with_agent -> Dorado` only behind the ready gate for one confirmed target; capture remote identifiers and the submission receipt and prove restart/concurrent-tick deduplication.
4. Add Book completion/output verification, bounded waiting, self-quench, and owner notification before widening automation.

## Skills, tools, hooks, bridges, and loops

| Mechanism | Use it for | Do not use it for |
|---|---|---|
| `AGENTS.md` / project instructions | Durable project context and non-negotiable constraints. | Stateful orchestration. |
| Skill | A repeated reasoning and execution playbook. | Authoritative task state. |
| MCP/tool/CLI | A bounded capability to read or act on an external system. | Cross-step policy by itself. |
| Hook / CI | Deterministic lifecycle checks and policy enforcement. | Ambiguous product judgment. |
| Bridge (IM/topic/terminal) | Bringing a live session to the team’s normal coordination surface. | Replacing durable state or approval controls. |
| Loop | Orchestrating triggers, roles, state, evidence, decisions, and observation. | A shortcut around risk gates. |

A bridge such as a Feishu/Lark-to-CLI relay is valuable because it preserves the native CLI's session, tools, memory, and controls while making the session reachable from a team channel. Treat it as the **interaction plane**, not the workflow database: keep task status and receipts in an external record.

## Adoption and rollout

1. **Pick one painful, frequent, bounded workflow.** Prefer one with a measurable baseline and low blast radius.
2. **Instrument the manual version first.** Capture trigger, human touches, duration, exceptions, and evidence gaps.
3. **Ship an assisted loop in the existing channel.** The agent sends actionable cards/updates and asks for only a decision, not for copied context.
4. **Automate one transition at a time.** Add retry, scheduling, routing, or multi-agent checking only after the preceding stage is reliable.
5. **Publish the receipt and outcomes.** Visibility creates trust, reveals failure modes, and makes correct usage easy to copy.
6. **Graduate repeated friction.** A recurring prompt becomes a Skill; deterministic verification becomes a hook; external access becomes a tool; a stable event-to-outcome path becomes a loop.

For a repeated workflow, test whether successful execution improves the intended outcome before expanding automation. Where historical data is representative, compare the current workflow and candidate policy on the same cases; preserve held-out cases and use only information available at each historical decision time. Report data gaps, label quality, false positives/negatives, routing errors, human effort, latency, and cost as relevant. Historical agreement does not establish causal impact or guarantee live performance.

If live uncertainty remains, propose a bounded shadow run: produce recommendations without executing the candidate's external actions, compare them with the current process and later outcomes, and predeclare promotion/stop thresholds. Shadowing does not grant data access, scheduling, messaging, or production-write authority. Promote, revise, or retire the candidate from observed evidence under the existing approval policy. Skip replay or shadowing when it cannot change the decision; do not make it a universal delivery gate.

Measure both reliability and adoption:

- trigger-to-done time and human touches per task;
- evidence coverage and independent-check pass rate;
- retry success, blocked rate, reopen/recurrence rate, and rollback rate;
- post-release product/operational outcome;
- share of work initiated and completed through the team’s normal surface.

## Safety gates

Always require explicit human approval for irreversible, high-impact, security-sensitive, money-moving, permission-changing, customer-visible, or production-destructive actions unless a narrowly scoped, preapproved policy covers that exact action. For remote actions, require a dry-run or equivalent preview whenever supported; record the target and rollback route before execution.

On failed verification or iteration-cap exhaustion: preserve evidence, retry only within the confirmed budget and quench policy, then transition to read-only diagnosis, `blocked`, or `awaiting_human` with a concise decision request. Never conceal failure by looping indefinitely.

## When asked to design a loop

1. Identify the user-visible outcome, trigger, owner, risk level, and current manual handoffs.
2. Select the harness and collaboration arrangement independently using Harness selection; justify added coordination and any heavier gates.
3. Apply the proportionality gate: identify the smallest general change, existing implementation to reuse, and evidence that justifies each added mechanism.
4. Define state transitions, evidence, authority/budget, a confirmed iteration cap (20 by default), side-effect tiers, dry-run/rollback, quench policy, and human gates before choosing agents.
5. Obtain the user's explicit start confirmation before dispatching work. For development work, add the clarify/grill questions, DAG/resource-claim executable plan, preflight checks, checkpoints/resume rules, proportional verification ladder, task microcycle, owner acceptance at declared stage/goal boundaries, rework cap, and final whole-change review.
6. Map durable context to `AGENTS.md`, reusable playbooks to Skills, external actions to tools, deterministic checks to hooks/CI, and team reachability to a bridge. Define the context-pack budget, capability catalog, long-output artifact policy, compaction/retrieval rule, and subagent receipt boundary rather than treating chat as memory.
7. Specify the post-action observation window and metrics.
8. Propose a phased pilot, not a fully autonomous architecture.

## Output format

For Light work, report the result, relevant checks, and unverified boundary concisely. For a managed loop design, provide:

1. **Harness choice** — Light, Grill, Harnessed delivery, or Explore; goal, trigger, owner, risk, stop rule, and confirmed iteration cap (20 by default).
2. **Proportionality decision** — smallest general change, reuse choice, and justification for every added mechanism.
3. **State machine and evidence** — transitions, receipts, verification ladder, rework cap, and escalation.
4. **Plan contract** — acceptance criteria, exact task boundaries, verification, rollback, and decision record.
5. **Roles and handoffs** — chosen collaboration arrangement, ownership, shared event record, and wake conditions where relevant.
6. **Integration map** — existing channel, state store, Skills, tools, CI/hooks.
7. **Pilot plan** — first narrow workflow, rollout phases, reliability, and cost metrics.
8. **Safety and observation plan** — start confirmation, approvals, rollback, iteration-cap behavior, and post-action checks.
9. **Context/runtime plan** — event/state/context boundaries, capability discovery and authority policy, compaction/retrieval, component versioning, and plugin-change gates when relevant.

## Design provenance

The outcome/method distinction and emphasis on raw evidence, professional instruments, and external validation are informed by [Felix Rieseberg, “How to be more ambitious”](https://felixrieseberg.com/how-to-be-more-ambitious-a-tutorial-for-humans-with-models/). The seam, vertical-slice, candidate-evidence, and delivery-reachability practices generalize the Magibook contributor skills `mplan`, `mloop`, and `mverify`; workflow evaluation complements `daily-alert-loop`. These are incorporated principles, not runtime dependencies on that repository's commands, paths, or release gates.

The collaboration selection and observable coordination practices also draw on [Google Antigravity Swarm](https://antigravity.google/docs/swarm/), [Boost](https://antigravity.google/docs/boost/), and [Teamwork](https://antigravity.google/docs/teamwork/). Their command names, role counts, billing behavior, and workspace cleanup semantics are not required by this skill.
