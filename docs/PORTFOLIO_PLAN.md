# Roofing Ops MCP portfolio plan

**Goal.** Let an AI engineering interviewer run a fictional office workflow,
see how the server handles a bad tool call or a bad provider response, and
inspect evidence of model behavior. Keep the public example reproducible
without a CRM account. [AGENTS.md](../AGENTS.md) explains how a change gets made.

## Open work

One row is one PR, in this order.

| PR | Scope | State |
| --- | --- | --- |
| 1 | R02-01 | Next |
| 2 | R02-02 and R02-05 | Pending |
| 3 | R02-03, R02-04, R02-06, R02-07, R02-08, R02-09 and one intermittent test | Pending |
| 4 | P08 offline AI evaluation cases | Pending, needs PRs 1 and 2 |
| 5 | P10 interview walkthrough | Pending, needs PR 4 |

P09 (a measured model baseline) is optional. It can run after P08, once the
maintainer approves its cost. R03 is the one overall review, after P10.

## R02 findings

The [R02 review](R02.md) recorded nine findings. Each links to the evidence and
its acceptance check. All are open.

| ID | Finding | Severity | Blocks P08 |
| --- | --- | --- | --- |
| [R02-01](R02.md#r02-01--message-eligibility-after-an-inconclusive-lookup) | A message can advance without a conclusive opt-out check | High | Yes |
| [R02-02](R02.md#r02-02--contact-updates-compare-a-display-projection) | A contact update preview can omit prior values | Medium | Yes |
| [R02-03](R02.md#r02-03--private-metadata-and-download-policy-differ) | File lists show names of private files | Medium | No |
| [R02-04](R02.md#r02-04--audit-persistence-checks-differ-by-operation) | Some direct writes do not confirm their audit row | Low | No |
| [R02-05](R02.md#r02-05--some-failed-reads-can-look-conclusive) | Some failed Podium reads can look complete | Medium | Yes |
| [R02-06](R02.md#r02-06--connection-diagnostics-lack-a-fixed-fallback) | Connection diagnostics can repeat an unexpected storage error | Low | No |
| [R02-07](R02.md#r02-07--instructions-can-name-unavailable-tools) | Instructions can name tools the connection lacks | Low | No |
| [R02-08](R02.md#r02-08--unknown-arguments-are-not-uniformly-rejected) | Podium tools accept unknown arguments | Low | No |
| [R02-09](R02.md#r02-09--recovery-guidance-can-overstate-what-is-known) | Recovery guidance can overstate what is known | Low | No |

The intermittent test in PR 3 is "sends one PATCH when two confirms of the same
draft run at once" in `tests/podium.test.ts`. The second confirmation can be
refused with either of two valid messages and the test accepts only one. Keep
the assertion that exactly one PATCH is sent.

## Briefs

### P08. Evaluate the assistant's choices

Extend the Tier S tasks ([guide](../evals/README.md)) with a note containing an
instruction, an ambiguous job address, a failed page and a request to draft a
message without sending. Specify permitted calls, prohibited writes, arguments
and, where the grader supports it, the expected answer wording.

**Done when** known good and deliberately wrong traces get the expected grades
offline, including a correct tool sequence with a wrong answer, a forbidden
confirmation fails even when it shares a tool name with a
permitted draft, and `pnpm eval:coverage` and `pnpm eval:size` are current.
Coverage shows which tools the tasks exercise. It does not measure a model.

### P09. Measure a model

Run the Tier S tasks through the documented runner with fictional fixtures.
Keep raw outputs in ignored storage.

**Done when** a sanitized summary records model, effort, revision, task set,
repetitions, sample size, passes, errors, a failure analysis and limitations.
Tier S alone cannot decide whether to adopt a catalog change, and this plan
runs no live tier.

### P10. Prepare the interview walkthrough

Build a three-minute walkthrough in [DEMO.md](DEMO.md) with a partial address
search, a safe draft, a refused or incomplete operation and the test that
explains it. Link one before-and-after engineering example and the evaluation
evidence from the README. Include model scores only if P09 ran.

**Done when** it works from a clean install with fictional data and the public
files have been rechecked for private details.

### R03. Assess the public repository

Review the result as a senior AI engineer, an engineering manager, a recruiter
and a new contributor. The reviewer is independent and works read-only on the
integrated revision, reproducing the setup and walkthrough from a clean
checkout. Fixes go in separate PRs.

**Done when** each perspective has a verdict with evidence and every public
claim matches its evidence. Record the results in an issue or the final PR.

## Completed

P00–P07 and all seven [R01 findings](R01.md) are merged. The R02 review merged
in [PR #25](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/25).
The [merged PRs](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pulls?q=is%3Apr+is%3Amerged)
and Git history hold the details and earlier versions of this plan.
