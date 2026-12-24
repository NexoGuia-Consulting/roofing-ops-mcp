# Job search

People name a job by its street, half of a street, a customer or a number, and
they misspell it. JobNimbus compares names and addresses as whole values, so a
search for "Birch" does not find "418 Birch Ln". `jobnimbus_search_jobs` covers
that gap in three steps, and always says which one answered.

## Input

| Field | Values |
|---|---|
| `query` | 2 to 160 characters. One digit is accepted with `field=number`. |
| `field` | `any` (default), `address`, `name`, `number` or `client` |
| `limit` | 1 to 20, default 5 |
| `from` | Offset within the matches, default 0 |

```json
{ "query": "418 Birch Ln", "field": "address" }
```

```json
{ "query": "4101", "field": "number" }
```

```json
{ "query": "Ferris Property Group", "field": "client" }
```

Start with the street alone, or paste a full US address. `any` also looks for
the query among clients, so "Hartley" finds both of Ellen Hartley's jobs. Job
numbers are always exact, and are given without `#`.

## The three steps

| `match_mode` | What it compares | Example |
|---|---|---|
| `exact_phrase` | The whole value, in JobNimbus | "418 Birch Ln" finds 418 Birch Ln |
| `partial_words` | Every word as the start of a word, among active jobs | "hartley birch", "9 Alder Court" |
| `approximate` | Streets spelled alike, among active jobs | "418 Burch Ln", "Willowbend" |

Each step runs only when the one before found nothing. `field=number` stops
after the first. `approximate` runs only for `any` and `address`.

### Partial words

Every word of the query must start some word of the job. Case is ignored and
street abbreviations are normalized, so "Court" matches "Ct".

A query that starts with a number needs it as the **house number**: "12 Oak"
does not match "45 Oak St Apt 12". The job's ZIP code also counts, and with
`field=any` so do its number and a number in the client's name. `field=client`
has no such rule.

### Approximate streets

When no job has all the words, the same list is compared with streets spelled
alike:

```json
{
  "query": "418 Burch Ln",
  "match_mode": "approximate",
  "match_note": "No job has these words as written. These jobs are on streets spelled alike, so they may not be the one meant: tell the user the address found and get a yes before using it.",
  "approximate_words": [{ "searched": "burch", "found": ["birch"] }],
  "total_matches": 1,
  "results": [
    {
      "jnid": "job-hartley-birch",
      "number": "4101",
      "name": "Hartley - 418 Birch Ln",
      "client": { "id": "contact-hartley", "name": "Ellen Hartley" }
    }
  ]
}
```

How far a word may be from the street depends on its length and on whether the
query gives a house number, which already narrows the street down:

| Edits allowed | 4 letters | 5 letters | 6 to 7 letters | 8 or more |
|---|---|---|---|---|
| With a house number | 1 | 1 | 2 | 2 |
| Street name only | none | 1 | 1 | 2 |

An edit is one letter added, removed, changed or swapped with its neighbor.

- Numbers are never approximate. Each must be in the street or be the ZIP code.
- Street types, directions and unit words are ignored, but at least one word
  must match the street name itself, and not only the city or the client.
- If no street is close word by word, neighboring words are compared as one:
  "Willowbend" finds "131 Willow Bend Dr".
- A job with no address is compared by its name, and the note says so.
- A query of more than 12 words is a sentence, not an address, and never gets
  here. The count leaves out the state, the ZIP and the country, and the city
  when it was read.
- Results are ordered by fewest edits, then by fewest missing street types,
  then by last update.

**An approximate match may be another street.** The assistant must tell the
user the address found and get a yes before using the job. That matters most
before a task, a note or a status change, which have no draft step.

## Full addresses

A pasted US address may end with a state, a ZIP code and a country. The search
reads those from the end: the 50 states, DC and Puerto Rico, as a code or a
name; a five-digit ZIP, with the last four digits of a ZIP+4 dropped; and US,
USA or United States. Each part is then compared with its own field. The whole
city must be the same, so Sampleville is not Sampleville Heights.

When the query names the state, a job in a different state is left out, in the
partial step and in the approximate step. The state never makes a job match by
itself: "OH" and "Sampleville, OH" do not find a job because it is in Ohio. A
job with no state recorded can still be returned, because nothing contradicts
the query.

Limits:

- A state with neither a comma nor the city before it is compared as an
  ordinary word, as in "5 Heron Point Road OH".
- A query needs a house number, a later number, or a street type after the
  first word. "St. Louis, MO" and "West Chester, PA" are not read as addresses.
- "5 Main St, New York" can also return a job at 5 Main St elsewhere in the
  state of New York.
- "12 Dayton St Dayton, OH" also returns 12 Dayton St in Columbus, OH, because
  there is no comma between the street and the city and the street matches both
  words.
- With the state written, a city with Point or Island must be split like the
  record: "Sand Point, ID" does not find a job in Sandpoint.
- Only US addresses are read this way.

## The list behind partial search

Steps two and three scan a compact list of active jobs, up to 30 pages, newest
created first. It is kept in memory for five minutes, one list per JobNimbus
account. With that cached list, a partial search costs two requests by default
(clients, then jobs) and one with `field=address`, without counting retries. A
failed load, and a load that ended on a cut page (JobNimbus returned fewer
rows than its count), are never kept, so the next search reads again. A load
that reached the page limit is kept with `complete: false`.

When the list is reused, `match_note` gives its age and warns that a job
created or changed since then may be missing. A job number or an exact address
always asks JobNimbus directly.

## Reading the result

- `total_matches` is JobNimbus's total, or `null` when it is unknown.
- `incomplete` and `incomplete_reasons` say whether a match may be missing:
  more pages, too many clients with that name, a list longer than the scan,
  or a page shorter than requested while JobNimbus's count says more rows
  exist.
- `matching_clients` describes the client side of the search, limited to 20
  clients. When it is incomplete, give a longer client name: paging through the
  jobs does not bring back the clients left out.
- An error is an error. It is never reported as "no matches".
