# Codex Multi Auth Server

Registers Codex account tools for OpenCode agents. On V2, configure `@ads/oc-codex-multi-auth-server` in `plugins`; it activates Core automatically. On V1, configure it alongside `@ads/oc-codex-multi-auth-core` in `plugin`.

The standalone CLI and installer are provided by Core. The separate `@ads/oc-codex-multi-auth-tui` package provides terminal commands and the quota panel without exposing account tools to agents.

For installation, account setup, and the command catalog, see the [fork documentation](https://github.com/just-ads/oc-codex-multi-auth#readme). This package is based on [ndycode/oc-codex-multi-auth](https://github.com/ndycode/oc-codex-multi-auth) and retains its [MIT license](LICENSE).
