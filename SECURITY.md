# Security Policy

## Reporting a vulnerability

Do not open a public issue for a vulnerability. Report it privately through GitHub Security Advisories on the repository, or by direct message to the maintainer listed there.

Include: affected file and line, a reproduction, and the impact you observed. You will get an acknowledgement, a fix or a written refusal with reasoning, and credit unless you ask otherwise.

## Threat model

`herdr-mcp` is a single-owner remote control plane for the `herdr` CLI. It is not multi-tenant and has no user accounts.

In scope:

- Bypass of the owner password gate at `/authorize`.
- PKCE downgrade or verifier bypass at `/token`.
- Redirect URI bypass leading to code or token exfiltration.
- Token forgery, replay past expiry, or reuse of a rotated client secret.
- Injection into `hc` invocations (argument or path smuggling).
- Disclosure of credentials through `state.json`, logs, or error responses.

Out of scope:

- **Arbitrary command execution by an authenticated client.** `herdr_exec` and `herdr_run` are the product. A valid bearer token is equivalent to shell access on the host. Gate access with the owner password and network controls.
- Missing TLS. The server binds `127.0.0.1` and expects a TLS-terminating proxy in front.
- Denial of service from a client you approved.
- Anything reachable only after an attacker already has your `OAUTH_CLIENT_SECRET`, `APPROVE_PASSWORD`, or a live access token.

## Hardening checklist for operators

1. Generate `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, and `APPROVE_PASSWORD` with a CSPRNG, 32+ chars. The server rejects anything under 16.
2. Keep `state.json` at mode `0600` and out of version control. Deleting it revokes every issued token.
3. Terminate TLS at a proxy you control and keep the upstream on loopback.
4. Run the server as an unprivileged user that only has the `herdr` access you intend to expose.
5. Rotate `APPROVE_PASSWORD` when a client should no longer be able to link. Existing tokens survive until expiry; delete `state.json` to cut them immediately.
6. Review the stdout log if you suspect misuse: every tool call, registration, and token exchange is recorded with a timestamp.
