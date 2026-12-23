# Roofing Ops MCP portfolio plan

**Goal.** Let an AI engineering interviewer run a fictional office workflow,
see how the server handles a bad tool call or a bad provider response, and
inspect evidence of model behavior. Keep the public example reproducible
without a CRM account. The engineering rules live in [AGENTS.md](../AGENTS.md).

## Current handoff

- **P06 completed** [PR #19](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/19)
  passed [PR CI](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/actions/runs/50829177673)
  at `d7f03e7` and merged at `4f220b7` with
  [passing push CI](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/actions/runs/50829600869).
- **BASE-01 resolved** [PR #20](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/20)
  merged at `2e91de6` with [passing push CI](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/actions/runs/50847783975).
  See [recovery after a lost response](TOOLS.md#drafts-and-confirmation).
- **P06 follow-up completed** [PR #21](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/21)
  merged at `3d024c3` with [passing push CI](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/actions/runs/50856234223).
  See [partial editors and contract dates](PERMISSIONS.md#amounts-and-custom-fields).
- **CI maintenance · Completed** [PR #22](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/22)
  merged at `fcb0b65` with [passing push CI](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/actions/runs/50857516148).
- **Dependency security · Completed** [PR #23](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/23)
  merged at `42443ac` with [passing push CI](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/actions/runs/51082297350).
- **P07 · Completed** [PR #24](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/24)
  passed [PR CI](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/actions/runs/51094943435)
  at `aa4408f` and merged at `e21043f` with
  [passing push CI](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/actions/runs/51095406604).
- **R02 · Ready for Review** on `review/r02-trust-boundaries` from `e21043f`.
  [Independent review](R02.md) only. The [verification results](R02.md#commands-and-verification-results)
  cover the integrated product. Verify the report merge and push CI before
  recording completion on the next task branch. Hold P08 for R02-01,
  R02-02 and R02-05. Start with R02-01 in a separate session.
- **R01 completed** All seven [findings](R01.md) from the [probes](R01_PROBES.md)
  were fixed in PRs #10–#16 (02, 01, 03, 04, 05, 06, 07 in order).
  [PR #16](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/16)
  merged at `a23499e` with [passing CI](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/actions/runs/50624952813).
  Prior verification passed 2,351 Node and 151 Workers tests.
- **BASE-02 resolved** by R01-06 in [PR #15](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/15).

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
| P03 | Single-use JobNimbus confirmations | P02 | Completed |
| P04 | Concurrent Podium send protection | P03 | Completed |
| R01 | Independent review of duplicate prevention | P04 | Completed |
| R01-02 | Check all opt-outs before sending | R01 | Completed |
| R01-01 | Block equivalent messages across inbox settings | R01-02 | Completed |
| R01-03 | Prevent write retries after HTTP 401 | R01-01 | Completed |
| R01-04 | Keep provider text out of errors and audit rows | R01-03 | Completed |
| R01-05 | Enforce draft expiry at D1 execution | R01-04 | Completed |
| R01-06 | Report unverified JobNimbus creates | R01-05 | Completed |
| R01-07 | Detect missing draft and cancellation rows | R01-06 | Completed |
| P05 | Explicit approval for Podium contact changes | R01-07, P02 | Completed |
| P06 | Field privacy and permission boundaries | P05 | Completed |
| P07 | Verify remaining write retry coverage | P06, R01-03 | Completed |
| R02 | [Independent review of trust boundaries](R02.md) | P07 | Ready for Review |
| R02-01 | Message eligibility evidence | R02 | Pending |
| R02-02 | Complete contact update previews | R02 | Pending |
| R02-03 | Private file metadata | R02 | Pending |
| R02-04 | Audit insert confirmation | R02 | Pending |
| R02-05 | Incomplete Podium reads | R02 | Pending |
| R02-06 | Connection diagnostics | R02 | Pending |
| R02-07 | Effective tool guidance | R02 | Pending |
| R02-08 | Strict input contract | R02 | Pending |
| R02-09 | Recovery documentation | R02 | Pending |
| P08 | Offline AI evaluation cases | R02, R02-01, R02-02, R02-05, P02, P04, P05, P06, P07 | Blocked |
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

Keep partial work In Progress. When the last PR has merged, verify its
checks on `main` before updating the queue on the next task branch.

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

The seven fixes below gate P05. Use the corresponding [R01 finding](R01.md)
as the acceptance criteria and invert its [offline probe](R01_PROBES.md).

### R01-02. Check all opt-outs before sending

**Suggested branch** `fix/r01-02-opt-outs` · **Depends on** R01

### R01-01. Block equivalent messages across inbox settings

**Suggested branch** `fix/r01-01-equivalence` · **Depends on** R01-02

### R01-03. Prevent write retries after HTTP 401

**Suggested branch** `fix/r01-03-write-retries` · **Depends on** R01-01

### R01-04. Keep provider text out of errors and audit rows

**Suggested branch** `fix/r01-04-safe-errors` · **Depends on** R01-03

### R01-05. Enforce draft expiry at D1 execution

**Suggested branch** `fix/r01-05-expiry` · **Depends on** R01-04

### R01-06. Report unverified JobNimbus creates

**Suggested branch** `fix/r01-06-verification` · **Depends on** R01-05

### R01-07. Detect missing draft and cancellation rows

**Suggested branch** `fix/r01-07-persistence` · **Depends on** R01-06

### P05. Make contact creation safe when the provider updates a match

**Suggested branch** `fix/p05-contact-approval` · **Depends on** R01-07, P02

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

**Suggested branch** `fix/p07-write-retries` · **Depends on** P06, R01-03

R01-03 moves the shared HTTP retry fix and message send coverage before P05.
After the contact changes, verify the full matrix below for contact creation,
updates and internal notes. Count OAuth calls separately from resource writes.
Recheck [PODIUM.md](PODIUM.md) against the resulting flows.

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

### R02 follow-ups

Use the [individual findings and acceptance checks](R02.md#findings).
Each task depends on R02 and requires its own session, branch and PR.
Use `fix/r02-NN` for the corresponding numbered task, or `docs/r02-09`
for recovery guidance. Only 01, 02 and 05 gate P08.

### P08. Evaluate the assistant's choices

**Suggested branch** `test/p08-offline-evals` · **Depends on** R02, R02-01, R02-02, R02-05, P02, P04, P05, P06, P07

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

Use the relevant fields when pausing or preparing a PR. Retain an evidence
link or test path for completed work. Git holds earlier versions.

    Task and state | ID, branch, base revision and integration status
    Changes        | Affected paths, uncommitted work and decisions
    Current checks | Commands, test names, results and pending checks
    Prior evidence | Earlier results and the revision they describe
    Blockers       | Exact failure or dependency and how to proceed
    Next action    | First file or command and expected outcome

## Prompt for a fresh session

Replace `[ID]` with one implementation task. Include the second sentence
only when authorizing GitHub publication and integration for that task.

> Complete [ID] following AGENTS.md and this plan, then stop.
> You may push its branch, open a PR and merge after review and passing
> checks, then verify main.
