# Codex Multi-Auth CLI

Run `npx -y @ads/oc-codex-multi-auth-cli@latest --help` for installer options and standalone account commands. For a persistent `oc-codex-multi-auth` command, install this package with `npm install --global @ads/oc-codex-multi-auth-cli`.

On a fresh install the CLI registers **Core only**. Pass `--server` for agent tools or `--tui` for terminal quota status. Use `--dry-run` to preview configuration changes. The `update` command clears the managed plugin cache without editing OpenCode configuration.

The CLI depends on Codex Core; it is not itself an OpenCode plugin.

### Review native Codex logins (`cleanup`, OpenCode V2)

```sh
oc-codex-multi-auth cleanup           # preview; no sign-outs
oc-codex-multi-auth cleanup --confirm # fresh preview, then choose individual rows in your terminal
```

**A candidate is not proof of a deleted account.** An independent or currently active ChatGPT login may be absent from the plugin's pools. Review the credential ID, active marker and masked workspace/member references; leave any login you don't recognize alone. No labels, emails or tokens are displayed. With `--confirm`, type individual row numbers separated by spaces; Enter cancels. There is no select-all, range, `--yes` or piped confirmation.

The command uses the installed `opencode api` client and its normal service discovery and authentication, with the same working directory and environment for listing and removal. It does not guess a localhost address, take a `--server` argument or read OpenCode's auth database. Run it under the same user and service context you use for OpenCode. The pool scan is local; it cannot infer what another machine, home or service uses.

It checks global and visible namespaced project JSON pools under `~/.opencode`, including their flagged stores, and looks for legacy pool files along the working-directory ancestry. It does not search unrelated project trees, custom pool locations, backups or keychain-only entries. `CODEX_KEYCHAIN=1`, a visible keychain migration marker, a pending pool write, an unsupported pool or a read error stops the review; a failed read is never an empty pool.

Only recognized OpenAI Codex OAuth logins with a workspace **and** member claim can be selected. Matching visible pool rows (including disabled accounts) are protected. Incomplete, conflicting or duplicate identities may suppress candidates. API keys, other integrations and unknown OAuth methods are not offered. Before **each** logout the CLI rereads the visible pools and native credentials and checks that the selected ID still represents the same eligible grant. This is not an atomic lock across OpenCode and the pools: avoid concurrent login or pool edits. Removal signs out only the selected native credential; it does not edit any pool. On error it stops and reports the number of confirmed sign-outs; there is no rollback. If a response was lost, preview again rather than assuming the last logout failed.
