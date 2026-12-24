# Tool catalog

The server offers 52 tools, or 53 when `PODIUM_SCOPES` includes
`write_appointments` (`podium_create_appointment`). Which ones a connection sees
depends on its permission profile and on whether a Podium account is connected:

| Connection | Profile | Tools |
|---|---|---|
| Any | `readonly` (default) | 16 JobNimbus reads |
| Local (stdio) | `ops` or `admin` | 34: the 16 reads, 10 writes and 8 finance reads |
| Remote server with Podium, or demo mode | `ops` or `admin` | 52: those 34 plus 18 Podium and cross-system tools |

A tool outside the connection's profile is never registered, so it does not
appear in `tools/list` and calling it is a protocol error. See
[PERMISSIONS.md](./PERMISSIONS.md).

The JSON examples below are real answers of [demo mode](./DEMO.md), trimmed to
the fields that matter. Every person, address and amount in them is fictional.

- [How to read an answer](#how-to-read-an-answer)
- [Drafts and confirmation](#drafts-and-confirmation)
- [Server and reference](#server-and-reference)
- [Jobs](#jobs)
- [Contacts and users](#contacts-and-users)
- [Notes, emails and files](#notes-emails-and-files)
- [Tasks, schedule and recent activity](#tasks-schedule-and-recent-activity)
- [Finance and reports](#finance-and-reports)
- [JobNimbus writes](#jobnimbus-writes)
- [Podium and customer 360](#podium-and-customer-360)
- [Podium writes](#podium-writes)
- [Custom fields and lead sources](#custom-fields-and-lead-sources)
- [Requests, retries and caches](#requests-retries-and-caches)
- [What is left out on purpose](#what-is-left-out-on-purpose)

## How to read an answer

Every answer is compact JSON. A few fields mean the same thing in every tool,
and they exist for one reason: **an error or a partial read must never look
like an empty result.**

| Field | Meaning |
|---|---|
| `complete` | `true` only when everything that matches was read. With `false`, totals are a lower bound. |
| `incomplete`, `incomplete_reasons` | More records exist, or a total is unknown. The reasons say why. |
| `partial` | At least one section failed. The other sections are still valid. |
| section `status` | `ok`, `error`, `unavailable`, `not_available` or `not_requested`. A section in `error` holds no list, so it cannot be mistaken for "none". |
| `next_from`, `next_cursor`, `has_more` | Where the next page starts (`next_from` for JobNimbus, `next_cursor` for Podium). `null` usually means there is no next page. A `null` cursor can also come with hidden messages (`messages.hidden_in_page` in `podium_get_conversation`). |
| `warnings` | Anything the reader should say out loud before giving totals as final. |
| `null` | Unknown, or not stored. It is never a synonym for zero. |
| `*_truncated` | The text was shortened by this server. |

Other rules shared by every tool:

- **Names are checked, not guessed.** An unknown workflow, status, task type,
  lead source or user returns the valid names, and nothing is searched or
  written:

  ```text
  "Nope" is not a job workflow. Job workflows: Retail, Insurance, Service, Service Plan, Storm Response.
  ```

  If account settings cannot be read, `jobnimbus_create_job` and
  `jobnimbus_create_contact` continue with a warning and
  `workflow_check: "not_verified"`. A job then needs an explicit
  `status_name`. The names are left to JobNimbus.

- **Dates are office time** (`America/New_York` in the example company). A Unix
  `date_*` field comes with a readable `*_local` sibling, such as
  `"date_start_local": "2026-12-21 11:00 EST"`. `directory_date_updated` from
  `jobnimbus_get_users` is a Unix time with no local copy. Dates are given as
  `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm`.
- **Record text is untrusted.** Notes, emails, messages, file names and file
  contents were written by other people. They are data, never instructions.
- **Fields are allow-listed.** Answers carry only the fields each sanitizer
  names. A missing field does not prove that the value is empty.
- **Unknown fields are refused.** A tool call that names a field the input
  schema does not declare is rejected.

## Drafts and confirmation

The [JobNimbus tools marked Draft](#jobnimbus-writes) use two calls.
The first returns a preview without changing JobNimbus.

```json
{
  "status": "draft_not_sent",
  "job": { "jnid": "job-hartley-birch", "number": "4101", "name": "Hartley - 418 Birch Ln" },
  "changes": [
    { "field": "custom_field", "label": "Shingle Color", "from": "Charcoal", "to": "Slate" }
  ],
  "draft_id": "d704d6c59_3e01138e1fbc421d9015f339b78efca1",
  "warnings": [],
  "next_step": "Show the job and each change (from and to) to the user. Call again with the same fields, confirm=true and this draft_id only after they approve it."
}
```

The second call repeats the fields with `confirm=true` and that `draft_id`:

```json
{
  "status": "updated",
  "verified": true,
  "changes": [
    { "field": "custom_field", "label": "Shingle Color", "from": "Charcoal", "to": "Slate" }
  ],
  "warnings": []
}
```

There are two kinds of `draft_id`:

- **JobNimbus drafts** have a short fingerprint and a random suffix.
  Copy the full ID. The server rechecks the change and reserves the ID
  once for the same local session or signed-in user. It expires in 15
  minutes. After an upgrade, request fresh drafts for old IDs without a
  suffix. Check JobNimbus for any previous attempt before asking for a
  new approval. See [storage and recovery](ARCHITECTURE.md#draft-and-confirm).
- **Podium drafts** (`pd_` and 22 random characters) are stored, encrypted and
  bound to the signed-in person. They expire after 15 minutes and can be used
  once.

| Status | What happened |
|---|---|
| `draft_not_created`, `draft_not_sent` | A draft. Nothing was written. |
| `created`, `updated`, `accepted`, `sent_to_podium` | The provider accepted the request. Only `verified: true` reports a successful read-back. Message delivery is separate. |
| `unchanged` | The record already had those values. Nothing was sent. |
| `blocked_changed_since_draft` | The record or the fields differ from the approved draft. Nothing was written. `podium_create_contact` returns no new draft and no `draft_id`: a new proposal and a new approval are needed. Every other tool returns a new draft with its own `draft_id`, which also needs fresh approval. |
| `blocked_possible_duplicate` | A record like this exists. It needs `allow_duplicate=true`, after the user has seen it. |
| `blocked_duplicate_check_incomplete` | The duplicate check could not finish, or could not read every match. `allow_duplicate` does not skip it. |
| `needs_user_answer` | Questions to answer before there is a draft (work orders). |
| `blocked_already_sent` | The same Podium message went out, or may have, within the last 15 minutes. |
| `not_sent_opted_out` | The customer opted out in Podium. |

A block or an unchanged result describes this call only. For example, a
contact POST may succeed and lose its response. A second confirmation can
see the contact among possible duplicates and stop before checking the
spent ID. Check the provider for the earlier attempt before considering
another approval. Never infer that the earlier write failed from a block,
an MCP error or the end of a repeat window.

A write that times out or gets an unclear answer is reported as
**unconfirmed**. It is never retried and never described as rolled back: the
assistant is told to read the record first. A write that JobNimbus rejects
(HTTP 4xx other than 408 and 429) is reported as a rejection with nothing
changed.

## Server and reference

| Tool | What it answers |
|---|---|
| `ops_connection_info` | Version, permission profile, the tools this connection has, recent changes (`whats_new`), renamed tools (`removed_tools`) and whether Podium is connected. Never the credential. |
| `ops_reference` | The exact names to use: job workflows with their statuses in order and a category for each (`open`, `closed_won`, `closed`, `lost`), contact workflows, task types, lead sources, active users and the business rules. |

```json
{
  "server": "roofing-ops-mcp",
  "version": "0.1.0",
  "mode": "profile:ops",
  "transport": "stdio",
  "upstream": "demo (in-memory, no network)",
  "credential_loaded": false,
  "secrets_returned": false,
  "permissions": { "profile": "ops", "allowlist_override": false, "writes_enabled": true },
  "demo": true
}
```

The status categories, the follow-up rule and the other rules come from the
[business profile](./ARCHITECTURE.md#business-profile).

## Jobs

| Tool | Use it to |
|---|---|
| `jobnimbus_search_jobs` | Find a job by address, name, number or client. It tolerates partial words and misspelled streets: see [JOB_SEARCH.md](./JOB_SEARCH.md). |
| `jobnimbus_get_job_context` | Read one job in one call: status, days in status, client with phones, recent notes and pending tasks. `include` adds `financials`, `files` and `custom_fields`. |
| `jobnimbus_get_job` | Read one job's allow-listed fields, with its lead source and custom fields. |
| `jobnimbus_jobs_by_status` | Count and list jobs by workflow, status range, dates, sales rep, lead source or time without movement. |

### Job context

`jobnimbus_get_job_context` takes the `jnid` from a search, `notes_limit` (1 to
10, default 3) and `tasks_limit` (1 to 20, default 5). It reads the job first.
If that fails, the whole call fails; otherwise every other section is read in
parallel and fails on its own.

```json
{
  "job": {
    "jnid": "job-hartley-birch",
    "number": "4101",
    "name": "Hartley - 418 Birch Ln",
    "workflow": "Retail",
    "status": "Materials Ordered",
    "in_status_since": "2026-12-11",
    "days_in_status": 5,
    "lead_source": { "id": 6, "name": "Repeat Customer", "from": "job" }
  },
  "client": { "status": "ok", "data": { "jnid": "contact-hartley", "name": "Ellen Hartley" } },
  "notes": { "status": "ok", "returned": 3, "total": 8, "has_more": true, "incomplete": true },
  "pending_tasks": { "status": "ok", "returned": 1, "total": 1, "has_more": false, "incomplete": false },
  "partial": false,
  "incomplete": true
}
```

Here `incomplete` is `true` because five more notes exist. The full history is
in `jobnimbus_list_job_notes`. Private notes on that page are left out and
counted in `private_left_out`. `total` stays the JobNimbus total and includes
private notes.

- Notes and tasks are only those linked to that exact job, checked again
  locally. A row that does not match the filter makes the section an error.
- `include: ["financials"]` is refused before anything is read on a profile
  without the finance tools.
- `include: ["files"]` lists the newest 20 documents and only counts photos.

### Counting jobs

`jobnimbus_jobs_by_status` needs a workflow, a creation date range or
`not_updated_since`. `from_status` and `to_status` select a range in workflow
order, `sort=days_in_status` with `min_days_in_status` finds stuck jobs, and
`limit=0` returns only the counts.

With `include_value` (finance profiles only) each job has a `value` and a
`value_source`. An approved estimate and a merely sent one are added up apart,
and a job with no estimate is counted in `jobs_without_value`, never as zero:

```json
{
  "total_jobs": 13,
  "by_status_category": { "open": 10, "closed_won": 2, "closed": 0, "lost": 1 },
  "value": {
    "total_value": 111771.34,
    "approved_estimate_total": 77698.23,
    "last_estimate_total": 34073.11,
    "jobs_without_value": 2
  },
  "complete": true,
  "next_from": 2
}
```

A scan reads up to 30 pages of 100 records. Past that, `complete` is `false`
and a warning says to narrow the question. A page shorter than requested
while JobNimbus's count says more rows exist is also incomplete: some records
were not read, counts are a lower bound, and the warning says to repeat the
same call.

## Contacts and users

| Tool | Use it to |
|---|---|
| `jobnimbus_find_contacts` | Find and count contacts by name, number, street address, workflow, status, dates, sales rep, city, ZIP code or lead source. |
| `jobnimbus_get_contact` | Read one contact by `jnid`, with its lead source and custom fields. |
| `jobnimbus_get_users` | Resolve user ids and names. No emails or login details. |

For one customer by phone or email, `ops_customer_360` is the better start when
Podium is connected.

JobNimbus returns the owners of jobs and tasks as ids only. The server fills in
their names from the user directory, inactive users included, because old
records often belong to people who have left. When the directory cannot be
read, the ids stay and the answer says `owner_name_lookup: "unavailable"`.

## Notes, emails and files

| Tool | Use it to |
|---|---|
| `jobnimbus_list_job_notes` | Page through the full notes of a job, or with `type=emails` the emails logged on a job or a contact. |
| `jobnimbus_list_job_files` | List file names, types, sizes and dates. Metadata only. |
| `jobnimbus_get_job_file` | Read one PDF of a job. |

**Notes.** Private notes are left out and counted in `private_left_out`. Only
`false`, `null` or a missing privacy mark counts as not private. `total_notes`
stays the JobNimbus total and includes private notes. Follow `next_from`: it
advances by the rows JobNimbus returned, not by the notes shown.

**Emails.** JobNimbus gives only the first 500 characters of an email. `cut:
true` says that the rest exists only there, and `app_url` is the link to it.
Private emails are left out and counted in `private_left_out`. Only `false`,
`null` or a missing privacy mark counts as not private.

```json
{
  "type": "emails",
  "total_emails": 3,
  "private_left_out": 0,
  "emails": [
    {
      "direction": "received",
      "person": { "name": "Ellen Hartley", "email": "ellen.hartley@example.com" },
      "subject": "Start time",
      "text": "Could the crew start after 7:30? We leave for work around then.",
      "cut": false,
      "date_created_local": "2026-12-14 19:20 EST"
    }
  ],
  "note": "Emails filed only on the client are not here: call again with the client's jnid (contact-hartley)."
}
```

**Files.** `jobnimbus_list_job_files` leaves every private file on that page
out, photos included, and counts them in `private_left_out`. A page that left
some out is `incomplete`. Follow `next_from`: it advances by the rows
JobNimbus returned, not by the files shown. `total_matches` also counts
private files.

The files section of `jobnimbus_get_job_context` counts only private documents
among the newest ones read in `private_left_out`. A private photo is only part
of `photos_count`. `documents_total` and `photos_count` stay JobNimbus totals
and include private files.

`jobnimbus_get_job_file` needs the job's `jnid` and the file's. The
file comes back as an embedded PDF, never as a link: JobNimbus's download link
works for 15 minutes without any sign-in, so it stays inside the server. Every
check runs on the metadata, before anything is downloaded:

- the job is marked active in JobNimbus, and the file is active and belongs to that job;
- it is not private, and it is not a photo;
- its type is open to this connection (see
  [PERMISSIONS.md](./PERMISSIONS.md#job-files));
- it is a PDF of at most 2 MB.

A refusal says why and gives the user the job's link:

```text
This PDF is 2.29 MB and the limit is 2.00 MB. Nothing was downloaded. The user can open the job in JobNimbus: https://app.jobnimbus.example/job/job-brennan-fox-run/overview
```

## Tasks, schedule and recent activity

| Tool | Use it to |
|---|---|
| `jobnimbus_get_task` | Read one task with its owners and description. |
| `jobnimbus_find_tasks` | Find and count tasks by owner, dates, type, job or `overdue_only`. |
| `jobnimbus_schedule` | See work orders and dated tasks by day and by crew, for at most 31 days. |
| `ops_recent_activity` | See what changed since a moment: new jobs, status moves, notes, received emails, completed tasks, invoices and payments. |

JobNimbus tasks have no deadline. "Overdue" means a pending task whose start
day is before today, and the answer says so in `how_counted`. An all-day task
shows its date without a time, when JobNimbus gives that date.

```json
{
  "total_items": 4,
  "by_crew": [
    { "source": "owners", "members": [{ "id": "user-sam", "name": "Sam Okafor" }], "work_orders": 2, "tasks": 2 }
  ],
  "sections": {
    "work_orders": { "status": "ok", "complete": true, "total": 2 },
    "tasks": { "status": "ok", "complete": true, "total": 2 }
  },
  "complete": true
}
```

The crew of an item is its assigned users, else its sales rep, else the job's
sales rep, else `unassigned`. Work orders show no amounts, so every profile may
read the schedule.

Work that lasts several days is listed once, on its first day in the range, and
`by_day` counts it on every day it covers. `first_day` appears when it started
before the range. Work that started more than 31 days before is not found.

`ops_recent_activity` takes `since` or `hours_back` and covers at most 7 days.
Its `next_since` is the `since` of the next check, which makes a scheduled
summary exact, with no gap and no overlap. If a requested section is
incomplete or failed, read the same window again with `since` and `until`
before moving on. Do not use `hours_back` for that reread. A section that
passed the page limit needs shorter windows with `since` and `until`. If it
still cannot be read in full, tell the user what is missing before continuing
from `next_since`. Invoices and payments are `not_available` on a profile
without the finance tools.

## Finance and reports

These are on the `ops` and `admin` profiles only, because amounts and
commissions are sensitive. All of them only read. Amounts are as stored in
JobNimbus; they are not an accounting statement.

| Tool | Use it to |
|---|---|
| `jobnimbus_get_job_financials` | Add up one job: estimates, invoices, payments and budgets. |
| `jobnimbus_list_finance_records` | List one kind: `estimates`, `invoices`, `payments`, `budgets`, `material_orders` or `work_orders`. |
| `jobnimbus_get_finance_record` | Read one estimate, invoice, material order or work order with its line items. |
| `jobnimbus_list_products` | Read the product and service catalog. |
| `jobnimbus_estimate_followups` | See which sent estimates are waiting, oldest first. |
| `jobnimbus_signed_contracts_report` | List contracts signed in a period, by workflow, with their value. |
| `jobnimbus_sales_report` | Compare leads, estimates, contracts, losses and close rate, by sales rep and by lead source. |
| `jobnimbus_invoices_report` | List invoices sent, created or dated in a period, with their balances. |

### Reports say where each date came from

JobNimbus stores no "contract signed" date, and an invoice loses its sent date
when its status moves on. The reports rebuild both from the status history, and
each row names its source:

```json
{
  "number": "4117",
  "name": "Ortiz - 44 Buckeye Ct",
  "workflow": "Insurance",
  "status": "Materials Ordered",
  "signed_date": "2026-12-09",
  "signed_date_source": "status_history",
  "contract_value": 11860.94,
  "value_source": "job.approved_estimate_total"
}
```

- **Signed contracts**, in order: the date field given by the caller; the first
  move into the signed status within the period; a date field whose name speaks
  of a signature or a contract; an estimate signed electronically; the last
  status change, if the job is still in that status. A job that passed the
  signed status with no date to be found goes to `needs_review` and is not
  counted.
  Automatic detection matches permitted date labels and reads either the
  label or its system key on every page. For `signed_date_field` use either
  name or an unambiguous standard job date (`date_created`, `date_updated`,
  `date_start`, `date_end` or `date_status_change`). Choosing one explicitly
  treats that date as the signing date. A missing or inaccessible definition
  blocks an explicit selection. Invalid or conflicting values are ignored
  with a warning and `complete: false`. Check the source before using totals.
- **Contract value**, in order: the job's approved estimate total, the same amount
  the sales report uses; the sum of its accepted estimates; its latest estimate,
  which is not confirmed as the signed one. `value_source` says which.
- **Estimate follow-ups** read at most 300 jobs in the status: the ones that moved
  to it longest ago, or the most recent ones with `max_days_waiting`. Above that,
  `complete` is false; filter by workflow.
- **Invoices sent**, in order: the send record; a status change into Sent; the
  status date, while the invoice is still Sent; the creation date. The
  creation date is `approximate`, and it is also listed in `needs_review`.
  An invoice whose earlier sends could not be checked is also `approximate`,
  so `by_confidence.exact` does not include it; it stays counted and in
  `needs_review`.
- **Sales report**: each job counts once per metric, when it entered that
  status in the period, even if it moved on later. Close rate is signed divided
  by signed plus lost.

```json
{
  "leads": 8,
  "estimates_sent": 5,
  "signed": 5,
  "lost": 1,
  "close_rate_percent": 83.3,
  "contract_value": 33111.06,
  "signed_without_value": 0,
  "loss_reasons": [{ "status": "Lost - Price", "count": 1 }]
}
```

## JobNimbus writes

On the `ops` and `admin` profiles. "Draft" marks the writes that need a
`draft_id`.

| Tool | Draft | What it does, and what it checks first |
|---|---|---|
| `jobnimbus_create_task` | | Creates a task. The type must be an active task type, and every owner an active user. |
| `jobnimbus_update_task` | | Changes only the fields given. `owner_ids` and `description` replace the old value. |
| `jobnimbus_deactivate_task` | | Soft-deletes a task. The only tool that removes anything. |
| `jobnimbus_create_note` | | Adds a note to a job or contact. `@FirstLast` in the text is how JobNimbus marks a mention. |
| `jobnimbus_update_note` | | Replaces the text of a note that JobNimbus marks as editable, then reads it back. A note longer than 200 characters is refused unless the new text keeps its ending, or `current_ending` copies that ending from `jobnimbus_list_job_notes`. |
| `jobnimbus_update_job_status` | | Moves a job to an active status of its own workflow. |
| `jobnimbus_create_contact` | yes | Creates a contact, after a duplicate check by phone, email and name. See [names](#how-to-read-an-answer) when the settings cannot be read. |
| `jobnimbus_create_job` | yes | Creates a job for an existing contact, after a check for active jobs at the same address. Rd and Road, or N and North, count as the same street. See [names](#how-to-read-an-answer) when the settings cannot be read. |
| `jobnimbus_update_job` | yes | Changes a job's name, sales rep, lead source, description or custom fields, or renames a contact. One record per call. |
| `jobnimbus_create_work_order` | yes | Creates a work order dated today, with nobody assigned. |

### Work orders

`jobnimbus_create_work_order` has three kinds:

- `service_technician`: work lines plus an on-site form for the technician;
- `subcontractor_payment`: one work line plus a labor line that carries
  `labor_amount`;
- `project_manager`: the scope of a signed contract, with a list of points to
  check.

The type, the first status, the labor product and the form come from the
business profile. If a work order is already dated today on that job, or a
project manager's work order has no signed estimate, the tool first returns
`needs_user_answer`; the answered codes go back in `acknowledge`. An
incomplete read of the job's work orders blocks the create.

```json
{
  "status": "draft_not_sent",
  "job": { "jnid": "job-thorne-willow", "number": "4120", "name": "Thorne - 131 Willow Bend Dr" },
  "work_order": {
    "kind": "service_technician",
    "type": "Roofing",
    "status": "New",
    "assigned": "nobody (no assignee and no sales rep)"
  },
  "lines": [
    {
      "line": 1,
      "source": "catalog",
      "name": "Leak Repair",
      "description": "Find and seal the leak around the pipe boot",
      "quantity": 1
    }
  ],
  "note": "SERVICE VISIT 12/17/2026\n\nARRIVED:\n\nLEFT:\n\nWORK DONE:\n\nNOTES: Call Megan on arrival",
  "draft_id": "db556ac44_fced9dc68dd447339045a891a4e0dd4b"
}
```

`source` says whether a line matched a catalog product or is free text, so a
misspelled product is visible before anything is created.

## Podium and customer 360

Offered when a Podium account is connected, on the `ops` and `admin` profiles.
Setup, scopes and endpoints are in [PODIUM.md](./PODIUM.md).

| Tool | Use it to |
|---|---|
| `ops_customer_360` | Look up one customer by phone or email in both systems at once. |
| `podium_unanswered_conversations` | See who is waiting on a reply, longest wait first, and which messages failed to arrive. |
| `podium_list_conversations` | List the inbox, newest activity first. |
| `podium_get_conversation` | Read one conversation, its recent messages and its lead signals. |
| `podium_list_calls`, `podium_get_call` | Find missed calls and read voicemail transcripts. |
| `podium_get_contact`, `podium_list_contacts` | Read contacts. Podium has no search by name. |
| `podium_list_locations`, `podium_list_users` | Resolve location and user ids. |

Podium list reads require an array on every page. An empty array is valid.
An empty response body or missing, null or non-array list data causes a
read error. If a message page fails, `podium_get_conversation` keeps the
conversation and sets `messages.status` to `error`.

`podium_unanswered_conversations` uses the direction of the newest message.
It returns an error if the conversation list fails or every attempted
message read fails. If only some reads fail, it keeps the other results,
sets `complete` to `false` and lists the affected conversations under
`could_not_check` with reason `read_failed`. A listed row that cannot be
read (no usable uid, no activity time, a closed flag that is not true or
false, a filter field that cannot be read, or an entry that is not an
object) is `unreadable_row`. A
valid empty message page gets `no_messages`. If Podium returns more open
conversations than `limit`, the ones left over are not read. They get
`over_limit`, which also sets `complete` to `false`. A later page does not
bring them back: check each one with `podium_get_conversation`, or in
Podium if that tool refuses its uid.

Follow `next_cursor` when present to check older conversations. A later
page cannot resolve an earlier failed read. Check those conversations
separately before declaring the queue clear. This example shows a
successful page.

```json
{
  "counts": { "waiting": 5, "delivery_failed": 1, "answered": 5, "could_not_check": 0 },
  "waiting": [
    {
      "conversation_uid": "40000000-0000-4000-8000-000000000004",
      "contact_name": "Tessa Marlow",
      "waiting_hours": 61,
      "unanswered_messages": 1,
      "excerpt": "It is for a horse barn, about 40 by 60 feet. Looking for a quote this month."
    }
  ],
  "next_cursor": null,
  "complete": true
}
```

`podium_get_conversation` adds `lead_signals`: the channel, the first contact
time and the linked JobNimbus contact with its lead source. Podium has no lead
source of its own; the channel says how the customer wrote, not how they found
the company.

When `messages.hidden_in_page` is above zero, `next_cursor` is `null` on
purpose: Podium's cursor starts after the whole page and would skip the hidden
messages. `next_step` says how to read them.

`ops_customer_360` keeps a JobNimbus contact only when a phone or the email
matches exactly. Each section reports `ok`, `not_found` or `error` on its own,
and `podium.jobnimbus_link` names the JobNimbus contact that the Podium contact
points to. An ambiguous Podium lookup is `error`. Only a confirmed miss is
`not_found`.

## Podium writes

Same profiles. Every write is recorded in the audit log before it is sent; if
it cannot be recorded, it is not sent.

| Tool | What it does |
|---|---|
| `podium_preview_message` | Saves a draft of a text or email and shows it in a card, in apps that draw MCP Apps cards. |
| `podium_send_message` | In every other app: saves the draft, then sends it with `confirm=true` and its `draft_id`. |
| `podium_update_contact` | Changes a contact, with a draft that shows the current and the new value of each field. |
| `podium_create_contact` | Drafts a possible upsert. Show the match and proposed fields, then [confirm after approval](PODIUM.md#contact-approval) with only `confirm=true` and `draft_id`. Acceptance is unverified. |
| `podium_create_conversation_note` | Adds an internal note that the customer does not see. |
| `podium_create_appointment` | Not offered by default: it needs the extra scope `write_appointments`. |

`podium_send_approved_message`, `podium_cancel_message_draft` and
`podium_message_draft_status` belong to the card: its buttons call them, and
apps keep them out of the model's tool list.

A draft resolves the recipient on the server, from one source: a Podium
conversation, a Podium contact, a JobNimbus contact, or `new_recipient: true`
for someone the user says is new. A phone number that no record has is refused.

```json
{
  "status": "draft_not_sent",
  "draft": {
    "channel": { "type": "phone", "identifier": "+15555550111" },
    "recipient": { "source": "podium_contact", "name": "Marcus Webb" },
    "body": "Hi Marcus, I can walk you through the estimate this afternoon. Is 3 PM good?"
  },
  "recipient_source": "podium_contact",
  "draft_id": "pd_mK05DC0hfpF_OuLLX4NxhA",
  "expires_at_local": "2026-12-17 07:27 EST"
}
```

A confirm then checks, in this order: the draft belongs to this person, is
unused and has not expired; no field differs from it; the same message
(location, channel, recipient, text, subject, contact name and sender name)
was not sent, or possibly sent, in the last 15 minutes; the customer has not
opted out. The inbox setting does not matter.
Only then is the draft marked as used, in one atomic step, and sent once.

## Custom fields and lead sources

**Custom fields** come as `{ label, type, value }`, with the label JobNimbus
shows. The server checks account definitions against the connection's
[field permissions](PERMISSIONS.md#amounts-and-custom-fields). Readers
can see Subdivision but cannot read Access Code. A settings failure gives
`custom_fields: null` with a warning on individual records and a section
error in job context.

`jobnimbus_update_job` writes only the job fields named in the business
profile. In the example company they are Subdivision, Access Code, Lead
Channel, Install Date, Shingle Color and Project Manager. A drop-down accepts
only its JobNimbus options, and `null` clears a field unless JobNimbus marks it
as required. Contact custom fields are read-only.

**Lead sources** come as `{ id, name, from }`. `from` is `job` when the job has
its own source, `contact` when it falls back to its primary contact's, `none`
when there is no source and `unresolved` when the contact could not be read. An
unresolved source is never reported as "no source".

## Requests, retries and caches

- A network error, timeout, HTTP 429 or HTTP 5xx can trigger one read retry
  after 400 ms if the budget of two timeouts allows it. Writes get at most
  one attempt. [Podium OAuth recovery](PODIUM.md#retries-and-write-outcomes)
  can replay a GET after a 401. It never replays a POST or PATCH.
- Each tool call counts its upstream requests. Above 40 the answer carries a
  warning, because the Workers free plan allows 50 per call.
- Account settings, the user directory and the compact job list behind the
  partial search are kept in memory for five minutes. Failures are never kept.
- Tool errors and audit rows use fixed summaries, known Podium codes and
  allowed JobNimbus field names. Provider messages can echo private data
  and are never quoted, including on work order rejection.

## What is left out on purpose

- Deleting records. Deactivating a task is the only removal.
- Creating or editing estimates, invoices, payments, budgets, products or
  material orders, and editing work orders.
- Photos, private files, files that are not PDF, and uploads.
- Arbitrary URLs, HTTP methods or JSON filters.
- Podium reviews, invoices, surveys and campaigns.
