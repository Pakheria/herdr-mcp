# Contributing

## Ground rules

- Zero runtime dependencies. Node.js standard library only. A pull request that adds a dependency to `package.json` needs a written justification in the description.
- Two files stay two files unless a third has an unavoidable reason. No folders, no build step, no transpiler.
- Match the existing style: ES modules, 2-space indent, single quotes, arrow consts, compact guards on one line.
- Keep the MCP surface honest. If a tool's behaviour changes, the `description` and `inputSchema` in `TOOLS` change in the same commit.

## Setup

```sh
git clone https://github.com/Pakheria/herdr-mcp
cd herdr-mcp
cp .env.example .env   # then set the three required values, 16+ chars each
```

`hc` must be on `PATH` for anything beyond syntax checks.

## Before you open a pull request

```sh
npm run check          # node --check on both files
```

Then exercise it against a real client:

```sh
set -a; . ./.env; set +a
PORT=8792 node server.mjs
curl -sS -i http://127.0.0.1:8792/mcp -X POST \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'
```

Expect `401` with a `WWW-Authenticate: Bearer resource_metadata=...` header. Any change to OAuth must be verified through a full authorize + token exchange, not by inspection.

## What a good change looks like

- One concern per commit, with the failure mode it fixes in the message.
- Protocol changes cite the spec section they implement.
- Security-relevant changes state the attack they close.

## What will be rejected

- Abstractions added for a single call site.
- Config flags for behaviour nobody asked to configure.
- Reformatted unrelated lines.
- Widening the redirect allowlist in `oauth.mjs`, or making it configurable.
- Any change that weakens the PKCE, timing-safe comparison, or hashed-at-rest token handling.

## Reporting bugs

Open an issue with: Node version, `node --version`, the exact request or tool call, the observed response, and the expected response. Vulnerabilities go to [SECURITY.md](SECURITY.md), not the issue tracker.
