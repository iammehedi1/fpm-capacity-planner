# Changelog

## 1.0.1 - 2026-12-17

- Planner validation: reject unsafe pool names (generated config injection), non-finite reserved memory/seed values, and simulations that would exceed 2,000,000 requests or 200,000 burst bins.
- CLI: reject unsupported `--mem-percentile` values, validate replay `--seed`, `--scale`, `--backlog` and timeout options, and validate `memory --metric` before reading the file. `parseSizeMiB` and `parseDuration` reject overflowing numbers.
- Access-log parsing: reject impossible `time_local` dates/times/offsets; treat JSON `msec` null/empty as missing; mark fractional JSON `time_local` timestamps as sub-second.
- FPM status parsing: require numeric `accepted conn` and `start since`, and ignore non-object entries in `processes`.
- Browser: escape reserved-memory labels in the form and memory-bar `aria-label`, so a crafted share URL cannot inject markup. Dev server returns 400 on malformed URL percent-encoding.
- `fmtPct` no longer reports small positive values at two digits as `<0.1%`.
- README: correct the replay input requirement and the simulation convergence error metric; test count updated.

## 1.0.0 - 2026-12-16

- Erlang C (M/M/c) with wait quantiles, checked against a published worked example and an exact rational reference.
- Seeded FCFS queue simulation with lognormal service times, bursts, backlog, `request_terminate_timeout` and `fastcgi_read_timeout`.
- Planner: memory cap (RSS/PSS/USS), CPU check, pm mode, spare servers, commented pool config.
- Access-log replay: combined and JSON logs, gzip, WordPress route classes, exact trace replay.
- CLI: `plan`, `replay`, `memory`, `status`, `sample-log`, `--json`.
- Interactive planner on GitHub Pages with shareable URL state, charts with keyboard readout and data tables.
