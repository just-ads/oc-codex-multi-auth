# oc-codex-multi-auth

[![npm version](https://img.shields.io/npm/v/@ads/oc-codex-multi-auth-cli.svg)](https://www.npmjs.com/package/@ads/oc-codex-multi-auth-cli)
[![npm downloads](https://img.shields.io/npm/dw/@ads/oc-codex-multi-auth-cli.svg)](https://www.npmjs.com/package/@ads/oc-codex-multi-auth-cli)
[![CI](https://github.com/ndycode/oc-codex-multi-auth/actions/workflows/ci.yml/badge.svg)](https://github.com/ndycode/oc-codex-multi-auth/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<img width="1227" height="702" alt="oc-codex-multi-auth OpenAI accounts picker in OpenCode — add accounts, check quotas, and per-account health" src="https://github.com/user-attachments/assets/b796eb2f-282e-468a-ba6a-acadf09d731b" />

`oc-codex-multi-auth` is an OpenCode plugin that runs Codex-style GPT models on your ChatGPT Plus/Pro subscription over OAuth. It keeps a named pool of ChatGPT accounts on your machine, rotates across them per request with health- and quota-aware selection, shows quota in the TUI prompt line, and ships a 26-tool `codex-*` command kit plus a standalone CLI. Account state stays local under `~/.opencode`.

This repository is a fork of [ndycode/oc-codex-multi-auth](https://github.com/ndycode/oc-codex-multi-auth). See [Terms and license](#terms-and-license) for attribution and redistribution requirements.

Use it when one ChatGPT account is not enough: you hit rate limits or quota windows, you split work across accounts and projects, or you run unattended agents that need JSON diagnostics and safe repair commands instead of one opaque auth file.

Using the official Codex CLI rather than OpenCode? The sibling project [`codex-multi-auth`](https://github.com/ndycode/codex-multi-auth) manages the same kind of account pool for `codex` itself.

## What it does

- **Account pool** — OAuth login for multiple ChatGPT accounts, stored locally under `~/.opencode`, with a shared global pool by default; set `CODEX_AUTH_PER_PROJECT_ACCOUNTS=1` to opt into per-project pools under `projects/<project-key>/`.
- **Rotation** — health-scored hybrid selection picks the best enabled account per request, with cooldowns, automatic token refresh, and failover on rate limits.
- **Model catalog** — 15 base models covering 84 variants: GPT-6.3 Astra, GPT-6.1 Sol/Terra, GPT-6 Astra/Sol/Luna, the GPT-5.6 tiers, GPT-5.5, and more, routed through the stateless Codex contract (`store: false` + `reasoning.encrypted_content`).
- **Quota in the prompt** — the TUI prompt line shows remaining quota for the serving account, the whole pool, or banked reset credits, with rotating screens.
- **`codex-*` tools** — 26 in-session tools for switching, labeling, tagging, subscription and quota reports, diagnostics, and repair.
- **Standalone CLI** — the dedicated CLI package runs `status`, `list`, `limits`, `doctor`, and other maintenance commands directly — no agent, no token cost.
- **OpenCode V2** — OpenCode 2.0.16+ loads the plugin through a V2 adapter that shares the account pool and request pipeline.
- **Keychain option** — `CODEX_KEYCHAIN=1` stores the pool in macOS Keychain, Windows Credential Manager, or Linux libsecret.

## Install

Requires Node.js `>=22.19` and [OpenCode](https://opencode.ai). This command is for OpenCode V1; see [OpenCode V2](#opencode-v2) for V2 install commands and package roles.

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest
```

The CLI package supplies the installer; it is not an OpenCode plugin. On a fresh install, it registers Core only and leaves your existing `provider.openai` model config alone. Core handles OAuth and routing; opt in to Server for Agent tools and TUI for the terminal quota panel.

| Flag | Effect |
| --- | --- |
| (none) / `--plugin-only` | Register Core without installing a model catalog |
| `--server` | Also register Server for Agent tools where supported |
| `--tui` | Also register TUI for the terminal quota panel where supported |
| `--modern` | Also install the compact catalog: 15 base models with 84 variants |
| `--full` | Also install the compact bases plus 84 explicit selector IDs (`openai/gpt-5.5-medium`) |
| `--legacy` | Install the explicit-only catalog (84 entries) |
| `--dry-run` | Show what would change without writing |
| `--no-cache-clear` | Skip clearing the OpenCode plugin cache |
| `--version` | Print the CLI version |

For V1, both `opencode.json` and `opencode.jsonc` are supported, comments and trailing commas included. Changed files are backed up first, and the installer refuses to overwrite a config it cannot parse. Rerunning the installer [migrates existing managed registrations](docs/upgrade.md#migrate-from-the-combined-package) without replacing local checkout paths.

To refresh the managed plugin cache and switch an existing managed Desktop registration if its host changed:

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest update
```

Removal is manual — see [Uninstall / disable](docs/getting-started.md#uninstall--disable).

## Quick start (5 minutes)

```bash
# 1. Sign in a ChatGPT account (browser OAuth, loopback callback on localhost:1455)
opencode auth login            # choose OpenAI, then a Codex OAuth method

# 2. Repeat login per account, then inspect the pool
npx -y @ads/oc-codex-multi-auth-cli@latest status
npx -y @ads/oc-codex-multi-auth-cli@latest limits

# 3. Diagnose anything off
npx -y @ads/oc-codex-multi-auth-cli@latest doctor

# 4. Run a first prompt (catalog installs only)
opencode run "Explain this repository" --model=openai/gpt-5.5 --variant=medium
```

Headless or remote shell? Four OAuth methods are available (browser, open URL manually, device code, manual URL paste) — see [Getting Started](docs/getting-started.md).

## OpenCode V2

On a fresh V2 install, choose one of these commands:

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest --v2           # Core only on a fresh install
npx -y @ads/oc-codex-multi-auth-cli@latest --v2 --desktop  # Also register the Desktop plugin
```

`--desktop` requires `--v2`. It registers the Desktop plugin in your global `plugins` array without installing the app or enabling Server or TUI. The installer and `update` choose the Rune channel for OpenCode Desktop 2.6.x and the `@electron` channel for older V2 Desktop. Explicit version pins, custom tags, and checkout paths are unchanged. See the [desktop package guide](packages/desktop/README.md) if detection needs an override.

Choose the packages for the surfaces you use:

| Package | What it enables |
| --- | --- |
| `@ads/oc-codex-multi-auth-core` | Backend plugin for Codex OAuth login, account pool, model routing, rotation, and quota status |
| `@ads/oc-codex-multi-auth-server` | `codex-*` Agent tools only |
| `@ads/oc-codex-multi-auth-tui` | Terminal commands and quota panel only |
| `@ads/oc-codex-multi-auth-desktop` | Core plus the desktop quota card |

On V2, Server and Desktop activate Core automatically and share one Core runtime per OpenCode location. The TUI client needs Core running on the backend; it reads status through Core's RPC and does not require Server.

The V2 plugin service does not open a browser. Interactive `opencode auth login` opens the authorization URL; in the TUI, press `o` or open the displayed URL yourself. If the client and service run on different machines, forward the service's callback port 1455 or choose **Device Code** or **Manual URL Paste** before starting login. See [remote login](docs/getting-started.md#remote-or-headless-login).

```bash
opencode auth login   # OpenAI -> Codex OAuth (Add account — ChatGPT Plus/Pro)
```

In V2, Server tool names normalize to `codex_list`, `codex_switch`, and so on. With TUI installed, `/codex-accounts` and the **Codex accounts** palette command list the pool, and **Codex quota details** shows quota. See [Troubleshooting](docs/troubleshooting.md) for V2-specific issues.

With the Desktop plugin registered, open **Codex quota** from the session header to see remaining 5-hour and weekly quota, reset times, and other accounts. The card shows cached readings first and checks for updates while visible. Credentials stay on the server.

The repository is a private npm workspace with [`packages/core`](packages/core), [`packages/server`](packages/server), [`packages/tui`](packages/tui), [`packages/desktop`](packages/desktop), and the standalone [`packages/cli`](packages/cli). If you load a plugin directly from a checkout, point OpenCode at its plugin package directory, not the repository root.

### Subscription image generation

On OpenCode 2.2.7+ hosts with the native `@opencode/ai/providers/openai/images` driver,
select a **Codex OAuth** connection under OpenAI. When `generate_image` is called
without a model, the plugin selects `openai/gpt-image-2` and routes generation and
edits to Codex's subscription endpoint. An explicit image model choice is
preserved. Images use the host's selected OpenAI account and its token refresh;
they do not rotate through the chat account pool.

`gpt-image-2` is the built-in subscription model. Additional subscription models
must be listed in the selected connection's model inventory. API-key connections
retain the standard image API route and separate API billing. The newer **Sign in
with ChatGPT** token-sharing flow is separate and currently excludes image generation.

Image requests retain the native provider (including JSON image edits), not
the plugin's language-model bridge. A subscription image request should use
`https://chatgpt.com/backend-api/codex`, not `https://api.openai.com/v1`.
Account and workspace permissions still apply; a rejection is not retried with
another account or billing route.

References: [Codex image generation](https://developers.openai.com/codex/image-generation),
[token-sharing limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations).

## Command map

Server supplies **26 `codex-*` tools** inside an OpenCode session. `@ads/oc-codex-multi-auth-cli` supplies the standalone `oc-codex-multi-auth` binary. The full argument reference is in [docs/tools-and-cli.md](docs/tools-and-cli.md).

| Group | Tools | Purpose |
| --- | --- | --- |
| Setup | `codex-setup`, `codex-help`, `codex-next` | guided first-run checklist, help by topic, suggested next action |
| Accounts | `codex-status`, `codex-list`, `codex-accounts`, `codex-switch`, `codex-enable`, `codex-remove` | inspect the pool and subscriptions, pin or switch the active account, re-enable or drop entries |
| Identity | `codex-label`, `codex-tag`, `codex-note` | name accounts, group them with tags, attach private notes |
| Quota | `codex-limits`, `codex-warm`, `codex-reset` | per-account and pool quota, open usage windows, banked reset credits |
| Health | `codex-health`, `codex-doctor`, `codex-diag`, `codex-dashboard`, `codex-metrics`, `codex-refresh` | health view, diagnostics plus safe repairs, redacted snapshots, counters |
| Routing | `codex-pool` | pin models to preferred accounts |
| Backup | `codex-export` / `codex-import`, `codex-diff`, `codex-keychain` | export/restore storage (import previews with `dryRun=true`), compare snapshots, manage the credential backend |

For a persistent command, run `npm install --global @ads/oc-codex-multi-auth-cli`. Everyday standalone commands:

```bash
oc-codex-multi-auth status      # pool summary + storagePath
oc-codex-multi-auth list        # accounts, --tag <name> to filter
oc-codex-multi-auth limits      # 5h/weekly usage; --sort account|usage|reset --asc|--desc --refresh
oc-codex-multi-auth warm        # open every enabled account's usage window
oc-codex-multi-auth cleanup     # preview native Codex logins by pool match (V2; no sign-outs)
oc-codex-multi-auth doctor      # diagnostics; --deep, --fix
oc-codex-multi-auth diag        # alias for doctor --deep
oc-codex-multi-auth health      # local token/account health
oc-codex-multi-auth dashboard   # dashboard guidance
```

Except for `cleanup`, these accept `--json` and `--config-path <file>` (`install`/`update` reject `--config-path`); `status`/`list`/`limits` redact identifiers unless `--include-sensitive` is passed. Without the binary on your `PATH`, use `npx -y @ads/oc-codex-multi-auth-cli@latest status --json`.

`cleanup` groups recognized native Codex OAuth logins into in-pool (protected), unconfirmed (not selectable), and candidates. Duplicate out-of-pool seats are marked and can be selected individually. With `--confirm`, explicitly type `all` or candidate row numbers in a TTY; there is no `--yes` or `--all` flag. Selection applies only to that run's preview, and each selected credential is rechecked before sign-out. See the [CLI guide](packages/cli/README.md#review-native-codex-logins-cleanup-opencode-v2) for scan boundaries.

## Rotation, in one paragraph

Each request picks the healthiest enabled account (`rotationStrategy`, default `hybrid`): health scores drop on failures and rate limits, cooldowns keep a burned account out of the running, tokens refresh as needed, and failover walks the pool within a bounded retry budget. Logging into the same account again updates its entry rather than duplicating it. The shared global pool is the default. Set `CODEX_AUTH_PER_PROJECT_ACCOUNTS=1` to opt into per-project pools; the plugin then walks up from the working directory looking for a project marker (`.git`, `package.json`, `.opencode`, and friends), stopping at your home directory. Without that opt-in, it uses `~/.opencode/oc-codex-multi-auth-accounts.json`.

Accounts whose plan quota is used up are left alone until it resets, even when they hold Codex credits. Set `spendCredits: true` to spend those credits once no account has plan quota left; a toast names the account and its remaining balance. See [Spending Codex credits](docs/configuration.md#spending-codex-credits).

## Models

`--modern` and `--full` install **15 base models** covering **84 variants** (selectable via `--variant`); `--legacy` installs the 84 as explicit IDs.

Unknown backend-style model IDs are sent unchanged after removing the provider prefix. The backend may reject an unavailable ID, and configured fallback policies can still apply. Known model aliases and their effort suffixes continue to resolve through the model map.

| Base | Notes |
| --- | --- |
| `gpt-6.1-sol` | current workhorse and catalog default |
| `gpt-6.1-terra` | distinct model with low, medium, high, xhigh, max, and ultra efforts; default low |
| `gpt-6.3-astra` | GPT-6.3 frontier model; adds `persistent` to 6.2 Astra's efforts. ChatGPT OAuth access is not guaranteed. When access is denied, eligible requests fall back to `gpt-6.2-astra`; `persistent` requests return the unsupported-model error instead. |
| `gpt-6.2-astra` | GPT-6.2 frontier model; low through max plus the client-side ultra tier |
| `gpt-6.2-sol` | GPT-6.2 everyday-work model; low through max plus the client-side ultra tier |
| `gpt-6-astra` | frontier model |
| `gpt-6-sol` | workhorse coding model |
| `gpt-6-luna` | fast, affordable |
| `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` | GPT-5.6 tiers; entitlement-gated |
| `gpt-5.5`, `gpt-5.5-fast` | general-purpose GPT-5.5 models |
| `gpt-5.4-nano` | |
| `gpt-5.1` | |

GPT-6 and GPT-5.6 models use the responses-lite request shape and the `opencode` client identity; other models use `codex_cli_rs`. Requests stay stateless: `store: false` with `reasoning.encrypted_content` for multi-turn continuity.

The Daybreak-gated tiers (`gpt-daybreak-blue-latest`, `gpt-daybreak-red-latest`, `gpt-5.6-cyber`) are routed but deliberately not shipped; add them by hand if your workspace is approved. Full chain details live in [docs/configuration.md](docs/configuration.md).

## Quota status

With the optional TUI package, the prompt line shows quota for the account that served the current session's last request (OpenCode V2: the last request overall). `quotaStatus.mode` in `~/.opencode/openai-codex-auth-config.json` controls it:

- `active` (default): the serving account's remaining quota
- `overview`: the whole pool on one line, weighted by plan
- `resets`: banked rate-limit reset credits
- `credits`: accounts that still hold Codex credits once plan quota is gone

Pass a list (`["overview", "resets"]`) to rotate screens every `rotateMs` (default 5s). Percentages read as headroom left; set `quotaDisplay: "used"` to show consumption. All layout and forecast options are documented in [docs/configuration.md](docs/configuration.md).

## Where state lives

| File | Path |
| --- | --- |
| Per-project accounts | `~/.opencode/projects/<project-key>/oc-codex-multi-auth-accounts.json` |
| Global accounts | `~/.opencode/oc-codex-multi-auth-accounts.json` |
| Flagged accounts | `oc-codex-multi-auth-flagged-accounts.json`, beside the active accounts file |
| Pre-write snapshots | `backups/codex-credential-snapshot-*.json`, beside the active accounts file |
| Plugin config | `~/.opencode/openai-codex-auth-config.json` |
| OpenCode config | `~/.config/opencode/opencode.json` (or `opencode.jsonc`) |
| Request logs | `~/.opencode/logs/codex-plugin/`, when logging is enabled |

Plugin settings are re-read per request — most edits need no restart. Boolean env overrides are truthy only for the literal `"1"`. Common ones:

| Setting | Effect |
| --- | --- |
| `CODEX_AUTH_PER_PROJECT_ACCOUNTS=1` | Opt into per-project account pools |
| `CODEX_KEYCHAIN=1` | Store accounts in the OS keychain |
| `CODEX_AUTH_ROTATION_STRATEGY=hybrid\|sticky\|round-robin\|custom` | Account selection strategy |
| `CODEX_AUTH_SPEND_CREDITS=1` | Spend Codex credits once no account has plan quota left |
| `CODEX_AUTH_QUOTA_DISPLAY=free\|used` | Quota percentages as headroom (default) or consumption |
| `CODEX_RETRY_ALL_UNBOUNDED=1` | Let "wait as long as the backend asks" apply when every account is rate-limited; otherwise capped at 10 minutes |
| `ENABLE_PLUGIN_REQUEST_LOGGING=1` | Write request metadata logs |
| `CODEX_PLUGIN_LOG_BODIES=1` | Also log raw bodies (sensitive) |

Full reference, field by field: [docs/configuration.md](docs/configuration.md).

For trusted JavaScript policies and offline validation, see [Custom account rotation](docs/custom-rotation.md).

## Troubleshooting in 60 seconds

```bash
oc-codex-multi-auth doctor --fix
opencode auth login
```

Most issues resolve by signing in again or running `codex-doctor fix=true` inside a session. The callback listener needs port 1455 free. Symptom-by-symptom fixes: [docs/troubleshooting.md](docs/troubleshooting.md); common questions: [docs/faq.md](docs/faq.md).

## Documentation

| Doc | What it covers |
| --- | --- |
| [docs/index.md](docs/index.md) | Product overview — what it does at runtime and who needs it |
| [docs/README.md](docs/README.md) | Documentation portal and page inventory |
| [docs/getting-started.md](docs/getting-started.md) | Install, login methods, first prompt, uninstall |
| [docs/tools-and-cli.md](docs/tools-and-cli.md) | Full tool/CLI argument reference |
| [docs/configuration.md](docs/configuration.md) | Every config key and env var |
| [docs/upgrade.md](docs/upgrade.md) | Updating and removing the plugin |
| [docs/architecture.md](docs/architecture.md) | How the pieces fit |
| [docs/troubleshooting.md](docs/troubleshooting.md) / [docs/faq.md](docs/faq.md) | Recovery playbooks and common questions |
| [docs/privacy.md](docs/privacy.md) | What is stored and where |
| [Model catalog templates](packages/cli/config/README.md) | Modern vs. legacy catalog templates |
| [docs/development/](docs/development/ARCHITECTURE.md) | Maintainer docs |


## Terms and license

`oc-codex-multi-auth` uses OAuth account credentials and is intended for personal development use with your own ChatGPT Plus/Pro subscription. It is an independent open-source project, not an official OpenAI product; for production or commercial workloads, use the OpenAI Platform API. "ChatGPT", "Codex", and "OpenAI" are trademarks of OpenAI.

The source code is licensed under the [MIT License](LICENSE). Original copyright (c) 2026 ndycode. Copies or substantial portions of the software must include the original copyright notice and the MIT permission notice. The software license does not change the terms that apply to use of OpenAI services.
