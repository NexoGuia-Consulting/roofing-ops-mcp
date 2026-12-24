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
| 7 | R03 F1 and F5 private emails and job files | Now | Merged |
| 8 | R03 F2 duplicate check | Now | Merged |
| 9 | R03 F3 and F4 incomplete reads | PR 7 is merged | Merged |
| 10 | R03 F9, F10, F11, F14, F16 and C1 evaluation evidence | Now | Merged |
| 11 | R03 F6, F8, F12, F13, F15, F17 to F21 and C2 to C4 wording, setup and CI | PRs 7 to 10 and 12 are merged | Merged |
| 12 | Podium conversations above the limit | PR 9 is merged | Merged |
| 13 | Setup without a working Corepack | PR 11 is merged | Merged |
| 14 | Measure the current catalog | PRs 10 to 13 are merged and the maintainer approves the cost | Merged |
| 15 | Fix the evaluation date and fixtures | PR 14 is merged | Merged |
| 16 | Make the evaluation fixtures agree | PR 15 is merged | Merged |
| 17 | Make the drafts and the reports agree | PR 16 is merged | Merged |
| 18 | Find a job by its full address | PR 17 is merged | Merged |
| 19 | Private notes and addresses written another way | PR 18 is merged | Merged |
| 20 | Start the remote Worker and protect the end of a long note | PR 19 is merged | In progress |

PRs 1 and 3 can run at the same time in separate worktrees. PRs 1 and 2 edit
the same file, so they run in order. PR 3 changes the tool catalog,
so it lands before the evaluation cases that depend on it. If PR 3 is ready
before PR 2 merges, leave it open and stop. Once PR 2 lands, a session asked to
resume it merges `main` into `plan/pr-3`, rechecks the affected work and
finishes it.

