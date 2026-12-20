# Roofing Ops MCP portfolio plan

**Goal.** Let an AI engineering interviewer run a fictional office workflow,
see how the server handles a bad tool call or a bad provider response, and
inspect evidence of model behavior. Keep the public example reproducible
without a CRM account. The engineering rules live in [AGENTS.md](../AGENTS.md).

## Current handoff

- **P03 · Ready for Review** on `fix/p03-jobnimbus-confirmations` from integrated
  `main` at `7b8d5e0eaa9cae52c64bfa7ea7b9bf7950abc0dc`.
- **P02 completed** Verified that [PR #4](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/4)
  merged `be81527a62a505ea65d76a00445ac94f7da21c1c` as the second parent
  of that revision. GitHub Actions confirmed successful checks on
  [the PR](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/actions/runs/50368951292)
  and [main](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/actions/runs/50369323706).
  P02 reported 2,336 Node and 86 Workers tests and all three smoke profiles passing.
- **Original concurrency reproduction** Before implementation, all five synchronized tests failed
  in each of `tests/jobnimbus-confirmations.test.ts` and
  `tests/workers/jobnimbus-confirmations.test.ts`. The barrier in
  `tests/support/confirmations.ts` held a GET response until both calls had
  read the same state. Each pair sent two requests to the demo provider
  for each of three POSTs (contact, job, work order) and two PUTs (job
  changes and contact rename through `jobnimbus_update_job`).
- **Cause** Both calls rebuilt the same deterministic content hash.
  No owner, expiry or single-use state existed. Each Worker attempt got an
  independent audit UUID, so the log admitted both.
- **Implementation** Each new ID combines the existing fingerprint with a
  random UUID suffix. A SHA-256 key binds the whole ID, action and inputs.
  The server consumes the key after validation and before audit and write.
  One local client removes it synchronously. Workers conditionally delete
  one row for the verified email in shared D1. Both enforce a 15-minute TTL.
  Migration `0005_jobnimbus_confirmations.sql` adds a table and expiry index
  without changing the existing logs or encrypted Podium drafts.
- **Original focused checks** Passed 362 Node tests and 20 Workers tests. All ten
  concurrent cases now send one request per pair with no further write on
  replay. Each Worker pair has one `ok` row. D1 tests cover a fresh database
  and an upgrade from 0004 with existing rows. A failed reservation or
  initial audit insert sends zero writes. A failed audit update leaves one
  `pending` row. Timeout and invalid JSON each leave one `unconfirmed` row.
  A rejection leaves one `failed` row. A newly approved identical draft
  allows a second write even when provider reads still show the old data.
- **Paths** The local commit covers `src/draft-id.ts`, `src/remote/audit.ts`,
  `src/jobnimbus/{client,confirmations,contact-create,contact-rename,job-create,job-update,work-order-create}.ts`
  and `migrations/0005_jobnimbus_confirmations.sql`. Besides the regression
  files above, see `tests/support/memory-confirmations.ts`,
  `tests/workers/migrations.test.ts` and the affected create, update, rename,
  rate limit and Worker tests in `tests/`. Guidance is in `README.md`,
  `SECURITY.md` and `docs/{ARCHITECTURE,ENGINEERING_NOTES,REMOTE_DEPLOY,TOOLS,PORTFOLIO_PLAN}.md`.
- **Original verification** `pnpm check` passed both type checks, 2,344 Node tests
  and 103 Workers tests. `pnpm build`, `pnpm smoke` (16 tools),
  `pnpm smoke:ops` (34) and `pnpm smoke:demo` (52 tools, 15 calls) passed.
  `pnpm snapshot:update` changed only the four JobNimbus draft ID patterns
  in each of the two write profiles in `evals/catalog/snapshot.json`.
  `pnpm eval:size` measured 49 model-visible tools with Podium.
  `pnpm eval:coverage -- --check` verified 40 tasks, 49 tools and 12 groups.
  Checked 99 local links including 55 anchors, both full diffs,
  `git diff --check` and `git diff --cached --check`. All providers were
  simulated. Migrations ran on local D1 only.
- **Limits** Old hash-only IDs and drafts from a previous local process
  cannot authorize writes. Worker restarts retain shared D1 state. A crash
  after reservation may spend the draft without sending anything. Check the
  provider before seeking new approval. Protection is per ID and cannot
  prevent writes from separate drafts or verify human approval.
- **Independent review** REQUEST CHANGES (15 of 16 criteria passed) on
  `0128a0bd18b0ac24ceeef2edef852f0ffe7a36f8`. P03-01 (Medium) blocked
  integration because a delayed D1 reservation could consume an expired draft.
  Merged `main` at `3dacfe5a15b15c47cc3eec38222811bddc74fd54` for session setup.
- **P03-01 reproduction** The Worker bound a comparison time before D1
  executed the conditional deletion. The offline regression in
  `tests/workers/jobnimbus-confirmations.test.ts` held the bound statement
  until D1 observed expiry. The original implementation still sent one
  `POST /api1/contacts`, returned `created` and recorded one `ok` audit row.
- **Correction** In `src/remote/audit.ts`, the same atomic delete now
  compares the deadline with D1's execution time in integer Unix milliseconds.
  SQLite supplies whole seconds and three fractional digits from the same
  step. Equality is expired. The key, owner, 15-minute lifetime and requirement
  for exactly one changed row remain intact. Updated the D1 test double in
  `tests/support/memory-confirmations.ts` and `docs/ARCHITECTURE.md`.
- **Deferred observations** BASE-01 concerns ambiguous wording after a lost
  provider response. BASE-02 concerns an empty HTTP 200 on contact creation
  reported as created without an identifier. Both predate P03 and remain open.
- **Remediation checks** Through `./scripts/session.sh`, 353 focused Node
  tests and 23 Workers tests passed, including all five concurrent operations,
  replay and migration checks. Five additional runs of the delayed reservation
  and both boundary cases passed (15/15). Delay past expiry and exact equality
  each produced zero writes and zero audit attempts. With 1 ms left, one
  write and one `ok` row were recorded. A fresh draft after expiry also worked.
  The SQL expression matched 2,000 millisecond values in SQLite 3.53.1.
- **Full validation** `pnpm check` passed both type checks, 2,344 Node tests
  and 106 Workers tests (2,450 total). Build and smoke checks passed for
  readonly (16 tools), ops (34) and demo (52 tools, 15 calls). `eval:size`
  counted 49 model-visible tools with Podium. `eval:coverage -- --check`
  verified 40 offline tasks, 49 tools and 12 groups. No permission, catalog,
  snapshot or migration changes since original P03. Only local D1 and
  simulated providers were used. Issuance still uses the Worker clock.
  Expiry is enforced at reservation, not during subsequent dispatch.
- **Next action** Independent re-review of P03-01 is pending before
  integration. Compare the remediation commit with its merge parent
  `a4b9037` and verify the delayed reservation and boundary tests.

**Historical evidence only.** The original v0.1.0 review on `work` at
`16bded8` used the same tree as `origin/main` at `ca19bfe` under a different
commit. It reported 2,319 Node and 86 Workers tests passing, a successful
build and all three smoke profiles. The observations in P02–P07 come from
that review and need offline regression tests. No model score was measured.

## Work queue

| ID | Deliverable | Depends on | State |
| --- | --- | --- | --- |
| P00 | Portfolio foundation | None | Completed |
| P01 | Public story and runnable first example | P00 | Completed |
| P02 | Reliable Podium list reads | P01 | Completed |
| P03 | Single-use JobNimbus confirmations | P02 | Ready for Review |
| P04 | Concurrent Podium send protection | P03 | Pending |
| R01 | Independent review of duplicate prevention | P04 | Pending |
| P05 | Explicit approval for Podium contact changes | R01, P02 | Pending |
| P06 | Field privacy and permission boundaries | P05 | Pending |
| P07 | Write retry contract | P06 | Pending |
| R02 | Independent review of trust boundaries | P07 | Pending |
| P08 | Offline AI evaluation cases | R02, P02, P04, P05, P06, P07 | Pending |
| P09 | Optional measured model baseline | P08, separate authorization | Deferred |
| P10 | Interview walkthrough and final verification | P08 | Pending |
| R03 | Independent public repository review | P10 | Pending |

Dependencies include the sequential review and integration steps. Earlier
requirements carry forward transitively. P03 and P04 share audit and
migration code. P10 needs P01 through P08 and both intervening reviews.
P09 is optional and never blocks P10, even if authorization is pending.

| State | Meaning |
| --- | --- |
| Pending | Waiting for a dependency to be completed. |
| Ready | Prerequisites met and available to start. |
| In Progress | Active work, including partially verified changes. |
| Blocked | A specific obstacle prevents progress. Record how to clear it. |
| Deferred | Intentionally postponed. Record the condition for resuming. |
| Ready for Review | Acceptance checks and `pnpm check` passed. Integration is pending. |
| Completed | Integrated into `main` with passing checks and recorded evidence. |

For large tasks, checkpoint after each independently testable part. For
example, P03 can start with contact creation before covering the other writes.
Keep it In Progress until all acceptance criteria pass.

## Task briefs

### P00. Establish the portfolio workflow

**Suggested branch** `docs/p00-portfolio-foundation` · **Depends on** None

Limit the foundation to `AGENTS.md` and `docs/PORTFOLIO_PLAN.md`. Set out
the branch workflow, ordered tasks, independent reviews, verification
requirements and a handoff that works from a fresh checkout.

**Acceptance criteria**

Both files agree on the workflow. Local links and
anchors resolve. The queue and briefs agree on unique IDs and ordered
dependencies. Each brief suggests a distinct branch. Check the
three review positions and the optional path past P09. Verify the two-file
scope, staged and unstaged whitespace and `pnpm check`. Leave P01 for after
integration.

### P01. Show the work in the first minute

**Suggested branch** `docs/p01-first-example` · **Depends on** P00

Review tracked examples, fixtures, screenshots, configuration and links for
private identifiers or operational details. Report concerns without copying
the sensitive values. Leave history and credentials untouched.
Rewrite the README opening around a concrete office question, a short tool
sequence, an observed fictional result and one limitation. Link the existing
demo, architecture and evaluations. Qualify claims such as "production-grade"
and distinguish human approval in the host from server-side validation.
Use [the coverage table](../evals/coverage.md) to explain what the grader
checks and show one prompt, expected tool call and unacceptable action.

**Acceptance criteria**

A reader can install, build and run the example without account
credentials. Verify the cited output with `pnpm build` and `pnpm smoke:demo`
or a matching test in `tests/demo-tools.test.ts`. Check the public links.

### P02. Distinguish missing data from zero results

**Suggested branch** `fix/p02-podium-list-reads` · **Depends on** P01

In `src/podium/client.ts` and `src/podium/unanswered.ts`, an empty HTTP 200
body, `{}`, `{"data":null}` or `{"data":{}}` produced zero waiting customers
with `complete=true` in the review. Contact lists also looked empty.
Validate the response shape at the list boundary. Keep legitimate empty
responses from write endpoints working.

**Acceptance criteria**

Fake responses for all four cases give a safe error or an
explicitly incomplete result, a valid empty array still gives zero, and a
failed message page cannot silently clear a queue. Cover pagination and
partial failures in `tests/podium.test.ts` and `tests/podium-unanswered.test.ts`.

### P03. Protect concurrent JobNimbus confirmations

**Suggested branch** `fix/p03-jobnimbus-confirmations` · **Depends on** P02

Two parallel confirmations of one draft created two contacts in the demo.
The same happened for work orders. Start with `tests/support/demo-server.ts`,
`src/jobnimbus/client.ts`, `src/draft-id.ts` and `src/remote/audit.ts`.
Separate detection of changed content from single-use authorization. Reserve
the operation atomically before the provider call, with a shared store for
Workers and an explicit process lifetime locally. Cover jobs and updates too.

**Acceptance criteria**

Synchronized confirmations cause at most one provider write.
Test one local server and separate Worker requests sharing local D1. Include
changed input, another user, expiry, audit failure, timeout and a legitimate
new draft. Use controlled promises to overlap reads. Count actual writes.
Document storage, any migration, compatibility with existing drafts and what
happens after a restart. Never claim guaranteed delivery.

### P04. Prevent duplicate messages across drafts

**Suggested branch** `fix/p04-podium-send-reservation` · **Depends on** P03

[Podium's documented limit](PODIUM.md#rules-for-sending) was reproducible.
Two different drafts with identical content and recipient were accepted
together. One draft confirmed twice sent once. Coordinate the existing
15-minute repeat check and reservation across requests, including the card
and text paths. Preserve opt-outs, draft ownership and masked audit records.
Inspect `src/podium/client.ts`, `src/remote/audit.ts` and `src/demo/podium-wiring.ts`.

**Acceptance criteria**

Two simultaneous equivalent sends from different drafts or
operators produce one outbound request across the company. Test different
recipients, time-window boundaries, unknown outcomes, cancellation and
storage failure in the demo and Workers. Update the documented limitation
only after verifying both paths.

### R01. Review duplicate prevention after P04

**Suggested branch** `review/r01-write-reliability` · **Depends on** P04

Trace concurrent JobNimbus confirmations and equivalent Podium sends from
draft through reservation, provider call and audit record. Compare local
state with shared D1 across Worker requests. Inspect both message paths,
expiry, replay, storage failure and timeouts with unknown outcomes.

**Acceptance criteria**

Cite the code and tests for each path. Check that
tests force overlap, count outbound attempts and verify audit outcomes and
masking. Record gaps in duplicate protection, recovery or test coverage
using the [review format](#review-format).

### P05. Make contact creation safe when the provider updates a match

**Suggested branch** `fix/p05-contact-approval` · **Depends on** R01, P02

In the demo, `podium_create_contact` changed an existing name on a matching
phone without a draft. Review `src/podium/tools.ts` and the existing stored
update flow. Check both phone and email, surface possible changes, require
approval and recheck before writing. Explain the residual risk of an
asynchronous provider upsert. Review annotations, scopes and rate buckets.

**Acceptance criteria**

A first call cannot overwrite a record. Test a new contact,
one match, conflicting matches, lookup failure, changed data and replay.
Keep accepted and verified outcomes distinct. Recheck the model-facing
contract, including task `s37-podium-add-contact` and its fixtures.

### P06. Limit what a reader can see

**Suggested branch** `fix/p06-field-privacy` · **Depends on** P05

The sample `readonly` profile exposed the fictional `Access Code` in
`jobnimbus_get_job` and `jobnimbus_get_job_context`. Review
`src/business/summit-roofing.ts`, `src/jobnimbus/custom-fields.ts` and
`src/mcp/permissions.ts`. Use the smallest policy change that hides sensitive
fields by default. Consider field aliases, custom field writes and previews.

**Acceptance criteria**

Tests cover both read paths, permitted fields still work and
[PERMISSIONS.md](PERMISSIONS.md) explains residual access through emails,
notes and files. Document the shared `ops` and `admin` tool sets. A new role
system is outside this task.

### P07. Verify the write retry rule

**Suggested branch** `fix/p07-write-retries` · **Depends on** P06

The 401 refresh branch in `src/podium/client.ts` can resend a POST or PATCH.
A fake 401 followed by 202 during contact creation produced two POSTs.
Count resource requests separately from OAuth refreshes in a regression test.
Align the implementation with the no-write-retry rule in AGENTS.md and keep
read recovery bounded. Update [PODIUM.md](PODIUM.md) and affected tests.

**Acceptance criteria**

A 401, timeout, 408, 429 or 5xx never sends a second write.
Verify the audit outcome for rejection versus uncertainty and retain tests
for token refresh and transient read failures.

### R02. Review trust boundaries after P07

**Suggested branch** `review/r02-trust-boundaries` · **Depends on** P07

Trace profile and scope checks, sensitive fields, previews, files, logs
and error output. Follow confirmation and contact upsert paths from host
approval to server validation. Check retry behavior on refresh, rejection
and timeout. Follow an instruction embedded in a note or provider error
to see what reaches the model and what could authorize a write.

**Acceptance criteria**

Map permissions, data privacy, approval, retries,
error handling and prompt injection to controls and offline tests. Record
where behavior depends on the host, identify missing evidence and propose
specific regression cases using the [review format](#review-format).

### P08. Evaluate the assistant's choices

**Suggested branch** `test/p08-offline-evals` · **Depends on** R02, P02, P04, P05, P06, P07

Use [evals/README.md](../evals/README.md) and the existing Tier S fixtures.
Add fictional tasks covering a note containing an instruction, an ambiguous
job address, a failed page and a request to draft a message without sending.
Specify permitted calls, prohibited writes, arguments and expected wording
where the grader supports it. Check that a forbidden confirmation fails
even if it uses the same tool name as a permitted draft.

**Acceptance criteria**

Known good and deliberately wrong traces give the expected
grades offline. Run `pnpm eval:coverage` and `pnpm eval:size`. Review generated
changes and update affected counts and fixtures. Coverage measures which
tools the tasks exercise. It gives no evidence of model accuracy by itself.

### P09. Measure a model if authorized

**Suggested branch** `eval/p09-model-baseline` · **Depends on** P08, separate authorization

This separate experiment uses an external model and consumes plan usage.
Obtain separate explicit authorization before running it. If authorization
or Claude Code is unavailable, keep P09 Deferred and continue to P10. Use
only fictional Tier S fixtures following the documented runner. Keep raw
outputs in ignored storage.

**Acceptance criteria**

A reviewed, sanitized summary records model, effort, revision,
task set, repetitions, passes, errors and a failure analysis. Report sample
size and limitations. A Tier S result alone cannot decide adoption under
the two-tier comparison rule. No live tier is part of this plan.

### P10. Prepare the interview walkthrough

**Suggested branch** `docs/p10-interview-walkthrough` · **Depends on** P08

Build a three-minute walkthrough in [DEMO.md](DEMO.md). Show a partial
address search, a safe draft, a refused or incomplete operation and the test
that explains it. Link one before-and-after engineering example and the
evaluation evidence from the README. Include measured scores only if P09 ran.

**Acceptance criteria**

The walkthrough works from a clean install with fictional data.
Verify `pnpm build`, `pnpm smoke`, `pnpm smoke:ops` and `pnpm smoke:demo`.
Recheck public artifacts for private details and distinguish the full tool
list from the tools visible to a model. Record remaining limitations.

### R03. Assess the public portfolio after P10

**Suggested branch** `review/r03-public-portfolio` · **Depends on** P10

Review the integrated repository from four perspectives.

- **Senior AI engineer** Check MCP boundaries, failure semantics, trade-offs
  and whether model claims match the grader, sample size and evidence.
- **Engineering manager** Assess the credibility of decisions, remaining
  risks and the cost of maintaining two runtimes.
- **Recruiter** Time the first minute of the README and the interview demo.
  Identify claims a reader cannot verify or explain in plain language.
- **Contributor** Reproduce installation, checks and the walkthrough from
  a clean checkout using only public instructions and fictional data.

**Acceptance criteria**

Give a verdict and evidence for each perspective.
Record commands, observed demo results, setup gaps and prioritized follow-ups
using the [review format](#review-format). If P09 was skipped, check that
the repository makes no measured accuracy claim from offline coverage.

## Review format

R01, R02 and R03 are separate, independent reviews. Start each read-only on
the integrated revision. Assess the evidence before writing the report.
Record the revision, scope, commands, results and unverified areas. For
each finding include severity and impact, reproducible evidence, source
locations (path and lines or symbol), recommendation and a separate
follow-up task with a verification step. If there are no findings, say
which cases were checked and what risk remains. Keep fixes out of the review.

## Handoff template

Replace the current handoff and update the queue at each checkpoint. Retain
an evidence link or test path for completed work. Git holds earlier versions.

    Task and state | ID, branch, base revision and integration status
    Changes        | Affected paths, uncommitted work and decisions
    Current checks | Commands, test names, results and pending checks
    Prior evidence | Earlier results and the revision they describe
    Blockers       | Exact failure or dependency and how to proceed
    Next action    | First file or command and expected outcome

## Prompt for a fresh session

> Read AGENTS.md and docs/PORTFOLIO_PLAN.md. Reconcile the handoff with the
> branch, base, recent commits and both staged and unstaged changes. Preserve
> unrelated work. Verify integration and passing checks before closing a task.
> Resume active work or take the first eligible task in order. Handle one
> task only, starting reviews read-only and leaving fixes separate. Run focused
> checks, pnpm check and relevant smoke tests. Update the queue and handoff,
> report evidence and remaining work, then stop. Use only fictional data.
> Never publish, deploy, change secrets or use live providers. P09 requires
> separate explicit authorization for external model use and never blocks P10.
