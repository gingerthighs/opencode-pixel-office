# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.1] – 2026-12-31

The Git history was cleaned up (authors and commit messages only, no code). If you cloned the repository before this
release, `git pull` fails once; clone it again or run `git fetch --tags --force && git reset --hard origin/master`
(this discards local changes).

### Fixed

- Several approvals or questions open in one session at the same time: answering one no longer hides the others.
  They are shown one after another, oldest first.
- Clicks on rows in the side panel, the needs-attention queue and the timeline got lost when the row was refreshed
  while the mouse button was down; keyboard focus now survives a refresh, too.
- Forwarding between opencode processes got stuck for good once the backlog exceeded 5 MB. It is now sent in small
  batches and without tool results.
- After another opencode process took over the port, forwarded sessions lost their title, agent name and parent.
- Closing or hot-reloading the plugin could hang while a browser kept a spare connection open.
- The installer overwrote an unreadable `pixel-office.json` (and with it the token). It now stops with a message, the
  plugin logs a warning, and files saved with a BOM work.
- An empty or invalid port setting falls back to the next source instead of the default.
- Malformed requests are answered with `400`/`401` instead of `500`.
- Memory: browsers that stop reading are disconnected, and text of interrupted runs is released.

### Changed

- Scrollbars and form controls follow the dark theme.
- Tests and type checks run on every pull request (Linux, macOS, Windows).

## [0.1.0] – 2026-10-25

First public release.

### Added

- opencode plugin (1.x hooks and 2.x `setup(ctx)` API) that serves a web UI from the opencode process.
- Top-down pixel-art office with walled rooms, a permanent named team, temps on laptops, a lounge with TV,
  a game room and a cat corner.
- Paper workflow: assignments from the boss's outbox, pages stack up with every edit, reports go back to the inbox.
- Live speech bubbles with tool icons, streamed text and reasoning.
- Side panel with assignments, activity feed, todos, edited files, tokens and cost.
- Approvals (*Allow once / Always allow / Reject*) and a two-step stop from the UI, routed to the opencode
  process that owns the session.
- Needs-attention queue across all rooms: approvals, questions, failures and inactive agents.
- Threads, an activity timeline with 15/60/120-minute windows and in-memory history.
- Building view with one floor per project and an elevator; day/night lighting; phone layout.
- Multi-process support: additional opencode processes forward their events to the one that owns the port.
- Cross-platform installer (`install.sh`, `install.ps1`) with `pixel-office.json` settings.
- Security: localhost-only default, optional token, DNS-rebinding protection, nonce-protected controls,
  strict CSP, embedded font, opt-in debug sampling.

[0.1.1]: https://github.com/gingerthighs/opencode-pixel-office/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/gingerthighs/opencode-pixel-office/releases/tag/v0.1.0
