# PROJECT KNOWLEDGE BASE

`oc-codex-multi-auth` is an OpenCode plugin: ChatGPT Plus/Pro OAuth, multi-account
rotation with health scoring and cooldowns, quota-aware Codex/GPT routing
(GPT-5.6/GPT-6/Daybreak responses-lite included), diagnostics and recovery tools.
`@ads/oc-codex-multi-auth-cli` ships the `oc-codex-multi-auth` binary: an installer
for OpenCode config plus a thin standalone CLI
(`doctor`, `status`, `list`, `limits`, `dashboard`, `health`, `diag`, `warm`,
`update`) — not a daemon.

- OpenCode V1 loads Core for OAuth and routing, Server for Agent tools, and TUI for the prompt quota panel.
- OpenCode V2 loads the `setup` hook on each package's plugin export — see OPENCODE V2 below.
- Runtime state stays local under `~/.opencode`; account pools are global by default, with per-project pools opt-in. Project-root detection walks up for markers (`.git`, `package.json`, `.opencode`, …) and stops at the home directory — `$HOME` itself is never a project; outside a project the global pool is used.

## STRUCTURE

```text
./
├── packages/
│   ├── core/       # backend OAuth/routing, shared runtime (lib/), rotation contract and example
│   ├── cli/        # installer, standalone commands, rotation validator, config templates
│   ├── server/     # Agent tools only
│   ├── tui/        # terminal commands and quota panel
│   └── desktop/    # OpenCode Desktop plugin; activates Core and adds the quota card
├── test/           # shared Vitest suites — see test/AGENTS.md
├── scripts/        # workspace build, audit and smoke helpers
├── docs/           # user docs; docs/development/ holds maintainer guides
├── skills/         # repo-local setup skill
├── assets/         # static assets
└── .codex-plugin/  # repository plugin metadata (version matches Server)
```

## WHERE TO LOOK

| Task | Location |
| --- | --- |
| Shared runtime | `packages/core/index-runtime.ts` — OAuth loader, request pipeline, metrics, recovery, `ToolContext` assembly |
| TUI quota status | `packages/tui/tui.ts`, Core `lib/tui-status.ts`, `lib/tui-quota-cache.ts`, `lib/codex-usage.ts` |
| OpenCode V2 adapter | Core `lib/opencode-v2.ts`, TUI `opencode-v2-tui.ts`, Desktop `index.ts` and `gui.tsx` |
| `codex-*` tools | `packages/server/tools/index.ts` registry + one factory file per tool |
| OAuth (PKCE, callback server, device/manual login) | `lib/auth/` |
| Account selection, health, cooldowns | `lib/accounts.ts`, `lib/accounts/`, `lib/rotation.ts`, `lib/health.ts`, `lib/parallel-probe.ts` |
| Account storage (V3 JSON, keychain, locks, refresh coordination) | `lib/storage.ts`, `lib/storage/` |
| Request transform, SSE, retries | `lib/request/` and `lib/request/helpers/` |
| Model families + prompt templates | `lib/prompts/` |
| Plugin config + env overrides | `lib/config.ts`, `lib/schemas.ts` |
| Session recovery | `lib/recovery.ts`, `lib/recovery/` |
| Installer + standalone CLI | `packages/cli/scripts/install-oc-codex-multi-auth.js` delegates to `install-oc-codex-multi-auth-core.js`; templates in `packages/cli/config/` |
| Custom rotation | Core exports `./rotation` and ships `packages/core/assets/rotation/my-policy.mjs`; CLI owns `packages/cli/scripts/rotation-validate.js` |
| Maintainer architecture | `docs/development/ARCHITECTURE.md`; user-facing: `docs/architecture.md` |

## OPENCODE V2

V2 loads each plugin package via `setup`, not the V1 `server` hook. Core binds OAuth,
routing, and status via `lib/opencode-v2.ts`; it can be configured alone or
activated automatically by the Server and Desktop plugins. Server adds Agent tools;
Desktop adds the quota card. TUI is a client of Core on the backend and does not
require Server. A per-location lease shares the Core runtime and preserves its
storage scope across plugin unloads and registration handoffs.

- The adapter reroutes only supported OpenAI chat models through a distinct `aisdk:` package identity (`lib/opencode-v2-provider.ts`), then installs chat-only `aisdk` hooks that re-add the stateless contract (`store: false`, `reasoning.encrypted_content`, `opencode/<version>` UA) and strip server-side references (`previousResponseId`, `conversation`) that the Codex backend rejects. Provider defaults and non-chat protocols stay native. On OpenCode 2.2.7+, Codex images use the native `openai/images` entrypoint and the host's selected subscription credential, not the chat pool's fetch/body transforms.
- Quota/accounts status reaches TUIs over `CodexStatusRpc.status` — a remote TUI never touches credential files.
- Codex chat routing stays inert until a pool-only account or a recognized Codex OAuth connection exists; an explicitly selected API key or unrelated OAuth keeps its native contract.

## CONVENTIONS

