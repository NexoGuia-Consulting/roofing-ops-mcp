# Security

## Reporting a vulnerability

Please do not open a public issue. **Open a private advisory on the
repository**: Security tab, then "Report a vulnerability". Include what you did,
what happened and what you expected. Use demo mode to reproduce it when
possible, and never include a real credential or customer data.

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

- Answers carry only allow-listed fields, and amounts need a profile with
  finance access.
- Private files and photos are never returned. A PDF is returned as a file, and
  its temporary link never leaves the server.
- Logs and the audit trail hold no message text, no tool arguments and no
  customer data. Recipients are masked.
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
