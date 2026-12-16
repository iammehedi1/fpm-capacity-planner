# Changelog

## 1.0.0 - 2026-12-16

- Erlang C (M/M/c) with wait quantiles, checked against a published worked example and an exact rational reference.
- Seeded FCFS queue simulation with lognormal service times, bursts, backlog, `request_terminate_timeout` and `fastcgi_read_timeout`.
- Planner: memory cap (RSS/PSS/USS), CPU check, pm mode, spare servers, commented pool config.
- Access-log replay: combined and JSON logs, gzip, WordPress route classes, exact trace replay.
- CLI: `plan`, `replay`, `memory`, `status`, `sample-log`, `--json`.
- Interactive planner on GitHub Pages with shareable URL state, charts with keyboard readout and data tables.
