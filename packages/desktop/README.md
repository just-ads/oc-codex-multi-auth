# Codex quota for OpenCode Desktop

This plugin adds a quota panel to the right side of the OpenCode Desktop 2.4.3 session header. It automatically activates Core for Codex login, the account pool, and model routing. The Server plugin is not required.

If you already have the OpenCode Desktop app, register the quota plugin with:

```bash
npx -y @ads/oc-codex-multi-auth-cli@latest --v2 --desktop
```

`--desktop` requires `--v2`. It adds the Desktop package to the `plugins` array in your global `opencode.json`. It does not install the Desktop app or enable Server or TUI. The V2 installer retains existing managed and custom Desktop entries, even when run without `--desktop`.

For manual registration, or if you already use `opencode.jsonc`, add the Desktop package to the `plugins` array in your existing global config:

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

## Develop in the browser

After `npm ci`, run `npm run preview:desktop` from the repository root and open the local URL printed by Vite. No build, Desktop installation, or login is required.

The preview renders `gui.tsx` with a simulated session header and fake quota RPC. Try closing and reopening the panel, refreshing the accounts, or switching between light and dark themes. Edits to the plugin UI appear without rebuilding. The preview does not connect to OpenCode, read the account pool, or ship in the npm package.
