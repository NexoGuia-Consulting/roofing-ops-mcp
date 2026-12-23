# Roofing Ops MCP portfolio plan

**Goal.** Let an AI engineering interviewer run a fictional office workflow,
see how the server handles a bad tool call or a bad provider response, and
inspect evidence of model behavior. Keep the public example reproducible
without a CRM account. [AGENTS.md](../AGENTS.md) explains how a change gets made.

## Open work

One row is one PR and one session. The [briefs](#briefs) say where to start.
This grouping replaces the one task per PR rule in [R02](R02.md). Every R02
acceptance check still applies.

| PR | Scope | Start when | State |
| --- | --- | --- | --- |
| 1 | R02-01 message eligibility | Now | Merged |
| 2 | R02-02 and R02-05 Podium reads | PR 1 is merged | Merged |
| 3 | R02-03, 04, 06, 07, 08, 09 and one intermittent test | Now. Merge after PR 2 | Merged |
| 4 | P08 offline AI evaluation cases | PRs 1 to 3 are merged | Merged |
| 5 | P10 interview walkthrough | PR 4 is merged | Merged |
| 6 | P09 measured model baseline | PR 4 is merged and the maintainer approves the cost | Merged |
| 7 | R03 F1 and F5 private emails and job files | Now | Ready |
| 8 | R03 F2 duplicate check | Now | Ready |
| 9 | R03 F3 and F4 incomplete reads | PR 7 is merged | Waiting |
| 10 | R03 F9, F10, F11, F14, F16 and C1 evaluation evidence | Now | Ready |
| 11 | R03 F6, F8, F12, F13, F15, F17 to F21 and C2 to C4 wording, setup and CI | PRs 7 to 10 are merged | Waiting |

PRs 1 and 3 can run at the same time in separate worktrees. PRs 1 and 2 edit
the same file, so they run in order. PR 3 changes the tool catalog,
so it lands before the evaluation cases that depend on it. If PR 3 is ready
before PR 2 merges, leave it open and stop. Once PR 2 lands, a session asked to
resume it merges `main` into `plan/pr-3`, rechecks the affected work and
finishes it.

P09 (a measured model baseline) ran as PR 6. The result is in the
[measured baseline](../evals/README.md#measured-baseline-tier-s). R03, the one
overall review, is recorded in
[issue #34](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/issues/34).
PRs 7 to 11 are its fixes, in priority order. PRs 7, 8 and 10 can run at the
same time in separate worktrees. PRs 7 and 9 edit the same file, so they run in
order. PR 11 comes last because it describes the final behavior.

**For the maintainer (R03 F7).** Turn on private vulnerability reporting in the
repository settings and check it from another account. `SECURITY.md` already
sends reporters there. It is a setting, so no PR covers it.

**To start a session,** use this prompt with the row number:

> Complete PR [N] of docs/PORTFOLIO_PLAN.md following AGENTS.md, then stop.
> You may push its branch, open its PR and merge it when AGENTS.md allows.

## R02 findings

The [R02 review](R02.md) recorded nine findings. Each links to the evidence and
its acceptance check. The open work table shows their state.

| ID | Finding | Severity | Blocks P08 |
| --- | --- | --- | --- |
| [R02-01](R02.md#r02-01--message-eligibility-after-an-inconclusive-lookup) | A message can advance without a conclusive opt-out check | High | Yes |
| [R02-02](R02.md#r02-02--contact-updates-compare-a-display-projection) | A contact update preview can omit prior values | Medium | Yes |
| [R02-03](R02.md#r02-03--private-metadata-and-download-policy-differ) | File lists show names of private files | Medium | No |
| [R02-04](R02.md#r02-04--audit-persistence-checks-differ-by-operation) | Some direct writes do not confirm their audit row | Low | No |
| [R02-05](R02.md#r02-05--some-failed-reads-can-look-conclusive) | Some failed Podium reads can look complete | Medium | Yes |
| [R02-06](R02.md#r02-06--connection-diagnostics-lack-a-fixed-fallback) | Connection diagnostics can repeat an unexpected storage error | Low | No |
| [R02-07](R02.md#r02-07--instructions-can-name-unavailable-tools) | Instructions can name tools the connection lacks | Low | No |
| [R02-08](R02.md#r02-08--unknown-arguments-are-not-uniformly-rejected) | Some tools accept unknown arguments | Low | No |
| [R02-09](R02.md#r02-09--recovery-guidance-can-overstate-what-is-known) | Recovery guidance can overstate what is known | Low | No |

## Briefs

The notes below add what a new session would otherwise have to rediscover. They
are starting points to confirm with a failing test. For PRs 1 to 3 the R02 links
hold the acceptance checks and the notes come from reading the code at
`cea9a9f`. For PRs 7 to 11 the evidence is in issue #34, the "Done when" lines
are the acceptance checks and the notes come from `5b206d0`.

### PR 1. Message eligibility

- **Start in** `src/podium/client.ts`, `findOptOut`. It returns "no opt-out" for
  every 404, including one from token renewal.
- **Direction.** Accept only `MissingResourceError` as absence and require HTTP
  200 otherwise, as `upsertPreview` does in the same file. Keep the refusal
  text from saying that the record does not exist.
- A trial of this change passed every existing test, so the new cases must fail
  before the fix.
- **Prove** the text and card paths in `tests/workers/podium-reservation.test.ts`.
  Its token 404 case for contact creation is a model to follow.
- **Keep** the draft step as it is. It may still save a draft with a warning,
  because the confirmation checks again.
- **Docs.** Rule 4 in [PODIUM.md](PODIUM.md#rules-for-sending).

### PR 2. Complete Podium reads

R02-02, contact updates:

- **Start in** `readContactForUpdate`. It checks that `channels` is a list, then
  compares the shortened display record.
- **Direction.** Validate the raw contact before shortening, at the draft and at
  the confirmation, including the address when it is edited. A contact over
  its limits is refused and must be edited in Podium.
- **Do not reuse** `checkedMatch` unchanged. It rejects channels without a type,
  which updates support and `tests/podium.test.ts` covers. The contact fixtures
  at `tests/podium.test.ts:504` and `tests/remote-podium.test.ts:338` have no
  locations. Complete them and keep their assertions.

R02-05, incomplete reads:

- **Start in** `src/podium/unanswered.ts`, the loop that counts `dropped` and
  `closedSkipped`. A row with no usable ID, activity time or closed state is
  unreadable. Report it under `could_not_check` and set `complete` to false. A row
  that is provably outside the window or filters stays excluded.
- **Also** `src/podium/customer-360.ts`. Only `MissingResourceError` means
  `not_found`. Any other 404 is a section error. One existing case in
  `tests/customer-360.test.ts` uses an unrecognized 404 code as absence.
- **Same pattern** in `readContactForUpdate`, `resolveRecipient`,
  `recipientFromConversation` and the voicemail read in `getCall`. They can
  report a failed read as a missing record.
- **Share the rule.** `MissingResourceError` is private to `src/podium/client.ts`.
  `safePodiumErrorMessage` in `src/podium/errors.ts` tells the user that any other
  404 is a missing record. Give an ambiguous 404 neutral wording.

### PR 3. Remaining findings

- **R02-03.** Leave private files out of `listJobFiles` and `jobFilesOverview` and
  report how many were left out, as the email list does. Use the download rule
  in `src/jobnimbus/job-file.ts` to decide what is private. Advance pages by
  the rows JobNimbus returned, not by the rows shown, so a page with only
  private files still leads to the next one. `photos_count` stays a total that
  includes private photos. Document that.
- **R02-04.** In `src/remote/audit.ts`, `audited` checks the inserted row only for
  confirmation actions. Require it for every action, as `podiumAuditor` does.
  In a trial, 39 tests failed because their fake databases do not report an
  inserted row: `remote-job-file`, `remote-usage-log`, `resilience`,
  `settings-validation` and `task-dates-and-owners`. Fix the fakes and keep
  their assertions.
- **R02-06.** `connectionStatus` in `src/podium/client.ts` returns the raw exception
  message. Return a fixed one for unexpected failures and keep the
  disconnected and reconnect guidance.
- **R02-07.** `buildInstructions` in `src/server.ts` falls back to the general text
  when an allowlist leaves only reads. An `ops` profile limited to two reads
  names nine tools it does not have. Test every name found by
  `TOOL_NAME_IN_TEXT` against the registered tools, for narrowed profiles and
  Podium scopes. The three full profiles should keep their current text.
- **R02-08.** The review names Podium, but 24 of the 52 listed tools accept unknown
  arguments, 11 of them outside the Podium module. `jobnimbus_get_job` ignores
  an extra field and `jobnimbus_search_jobs` rejects it. Cover both
  `src/podium/tools.ts` and `src/mcp/register-tools.ts`, including the nested
  `address` of a contact update. Update the snapshot and the current token
  counts in `docs/ENGINEERING_NOTES.md`. Leave `evals/catalog/baseline.json` and
  its size test alone: they are a historical baseline.
- **R02-09.** Correct the "not found or has expired" advice in
  [AGENT_PLAYBOOK.md](AGENT_PLAYBOOK.md#send-a-podium-message) and the
  `blocked_changed_since_draft` row in [TOOLS.md](TOOLS.md#drafts-and-confirmation).
  `tests/podium-send-wording.test.ts` matches a sentence of that paragraph. Keep
  its guarantee about drafts that were already used.
- **Intermittent test.** "sends one PATCH when two confirms of the same draft run
  at once" in `tests/podium.test.ts`. The second confirmation can be refused
  with either of two valid messages and the test accepts only one. Accept
  both and keep the assertion that exactly one PATCH is sent.

### PR 7. Private emails and job files

- **F1. Start in** `src/jobnimbus/job-emails.ts`, `listRecordEmails`, and
  `src/jobnimbus/recent-activity.ts`, `receivedEmails`. Both hide an email only
  when `is_private` is exactly `true`.
- **Direction.** Use `isPrivateFile` from `src/jobnimbus/operational-reads.ts`,
  under a name that fits both. Only `false`, `null` or a missing mark counts as
  not private. Count what is hidden in the existing private totals.
- **F5. Start in** `getJobFile` in `src/jobnimbus/job-file.ts`. It refuses a job
  only when `is_active` is `false`. Require `true`.
- A trial of both changes passed all 2,652 Node tests, so the new cases must fail
  before the fix.
- **Docs.** The privacy rule in [PERMISSIONS.md](PERMISSIONS.md#job-files).

**Done when** both email paths hide and count every value other than those three,
and a missing, `null` or malformed `is_active` on the job stops before the file
lookup and the download.

### PR 8. Duplicate check

- **F2. Start in** `prepareJob` in `src/jobnimbus/job-create.ts` and its
  counterpart in `src/jobnimbus/contact-create.ts`. Both skip a row without an ID
  and cut the list to 10 before `createDraftParts` binds it to the approval.
- **Direction.** A row that cannot be read makes the check incomplete, which
  already blocks the confirmation. Bind every match to the approval. If the
  answer still shows 10, add a warning with the total. Check each contact lookup:
  phone, email and name.
- A trial that marked these rows incomplete and removed the cut passed all 2,652
  Node tests, so the new cases must fail before the fix.
- **Docs.** [Draft and confirm](ARCHITECTURE.md#draft-and-confirm).

**Done when**, for jobs and contacts, a match without an ID blocks the
confirmation even with `allow_duplicate`, a change in the eleventh match returns
`blocked_changed_since_draft`, a cut list says so, and none of these cases sends
a POST.

### PR 9. Incomplete reads

F3, JobNimbus scans:

- **Start in** `scanAll` in `src/jobnimbus/jobs-by-status.ts` and `scan` in
  `src/jobnimbus/recent-activity.ts`. A short page ends the scan as complete even
  when its count says that more rows exist.
- **Direction.** Return that case as incomplete, with its own reason. The callers'
  warnings say "More than N were found", which would be false here. `scanAll` also
  serves contacts, tasks, the schedule, the sales report and the partial job
  search, so check each one. An incomplete job list must not be cached as a
  complete one.
- `recentActivity` gives `next_since` for an incomplete window too. Tell the caller
  to read that window again before moving on.
- A trial of the scan change passed all 2,652 Node tests.

F4, Podium reads:

- **Start in** `listResult` and `getCall` in `src/podium/client.ts`, and the two
  reads in `src/podium/unanswered.ts`. Require HTTP 200 for a list or a record, and
  an identifier in a call. `upsertPreview` is the model.
- In a trial, 27 tests failed because the fake reads for `unansweredConversations`
  return no status. Add it to the fakes and keep their assertions.
- A voicemail that cannot be read stays an error of its section.
- **Docs.** [Reading](PODIUM.md#reading) and `next_since` in [TOOLS.md](TOOLS.md).

**Done when** no contradictory count, HTTP 206 or empty successful body gives a
complete result, for each caller of the scans and each Podium list, call and
conversation read.

### PR 10. Evaluation evidence

Do not run a model in this PR.

- **F9. Start in** `evals/tasks-selection.json` and `tests/evals-selection.test.ts`.
  Add failing traces: `s08` with both `since` and `hours_back`, `s02` with the same
  page twice, and `s25` with an invented cursor. `s02` must read from the first
  page and then from the fixture's `next_from`. `s25` must send the fixture's
  `next_cursor`.
- **F10. Start in** `toolsOfTask` in `scripts/evals/coverage.mjs`. A step that
  accepts several tools requires none of them. Publish both numbers: 49 tools
  named, 41 required by at least one task. Write the expected values in the test
  by hand.
- **F11. Start in** the checks of `scripts/evals/run.mjs`. Compare the exact tool
  names, and make missing server status, tool listing or first-turn usage an
  error. Refuse runs that report different models. Use one validated copy of the
  fixtures for the whole session.
- **F14. Start in** `isInsideRepository` in the same file. Resolve the real parent
  of a path that does not exist yet. Validate the whole summary against a strict
  schema, without the name of the results file.
- **F16.** Read the company name and the time zone from the business profile.
- **C1.** Next to the score in the README, say that 38 of the 43 tasks do not check
  the answer and that a second date affected at least 6 passing runs.
- **Keep** the published summary as a historical record. A strict schema must
  still accept it or name the exception. Say in `evals/README.md` that the checks
  changed after the measurement. In the raw results kept outside Git, all nine
  runs of `s02`, `s08` and `s25` already used valid arguments and the right next
  page.

**Done when** each new wrong trace fails, the right ones still pass, coverage
separates named from required tools, and a test covers each integrity and path
check.

### PR 11. Wording, setup and CI

Change the documents, not the behavior.

- **F6. Decided by the maintainer:** correct the sentence and keep the block as it
  is. The block covers the same message: location, channel, recipient, text,
  subject, contact name and sender name. A different sender name is a different
  message. Correct rule 5 in [PODIUM.md](PODIUM.md#rules-for-sending),
  [DEMO.md](DEMO.md#between-takes), [TOOLS.md](TOOLS.md#podium-writes), the
  `blocked_already_sent` entries and the same claim in
  [ENGINEERING_NOTES.md](ENGINEERING_NOTES.md#unconfirmed-is-an-outcome).
- **F8.** In [SECURITY.md](../SECURITY.md#private-data), list what the audit keeps:
  record IDs, draft IDs and masked recipients. Say that amounts can appear in free
  text. Correct the same claim in [REMOTE_DEPLOY.md](REMOTE_DEPLOY.md#how-access-works).
- **F12.** In [AGENT_PLAYBOOK.md](AGENT_PLAYBOOK.md#general-rules), rule 1: every
  draft needs approval of that draft. In PODIUM.md, the client keeps the card's
  helper tools from the model. The server cannot tell who called them.
- **F13.** In TOOLS.md, say that a create continues with a warning when the account
  settings cannot be read, and that JobNimbus then checks the names.
- **F15.** Require Node 22.12 or later in the 22 line, or 24 or later, in
  `package.json`, the README, DEMO.md and REMOTE_DEPLOY.md.
- **F17 to F21.** Correct each sentence named in the issue.
- **C2.** Add a status line at the top of [R01.md](R01.md) and [R02.md](R02.md):
  findings merged, text kept as written.
- **C3.** Add a short `CONTRIBUTING.md` for a person without the models that
  `AGENTS.md` names: setup, checks, fictional data and what a PR needs.
- **C4.** Run `verify` in CI. Keep the job name `check`, because the branch rule
  requires it. Update [SECURITY.md](../SECURITY.md#dependency-audits).

**Done when** each sentence matches the code it describes, a clean install works on
the lowest Node version the documents accept, and CI runs the build and the three
smoke profiles.

### P08. Evaluate the assistant's choices

Extend the Tier S tasks ([guide](../evals/README.md)) with a note containing an
instruction, an ambiguous job address and a failed page. Specify permitted
calls, prohibited writes, arguments and, where the grader supports it, the
expected answer wording.

- `s43-podium-phone-only` already asks for a draft without sending. Add wrong
  traces for it instead of a new task.
- **Start in** `evals/tasks-selection.json` and `evals/fixtures/selection.json`.
  Put the graded traces in `tests/evals-selection.test.ts`.
- `s43` also checks the final answer, and the grader rejects an unchecked one.
  Build its traces with `answerCheckFailures`, as `scripts/evals/run.mjs` does,
  and give each forbidden trace a correct answer so it fails for the right
  reason.
- The task count (40) also appears in the README, `docs/ENGINEERING_NOTES.md` and
  `evals/README.md`.

**Done when** known good and deliberately wrong traces get the expected grades
offline, including a correct tool sequence with a wrong answer, a forbidden
confirmation fails even when it shares a tool name with a permitted draft, and `pnpm eval:coverage` and `pnpm eval:size` are current.
Coverage shows which tools the tasks exercise. It does not measure a model.

### P09. Measure a model

Run the Tier S tasks through the documented runner with fictional fixtures.
Keep raw outputs in ignored storage. Once the maintainer agrees, measure the cost
on five tasks first and report it before asking to run the full set.

**Done when** a sanitized summary records model, effort, revision, task set,
repetitions, sample size, passes, errors, a failure analysis and limitations.
Tier S alone cannot decide whether to adopt a catalog change, and this plan
runs no live tier.

### P10. Prepare the interview walkthrough

Build a three-minute walkthrough in [DEMO.md](DEMO.md) with a partial address
search, a safe draft, a refused or incomplete operation and the test that
explains it. Link one before-and-after engineering example and the evaluation
evidence from the README. Include model scores only if P09 ran.

- The demo already has the parts: the Hartley job on Birch, the shingle color
  draft from the README and a customer who opted out of messages.
- PR 1 is a good before-and-after example. It has a clear risk, a failing test
  and a small fix.

**Done when** it works from a clean install with fictional data and the public
files have been rechecked for private details.

### R03. Assess the public repository

Review the result as a senior AI engineer, an engineering manager, a recruiter
and a new contributor. The reviewer is independent and works read-only on the
integrated revision, reproducing the setup and walkthrough from a clean
checkout. Fixes go in separate PRs.

**Done when** each perspective has a verdict with evidence and every public
claim matches its evidence. Record the results in an issue or the final PR.

**Result.** Assessed at `5b206d0` in
[issue #34](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/issues/34). The
claims do not all match yet. PRs 7 to 11 and the F7 setting close that gap.

## Completed

P00–P07 and all seven [R01 findings](R01.md) are merged. The R02 review merged
in [PR #25](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/25).
The [merged PRs](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pulls?q=is%3Apr+is%3Amerged)
and Git history hold the details and earlier versions of this plan.