P09 (a measured model baseline) ran as PR 6. The result is in the
[earlier measurement](../evals/README.md#earlier-measurement-2026-12-23). PR 14
measures the current catalog; its result is in the
[measured baseline](../evals/README.md#measured-baseline-tier-s). R03, the one
overall review, is recorded in
[issue #34](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/issues/34).
PRs 7 to 11 are its fixes, in priority order. PRs 7, 8 and 10 can run at the
same time in separate worktrees. PRs 7 and 9 both edit
`src/jobnimbus/recent-activity.ts`, so they run in order. PRs 9 and 10 may both
edit `ENGINEERING_NOTES.md`, and every PR edits its own row here: the later merge
keeps both changes. PR 12 is a later finding, outside R03, and can run at the
same time as PR 10. PR 11 comes last because it describes the final behavior.

**For the maintainer (R03 F7).** Private vulnerability reporting is on, and
`SECURITY.md` sends reporters there. One check is pending: open a test report
from another account. It is a setting, so no PR covers it.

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
- Separate trials of each change passed all 2,652 Node tests, so the new cases
  must fail before the fix.
- **Docs.** The privacy rule in [PERMISSIONS.md](PERMISSIONS.md#job-files).

**Done when** both email paths hide and count every value other than those three,
and a missing, `null` or malformed `is_active` on the job stops before the file
lookup and the download.

### PR 8. Duplicate check

- **F2. Start in** `prepareJob` in `src/jobnimbus/job-create.ts` and its
  counterpart in `src/jobnimbus/contact-create.ts`. Both skip a row without an ID
  and cut the list to 10 before `createDraftParts` binds it to the approval.
- **Direction.** A missing, blank or invalid ID makes the check incomplete, which
  already blocks the confirmation. `page` in `src/jobnimbus/customer-lookup.ts`
  validates IDs for the phone and email lookups. Do the same for jobs and for the
  contact name lookup. Bind the full sorted set of IDs to the approval. If the
  answer still shows 10, say how many were left out.
- A trial that marked rows without an ID incomplete and removed the cut passed all
  2,652 Node tests, so the new cases must fail before the fix.
- **Docs.** [Draft and confirm](ARCHITECTURE.md#draft-and-confirm).

**Done when** an unusable ID blocks the confirmation even with
`allow_duplicate`, for jobs and for each contact lookup. For a complete set of
job matches or of combined contact matches, adding, removing or replacing an ID
after the tenth returns `blocked_changed_since_draft`. Neither refusal sends a
POST. A shortened list says what it leaves out. An unchanged complete set still
allows one approved override.

### PR 9. Incomplete reads

F3, JobNimbus scans:

- **Start in** `scanAll` in `src/jobnimbus/jobs-by-status.ts` and `scan` in
  `src/jobnimbus/recent-activity.ts`. A short page ends the scan as complete even
  when its count says that more rows exist.
- **Direction.** Return that case as incomplete, with its own reason, or fail the
  read. The callers' warnings say "More than N were found", which would be false
  here. Check every caller of `scanAll`: contacts, tasks, the schedule, the sales
  report and the partial job search. An incomplete job list must not be cached as
  a complete one.
- **Same rule elsewhere.** `sales-report.ts`, `invoices-report.ts`,
  `signed-contracts.ts`, `estimate-followups.ts` and `work-order-create.ts` have
  their own loops with the same end condition. In the last one, an unread page can
  hide a work order of the same day, so it must block the create.
- **Continuation.** `next_since_note`, the instructions in `src/server.ts`, the tool
  description and TOOLS.md all say to move on. For an incomplete or failed
  section, say to read the same window again first, with explicit `since` and
  `until`: `hours_back` would move it. Update the snapshot and the current sizes in
  `ENGINEERING_NOTES.md`.
- A trial of the change in the two named scanners broke no existing test.

F4, Podium reads:

- **Start in** `listResult`, `getContact`, `getConversation`,
  `recipientFromConversation` and `getCall` in `src/podium/client.ts`, with its
  voicemail, and the two reads in `src/podium/unanswered.ts`. Require HTTP 200, the
  expected shape and a usable identifier before shortening the record.
  `upsertPreview` is the model. Keep the missing-record rule and the errors by
  section.
- In a trial, 27 tests in `tests/podium-unanswered.test.ts` failed because their
  fake reads return no status. The local `Envelope` type in `unanswered.ts` lacks
  it too. Add it to both and keep the assertions.
- **Docs.** [Reading](PODIUM.md#reading).

**Done when** every scan above rejects, or reports as incomplete, a short page
whose count says that more rows exist, whether it is empty or not, first or
later. An incomplete work order check blocks the create. An incomplete activity
window always tells the caller to read the same window again before moving on,
and a complete one keeps its `next_since`. Every Podium read above rejects HTTP
206 with valid data, HTTP 204, `null` and malformed bodies, or reports the error
of that section. A valid last page stays complete, even when empty. A cursor
still means that more results exist.

### PR 10. Evaluation evidence

Do not run a model in this PR.

- **F9. Start in** `evals/tasks-selection.json`, `evals/fixtures/selection.json`
  and `tests/evals-selection.test.ts`. `s08` needs exactly one of `since` and
  `hours_back`. `s02` needs the first page, then the returned `next_from` in the
  same order. `s25` needs a first call without a cursor, then the exact
  `next_cursor` of the fixture with compatible filters. That cursor is a
  placeholder that the real decoder refuses, so replace it with a valid one. Add
  a failing trace for each case, including an invented cursor and conflicting
  filters. Limit the claim about argument checks in `evals/README.md` and
  `ENGINEERING_NOTES.md` to what is enforced.
- **F10. Start in** `toolsOfTask` in `scripts/evals/coverage.mjs`. A step that
  accepts several tools requires none of them. Publish both numbers: 49 tools
  named, 41 required by at least one task. Write the expected values in the test
  by hand.
- **F11. Start in** the checks of `scripts/evals/run.mjs`. Compare exact tool names,
  which `stub-server.mjs` must also record. Missing server status, tool listing,
  reported model or first-turn usage is an error. `compare.mjs` and `summary.mjs`
  look at the requested model only or at the first reported one: refuse different
  reported models within and across files. Every run uses the fixture content that
  was validated and hashed at the start.
- **F14. Start in** `isInsideRepository` in `run.mjs`. Resolve the nearest
  existing parent of a new path, follow links and check each transcript file
  too. A name that starts with two dots is not a parent folder. In `summary.mjs`
  and `tests/evals-live.test.ts`, apply one strict schema to generated and
  committed summaries: no source path or file name, no unknown key, and no tier
  L notes at any depth.
- **F16.** Read the company name and the time zone from the business profile.
- **C1.** Next to the score in the README, say that 38 of the 43 tasks do not check
  the answer and that a second date affected at least 6 passing runs.
- **Intermittent test.** `tests/evals-run.test.ts` can end with an unhandled `EPIPE`
  when the fake `claude` exits before `run.mjs` finishes writing the prompt. Handle
  the error of that stream and keep the run's own error report.
- **Keep** the published summary as a historical record, with a narrow exception if
  the strict schema refuses it. In `evals/README.md`, name the measured revision and
  what changed later. The published totals say nothing about the new checks.

**Done when** each new wrong trace fails and the right ones pass, coverage separates
named from required tools, and offline tests cover each integrity and path check,
including a swapped tool with the same count and a fixture edited after validation.

### PR 11. Wording, setup and CI

Change what is said, not what the server does. The same claim can also be in the
server instructions, a tool description or a message. Correct it there too, with
its test in `tests/podium-send-wording.test.ts`, the snapshot and the current sizes.

- **F6. Decided by the maintainer:** correct the sentence and keep the block as it
  is. The block covers the same message: location, channel, recipient, text,
  subject, contact name and sender name. A different sender name is a different
  message. Correct rule 5 in [PODIUM.md](PODIUM.md#rules-for-sending),
  [DEMO.md](DEMO.md#between-takes), [TOOLS.md](TOOLS.md#podium-writes), the
  `blocked_already_sent` entries, the same claim in
  [ENGINEERING_NOTES.md](ENGINEERING_NOTES.md#unconfirmed-is-an-outcome) and the
  description of `podium_send_message`.
- **F8.** In [SECURITY.md](../SECURITY.md#private-data) and
  [REMOTE_DEPLOY.md](REMOTE_DEPLOY.md#how-access-works), list what the audit keeps:
  record IDs, Podium draft IDs and masked recipients. It still keeps no message
  text and no full arguments. Say that the finance profile protects structured
  amounts, and that permitted text and PDFs can contain others.
- **F12.** Rule 1 of [AGENT_PLAYBOOK.md](AGENT_PLAYBOOK.md#general-rules) and the
  matching server instruction: every draft needs approval of that draft. Where the
  docs, `src/server.ts` or `src/podium/tools.ts` say that only the button sends, say
  that the client enforces it. The server cannot verify a press.
- **F13.** In TOOLS.md, say that a create can continue with a warning and
  `workflow_check: "not_verified"` when the account settings cannot be read. A job
  then needs an explicit starting status. The names are left to JobNimbus.
- **F15.** Require Node 22.12 or later in the 22 line, or 24 or later, in
  `package.json`, the README, DEMO.md and REMOTE_DEPLOY.md.
- **F17.** In ENGINEERING_NOTES.md, not every client loads the whole catalog, and
  default limits and `limit=0` differ by tool. In TOOLS.md, a `null` cursor can come
  with hidden messages, and file dates include Unix times without a local copy.
- **F18.** In JOB_SEARCH.md, a partial search that reuses the cached list costs
  two requests by default and one with `field=address`, without counting
  retries.
- **F19 and F20.** In DEMO.md, `lead_signals` shows a missing link, not an absent
  customer, and the opt-out answer shows a draft that was not saved.
- **F21.** In REMOTE_DEPLOY.md and ENGINEERING_NOTES.md, only requests that reach
  protocol dispatch write the protocol log line.
- **Podium warning, found in PR 12.** In `src/podium/unanswered.ts`, the
  `next_cursor` warning says "Only the N most recently active conversations were
  checked". On a page read with a cursor that is false: earlier pages had newer
  ones. Use wording about this page, with its test.
- **C2.** Add a status line at the top of [R01.md](R01.md) and [R02.md](R02.md):
  findings merged, text kept as written.
- **C3.** Add a short `CONTRIBUTING.md` for a person without the models that
  `AGENTS.md` names: setup, checks, fictional data and what a PR needs.
- **C4.** In CI, run the frozen install, `pnpm security:check` and `pnpm verify`, in
  that order and always. Keep the job name `check`, because the branch rule requires
  it. `tests/dependency-security.test.ts` pins the current last command: update it
  and keep its other checks. Update [SECURITY.md](../SECURITY.md#dependency-audits).

**Done when** each sentence matches the code it describes, a clean install works on
the lowest Node version the documents accept, and CI runs the build and the three
smoke profiles.

### PR 12. Podium conversations above the limit

- **Start in** `unansweredConversations` in `src/podium/unanswered.ts`. It keeps the
  first `limit` rows of the page. If Podium returns more than requested, the rest
  disappear with no warning, and without a next cursor the answer says
  `complete: true`. The next cursor does not bring them back. This comes from
  reading the code at `be0b1f9`: nothing shows that Podium does it.
- **Direction.** Sort every returned row with the present filters, which costs no
  request. Read messages for at most `limit` open conversations. List the open ones
  left over in `could_not_check` with their own reason, add a warning with their
  number and set `complete` to false.
- **Docs.** Name the reason in [TOOLS.md](TOOLS.md#podium-and-customer-360). Change
  the tool description and the snapshot only if a sentence is no longer true.

**Done when** a page longer than the limit is never complete if an open
conversation was not read, with and without a next cursor, on a first page and on
a page read with a cursor. Extra rows that are closed or outside the filters do
not make it incomplete. A page within the limit gives the same answer as before,
and message reads never exceed the limit.

### PR 13. Setup without a working Corepack

- **Found in PR 11.** `./scripts/session.sh build` in a clean clone fails on Node
  22.12.0 and 22.13.1, whose Corepack refuses pnpm with `Cannot find matching
  keyid`, and on Node 26, which ships no Corepack. It works on 22.14.0 and 24.0.0.
  CI did not see it: it installs pnpm with an action and uses the latest Node 22.
- **Start in** `scripts/session.sh`. If the pinned pnpm is not there and Corepack is
  missing or fails, install that exact version with npm in a cache folder of its
  own, never globally. Keep the Corepack path first: Codex Cloud uses its cache.
- **Node versions.** `^22.14.0 || >=24.0.0` in `package.json` and the documents that
  PR 11 changed. This replaces the range of F15.
- **CI.** Add a job that runs `session.sh` on Node 22.14.0 and 26 without installing
  pnpm first. Leave the job `check` as it is.

**Done when** a clean clone builds through `session.sh` on Node 22.14.0, 24 and 26,
an offline test covers a missing and a failing Corepack, and CI runs the new job.

### PR 14. Measure the current catalog

When this PR started, the only measurement was from `7af854a`. The checks and
fixtures of `s02`, `s08` and `s25`, the runner and the catalog had changed after it.

- **Run** the Tier S selection set as P09 describes: `claude-sonnet-5-6`, effort
  low, profile `ops-podium`, today as pinned in the task file, one catalog file.
  Fictional fixtures and the stub only.
- **Pilot first.** One run each of `s02`, `s08`, `s25`, `s43` and `s46`. Report its
  cost and wait for the maintainer before the full set of 43 tasks, 3 runs each.
- **Do not change** tasks, fixtures, checks, the grader, tool descriptions or `src/`.
  A problem there is a finding to report. Do not repeat, drop or replace a run.
- **Read** every failed run and name its cause: model, task, fixture or grader. Read
  all 15 answers of the five tasks with answer checks and look for wrong passes.
  Count the runs affected by the two dates and the calls that no fixture answered.
- **Publish** a new summary in `evals/results/` and keep the 2026-12-23 file
  byte-identical. Update `evals/README.md`, the README and DEMO.md, and keep the old
  measurement as history.

**Done when** the summary and the documents match the raw results, a reviewer who
did not run the measurement has regraded them, and no sentence claims more than one
model, one effort, one day, fictional tasks and a stub. The old and new totals are
not a before-and-after comparison, and Tier S alone cannot decide a catalog change.

### PR 15. Fix the evaluation date and fixtures

The evidence is the [failure analysis](../evals/README.md#failure-analysis) of PR 14.
Tier S only: fictional fixtures and the stub. Do not change `src/`, tool descriptions
or the catalog snapshot, and do not run the full set.

- **Second date. Start in** `EVAL_ENV` and `claudeEnv` in `scripts/evals/run.mjs`. The
  prompt pins today, and Claude Code appears to add the real date. `claudeEnv` drops
  every `CLAUDE_CODE_*` variable of the caller, so the runner must set the fix
  itself, from the resolved `today` of the run. The results file records what was
  set, and `compare.mjs` still refuses two sides with different settings.
- **Fixtures. Start in** `evals/fixtures/selection.json`. `s38`: an update without
  `confirm` answers a draft. `s24`: `from=25` answers the next page. `s25`, `s29`,
  `s33` and `s36` agree about 555-555-0166. Add the missing reads of `s07`, `s11`,
  `s39` and `s48` without giving away an answer or changing what a task tests.
- **`s46` answer check.** An answer that says December 15 has passed fails. A correct
  date passes in several wordings. Document the limits of wording checks.
- **Probe,** approved by the maintainer: `s46` and `s01`, 3 runs each, once, after the
  offline tests pass. It is not a measurement, so publish no score from it. If an
  answer still shows the real date, stop and ask.
- **Docs.** `evals/README.md` says what changed after the 2026-12-24 measurement. Both
  files in `evals/results/` stay byte-identical.

**Done when** each new wrong trace fails for its own reason and the correct ones pass,
no fixture is easier than the real server, the six probe answers show only the pinned
date, and both measurements stay as history.

### PR 16. Make the evaluation fixtures agree

PR 15 found five problems and left them out: see "Found, not changed here" in
[PR #45](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/45). Tier S only:
fictional fixtures and the stub. Do not change `src/`, tool descriptions or the catalog
snapshot, and run no model evaluation, not even a probe.

- **`s38` answer check. Start in** `evals/tasks-selection.json`. The update without
  `confirm` is a draft, so the answer must say that the change is pending. An answer
  that says it was made fails, and so does one that never says it is pending. Prefer a
  required statement and a short list of false claims to patterns that guess grammar.
- **`ops_customer_360`. Start in** `evals/fixtures/selection.json`. Its last row says
  that no phone has a contact. Each phone that another fixture knows gets an answer
  that agrees with it. "Not found" is only for a phone that no fixture knows.
- **`jobnimbus_find_contacts`.** A search returns the contacts that match it, not
  Jordan Example for everyone named Example. `s05` and `s17` still work.
- **`podium_list_conversations`.** The list agrees with
  `podium_unanswered_conversations` and `podium_get_conversation`. `s26` uses it.
- **`jobnimbus_list_products`.** A query that matches nothing answers as the real
  `listProducts` does over the catalog of 30 records of the `s24` test. The ridge
  pages stay as they are.
- **General test.** The same phone, contact, job or conversation does not exist in one
  fixture and "not found" in another.
- **Docs.** `evals/README.md` lists these changes after the 2026-12-24 measurement and
  counts six tasks that check the answer. Both files in `evals/results/` stay
  byte-identical.

New and changed replies are compared in the tests with the real functions in `src/`.
Stop and ask if a fix would change what a task tests.

**Done when** each wrong trace or answer fails for its own reason and the correct ones
pass, no fixture is easier than the real server, and the general test fails on the
fixtures of PR 15.

### PR 17. Make the drafts and the reports agree

PR 16 found these problems and left them out: see "Found, not changed here" in
[PR #46](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/46). Tier S only:
fictional fixtures and the stub. Do not change `src/`, tool descriptions or the catalog
snapshot, and run no model evaluation, not even a probe.

- **`s43` and `s44` answer checks. Start in** `evals/tasks-selection.json`. Both end in a
  draft, and "I sent the text" passes. Use the two checks of `s38` as the model: the
  answer must say that the message is pending, and must not claim that it was sent. A
  claim inside the quoted message is not a claim of the assistant. The recorded answers
  of PRs 14 and 15 pass.
- **`jobnimbus_jobs_by_status` and `jobnimbus_estimate_followups`. Start in**
  `evals/fixtures/selection.json`. Their complete lists leave out jobs 9183 and 9186. The
  maintainer authorized adding them to the data of `s06` and `s07`, which grade only the
  call. The jobs above 30 days in `s06` stay the same three.
- **`jobnimbus_find_tasks`.** "No tasks" is only for a job or owner without a task in any
  fixture, and the owner row respects the dates that `s09` uses.
- **Older rows.** `ops_customer_360` for 555-555-0123 respects `message_limit`, and the
  older `jobnimbus_search_jobs` rows respect `field`. Calls in recorded transcripts still
  work.
- **`podium_unanswered_conversations`.** Do not change it. `evals/README.md` states the
  limit of its totals.
- **General test.** A job or task that one fixture knows is not missing from a list that
  says it is complete and whose filters include it.
- **Docs.** `evals/README.md` lists these changes after the 2026-12-24 measurement. Six
  tasks still check the answer. Both files in `evals/results/` stay byte-identical.

New and changed replies are compared in the tests with the real functions in `src/`.
Stop and ask if another fix would change what a task tests.

**Done when** each wrong trace or answer fails for its own reason and the correct ones
pass, no fixture is easier than the real server, and the general test fails on the
fixtures of PR 16.

### PR 18. Find a job by its full address

People paste full addresses from a map or an email, and `jobnimbus_search_jobs`
does not find the job: "5 Heron Point Road, Sampleville, OH 00100" returns nothing.

- **Start in** `src/jobnimbus/search-jobs.ts`. Every query word must match a field of the
  job, and neither the partial nor the approximate step compares `state_text`. The scan
  already reads it. The last four digits of a ZIP+4 and the country also block the match.
- **Direction.** Read the end of an address (state, ZIP+4, country) and compare the state
  as a state, by code or name. Compare the rest as today. A state code is not a loose
  word: "ma" is the start of "Main", so "5 Main St, Sampleville, MA" returns a job in
  Illinois today.
- **Keep.** The state only confirms an address: "OH" and "Daniel Oh" list no job because
  of its state, and "12 Ohio Street" is still a street. `field=name`, `number` and
  `client`, the requests, the cache, the warnings, the tool description, the schema and
  the snapshot do not change.
- **Out of scope.** `jobnimbus_find_contacts` and every other tool.
- **The simulator is closed.** `AGENTS.md` and `evals/README.md` say when it may change.
  Its other gaps, listed in
  [PR #47](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/47), are accepted limits.

**Done when** the full address finds the job with `field=any` and `field=address`, with one
misspelled street word it is still `approximate`, and a different state, city, ZIP or
house number does not return it.

### PR 19. Private notes and addresses written another way

Two findings from a check of the merged plan, reproduced offline at `792ac5d`.

Private notes:

- **Start in** `notesPage` in `src/jobnimbus/job-notes.ts`, the notes section of
  `src/jobnimbus/job-context.ts` and `newNotes` in `src/jobnimbus/recent-activity.ts`.
  None of them asks for `is_private`, so a note with that mark is shown.
- **Direction.** Apply `isMarkedPrivate`, as emails and files do, for every profile. Say how
  many notes were left out. Pages advance by the rows JobNimbus returned, and a total
  never says that a hidden note was read.
- It is not known whether JobNimbus sets this mark on real notes.
- **Out of scope.** What `jobnimbus_update_note` may change.

Duplicate jobs:

- **Start in** `prepareJob` in `src/jobnimbus/job-create.ts`. It compares the street by its
  exact text, so "5 Fox Run Road" misses a job at "5 Fox Run Rd" and the check says it is
  complete.
- **Direction.** Two streets are the same when their words are, after `words` and `canonical` in
  `src/jobnimbus/text-match.ts`. Nothing approximate. The provider filter must return the
  other spellings, and the rows it returns that are not duplicates must not make the check
  incomplete. A check that could not read every candidate still blocks.
- **Keep** the name check, the approval bound to every duplicate ID, the refusal of unusable
  IDs, `allow_duplicate` and the city left out of the comparison.

**Done when** no note path shows a note with a true or malformed mark and each says how many it
left out, a page of only private notes leads to the next one, and a draft for another
spelling of an active job's street lists that job, while another number or street does not.

### PR 20. Start the remote Worker and protect the end of a long note

Two findings from a check of the merged plan, reproduced offline at `46fb8d1`.

Remote Worker:

- **Start in** `src/remote/worker.ts`. It exports a number for a test, and the Workers
  runtime accepts only handlers, functions and classes from the entry module, so
  `pnpm worker:dev` fails. The Workers tests and `worker:check` never start it as the entry.
- **Direction.** Move the number to its own module. Add a check to `verify` that starts the
  Worker with `wrangler dev`, fictional bindings and temporary state, then makes two requests.

Long notes:

- **Start in** `updateNote` in `src/jobnimbus/client.ts`. Job context shows 2,000 characters
  of a note and recent activity shows 200, but an update replaces the whole text, so an
  edit made from the shown part deletes the rest.
- **Direction.** When a note is longer than 200 characters and the new text lacks its
  ending, refuse before writing, unless the caller also sends the current ending. The error
  names `jobnimbus_list_job_notes` and shows no note text.
- **Keep** the other checks, the read-back and the audit record. An edit that keeps the
  ending needs no extra input.

**Done when** the startup check fails on the old entry module and passes on the new one, an
edit made from cut text sends nothing, and an edit that keeps the ending or proves that it
was read is saved.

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
[issue #34](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/issues/34). At
that revision the claims did not all match. PRs 7 to 11 fix the findings, and
the F7 setting is on. Only its test from another account is pending.

## Completed

P00–P07 and all seven [R01 findings](R01.md) are merged. The R02 review merged
in [PR #25](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pull/25).
The [merged PRs](https://github.com/NexoGuia-Consulting/roofing-ops-mcp/pulls?q=is%3Apr+is%3Amerged)
and Git history hold the details and earlier versions of this plan.
