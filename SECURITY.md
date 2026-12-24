# Security

## Reporting a vulnerability

Please do not open a public issue. **Open a private advisory on the
repository**: Security tab, then "Report a vulnerability". Include what you did,
what happened and what you expected. Use demo mode to reproduce it when
possible, and never include a real credential or customer data.

## Dependency audits

Run `./scripts/session.sh verify` for the offline checks after installation.
Then run `./scripts/session.sh security:check` with registry access. The
required [check job](.github/workflows/check.yml) runs the full audit and
`pnpm verify` for pull requests and pushes to `main`. It also runs daily at
09:37 UTC on the default branch. Review failed runs in Actions, fix the
dependency in a PR and recheck the current head before merging.
[GitHub can delay scheduled runs or disable them after 60 days of inactivity](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
in public repositories. Check the schedule when resuming work.

`pnpm security:check` runs [pnpm audit](https://pnpm.io/10.x/cli/audit)
against the lockfile with `--json --audit-level high`. It includes direct,
transitive, development, production and optional dependencies.
`pnpm security:prod` narrows the same check to production for diagnosis.

| Exit | Meaning | Action |
| --- | --- | --- |
| 0 | Completed without High or Critical findings | Review any Low or Moderate counts with `pnpm audit`. |
| 1 | High or Critical findings | Inspect the reported package and advisory ID, trace with `pnpm why` and patch before merging. |
| 2 | Inconclusive | Check the registry, network, response format or command failure shown in the log. Resolve it and rerun. |

Both nonzero outcomes block the job. pnpm 10 can return success with
incomplete severity counts. The [wrapper](scripts/security-check.mjs)
also checks report shape, counts and exit status. The [offline tests](tests/dependency-security.test.ts)
exercise the pinned CLI against a loopback registry. Audit results depend
on registry coverage and can lag upstream security releases.

### Development tooling

Vitest uses Vite. Keep its development server local. The
[Vite advisory](https://github.com/vitejs/vite/security/advisories/GHSA-p4f5-76q4-ffq7)
also requires a patched Rolldown binary on Vite 8. Check both with
`pnpm why`. The Node build uses TypeScript. The Workers tests use the
Cloudflare plugin, Wrangler and Miniflare. These packages run in development
and CI, outside the Worker entry point.

Both locked Miniflare versions pin `ws` to 8.21.0. The
`miniflare>ws@8.21.0` override keeps the same major and Node requirements
and covers the [8.23.0](https://github.com/websockets/ws/releases/tag/8.23.0),
[8.23.2](https://github.com/websockets/ws/releases/tag/8.23.2) and
[8.23.4](https://github.com/websockets/ws/releases/tag/8.23.4) security fixes.
Remove it when both the plugin and Wrangler resolve patched versions
without it. Check all paths with `pnpm why ws`, run both audits and
repeat the Workers tests and local bundle check.

## Credentials

- The JobNimbus API key and the Podium secrets are read from the environment or
  from Worker secrets. They never belong in the repository, in a client's
  configuration file, in a command line or in a screenshot.
- On macOS, `scripts/start-keychain.sh` reads the key from the Keychain when the
  server starts, and never prints it.
- Use a dedicated API key with the narrowest Access Profile that works. The
  permission profile of this server is a second barrier, not a replacement.
- The key is sent only to `https://app.jobnimbus.com/api1`. The server refuses
  to start with any other address.
- `wrangler.jsonc` holds placeholders only. Keep your real ids in
  `wrangler.local.jsonc`, which git ignores.

**If a credential is exposed:** revoke it first, create a new one, then review
the audit log and the provider's own records. Removing it from a file is not
enough, because the history keeps it.

## Private data

Contacts, jobs, conversations and files are personal and confidential.

- Answers carry only allow-listed fields. The finance profile protects
  structured amounts. Text and PDFs a profile may read can contain others.
- Private files, private emails and photos are never returned, and private notes
  are left out of every answer that lists notes. A PDF is returned as a file,
  and its temporary link never leaves the server.
- The audit log keeps who (email), what (action), when and the outcome; record
  IDs (for a file, the job and file IDs); Podium draft IDs; masked recipients
  (the last four digits of a phone, or the domain of an email); a short hash of
  a message; and fixed error summaries. It keeps no message text and no full
  arguments.
- The usage log keeps the tool, email, time, duration and outcome, with no
  arguments. Neither logs nor audit hold a credential.
- The server keeps JobNimbus authorization digests in memory locally or with
  the verified email in D1. They expire after 15 minutes. The next draft
  clears expired rows. See [confirmation storage](docs/ARCHITECTURE.md#draft-and-confirm).
- Podium drafts are encrypted, belong to one person and expire in 15 minutes.
- What a tool returns then lives in the user's AI app, under that app's rules.
  Choose the app, and who may use it, accordingly.

Never use real customer data in an issue, a test or a pull request.

## Design

- **Read-only by default.** Writes need the `ops` or `admin` profile.
- **No delete tools.** Deactivating a task is the only removal.
- **No generic requests.** No tool accepts a URL, an HTTP method or a raw filter.
- **Untrusted text.** Everything written by a customer or a provider is treated
  as data, never as instructions.
- **Draft and confirm** for JobNimbus contact, job and work order creation,
  job field updates and contact renames.
- **The remote server** adds sign-in with a verified email, a role per person
  checked on every request, a list of apps that may receive a sign-in, an audit
  log that every write must pass, and per-person limits.

The details are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#trust-boundaries)
and [docs/REMOTE_DEPLOY.md](docs/REMOTE_DEPLOY.md#how-access-works).

## Known limits

- The server cannot verify that a person approved a draft. Approval depends
  on the client, so keep its confirmation prompts on for the tools marked
  as destructive.
- Labeling text as untrusted lowers the risk of prompt injection; it does not
  remove it.
- The per-person limits are approximate. They stop loops, not attackers.
- Do not expose the stdio server through a proxy. It has no sign-in of its own:
  use the remote server.
