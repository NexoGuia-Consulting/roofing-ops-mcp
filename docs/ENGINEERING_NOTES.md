# Engineering notes

One short section per decision: what was chosen, why, and what it costs.

- [Draft, then confirm](#draft-then-confirm)
- [A partial read is never empty](#a-partial-read-is-never-empty)
- [Unconfirmed is an outcome](#unconfirmed-is-an-outcome)
- [Record text is untrusted](#record-text-is-untrusted)
- [Profiles change the tool list](#profiles-change-the-tool-list)
- [What fails closed and what fails open](#what-fails-closed-and-what-fails-open)
- [The token budget](#the-token-budget)
- [The tool list is cached](#the-tool-list-is-cached)
- [Catalog changes are evaluated](#catalog-changes-are-evaluated)
- [One file per company](#one-file-per-company)
- [The demo lives at the HTTP level](#the-demo-lives-at-the-http-level)
- [Two protocol eras, one server](#two-protocol-eras-one-server)
- [JobNimbus in practice](#jobnimbus-in-practice)
- [Podium in practice](#podium-in-practice)

## Draft, then confirm

A model that writes directly turns one misunderstanding into a wrong record, and
asking it to "check with the user first" is only a wish. So the server makes the
first call harmless: it returns the exact change and a `draft_id`, and only a
second call with that id writes.

Two concurrent JobNimbus confirmations can read identical records and both
pass a content check. Each draft therefore gets a random ID component and a
15-minute authorization. The server recomputes the change and consumes the
matching authorization before writing. Local servers keep it in memory.
Workers share one D1 table. Podium keeps its own encrypted drafts.

This costs a storage operation on confirmation. A crash can spend a draft
without sending it. Checking the provider before seeking fresh approval is
safer than automatically repeating a write with an unknown result. See the
[reservation and recovery rules](ARCHITECTURE.md#draft-and-confirm).
Simple writes such as tasks and notes still go directly.

## A partial read is never empty

"There are no overdue tasks" and "the task list could not be read" lead to
opposite decisions, and a model will happily report the second as the first if
both look like `[]`. Every list carries `complete` or `incomplete` with its
reasons. A failed section has the status `error` and no list at all. A scan that
reaches its limit says that its totals are a lower bound. A date that had to be
inferred names its source, and what could not be dated goes to `needs_review`
instead of being dropped.

*Cost:* longer answers, and instructions that tell the model to read those
fields.

## Unconfirmed is an outcome

A write can be accepted, refused or left with an unknown outcome. A timeout
cannot tell us whether the other side applied it. Only reads can be retried.
An unknown outcome is reported as unconfirmed, with the advice to read the
record first. For texts, an attempt with an unknown result counts as sent for 15
minutes, because a customer who gets the same message twice is worse than one
who waits. The block covers the same message (location, channel, recipient,
text, subject, contact name and sender name).

For Podium, losing a success body can leave the outcome unknown. Losing
the diagnostic text after an explicit rejection such as HTTP 401 still
leaves a rejection. The [offline matrix](../tests/workers/podium-write-retries.test.ts)
checks the client answer, persisted outcome and outbound calls separately.
One audit row alone could hide a replay inside the audited operation.

## Record text is untrusted

Anyone can text the office, and that text ends up in a model's context next to
tools that write. The server assumes that some of it will try to give orders:

- no tool takes a URL, an HTTP method, a field list or a raw filter, so there is
  no generic request to be talked into;
- a text goes only to a recipient that a record already has, unless the user
  says that the person is new;
- answers label customer text as data, and provider errors become fixed
  sentences;
- files come back as a PDF and never as a link, because the link works for
  anyone who has it.

*Cost:* some flexibility. A question outside the tools gets "I cannot do that"
and not a clever request.

## Profiles change the tool list

A tool that a connection may not use is not registered, instead of being listed
and then refused. The model cannot try it, plan around it or be persuaded to use
it, and the list is shorter. The profile is checked on every request, so removing
a person takes effect at once and no token has to be revoked.

## What fails closed and what fails open

If the audit log cannot be written, the write does not happen. If the duplicate
check cannot finish, the record is not created. If the role map is malformed,
nobody gets in. On the other hand, a lost usage row or a missing rate limiter
does not stop anyone. The line is drawn by what each piece protects: customer
data and accountability fail closed, observation and brakes fail open.

## The token budget

A client that loads the whole catalog pays for it in every conversation, before
anyone asks anything. Some clients load tool definitions on demand.
Descriptions aim at 600 characters and may never pass 1,024.
Similar reads are one tool with a `kind` parameter. The snapshot pins the contract.
The current `pnpm eval:size` estimates are below. The historical
[evaluation baseline](../evals/README.md#catalog-size) stays fixed for comparison.

| Catalog | Tools the model sees | Estimated tokens |
|---|---|---|
| `readonly` | 16 | 6,707 |
| `ops` | 34 | 16,324 |
| `ops` with Podium | 49 | 22,496 |

Three more tools belong to the message card and are hidden from the model, which
is why the demo lists 52. Answers follow the same idea: small default pages,
which differ by tool, counts without lists through `limit=0` where the tool
accepts it, and details only on request.

## The tool list is cached

The remote server is stateless and builds a server per request, on a plan that
allows 10 ms of CPU. Converting every schema to JSON Schema each time would be
wasted work, since the answer rarely changes. So the finished `tools/list`
answer is kept per isolate, keyed by profile, tools and Podium scopes. The key must contain everything
that changes the list, and a test checks that two different connections never
share an answer.

## Catalog changes are evaluated

A better description on paper may make a model choose worse. The harness in
[`evals/`](../evals/README.md) gives a model 43 requests in office language and
a stub that answers from invented records, then grades which tools it called and
with which arguments. A change is adopted only if no tier passes fewer tasks,
parameter errors do not grow and no single task loses two or more runs. A change
that is short by one pass gets a second round. Tokens and time are reported but
never decide. The rule was written in code, so that a
result cannot be argued with afterwards. One model's result with this
harness is in the [measured baseline](../evals/README.md#measured-baseline-tier-s);
it is not an adoption decision.

*Cost:* runs take time, and a stub cannot show every refusal of the real
server. Every call is checked against the published input schema. A task's
checks reject only the conditions written in it. Tasks s02, s08, s25 and
s48 also check rules that a schema cannot express: exactly one of two
arguments, the returned next page, and compatible filters. Other refusals
of the real server are not covered.

## One file per company

Status names, the follow-up rule, writable fields and open file types are
business decisions, the kind that spreads through a code base one condition at a
time. Here they are one typed constant, checked when it loads. The server
reads the rest, such as workflows, statuses and users, from the account itself.

*Cost:* changing a rule needs a release. That is deliberate: the catalog that a
client sees depends on it, and a catalog should change in a commit.

## The demo lives at the HTTP level

The easy demo replaces each tool with a canned answer, and then proves nothing.
This one replaces only `fetch`: an in-memory JobNimbus and Podium answer the same
requests, so search, drafts, duplicate checks, sanitizers and reports are the
real code. It understands only the requests the server makes, and refuses the
rest with an error, so a new query cannot pass quietly with a wrong answer.

*Cost:* a fake API to maintain, and a risk of believing it. It encodes our
understanding of two services, so it cannot discover that we are wrong. See
[what the demo does not prove](./DEMO.md#what-the-demo-does-not-prove).

## Two protocol eras, one server

Clients do not update on the same day. The remote server answers the 2026-07-28
protocol and the earlier ones on the same address, after the same identity and
profile checks. The SDK decides which one a request belongs to, so there is no
second opinion to keep in step. Only a request that reaches protocol dispatch
writes the log line that shows which version each client still uses. A request
refused earlier (sign-in, role, server configuration) writes none. That line
is what is needed to retire the old path one day.

## JobNimbus in practice

General behavior that shaped the code, useful to anyone who integrates with it:

- The list endpoints accept an Elasticsearch-style `filter`, but
  `match_phrase` compares whole values. "Birch" does not find "418 Birch Ln",
  which is why the server has its own partial search.
- Notes, emails and status changes are all activities. Notes are created with
  `POST /activities`; there is no `/notes` endpoint.
- A mention is the text `@FirstLast` inside a note, not a field.
- Owners come as ids without names, so names need the user directory, including
  people who have left.
- There is no "signed" date. It has to be rebuilt from the status history.
- Tasks have a start and no deadline. "Overdue" is a definition, so the answer
  states it.
- A download answers with a redirect to a link that needs no sign-in for 15
  minutes. It must be followed on the server and never shown.
- A key inherits an Access Profile. A 403 usually means the profile and not the
  key.

## Podium in practice

- Contacts cannot be searched by name, only by phone, email or conversation.
- The messages endpoint does not accept a `limit`. The cursor starts after the
  whole page, so showing part of a page must not offer that cursor.
- `POST /contacts` updates an existing contact with the same phone or email.
- Contact changes are applied a moment after they are accepted, so they have to
  be read back.
- An accepted message is not a delivered one. Failed deliveries appear later, in
  the conversation.
- A refresh can return a new refresh token, and the newest one must be kept. Two
  requests that refresh at the same time need a rule, or one of them loses the
  connection.
