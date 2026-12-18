---
name: oc-codex-setup
description: Install or refresh oc-codex-multi-auth in OpenCode, choose the right config mode, and verify Codex OAuth with ChatGPT Plus or Pro access.
---

# oc-codex-setup

Use this skill when the user wants to install, reinstall, upgrade, or troubleshoot `oc-codex-multi-auth` in OpenCode. Requires Node >= 22.19.

## Happy path

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest          # 1. install (default: Core only, provider.openai preserved)
opencode auth login                               # 2. pick a "Codex OAuth" method and sign in
npx -y @ads/oc-codex-multi-auth-cli@latest doctor   # 3. verify
```

The CLI package supplies the installer and the `oc-codex-multi-auth` binary. Do not register the CLI as a plugin. On a fresh install, it registers the Core backend without touching `provider.openai`. Use `--server` for AI account tools and `--tui` for terminal commands and quota status. Existing managed registrations are migrated to the split packages; user-owned checkout paths are kept as written.

## Config modes (choose at most one)

| Flag | When to use |
| --- | --- |
| _(none)_ / `--plugin-only` | User already manages `provider.openai` (default) |
| `--modern` | Compact catalog: 15 base OAuth model families + variant presets |
| `--full` | Compact bases plus 84 explicit selector IDs (e.g. `openai/gpt-5.5-medium`, `openai/gpt-6.2-astra-high`) |
| `--legacy` | 84 explicit model IDs only, for OpenCode versions without variant support |
| `--v2` | Register for OpenCode V2 (`plugins` entry; plugin-only) |

`--v2` cannot combine with a catalog mode; it refuses an existing `opencode.jsonc` or V1 `plugin` entries. Other installer flags: `--dry-run`, `--no-cache-clear`, `--version`, `--help`.

### Optional Desktop quota card (V2 only)

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest --v2 --desktop
```

Use this only when the user wants the Desktop quota card. `--desktop` requires `--v2` and registers the appropriate Desktop channel in the global `plugins` array: Rune for OpenCode Desktop 2.6.x, `@electron` for earlier V2. It does not install the app or enable Server or TUI. A fresh `--v2` install without opt-ins registers only Core; rerunning it switches an existing managed Desktop entry if needed but preserves custom entries. If detection is ambiguous, use the app version with `OPENCODE_DESKTOP_VERSION`.

## Refresh packages and align the Desktop channel

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest update   # clears the managed cache and switches an existing managed Desktop channel if needed
```

`update` leaves other OpenCode settings intact. Prefer it over re-running the installer when the goal is just a fresh package cache or a Desktop channel switch.

## Verify

```bash
# modern/--full selectors use base + variant:
opencode run "Explain this repository" --model=openai/gpt-5.5 --variant=medium
opencode run "Explain this repository" --model=openai/gpt-6-astra --variant=medium
opencode run "Explain this repository" --model=openai/gpt-5.6-sol --variant=medium
# explicit IDs only exist after --full or --legacy:
opencode run "Explain this repository" --model=openai/gpt-5.5-medium
```

## Standalone CLI (no agent cost)

Use `npx -y @ads/oc-codex-multi-auth-cli@latest <command>` if the binary is not on your `PATH`.

```bash
oc-codex-multi-auth status
oc-codex-multi-auth list
oc-codex-multi-auth limits
oc-codex-multi-auth doctor
oc-codex-multi-auth health
oc-codex-multi-auth warm
oc-codex-multi-auth dashboard
oc-codex-multi-auth diag
oc-codex-multi-auth limits --refresh   # live reads
oc-codex-multi-auth doctor --fix       # verified refresh + stale-marker cleanup
```

## Config knobs that matter

All live in `~/.opencode/openai-codex-auth-config.json`; every boolean env override is truthy for `"1"` only.

| Knob | Default | Purpose |
| --- | --- | --- |
| `perProjectAccounts` | `false` | Global pool by default; opt in to per-project pools under `~/.opencode/projects/<key>/` |
| `rotationStrategy` | `hybrid` | `sticky` / `round-robin` alternatives |
| `maskEmail` | `false` | Render emails as `us***@example.com` |
| `quotaNotifications.autoProtectCredits` | `true` | 30-min `/wham/usage` poll that blocks spent accounts pre-429 |
| `autoUpdate` | `true` | Daily npm version check + cache eviction |
| `CODEX_KEYCHAIN=1` | off | Opt-in OS-keychain credential backend |

## Troubleshooting

- Config must register Core: `"plugin": ["@ads/oc-codex-multi-auth-core"]` (V1) or a `plugins` entry (V2).
- `opencode auth login` again if tokens expired or the wrong workspace was picked.
- Failed requests: `ENABLE_PLUGIN_REQUEST_LOGGING=1`, then inspect `~/.opencode/logs/codex-plugin/` (set `CODEX_PLUGIN_LOG_BODIES=1` only for raw bodies).
- Deeper docs: `docs/getting-started.md`, `docs/configuration.md`, `docs/troubleshooting.md`, `docs/faq.md`.

## Usage boundaries

Personal development use with your own ChatGPT Plus or Pro subscription. For production or shared services, prefer the OpenAI Platform API.
