# OpenCode Integration Notes

This page records the current host-integration surface that `oc-codex-multi-auth` relies on. It is an integration reference, not a proposal narrative.

## Host surfaces

| Surface | Current behavior |
| --- | --- |
| OpenCode V1 provider plugin | `packages/core/index.ts` owns OAuth and the request pipeline. `packages/server/index.ts` supplies only Agent tools. |
| OpenCode V1 TUI plugin | `packages/tui/tui.ts` renders quota status and account details beside the prompt. |
| OpenCode V2 plugins | Core handles OAuth, routing, and status RPC. Server adds Agent tools and acquires Core automatically. The TUI client reads status from Core on the backend, without Server. |
| Installer | The CLI package registers Core by default on fresh installs, with Server and TUI opt-in where supported. It refreshes the package cache and does not run a daemon. |

## Required contracts

- Codex chat requests remain stateless: `store: false` plus `reasoning.encrypted_content`.
- Account credentials and runtime state stay under `~/.opencode`; OpenCode-owned configuration remains under `~/.config/opencode`.
- The OAuth callback listener uses localhost port `1455`.
- V2 status is exposed through the plugin RPC boundary so remote TUI clients do not read credential files.
- Model and provider catalogs remain owned by OpenCode; the CLI installs optional catalog entries and Core adapts supported Codex chat traffic.

## Compatibility checks

Before changing host integration code, run:

```bash
npm run typecheck
npx vitest run test/opencode-v2.test.ts test/opencode-v2-tui.test.ts test/tui-slot-lifecycle.test.ts
```

The maintainer architecture reference is [development/ARCHITECTURE.md](development/ARCHITECTURE.md).
