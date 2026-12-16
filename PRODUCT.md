# Product

<!-- impeccable:product-schema 1 -->

Assumption note: written by the build agent from the owner's brief, without an interview (no answer channel in this run). Every line below comes from the brief or the shipped code; nothing here is a confirmed user answer.

## Platform

web

## Stack

Delegated: TypeScript core shared by a Node CLI and a static browser page, bundled with esbuild, simulation in a Web Worker, hosted on GitHub Pages. No framework, no runtime dependencies.

## Users

WordPress hosting and server engineers (support, SRE, agency devops) sizing a PHP-FPM pool for a site or a server, usually during an incident follow-up ("we hit max_children") or before a launch/sale. Secondary: senior developers and CTOs reviewing the owner's portfolio, who judge by verifiable depth.

## Product Purpose

Answer "what should pm.max_children and the pm mode be, and what happens to waits and 504s during a burst?" from measured inputs (RAM, reserved memory, per-worker PSS/RSS, request rate, uncached share, service-time p50/p95, CPU cores, timeouts), with a generated pool config. Success: the engineer trusts the number because the model, its assumptions and where it is wrong are visible.

## Positioning

Memory-only calculators divide RAM by RSS. This tool adds the queueing side: Erlang C for the quick estimate and a seeded discrete-event simulation (lognormal service, bursts, listen backlog, request_terminate_timeout, fastcgi_read_timeout) that shows when Erlang C under-estimates, plus replay of a real access log classified by WordPress route.

## Operating Context

Used next to a terminal: values pasted from `ps`/`smem`, `/status?json&full`, nginx access logs. Results copied into a pool .conf file and shared as a URL in a ticket or chat.

## Capabilities and Constraints

- All computation is local (browser or CLI); nothing is uploaded.
- Demo data is synthetic and must be labelled as such.
- The simulation ignores CPU contention and DB contention; the page must say so.

## Brand Commitments

Part of the owner's public portfolio (github.com/iammehedi1). Must not name any employer. No AI-marketing prose, no fake metrics, no decorative arrows or emoji.

## Evidence on Hand

Published Erlang C reference values (10 Erlangs worked example), an exact-rational Python reference, golden test outputs under `test/golden` and `docs/examples`. No users, testimonials or benchmarks exist; do not invent them.

## Product Principles

1. Show the model's work: every recommended number traces to an input and a formula or a simulation row.
2. Say where each model is wrong, next to the number it produced.
3. Reproducible: same inputs and seed give the same output, in the CLI and in the browser.
4. Dense and precise over decorative.

## Accessibility & Inclusion

WCAG 2.2 AA: contrast, visible focus, keyboard operation of every control, touch targets >= 44px, no color-only meaning in charts, reduced motion respected.
