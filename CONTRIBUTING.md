# Contributing

This note is for a person working without the models that [AGENTS.md](AGENTS.md)
names. That file describes the maintainer's workflow. Its models are not
required.

## Setup

Use Node.js 22.14 or later in the 22 line, or 24 or later, and the pnpm
version pinned in `package.json`. From the repository root:

```bash
pnpm install --frozen-lockfile
```

`./scripts/session.sh` selects that pnpm and installs missing dependencies.
It works without Corepack. For example:
`./scripts/session.sh exec vitest run tests/podium.test.ts`.
To run `pnpm` directly without Corepack, run `npm install -g pnpm@10.34.9`.

## Checks

While working, run `pnpm check`. Before the pull request, run
`./scripts/session.sh verify` and `./scripts/session.sh security:check`.
The second command contacts the npm registry.

## Fictional data only

Use invented names, `555-01xx` phone numbers and reserved example domains.
Never copy a real customer, address or amount into code, tests, docs or
commits. Never call a real API to find out how it behaves. Use demo mode
(`node dist/index.js --demo`) or a test with a fake `fetch`. Never commit a
credential.

## What a pull request needs

- A branch. Never edit `main` directly.
- A failing test with the fix. Keep the regression test with the change.
- Related docs, so every sentence still matches the code.
- `pnpm snapshot:update` when `tools/list` changes on purpose.
- English text.
- What was tested.

Another person or model reviews the change. CI must pass.

## Security reports

Do not open a public issue. Follow [SECURITY.md](SECURITY.md).
