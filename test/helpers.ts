import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

/** Repo root, from dist/test/*.js. */
export const ROOT = new URL("../../", import.meta.url);

export function readRepo(path: string): string {
  return readFileSync(new URL(path, ROOT), "utf8");
}

/** Compare with a committed golden file; UPDATE_GOLDEN=1 rewrites it. */
export function golden(path: string, actual: string): void {
  const url = new URL(path, ROOT);
  if (process.env.UPDATE_GOLDEN) {
    writeFileSync(url, actual);
    return;
  }
  assert.equal(actual, readFileSync(url, "utf8"), `golden mismatch: ${path} (run UPDATE_GOLDEN=1 npm test if the change is intended)`);
}

export function close(actual: number, expected: number, relTol: number, msg = ""): void {
  const err = Math.abs(actual - expected) / Math.max(Math.abs(expected), 1e-300);
  assert.ok(err <= relTol, `${msg} expected ${expected}, got ${actual} (rel err ${err.toExponential(2)} > ${relTol})`);
}
