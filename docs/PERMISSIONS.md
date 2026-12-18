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

## Amounts and custom fields

- The finance tools are not on `readonly`, because amounts and commissions are
  sensitive. Tools shared by every profile refuse the parts that need them:
  `include: ["financials"]`, `include_value`, and the invoice and payment
  sections of the recent activity.
- Custom fields are shown on every profile, whatever they hold. The business
  profile can hide a field by its label (`customFields.hiddenLabels`).
- Emails are readable on every profile, even when one mentions an amount.
  Private emails are left out everywhere.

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
