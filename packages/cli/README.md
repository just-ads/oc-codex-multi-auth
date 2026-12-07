# Codex Multi-Auth CLI

Run `npx -y @ads/oc-codex-multi-auth-cli@latest --help` for installer options and standalone account commands. For a persistent `oc-codex-multi-auth` command, install this package with `npm install --global @ads/oc-codex-multi-auth-cli`.

On a fresh install the CLI registers **Core only**. Pass `--server` for agent tools or `--tui` for terminal quota status. Use `--dry-run` to preview configuration changes. The `update` command clears the managed plugin cache without editing OpenCode configuration.

The CLI depends on Codex Core; it is not itself an OpenCode plugin.
