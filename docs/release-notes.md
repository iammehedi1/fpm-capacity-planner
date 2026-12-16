# Release notes

## v1.0.1 - 2026-12-17

Audit and hardening pass; no new features. See `CHANGELOG.md` for the fix list.

**Local checks** (macOS, Node 24.24.0):

- `npm run typecheck` passed.
- `npm test`: 54 of 54 passed.
- `npm run validate && git diff --exit-code docs/validation.json`: no diff.
- `npm run build` passed.
- `npx playwright test`: 8 of 8 passed (includes a URL-state markup-escaping regression).

## v1.0.0 - 2026-12-16

First public release: CLI and interactive planner for PHP-FPM pool sizing.

**Tested commit:** `cc80795` (code); this file was added in the following docs-only commit.

**Local checks** (macOS, Node 24):

- `npm run typecheck` passed.
- `npm test`: 48 of 48 passed (Erlang C reference, simulation convergence, parsers, config and CLI goldens).
- `npm run validate && git diff --exit-code docs/validation.json`: no diff.
- `npx playwright test` against the local server: 7 of 7 passed.
- `impeccable detect` and `impeccable first-viewport` on the built page.

**CI checks:** run https://github.com/iammehedi1/fpm-capacity-planner/actions/runs/49845211996 succeeded: unit + golden on Node 22 and 24, Python exact Erlang C reference diff, Playwright browser flow under `/fpm-capacity-planner/`.

**Publication:** Pages run https://github.com/iammehedi1/fpm-capacity-planner/actions/runs/49845211770 succeeded. URL: https://iammehedi1.github.io/fpm-capacity-planner/

**Verification at the published URL:**

- Page and assets (`app.js`, `worker.js`, `styles.css`, `validation.json`, fonts) return 200.
- `BASE_URL=https://iammehedi1.github.io/fpm-capacity-planner/ npx playwright test`: 7 of 7 passed (CLI parity, URL state, paste, keyboard with skip link, tabs and chart readout, log replay, 390 px with no horizontal scroll).
- `impeccable first-viewport` at 1440x900 and 390x844: recommendation sign and primary action fully in the first viewport at both sizes.

**Known findings kept on purpose:**

- `first-viewport` flags percentages at 1440 px without a "sample" word next to them. They are inputs and outputs computed from the labelled sample values, not claims.
- `detect` flags the guide sign's inset border as a card in a card, and the hatched headroom segment in Exhibit 3. Both are deliberate: the inset border is the sign, the hatch encodes unused memory without relying on color.

**Blockers:** none.

**Next:**

- Plan several pools on one server in a single run.
- Load-dependent service times (CPU saturation) in the simulation.
- Optional `smem` and status collection script for the server side.
- Upgrade GitHub Actions to Node 24 versions when available (Node 20 deprecation notice).
