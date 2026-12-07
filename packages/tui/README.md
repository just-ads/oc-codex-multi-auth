# Codex terminal panels for OpenCode

`@ads/oc-codex-multi-auth-tui` adds quota status and account views to the terminal. It does not register AI tools.

On OpenCode V2, add `@ads/oc-codex-multi-auth-tui` to `plugins` in `cli.json`. Enable `@ads/oc-codex-multi-auth-core` on the connected server for quota and account data. The terminal reads that data over RPC, including when connected to a remote server.

On V1, register this package in the `plugin` list in `tui.json`. Both hosts load its `./tui` export.
