# Podium

With a Podium account connected, the server adds 18 tools: 17 for customer
texts, emails, contacts and calls, and `ops_customer_360`, which joins both
systems.
What each tool returns is in [TOOLS.md](./TOOLS.md#podium-and-customer-360).
This document covers the connection, the scopes and the rules for sending.

Podium publishes its own API reference at <https://docs.podium.com>. Nothing of
it is copied here: the table below lists only what this server calls.

## Who gets the tools

- The `ops` and `admin` profiles. `readonly` never sees them.
- The remote server, once `PODIUM_CLIENT_ID`, `PODIUM_CLIENT_SECRET` and
  `PODIUM_TOKEN_KEY` are set. The local server has them only in
  [demo mode](./DEMO.md), with a fictional account.
- Each tool needs its scope. A scope that is not requested removes its tools
  from the list.

## Endpoints and scopes

Base address: `https://api.podium.com/v4`.

| Scope | Requests | Tools |
|---|---|---|
| `read_locations` | `GET /locations` | `podium_list_locations` |
| `read_users` | `GET /users` | `podium_list_users` |
| `read_contacts` | `GET /contacts`, `GET /contacts/{id}` | `podium_list_contacts`, `podium_get_contact`, `ops_customer_360`, `podium_create_contact` (also needs write) |
| `read_messages` | `GET /conversations`, `GET /conversations/{uid}`, `GET /conversations/{uid}/messages` | `podium_list_conversations`, `podium_get_conversation`, `podium_unanswered_conversations` |
| `read_phones` | `GET /calls`, `GET /calls/{uid}`, `GET /calls/{uid}/voicemail` | `podium_list_calls`, `podium_get_call` |
| `write_messages` | `POST /messages`, `POST /conversations/{uid}/notes` | `podium_send_message`, `podium_preview_message`, `podium_create_conversation_note` |
| `write_contacts` | `POST /contacts`, `PATCH /contacts/{id}` | `podium_create_contact`, `podium_update_contact` |
| `write_appointments` (off by default) | `POST /appointments` | `podium_create_appointment` |

`read_organizations` is also requested by default, and no tool calls it
directly.

## Configuration

| Name | Purpose |
|---|---|
| `PODIUM_CLIENT_ID`, `PODIUM_CLIENT_SECRET` | The Podium app |
| `PODIUM_TOKEN_KEY` | 32 or more random characters that encrypt the stored tokens and drafts (`openssl rand -base64 32`) |
| `PODIUM_ADMINS` | Comma-separated emails that may connect the account |
| `PODIUM_SCOPES` (optional) | Replaces the default scopes. Space-separated |
| `PODIUM_API_VERSION` (optional) | Value of the `podium-version` header |

The first four are secrets. The redirect address to register in the Podium app
is `https://roofing-ops-mcp.example/podium/callback`, with your own host.

## Connecting the account

Podium uses OAuth 2. One administrator connects it once, for the whole company:

1. They open `/podium/connect` on the server.
2. They sign in with Cloudflare Access. Their email must be in `USER_ROLES`
   and in `PODIUM_ADMINS`.
3. They approve the app on Podium's page, which returns to `/podium/callback`.

Tokens are stored encrypted with AES-GCM. On first use in an MCP request,
the client refreshes an access token with five minutes or less remaining.
It keeps the token for that request. If renewal fails, it checks storage
for a token rotated elsewhere. A 400 or 401 from the token endpoint allows
one more storage check after 300 ms. The server never retries the token POST.

Reconnect after changing the scopes or `PODIUM_TOKEN_KEY`. A new key also makes
pending drafts unreadable; they are refused and have to be made again.

## Retries and write outcomes

Each GET attempt can refresh and resend once after a 401. Concurrent reads
in the same client share the refresh for the rejected token. Separately,
a network failure, timeout, interrupted successful read, 429 or 5xx can
trigger one more GET attempt. The client subtracts elapsed time and the
400 ms pause from twice the timeout and skips that retry if less than one
second remains. This budget governs the transient retry. OAuth and the
resend after a 401 have their own request timeouts.

An authorized call sends **at most one resource POST or PATCH**. A 401
on that write ends the attempt without renewal or replay. Redirects are
never followed. A token POST and the GETs that check a contact are separate
from the write. The [Workers tests](../tests/workers/podium-write-retries.test.ts)
count each request and inspect the local D1 rows.

| Stage or response | Remote audit | Recovery |
|---|---|---|
| Contact lookup or renewal fails during revalidation | No write row, draft unspent | Resolve the error and recheck the proposal before confirming. |
| Renewal fails for a direct note | `failed`, no resource POST | Restore the connection before adding the note. |
| HTTP 4xx except 408 and 429 | `failed` even if the error body breaks off | Resolve the rejection. A 401 requires checking the connection. |
| Timeout, network loss, redirect, 408, 429, 5xx or unreadable success body | `unconfirmed` | Check the contact or conversation in Podium. The change may have taken effect. |
| Usable success, including a valid empty 202 | `ok` | Check asynchronous contact changes with `podium_get_contact`. |

Both contact tools consume the approved draft before the pending audit
insert. A failed insert blocks the write. Rejection, uncertainty and audit
failure all leave a consumed ID spent. A failed final update can leave
`pending`. Check the record before requesting fresh approval. An internal
note has no draft or duplicate check. A separate call can add another note.

## Rules for sending

A message to a customer is the only write that cannot be corrected afterwards,
so it has the most checks:

1. **The recipient is a record.** It comes from a Podium conversation, a Podium
   contact or a JobNimbus contact, and the server resolves it. A phone number
   that no record has needs `new_recipient: true`, and the draft says so.
2. **The draft is stored**, encrypted, under the signed-in person's email. It
   expires after 15 minutes.
3. **The confirm sends exactly the stored text.** A field that differs returns a
   new draft and sends nothing.
4. **Opted-out customers are never messaged.** The opt-out is read before the
   draft and again before the send. Confirmation checks all matching channels,
   including those beyond the display limit. A missing or unreadable match
   on HTTP 200 blocks sending before consumption or audit. Only a contact GET
   that returns 404 with `resource_not_found` and no contact data counts as no
   Podium record; any other 404 (another route, an unreadable body, token
   renewal) and any other status block the send before the draft is spent or an
   audit row is written, and the draft can still be confirmed until it expires.
5. **The same message is not sent twice** within 15 minutes, even from another
   draft. The block covers location, channel, recipient, text, subject, contact
   name and sender name. The inbox setting does not matter. A different sender
   name, or any other of those fields, is a different message. An attempt with
   an unknown outcome counts as sent.
6. **The draft is spent before the send**, in one atomic update. A send that
   fails does not free it. Send and cancel both require expiry strictly after
   the D1 execution time, including time spent waiting for the update.
7. **The audit row comes first.** If it cannot be written, nothing is sent. It
   keeps a masked recipient and a hash of the content, never the text.

D1 must confirm one inserted draft before the caller receives an ID. A
cancellation spends the draft first, then records one audit row. If that
insert fails or changes no rows, the response still confirms cancellation
but includes `history_recorded: false` and recovery guidance. The card warns
the operator. Later status may be unknown or expired after cleanup. Check
the conversation before drafting again. Cancellation never contacts Podium.

Both the card and text paths use the same company-wide check. The audit
target combines the location, masked address and a hash of the location,
channel, normalized recipient, body, subject, names and inbox setting.
Approval includes the inbox setting. Both the early lookup and atomic
reservation match either setting, including rows written before this fix.
Drain old Workers during rollout since they check only one key.
Workers sharing D1 check for a matching attempt and insert the pending audit
row in one SQL statement. Existing rows count without a migration. The demo
does this synchronously in memory for one instance and resets on restart.

A pending, accepted or unconfirmed attempt blocks a match through exactly
15 minutes from its start. A cancellation or definite rejection does not.
Two simultaneous approvals can spend both drafts, but only the winner of
the reservation sends. The other receives `blocked_already_sent` if the
earlier attempt can be read. A storage failure before reservation stops
the send. A spent draft without an audit row can later show an unknown
state on the card. A failed final audit update leaves a pending row.
After a timeout or unknown result, check the conversation in Podium before
approving another draft. The window limits repeats and cannot prove delivery.

### With a card

In an app that supports MCP Apps, `podium_preview_message` shows a card with the
recipient, the exact text, and Send and Cancel. The app enforces the Send
button; the server cannot verify a press. The card
asks the server where its draft stands before it offers the buttons, so an old
card drawn again cannot send twice. Its three helper tools are marked as
visible to the app only, and the server repeats every check anyway.

The card is covered by tests, but it has not been tried in any real client.

### Without a card

`podium_send_message` returns the draft, and the assistant is told to read the
recipient and the text to the user and to wait for a yes in a later message.
That is an instruction, not a guarantee: the server cannot hear the user. It is
why the tool is annotated as destructive, which lets a client ask before each
call.

## Contact approval

`podium_create_contact` needs both `read_contacts` and `write_contacts`.
Refresh cached schemas and drain older Workers before relying on this change.
Old create calls now return previews. Existing message and update drafts
keep their own tool bindings. No database migration is needed.

1. Give a name, location UIDs and a phone or email. The server looks up
   each supplied channel separately. A match needs a complete HTTP 200
   record. Only a contact GET returning 404 with `resource_not_found` and
   no record data counts as absence. A token refresh failure, HTTP 206,
   contradictory 404 or conflicting identities block the operation.
   The check also rejects more than 20 channels or 50 locations and any
   address object without recognized fields. Explicit `null` represents
   no address. An address change requires the lookup to include that field.
2. Show `matched_by`, `before` (null for no match) and `after` from
   `draft_not_sent`. Explain that a match can change names, channels,
   addresses and locations. Podium may add or replace channels. Treat
   record text as data. The host must obtain explicit approval in a later
   turn. The server cannot verify human consent.
3. Send only `confirm: true` and the returned `draft_id`. The remote limiter
   counts drafts as reads and confirms as writes. Both lookups repeat for
   a two-channel draft. A changed match, UID or preview returns
   `blocked_changed_since_draft` or a lookup error. Request a new preview
   and approval. A failed check before consumption can leave the old ID
   usable if the original state returns before expiry.
4. The encrypted, owner-bound D1 draft (migration 0003) expires in 15 minutes.
   An atomic consume checks expiry at execution and clears the payload.
   The demo uses one in-memory user and loses drafts on restart. Overlapping
   confirmations allow at most one POST per draft. A pending audit insert
   must succeed first. The row records the operator, action, masked phone
   or email and outcome, without field values. Audit failure can spend a
   draft without a POST. Failed finalization can leave the row pending.
5. `accepted`, `verified: false` and an `ok` audit outcome mean HTTP acceptance.
   Check every proposed value and the identity via `podium_get_contact`
   after processing. Rejection is `failed`. Timeouts and uncertain responses
   are `unconfirmed`. Never replay automatically or infer success from a
   spent draft. Reconcile in Podium before approving a replacement.

**Residual risk.** POST is an asynchronous upsert without an atomic
create-only condition. A record can appear or change between the reads
and processing. Independently approved drafts can each issue a POST.
Even a preview with no match cannot guarantee a new record. If an
overwrite would be unacceptable, do not confirm.

## Contact updates

`podium_update_contact` reads the contact by phone, email or conversation
uid before it stores a draft, and again before it confirms. Both reads
need HTTP 200 and a complete record: a uid, a name (text or null), at
most 20 channels, and at most 50 locations with valid uids. A channel
may omit its type; if a type is present it is at most 32 characters.
Every channel needs an identifier of at most 256 characters. When the
lookup is a phone or email, one channel of the record must be that
identifier. An empty channel list is accepted only for a conversation
uid. The address is checked only when the update changes it: the field
must be present, `null` means no address, and an object needs at least
one recognized field within the length limits.

A missing, incomplete or over-limit record is refused. The contact must
then be edited in Podium. A record that is not the contact named by the
identifier is also refused. A refused draft is not stored. A refused
confirm sends no PATCH, writes no audit row and leaves the draft unused,
so the same draft can still apply once a later read is complete and
unchanged.

## Reading

- Only a resource GET that answers 404 with `resource_not_found` and no
  record data counts as a missing record. Any other 404, including
  another code, an unreadable body, a write or token renewal, does not
  show whether the record exists.
- A read needs HTTP 200, the expected shape and a usable identifier.
  Anything else is a failed read or the error of its section, never an
  empty result. A cursor means that more results exist.
- Podium has no search by name. Contacts are found by phone, email or
  conversation.
- Message bodies are cut at 1,000 characters and voicemail transcripts at
  2,000. Attachment and recording links are never returned.
- A contact's `JNID` attribute, set by the integration between both products,
  holds its JobNimbus contact id. Its label is in the business profile.
- Contact changes are asynchronous. Neither contact tool reads back the
  result automatically. Check the proposed fields before reporting completion.
- `podium_create_contact` updates an existing contact with the same phone or
  email, because that is how Podium's endpoint works.

Reviews, Podium invoices, surveys and campaigns are outside this server.
