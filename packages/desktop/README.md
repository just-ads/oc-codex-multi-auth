# Codex quota for OpenCode Desktop

This plugin adds a session-header quota panel for OpenCode Desktop 2.6.x (Rune) and older V2 Desktop (Electron). It automatically activates Core for Codex login, the account pool, and model routing. The Server plugin is not required.

If you already have the OpenCode Desktop app, register the quota plugin with:

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest --v2 --desktop
```

`--desktop` requires `--v2`. It adds the Desktop package to your global `plugins` array. It does not install the app or enable Server or TUI. The V2 installer and `update` automatically switch an existing managed Desktop registration without another `--desktop` flag. `update` will not add Desktop if it was never enabled. Custom paths, explicit version pins, and custom npm tags are left alone.

The CLI checks standard Desktop install locations before falling back to `opencode --version` from `PATH`. If the result does not match the app you use, set `OPENCODE_DESKTOP_VERSION` to its version, for example `2.5.1` or `2.6.3`, and rerun the command. If no V2 version can be determined, the CLI keeps existing entries and does not guess for a fresh Desktop registration.

For manual registration in your global `opencode.json` or `opencode.jsonc`, use the following entry for Rune (2.6.x). For Electron (earlier V2), append `@electron` to the package specifier:

```json
{
  "plugins": [
    "@ads/oc-codex-multi-auth-desktop"
  ]
}
```

Open **Codex quota** to see the remaining 5-hour and weekly quota and reset times for each account. Expand **Subscription** on a card to see overdue payment status, subscription expiration, and the grace period end. Confirmed overdue payments are marked even when the details are collapsed.

**Total quota** shows the average remaining percentage and a progress bar for each window. Missing readings are excluded. Collapse **Accounts** to hide individual cards without hiding totals.

The panel follows OpenCode's interface language. English and Simplified Chinese are supported, with English used for other languages.

Use **Disable** to stop routing new requests through an account without signing it out, or **Enable** to restore it. Neither prompts for confirmation. **Delete** asks for confirmation, removes the pool entry and signs out its matching OpenCode login on the session’s server. Other projects using that login may need to sign in again. If the login cannot be uniquely identified, the pool entry is still removed and no native login is deleted. The panel reports the two outcomes separately.

The account type appears in the top right of each card when known. Below weekly quota, **Reset cards** shows how many cards are available. **Reset** is disabled when there are none or the count is unknown. Confirming a reset spends the earliest-expiring available card and requests updated quota; it cannot be undone.

The header reads cached quotas only. Model responses and usage queries share one pool cache, where only a newer reading can replace a given account's quota. On open, the panel shows cached quotas first, then checks for updates unless opening the panel already triggered a check in the same location within five minutes. It checks again every 20 minutes while visible. Automatic checks fetch an account's quota only when needed, at most once every five minutes per account. **Refresh** bypasses these limits but joins any quota request already in progress for the same account. Subscription details are separate: readings with a known future expiration are reused until that time, and unavailable details are shown as unknown. The panel never refreshes credentials to read them.

The card reads the session server's account pool. If it is empty, choose **Codex OAuth (Add account)** in `opencode auth login`. The desktop renderer receives quotas and account numbers, not credentials.

Add `@ads/oc-codex-multi-auth-server` separately if you also want Agent tools. No separate Core entry is required; when present, it shares the same runtime.

## Release channels

Both hosts look up the same npm export, so the two GUI implementations ship as separate versions of the same package. Publish the Rune workspace to `latest`, and publish the Electron tarball to `electron`. Before releasing the CLI that selects these channels, ensure `electron` points to a published Electron build. You can tag an already published Electron version or build a new one:

```bash
npm run pack:desktop:electron -- 1.4.2
npm publish ./ads-oc-codex-multi-auth-desktop-1.4.2.tgz --tag electron --access public
npm publish -w @ads/oc-codex-multi-auth-desktop --tag latest --access public
```

Use an unused version for the Electron tarball. `pack:desktop:electron` never publishes or changes the workspace manifest.

## Develop the Electron GUI in the browser

After `npm ci`, run `npm run preview:desktop` from the repository root and open the local URL printed by Vite. No build, Desktop installation, or login is required.

The preview renders `gui.tsx` with a simulated session header and fake quota RPC. Try closing and reopening the panel, refreshing the accounts, or switching between light and dark themes. Edits to the plugin UI appear without rebuilding. The preview does not connect to OpenCode, read the account pool, or ship in the npm package.
