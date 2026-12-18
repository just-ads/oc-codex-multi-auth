# Upgrade and Removal

Current installation and maintenance instructions for `oc-codex-multi-auth`.

## Update

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest update
```

`update` refreshes OpenCode's managed plugin cache. If an existing managed Desktop entry needs to switch between Electron and Rune, it backs up the global OpenCode config and replaces that package specifier only. It does not change other registrations or `cli.json`. Use `update --dry-run` to preview. If you previously ran the installer or maintenance commands through the Core npm package, use the CLI package instead. The binary is still `oc-codex-multi-auth`; an existing Core plugin entry does not need to change.

To refresh plugin registration as well, run the installer again:

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest
```

The installer is idempotent. It preserves existing account credentials, plugin settings, quota caches, and other runtime state under `~/.opencode`.

## Migrate from the combined package

If you used `@ads/oc-codex-multi-auth`, run the installer from `@ads/oc-codex-multi-auth-cli` to migrate existing managed registrations. It registers Core, moves the old managed host entry to Server to retain Agent tools, and replaces any old managed terminal entry with TUI. The `update` command does not migrate these old registrations. Entries pointing at local checkouts are preserved; update those paths yourself if your checkout layout has changed. Use `--dry-run` to preview the migration.

Run the command for your OpenCode version, then repeat it without `--dry-run` to apply:

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest --dry-run      # OpenCode V1
npx -y @ads/oc-codex-multi-auth-cli@latest --v2 --dry-run # OpenCode V2
```

These commands migrate the package layout, not OpenCode itself. V2 expects a V2 config; it does not convert an existing V1 `plugin` array to `plugins`.

## Verify after updating

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest doctor
npx -y @ads/oc-codex-multi-auth-cli@latest status
```

`doctor` checks the installation, account pool, token state, and local storage. Add `--fix` to apply safe local repairs.

## Change install mode

On OpenCode V1, choose the installer options for the features you use:

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest                 # Core only on a fresh install
npx -y @ads/oc-codex-multi-auth-cli@latest --server --tui  # Also register Agent tools and the quota panel
npx -y @ads/oc-codex-multi-auth-cli@latest --modern        # Also install the compact model catalog
npx -y @ads/oc-codex-multi-auth-cli@latest --full          # Compact and explicit catalog entries
npx -y @ads/oc-codex-multi-auth-cli@latest --legacy        # Explicit-only catalog
```

On OpenCode V2, add the Desktop quota card to an existing installation with:

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest --v2 --desktop
```

This registers the Desktop plugin in the `plugins` array of your global config;
it does not install the app or enable Server or TUI. After upgrading Desktop to
2.6.x, run `update` to switch an existing managed entry to Rune. Custom paths,
tags, and explicit version pins are preserved. To disable the card, remove its
entry manually. See the [Desktop guide](../packages/desktop/README.md) for channel selection.

## Move between global and per-project pools

The global pool is the default. Set `CODEX_AUTH_PER_PROJECT_ACCOUNTS=1` or enable `perProjectAccounts` to use project-scoped pools under `~/.opencode/projects/<project-key>/`.

Changing this setting changes which pool is active; it does not copy or delete the other pool. Export and import accounts explicitly if you want to move them:

```bash
oc-codex-multi-auth doctor   # inspect active storage first
```

Inside OpenCode, use `codex-export` and `codex-import` for a guided transfer.

## Disable or uninstall

There is no automatic uninstall command. See [Uninstall / disable](getting-started.md#uninstall--disable) for the entries to remove.

Account credentials and plugin state remain local under `~/.opencode`. Delete that state manually only when you no longer need it; see [privacy.md](privacy.md#deleting-your-data).

## Related

- [getting-started.md](getting-started.md)
- [configuration.md](configuration.md)
- [troubleshooting.md](troubleshooting.md)
