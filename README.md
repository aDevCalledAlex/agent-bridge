# Agent Bridge

Local Unix-socket bridge between live Antigravity conversations and live Claude Code sessions.

## Components

- `src/sidecar.ts` — Antigravity sidecar listening on `~/.local/state/agent-bridge/ag-relay.sock` (dir `0700`, socket `0600`, no TCP). Forwards validated messages to `agentapi send-message` without `--as-user`.
- `src/send.ts` — Generic sender with a Claude Code adapter that looks up live sessions by `sessionId` in `~/.claude/sessions/*.json`, checks PID liveness, writes one JSON line to the session's Unix socket, and reports `written`.

## Allowlist guardrail

`~/.local/state/agent-bridge/allowlist.json` lists conversation IDs that the sidecar is permitted to message (either `["<uuid>"]` or `{"conversation_ids": ["<uuid>"]}`).

The allowlist prevents misdirected messages and accidental wakeups. It is **not** a security boundary because any process running as Alex can edit files in `~/.local/state/agent-bridge/`. Agents must never edit `allowlist.json` themselves; only Alex maintains it.

## Enabling the sidecar

1. Merge to `main` and link `config/symlinks/gemini/sidecars/agent-bridge` into `~/.gemini/config/sidecars/agent-bridge` via `sym`.
2. Open Antigravity's **Automations / Sidecars** dashboard and enable **Agent Bridge Relay**.
3. Add target conversation UUID(s) to `~/.local/state/agent-bridge/allowlist.json`.
