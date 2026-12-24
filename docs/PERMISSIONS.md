# Permissions

Three layers decide what a connection can do:

1. **The permission profile** decides which tools exist for it. This document
   is about this layer.
2. **The upstream accounts** decide what those tools may reach: the JobNimbus
   API key's Access Profile and the scopes of the Podium app.
3. **The user** decides each write. A tool being available is not permission to
   use it: see [drafts and confirmation](./TOOLS.md#drafts-and-confirmation).

## Profiles

| Profile | Tools | Meant for |
|---|---|---|
| `readonly` (default) | 16 JobNimbus reads | Any assistant that only answers questions |
| `ops` | 34: the reads, 10 writes and 8 finance reads. 52 with Podium. | Office staff and their assistants |
| `admin` | Same as `ops` | A reserved name, for broader tools later |

The names behind each number are in [TOOLS.md](./TOOLS.md) and, in code, in
`src/mcp/permissions.ts`.

A profile decides what is **registered**. A tool outside it is not in
`tools/list`, the server's instructions do not mention it, and a call to it is
a protocol error (`-32602`) that never reaches a handler. Leaving
`OPS_MCP_PROFILE` out gives `readonly`, so a forgotten setting can never enable
a write. Demo mode is the only place where the default is `ops`.

On `readonly` the instructions also tell the assistant that it cannot write, so
a request for a change gets a clear "this connection cannot do that" instead of
an invented success.

## Environment variables (local server)

| Variable | Default | Effect |
|---|---|---|
| `OPS_MCP_PROFILE` | `readonly` (`ops` in demo mode) | Selects the profile. |
| `OPS_MCP_ALLOWED_TOOLS` | unset | Comma-separated tool names. It **intersects** the profile and can only take tools away. |

An unknown name in `OPS_MCP_ALLOWED_TOOLS` stops the server at startup, so a
typo cannot quietly change what is offered.

```bash
# An assistant that may move job statuses and nothing else
OPS_MCP_PROFILE=ops
OPS_MCP_ALLOWED_TOOLS=ops_connection_info,jobnimbus_search_jobs,jobnimbus_update_job_status
```

## Roles on the remote server

The remote server has one profile per person. After signing in, a person is
identified by a verified email, and the `USER_ROLES` secret maps that email to
a profile:

```json
{
  "owner@summit-roofing.example": "admin",
  "rep1@summit-roofing.example": "ops",
  "office@summit-roofing.example": "ops",
  "teammate@summit-roofing.example": "readonly"
}
```

- The map is read on **every request**. Removing someone takes effect on their
  next call; their tokens do not need to be revoked.
- An email that is not in the map has no access at all.
- A malformed map fails closed: nobody gets in until it is fixed.
- `OPS_MCP_PROFILE` and `OPS_MCP_ALLOWED_TOOLS` are not used remotely.

## Podium tools

The 18 Podium and cross-system tools need the `ops` or `admin` profile and a
configured Podium account. `podium_create_appointment` also needs the scope
`write_appointments`, which is not requested by default. See
[PODIUM.md](./PODIUM.md).

## Job files

`jobnimbus_get_job_file` is on every profile and decides file by file, from the
file's type in JobNimbus:

| File type | Who can read its PDFs |
|---|---|
| Document, Permit, HOA Approval, Measurement Report, Inspection Report | Every profile |
| Any other type, such as Estimate, Invoice or Work Order, and any type added later | Connections with the finance tools (`ops`, `admin`) |
| Photo, and any file marked as private | Nobody |

The open types are a list in the business profile, compared by exact name. A
new type is closed until someone adds it there.

Only `false`, `null` or a missing privacy mark counts as not private. The same
rule governs emails and notes: `jobnimbus_list_job_notes`, the notes section of
`jobnimbus_get_job_context` and the new-notes section of recent activity leave
out and count every other mark.

`jobnimbus_get_job_file` looks up a file only after JobNimbus marks that job
active.

`jobnimbus_list_job_files` leaves every private file on that page out, photos
included, and counts them in `private_left_out`. The files section of
`jobnimbus_get_job_context` counts only private documents among the newest
ones read. A private photo is only part of `photos_count`. `photos_count` and
`documents_total` stay JobNimbus totals and include private files.

`jobnimbus_update_note` still changes a private note when given its jnid. Its
answer carries that note's author and linked records. Private notes are left
out of `jobnimbus_list_job_notes`, so an edit of a long private note
must keep its ending or send a `current_ending` copied from JobNimbus itself.

## Amounts and custom fields

The `readonly` profile excludes finance tools. Shared tools also restrict
`include: ["financials"]`, `include_value` and the invoice and payment
sections of recent activity to connections with finance access.

The same field policy applies to `jobnimbus_get_job`, `jobnimbus_get_contact`
and both records in `jobnimbus_get_job_context` with `include: ["custom_fields"]`.
An omitted field may be restricted. An unavailable settings list gives a
warning and `null` on standalone reads or an error in the context section.

| Structured custom fields at Summit | `readonly` | `ops` | `admin` |
|---|---|---|---|
| Reviewed job and contact fields, such as Subdivision and Neighborhood | Read | Read | Read |
| Access Code, Financing, Insurance Carrier and new fields outside the reader list | Hidden | Read | Read |
| Currency fields such as Claim Amount | Hidden | Read | Read |
| Hidden, inactive or ambiguous fields | Hidden | Hidden | Hidden |
| Six approved job fields including Access Code | No update tool | Draft and confirm | Draft and confirm |

The table assumes the complete JobNimbus tool set. `ops` and `admin` are
equivalent. A local allowlist that removes any of the 34 JobNimbus and
shared tools limits both record types to reviewed fields. Adding
`jobnimbus_update_job` also permits the exact writable **job** fields,
including Access Code, because their old values are available in previews.
It grants no additional contact fields or unrelated job fields. Currency
always requires `jobnimbus_get_job_financials`. That tool alone does not
grant additional fields. Podium availability has no effect on this policy.

### Configure custom fields

Edit `customFields` in [the business profile](../src/business/summit-roofing.ts).
Use your account's field IDs. Rebuild and restart after changes.

- In `readerFields.job` and `readerFields.contact`, map each approved system
  key to its exact trimmed label. A renamed field or a missing or changed
  key needs review. The record may store the value under either name.
- To hide a field everywhere, add its label **and** stable key to
  `hiddenLabels` (for example, `["Access Code", "cf_string_22"]`).
  Entries apply to both record types and ignore case, punctuation and spaces.
  Duplicate identities and labels resembling system keys are suppressed.
  Remove the field from reader and write lists too. Profile validation rejects
  overlaps with the hidden list, conflicting reader and writer identities
  and duplicate normalized labels within one record type.
- `writableJob` pins each input name to a label, system key and type.
  Hidden, ambiguous, remapped or currency fields cannot produce a change
  preview or a write. Authorized previews and results show requested changes
  including old and new values. A custom field draft and its confirmation
  each fetch fresh settings. A changed label, including case or punctuation,
  blocks writing. The ID must match the configured type. Values under
  the system key take precedence on reads. If the label disagrees, a
  preview warns and confirmation stops. Read-back checks both aliases.
- The [signed contracts report](TOOLS.md#reports-say-where-each-date-came-from)
  uses the same access policy for custom dates. It flags restricted or
  conflicting date evidence without naming protected fields.

**Settings and identity limits.** Regular reads and reports share settings
by account for up to five minutes. Permissions apply after the cache on
every request. A role change applies immediately, but an upstream field
change may take that long to appear. Schedule changes before reusing an
ID. Reusing the exact same ID, label and type for different data cannot
be detected. A concurrent change between validation and PUT is possible.

**Residual exposure.** The policy filters structured fields. Non-private notes,
non-private emails, descriptions, task text, permitted PDFs and even an approved
field can contain copied codes or amounts. Readers may see that text. Private
notes, private emails and private files stay excluded. Keep secrets out of free text,
limit upstream access and review the host's retention rules. Downgrading a
role cannot erase prior answers in a client. Full operators can read newly
defined visible fields. Review additions before putting sensitive data there.

## Per-person limits (remote server only)

A brake on loops, per signed-in person and per minute:

| Bucket | Limit | Counts |
|---|---|---|
| `read` | 300 | Every call that is not below, drafts and previews included |
| `write` | 20 | Direct writes, and confirms of a draft that writes |
| `text` | 5 | A Podium text or email that is sent: a confirmed `podium_send_message`, or the card's Send button |

A call over a limit does not run. The answer names the limit and asks to wait
about a minute, and a draft that was about to be confirmed stays valid until it
expires. Cloudflare counts per location, so this is not an exact quota. If a
limiter is missing or fails, the call goes on: access control does not depend
on it. The local server has no limits.

## Which profile for which client

| Client | Profile | Why |
|---|---|---|
| A desktop assistant used by office staff | `ops` | Creates tasks, notes and drafts for them |
| A chatbot, a scheduled summary, an experiment | `readonly` | Cannot change anything, whatever it is told |
| A narrow automation | `ops` with `OPS_MCP_ALLOWED_TOOLS` | Only the tools it needs |

Each client starts its own local process, so two entries with different
profiles can live side by side. See [CLIENTS.md](./CLIENTS.md).
