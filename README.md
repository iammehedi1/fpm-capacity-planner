# fpm-capacity-planner

Size a PHP-FPM pool (`pm`, `pm.max_children`, spare servers, timeouts) from memory, traffic and measured service times, with Erlang C and a seeded queue simulation side by side.

[![CI](https://github.com/iammehedi1/fpm-capacity-planner/actions/workflows/ci.yml/badge.svg)](https://github.com/iammehedi1/fpm-capacity-planner/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/iammehedi1/fpm-capacity-planner)](https://github.com/iammehedi1/fpm-capacity-planner/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Interactive planner:** https://iammehedi1.github.io/fpm-capacity-planner/ (runs in your browser; nothing is uploaded)

![The planner at 1440 px: inputs on the left, the recommended pool as a green guide sign, findings and Exhibit 1 (share of requests that wait vs pm.max_children)](docs/screenshot-planner.png)

The screenshot shows the built-in sample: a synthetic 16 GiB WooCommerce server.

## Why it exists

The usual way to set `pm.max_children` is memory only: free RAM divided by worker RSS. That gives an upper bound, not an answer. It says nothing about whether the pool keeps up with traffic, and RSS double-counts shared pages, so the bound itself is often wrong.

This tool answers the queueing question too. How many workers keep the p95 queue wait under a target, at the peak rate, during a burst, without hitting `fastcgi_read_timeout` (504) or `request_terminate_timeout` (502)? It shows the textbook Erlang C answer next to a simulation that uses your real service-time spread and bursts, and explains why they differ.

## Quick start

Browser: open the planner link above. Change the inputs; the URL holds the state, so you can share it.

CLI (Node 22 or newer):

```sh
git clone https://github.com/iammehedi1/fpm-capacity-planner.git
cd fpm-capacity-planner
npm ci && npm run build
node dist/src/cli.js plan --ram 16G --worker-mem 92M --rps 120 --uncached 0.3 --p50 160ms --p95 900ms --cores 8
node dist/src/cli.js memory examples/smem-php-fpm.txt
node dist/src/cli.js replay examples/access-sample.log.gz --workers 2..14:2
node dist/src/cli.js status examples/fpm-status.json
```

Commands: `plan`, `replay`, `memory`, `status` (reads `/status?json&full`), `sample-log`. Add `--json` for machine output. Exit codes: `0` target met, `1` target not met, `2` usage error, `3` unreadable input.

## Example output

`node dist/src/cli.js plan --ps-file examples/smem-php-fpm.txt` (sample data, trimmed; full file in [docs/examples/plan.txt](docs/examples/plan.txt)):

```text
Verdict: OK  pm = static, pm.max_children = 29

Load      120 req/s x 30% uncached x 1.2 growth = 43.2 req/s to PHP
Service   p50 160 ms, p95 900 ms -> lognormal mean 278 ms, p99 1841 ms, SCV 2.01
Memory    16.0 GiB - 7.4 GiB reserved = 8.6 GiB / 97.0 MiB (pss) = cap 91 workers
CPU       5.4 of 8 cores at peak (67%), 135% in the burst
Needed    Erlang C 16, simulation 29 (target p95 wait 100 ms, errors <= 0.10%)

workers       mem | ErlangC P(wait)  p95 wait |  sim P(wait)    p95 |  burst p95  errors
     16   1.5 GiB |           20.4%     98 ms |        21.1% 124 ms |    9867 ms  23.80%
     22   2.1 GiB |            0.7%      0 ms |         0.7%   0 ms |    6054 ms   0.41%
     29   2.7 GiB |           <0.1%      0 ms |         0.0%   0 ms |      96 ms   0.00% <
```

Erlang C says 16 workers are enough. At 16, the simulation's steady p95 wait is 124 ms, and during a 2x burst p95 is 9.9 s with 23.8% of burst requests failing. The plan also writes a commented pool config ([golden examples](test/golden/)).

Log replay on the synthetic access log ([docs/examples/replay.txt](docs/examples/replay.txt)) classifies WordPress routes (frontend, cart-checkout, wc-ajax, admin-ajax, wp-json, wp-admin, wp-login, xmlrpc, wp-cron, feed, static) and replays the exact arrival trace through each pool size.

## How it works

```mermaid
flowchart LR
  A[RAM, reserved memory,<br>worker PSS from smem/ps] --> M[Memory cap]
  B[Peak req/s, uncached share,<br>growth, burst] --> L[Rate to PHP]
  C[Service p50/p95<br>or FPM status JSON] --> S[Lognormal fit]
  L --> E[Erlang C M/M/c]
  S --> E
  L --> Q[Seeded FCFS simulation<br>steady + burst episodes]
  S --> Q
  Q --> R[Smallest pool meeting<br>p95 wait and error targets]
  E --> R
  M --> R
  R --> O[pm mode, values,<br>commented pool config]
  G[Access log] --> P[Route classes,<br>per-class times, rate per minute] --> Q
```

- **Erlang C** uses the Erlang B recursion, then `C = B / (1 - rho (1 - B))`. Wait quantiles come from `P(W > t) = C exp(-(c/E[S] - lambda) t)`.
- **Service times** are fitted as a lognormal from p50 and p95 (`sigma = ln(p95/p50) / 1.645`).
- **Simulation** is a first-come-first-served G/G/c queue with a min-heap of worker free times. It models `listen.backlog` refusals, `request_terminate_timeout` kills (502) and nginx `fastcgi_read_timeout` (504, while the worker stays busy). Every pool size sees the same arrivals and service draws (common random numbers), so rows differ only by worker count. Seed 1 by default; the same seed gives the same numbers in the browser and the CLI.
- **pm mode:** `static` when one pool owns the server and every worker fits; `ondemand` for several small pools; otherwise `dynamic`, with spare servers from square-root staffing.

## Where each model is wrong

| Model | Assumes | Fails when |
| --- | --- | --- |
| Memory only (RAM / RSS) | Workers never queue | Always for latency; RSS counts shared pages in every worker, so the cap is too low |
| Erlang C | Poisson arrivals at a constant rate, exponential service | Service times are skewed (WordPress SCV is often 2 to 4) or traffic bursts; it under-estimates waits |
| This simulation | Service times do not change with load | CPU saturates; on real hardware requests slow down, so burst waits are worse than shown |
| Log replay | Past traffic repeats | Timestamps are whole seconds (spread with a seeded jitter) or the log misses `$upstream_response_time` |

## Verification

- Erlang C matches the published worked example (100 calls per 30 min, 180 s handle time): P(wait) 0.682118, 0.449388, 0.28527, 0.174132 for 11 to 14 agents. An exact rational reference (`scripts/erlang_reference.py`) agrees to about 1e-15 relative error.
- The simulation converges to Erlang C on M/M/12 (mean-wait error 22.7% at 1e4, 2.0% at 1e6 requests), matches Pollaczek-Khinchine for M/G/1 (0.25%), and agrees with a naive reference simulator on 200 random cases.
- All of this is regenerated in CI into [docs/validation.json](docs/validation.json) and diffed.

## Features

| Area | What you get |
| --- | --- |
| Inputs | RAM, reserved memory list, worker memory (RSS/PSS/USS), rate, uncached share, growth, burst, p50/p95, cores, timeouts, backlog |
| Measured input | Paste `ps`/`smem` output or FPM `/status?json&full`; values fill in |
| Models | Erlang C, Allen-Cunneen note, seeded simulation, burst episodes, CPU check |
| Output | `pm` mode and values, commented pool config, candidate table, charts with data table |
| Log replay | Combined or JSON logs (`.gz` too), 11 WordPress route classes, admin-ajax actions, exact replay |
| Sharing | All inputs in the URL hash |

## Compatibility and tests

| Check | Where |
| --- | --- |
| Unit tests (54: Erlang C reference, sim convergence, parsers, config goldens, CLI goldens, dev server) | CI, Node 22 and 24 |
| Exact Erlang C reference regenerated with Python 3.13 and diffed | CI |
| Browser tests (Playwright Chromium): CLI parity, URL state escaping, paste, keyboard, replay, 390 px | CI |

Parsers are tested on synthetic fixtures: PHP-FPM `/status?json&full` output in the documented field layout, nginx `combined` logs with `$request_time`/`$upstream_response_time` appended, and JSON-lines logs.

## Comparison

- **RAM/RSS calculators** (the common "available memory / average worker size" formula): fast and fine for an upper bound. They ignore traffic, and RSS overstates per-worker memory, so the number is both too low on memory and blind to queueing. This tool uses that bound as the cap only.
- **fpm-doctor-style checkers**: read a live pool and flag settings. Good for "what is wrong now". This tool is for "what should it be", from measurements, and can be run before a server exists.
- **Spreadsheet Erlang C**: gives the same Erlang C numbers as this tool. It cannot show bursts, skewed service times or timeouts.

## Limits

- Service times are an input, not predicted. If the CPU saturates, real waits are worse than the simulation shows; the CPU finding warns when that happens.
- One pool is planned at a time. For several pools, plan each with its share of memory.
- Worker memory grows over a worker's life; plan with a high percentile and keep `pm.max_requests`.
- The log replay needs `$upstream_response_time` in the log (`$request_time` is parsed but not substituted for it). Whole-second timestamps are spread with seeded jitter.
- All sample data in this repo is synthetic. Review generated configs before use.

## Related tools

- [slowlog-lens](https://github.com/iammehedi1/slowlog-lens): WordPress-aware PHP-FPM slowlog analyzer that attributes slow requests to plugins; use it first when the question is whether the pool or a plugin is causing the waits.
- [wp-hosting-doctor](https://github.com/iammehedi1/wp-hosting-doctor): Read-only WP-CLI checks for autoload size, object cache, cron and memory limits; use it to confirm server state and worker memory inputs before sizing a pool.
- [nginx-wp-lint](https://github.com/iammehedi1/nginx-wp-lint): WordPress-aware nginx config linter; use it to check `fastcgi_read_timeout`, buffers and FastCGI wiring against the pool settings you plan.
- [wp-incident-lab](https://github.com/iammehedi1/wp-incident-lab): Docker lab that reproduces five WordPress outages, including a 504 from a saturated PHP-FPM pool; use it to validate the planned `pm.max_children` under load.
- [wordpress-vps-blueprint](https://github.com/iammehedi1/wordpress-vps-blueprint): Ansible roles that size per-site PHP-FPM pools from host RAM using the same capacity arithmetic; use it when the pool plan needs to become a multi-site VPS configuration.

## License

MIT. The Overpass and Overpass Mono fonts in `web/fonts/` are under the SIL Open Font License (license texts beside them).