- ESM only (`"type": "module"`), Node `>=22.19.0`. Internal imports use `.js` specifiers so `dist/` resolves under Node ESM.
- ESLint flat config: `no-explicit-any` is an error; unused args take a `_` prefix; floating/misused promises are errors. Test files are relaxed (see `eslint.config.js`).
- No lib-wide barrel: import the focused module directly. `lib/accounts.ts`, `lib/storage.ts`, and `lib/recovery.ts` are domain facades that keep their subdirectory's pre-split import surface stable.
- Stateless Codex contract on every request: `store: false` plus the `reasoning.encrypted_content` include.
- Responses-lite models (GPT-6.1 Sol/Terra, GPT-6 Astra/Sol/Luna, Daybreak, GPT-5.6 Sol/Terra/Luna) get lite body shaping and default client identity `opencode`; other models default to `codex_cli_rs`.
- Boolean env overrides are truthy only for the literal `"1"` — never `"true"`/`"yes"`.
- Credential writes are atomic: 0600 temp file (POSIX mode bits only — Windows uses profile ACLs), fsync, rename, parent-dir fsync. A refresh committed upstream but not yet saved to the pool is journaled in a `<accounts-file>.refresh.pending.<hash>` file (one per consumed token; legacy unsuffixed `.refresh.pending` still replayed) beside the accounts file and applied on the next load.
- OS keychain backend is opt-in (`CODEX_KEYCHAIN=1`) and holds the same V3 JSON blob; any keychain failure falls back to the JSON path — never delete the JSON copy on a keychain error. On `win32`, Credential Manager's blob-size cap means oversized pools are size-checked and stay on the JSON path.

## ANTI-PATTERNS

- Do not edit `dist/` or `tmp*` directories.
- No `as any`, `@ts-ignore`, or `@ts-expect-error`.
- No public security issues — see `SECURITY.md`.
- No hardcoded ports. The only permitted one is the registered OAuth callback port `1455`, via `lib/oauth-constants.ts`.
- Do not remove `store: false` or `reasoning.encrypted_content` from the request path or shipped config templates.
- Do not expose account emails, access/refresh tokens, or raw prompt/response bodies in diagnostics, tool output, or logs.
- Do not run the installer to repair a developer machine's config — it writes that machine's real OpenCode config. `update` can also change an existing managed Desktop specifier; test both against isolated config and cache directories.
- Do not identify a plugin entry by the spelling of its last path segment — resolve what it points at. A path outside package-manager output (`node_modules`, the versioned OpenCode package cache) belongs to whoever wrote it and is never rewritten or removed.
- `oc-chatgpt-multi-auth` is the retired name — reference it only in migration/cleanup logic.

## COMMANDS

```bash
npm run build            # clean dist + tsc + emit oauth-success.html
npm run build:desktop    # build core and the optional desktop package
npm run typecheck        # tsc --noEmit
npm run lint             # eslint .ts + scripts/*.js
npm test                 # vitest run
npm run test:coverage    # vitest run --coverage (per-file floors)
npm run audit:ci         # prod audit + dev allowlist
npx vitest run test/<name>.test.ts   # one suite
```

The installer writes real OpenCode configuration for whoever runs it:

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest          # Core only on a fresh install
npx -y @ads/oc-codex-multi-auth-cli@latest --full   # also install the explicit model catalog
npx -y @ads/oc-codex-multi-auth-cli@latest update   # refresh cache and switch a managed Desktop channel if needed
```

`--server` and `--tui` opt in to the additional packages where supported.
`--desktop` requires `--v2` and opts into the Desktop plugin in `opencode.json`'s
`plugins` array. It does not install the app or enable Server or TUI. Existing
managed Desktop entries follow the host: `latest` for Rune V2.6+, `electron`
for older V2. Preserve custom registrations. Both release tracks use the same
server/RPC code; the GUI npm exports differ. See `packages/desktop/README.md`.
Other modes include `--modern` (compact config), `--legacy` (explicit-only),
`--plugin-only`, `--dry-run`, and `--no-cache-clear`. The installer migrates
existing managed registrations and leaves local checkout paths alone.

## NOTES

- OAuth redirect `http://localhost:1455/auth/callback`; the callback server binds both `127.0.0.1` and `[::1]` on port 1455 (IPv6 bind failure is tolerated when IPv4 works).
- State files: plugin config `~/.opencode/openai-codex-auth-config.json`; per-project accounts `~/.opencode/projects/<project-key>/oc-codex-multi-auth-accounts.json`; global accounts `~/.opencode/oc-codex-multi-auth-accounts.json`; flagged accounts, credential snapshots (`backups/codex-credential-snapshot-*`), pending-rotation journals (`<accounts-file>.refresh.pending.<hash>`), and quota-notification state sit beside the active accounts file; request logs `~/.opencode/logs/codex-plugin/` when enabled.
- Model catalog: 15 modern bases / 84 variants; legacy template ships 84 explicit entries. Routed but unshipped (add by hand): `gpt-daybreak-blue-latest`, `gpt-daybreak-red-latest`, `gpt-5.6-cyber`. Daybreak on a mainline model: `<model>-daybreak` (or the `cyberAccessProgram` option) sends `access_programs.cyber`; pools key it as `<model>-daybreak`, fallbacks are off, and a silent `standard` downgrade rotates to the next account (`lib/request/helpers/cyber-access.ts`). Retired but still resolved/falling back: `gpt-5.4-mini`, `gpt-5-codex`, `gpt-5.1-codex`, `gpt-5.1-codex-max`, `gpt-5.1-codex-mini`.
- Prompt templates sync from Codex CLI GitHub releases with ETag caching; catalog instructions come from `model_messages.instructions_template` when `base_instructions` is empty; `BUNDLED_CODEX_INSTRUCTIONS` (`lib/prompts/codex-instructions.ts`) is the offline last resort.
- 5xx server errors rotate accounts with the same health penalty as network errors; RFC 8594 deprecation headers are logged as warnings.
