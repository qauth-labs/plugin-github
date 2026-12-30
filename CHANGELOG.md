# Changelog

All notable changes to `@qauth-labs/plugin-github` are recorded here. The
format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The
package has its own version line, separate from QAuth's: 0.x while QAuth's
plugin API is experimental, with a `-rc.N` release candidate before each
release (RELEASING.md).

## [Unreleased]

## [0.2.0] - 2026-12-30

The release for QAuth 0.4, on npm's `latest` dist-tag. **Breaking**: QAuth 0.2
and 0.3 do not load it, and QAuth 0.4 does not start with `0.1.0`. The changes
since `0.1.0` are those of
[`0.2.0-rc.0`](https://github.com/qauth-labs/plugin-github/releases/tag/v0.2.0-rc.0),
and the README's
[Move from 0.1.0](https://github.com/qauth-labs/plugin-github/blob/v0.2.0/README.md#move-from-010)
has the steps. Experimental: QAuth loads it only with `PLUGIN_API_ENABLED=true`,
and its plugin API may change before QAuth 1.0.

### Changed

- Nothing but the version since `0.2.0-rc.0`: the code, the plugin SDK
  (`0.4.0`), the AuthMethod contract (`qauth-auth-method/1-rc.1`) and the
  end-to-end suite's QAuth `0.4.0` images are the same.

### Known limits

- `0.2.0-rc.0` was tried once by hand against github.com on QAuth `0.4.0`,
  with an OAuth app: a first sign-in created the account with its verified
  email. `prompt=login` and `max_age` were not tried there.

## [0.2.0-rc.0]

For QAuth 0.4. Nothing changes at GitHub. A realm keeps its configuration,
unless it was last configured on QAuth 0.2.0: there the plugin is off after the
upgrade until it is configured and enabled again. The README's "Move from 0.1.0"
has the steps.

### Added

- `qauth-plugin.json`, the manifest QAuth 0.4 reads before any of the plugin's
  code. The build writes it from the compiled package, and CI checks that the
  tarball holds it.

### Changed

- **Breaking**: the package needs QAuth 0.4. It is written against the
  AuthMethod contract `qauth-auth-method/1-rc.1` and depends on
  `@qauth-labs/plugin-sdk` `0.4.0`; QAuth 0.2 and 0.3 do not load it.
- The end-to-end suite runs QAuth's released `0.4.0` images and signs in
  through the Interaction API. It also checks a sign-in that must be a new one,
  which GitHub alone cannot complete: it never says when a person signed in.
- TypeScript 7, and current Vitest, Oxlint and Oxfmt.

### Fixed

- The README seals the client secret through the realm's `secrets/seal`
  operation. The plugin's own seal route, which it named, is gone since QAuth
  0.2.1 ([#3]).

### Security

- A stored client secret is no longer kept when `baseUrl` is left out of a new
  configuration. QAuth asks for it again when a base URL is added or names
  another host; the plugin now names `baseUrl` as what decides where the secret
  goes, so an Enterprise Server's secret is not sent to github.com either.

## [0.1.0] - 2026-11-07

The first release, on npm's `latest` dist-tag. Experimental: QAuth loads it
only with `PLUGIN_API_ENABLED=true`, and its plugin API may change before
QAuth 1.0.

### Changed

- For QAuth 0.2.0 and later on the 0.2 line. The plugin depends on the
  released `@qauth-labs/plugin-sdk` `0.2.0` instead of its release candidate
  `0.2.0-rc.1`. The AuthMethod contract is unchanged,
  `qauth-auth-method/1-rc.0`.
- The end-to-end suite runs against QAuth's released `0.2.0` server and
  migration-runner images, pinned by digest.

## [0.1.0-rc.0]

The first release candidate. Experimental: QAuth loads it only with
`PLUGIN_API_ENABLED=true`, and its plugin API may change before QAuth 1.0.

### Added

- Sign-in with GitHub as a QAuth AuthMethod plugin (contract
  `qauth-auth-method/1-rc.0`), for QAuth 0.2.0-rc.1 and later on the 0.2 line.
  It depends only on `@qauth-labs/plugin-sdk`.
- The OAuth 2.0 authorization code flow with `state` and PKCE (S256), on a
  callback URL of this provider alone (`/upstream/github/callback`). The code
  is redeemed at the token endpoint asking for JSON.
- The person is read from `GET /user` and `GET /user/emails`, with the
  `user:email` scope and nothing more. The account is keyed by the numeric
  user id under the GitHub instance that issued it, never by the login name.
- The email address becomes a verified attribute only when GitHub marks it
  both primary and verified. The login name and the display name are stored
  as unverified attributes.
- The access token is used for those two reads of one sign-in and dropped:
  it is never stored, logged or handed to the server.
- A `baseUrl` for GitHub Enterprise Server. A private address is reached only
  when the operator's egress allowlist names it for the realm.
- CI with the plugin SDK's contract test kit, and an end-to-end suite that
  runs the released QAuth server image with the plugin installed, against a
  mock GitHub.
- A release workflow that stages the package on npm through trusted
  publishing, for a maintainer's approval with 2FA.

[#3]: https://github.com/qauth-labs/plugin-github/issues/3
[Unreleased]: https://github.com/qauth-labs/plugin-github/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/qauth-labs/plugin-github/compare/v0.2.0-rc.0...v0.2.0
[0.2.0-rc.0]: https://github.com/qauth-labs/plugin-github/compare/v0.1.0...v0.2.0-rc.0
[0.1.0]: https://github.com/qauth-labs/plugin-github/compare/v0.1.0-rc.0...v0.1.0
[0.1.0-rc.0]: https://github.com/qauth-labs/plugin-github/releases/tag/v0.1.0-rc.0
