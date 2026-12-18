# Connecting a client

A desktop client starts the server itself, as a local process over stdio. Build
once, and use absolute paths: a desktop app does not start in this folder.

```bash
pnpm install
pnpm build
```

In the examples, replace `/ABSOLUTE/PATH` with the folder that holds the
repository. To try the server without any account, use the `roofing-ops-demo`
entry. To share one server with a team, see
[REMOTE_DEPLOY.md](./REMOTE_DEPLOY.md).

| Entry name | Data | Profile | Tools |
|---|---|---|---|
| `roofing-ops-demo` | Fictional, in memory | `ops` | 52 |
| `roofing-ops-readonly` | Your JobNimbus account | `readonly` | 16 |
| `roofing-ops` | Your JobNimbus account | `ops` | 34 |

The Codex entries further down are named `roofing_ops` (readonly) and
`roofing_ops_write` (ops).

Each client starts its own process. Give each one the narrowest profile that
does its job: see [PERMISSIONS.md](./PERMISSIONS.md).

## Demo entry (no account needed)

The same block works in Claude Desktop (`claude_desktop_config.json`) and in
Cursor (`~/.cursor/mcp.json`, or `.cursor/mcp.json` in a project):

```json
{
  "mcpServers": {
    "roofing-ops-demo": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/roofing-ops-mcp/dist/index.js", "--demo"]
    }
  }
}
```

Claude Code:

```bash
claude mcp add roofing-ops-demo -- node /ABSOLUTE/PATH/roofing-ops-mcp/dist/index.js --demo
```

Use `node` and the built file here, **not `pnpm demo`**. pnpm writes its own
lines to standard output, which belongs to the MCP protocol, and the client
would fail to connect. More in [DEMO.md](./DEMO.md).

## The API key

The server reads `JOBNIMBUS_API_KEY` from its environment. Do not write the key
in a client's configuration file or in a command line.

**macOS Keychain (recommended).** Create a password item named
`roofing-ops-mcp-jobnimbus`, with your macOS user as the account and the API
key as the password. Then use `scripts/start-keychain.sh` as the command: it
reads the key when the server starts and never prints it.
`JOBNIMBUS_KEYCHAIN_SERVICE` and `JOBNIMBUS_KEYCHAIN_ACCOUNT` select another
item. To check the setup without reading the key:

```bash
./scripts/keychain-dry-check.sh
```

**Other systems.** Put the variable in the environment of the client with your
secret manager, or pass it through as shown below for Cursor.

## Claude Desktop and Cursor

```json
{
  "mcpServers": {
    "roofing-ops-readonly": {
      "command": "/ABSOLUTE/PATH/roofing-ops-mcp/scripts/start-keychain.sh",
      "env": { "OPS_MCP_PROFILE": "readonly" }
    },
    "roofing-ops": {
      "command": "/ABSOLUTE/PATH/roofing-ops-mcp/scripts/start-keychain.sh",
      "env": { "OPS_MCP_PROFILE": "ops" }
    }
  }
}
```

Cursor can pass a variable of its own environment instead of using the
Keychain:

```json
{
  "mcpServers": {
    "roofing-ops": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/roofing-ops-mcp/dist/index.js"],
      "env": {
        "OPS_MCP_PROFILE": "ops",
        "JOBNIMBUS_API_KEY": "${env:JOBNIMBUS_API_KEY}"
      }
    }
  }
}
```

## Claude Code

```bash
claude mcp add roofing-ops-readonly -- /ABSOLUTE/PATH/roofing-ops-mcp/scripts/start-keychain.sh
claude mcp add roofing-ops --env OPS_MCP_PROFILE=ops -- /ABSOLUTE/PATH/roofing-ops-mcp/scripts/start-keychain.sh
```

## Codex

In `~/.codex/config.toml`:

```toml
[mcp_servers.roofing_ops]
command = "/ABSOLUTE/PATH/roofing-ops-mcp/scripts/start-keychain.sh"
startup_timeout_sec = 10
tool_timeout_sec = 30
default_tools_approval_mode = "prompt"

[mcp_servers.roofing_ops.env]
OPS_MCP_PROFILE = "readonly"
```

A second entry for writes, only where it is wanted:

```toml
[mcp_servers.roofing_ops_write]
command = "/ABSOLUTE/PATH/roofing-ops-mcp/scripts/start-keychain.sh"
default_tools_approval_mode = "prompt"

[mcp_servers.roofing_ops_write.env]
OPS_MCP_PROFILE = "ops"
```

## Check the connection

Restart the client, then ask it to call `ops_connection_info`. It answers with
the profile, the version and the tools of this connection.

The server can also be checked without a client and without an account:

```bash
pnpm smoke         # readonly: 16 tools
pnpm smoke:ops     # ops: 34 tools
pnpm smoke:demo    # demo: 52 tools, and one read of each family
```

## If it does not connect

| Symptom | Likely cause |
|---|---|
| The client cannot find `node` | A desktop app does not read your shell's setup, so a Node version manager is invisible to it. Use the absolute path printed by `which node`. With the Keychain launcher, set `OPS_MCP_NODE_BIN` to that path in `env`. |
| "Cannot find module .../dist/index.js" | Run `pnpm build`. |
| It starts and fails at once, with an invalid JSON message | Something else writes to standard output. Do not start the server through `pnpm`. |
| "contains unknown tool(s)" | A name in `OPS_MCP_ALLOWED_TOOLS` is not a tool of this version. |
| Demo mode refuses to start | `JOBNIMBUS_API_KEY` is set in the client's environment. Remove it from that entry. |
| The old tool list is still shown | The client keeps the process running. Restart it after a build. |
