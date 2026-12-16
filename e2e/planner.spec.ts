import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";

const ready = (page: Page) => page.waitForFunction(() => document.getElementById("results")?.getAttribute("aria-busy") === "false");

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  return errors;
}

test("plan renders and matches the CLI for the same inputs and seed", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto("./");
  await ready(page);
  const browserMax = Number(await page.textContent("#s-max"));
  const cli = JSON.parse(execFileSync(process.execPath, ["dist/src/cli.js", "plan", "--json"], { encoding: "utf8" }));
  expect(browserMax).toBe(cli.settings.maxChildren);
  await expect(page.locator("#s-pm")).toHaveText(cli.settings.pm);
  await expect(page.locator("#figures")).toContainText(`${cli.required.sim} workers`);
  await expect(page.locator("#figures")).toContainText(`${cli.required.erlang} workers`);
  await expect(page.locator("#config")).toContainText(`pm.max_children = ${cli.settings.maxChildren}`);
  await expect(page.locator("#ch-pwait svg")).toBeVisible();
  await expect(page.locator("#rows tbody tr.rec")).toHaveCount(1);
  expect(errors).toEqual([]);
});

test("reserved labels from a shared URL cannot inject markup", async ({ page }) => {
  const evil = 'x"><img src=x onerror="window.__xss=1">';
  await page.goto(`./#planner?res=${encodeURIComponent(`${evil}~256`)}`);
  await ready(page);
  await expect(page.locator('#reserved-list input[data-r="label"]')).toHaveValue(evil);
  await expect(page.locator("#reserved-list img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
});

test("inputs recompute, persist in the URL, and validate", async ({ page }) => {
  await page.goto("./");
  await ready(page);
  const before = await page.textContent("#s-max");
  await page.fill("#peakRps", "60");
  await page.waitForFunction((b) => document.getElementById("s-max")?.textContent !== b && document.getElementById("results")?.getAttribute("aria-busy") === "false", before);
  expect(page.url()).toContain("rps=60");
  const after = await page.textContent("#s-max");
  await page.reload();
  await ready(page);
  await expect(page.locator("#peakRps")).toHaveValue("60");
  await expect(page.locator("#s-max")).toHaveText(after!);

  await page.fill("#p95", "10");
  await expect(page.locator("#p95")).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("#p95-err")).toContainText("median");
  await expect(page.locator("#runstate")).toHaveClass(/bad/);
});

test("memory and status paste fill measured values", async ({ page }) => {
  await page.goto("./");
  await ready(page);
  await page.click("#mem-paste summary");
  await page.click("#mem-sample");
  await expect(page.locator("#mem-result")).toContainText("6 workers, PSS");
  await page.click("#mem-use");
  await expect(page.locator("#workerMiB")).toHaveValue("98");
  await page.click("#status-paste summary");
  await page.click("#status-sample");
  await expect(page.locator("#status-result")).toContainText("max children reached 3");
  await page.click("#status-use");
  await expect(page.locator("#cpuShare")).toHaveValue("55");
});

test("keyboard: skip link, tabs with arrow keys, chart readout", async ({ page }) => {
  await page.goto("./");
  await ready(page);
  await page.keyboard.press("Tab");
  await expect(page.locator(".skip")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#tab-planner")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#tab-replay")).toBeFocused();
  await expect(page.locator("#replay")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#notes")).toBeVisible();
  await page.keyboard.press("Home");
  await expect(page.locator("#planner")).toBeVisible();
  await page.locator("#ch-pwait svg").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#tooltip")).toBeVisible();
  await expect(page.locator("#ch-pwait .sr-live")).toContainText("workers");
  const outline = await page.locator("#ch-pwait svg").evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(outline).toBe("solid");
});

test("log replay on the synthetic log", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto("./#replay");
  await page.click("#rp-synth");
  await expect(page.locator("#rp-results")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("#rp-state")).toContainText("230,118 lines parsed");
  await expect(page.locator("#rp-classes tbody tr")).toHaveCount(11);
  await expect(page.locator("#rp-classes")).toContainText("cart-checkout");
  expect(await page.locator("#rp-rows tbody tr").count()).toBeGreaterThan(5);
  await page.fill("#rp-scale", "1.5");
  await page.locator("#rp-scale").blur();
  await expect(page.locator("#rp-state")).toContainText("at 1.5x");
  expect(errors).toEqual([]);
});

test("model notes load the validation artifact", async ({ page }) => {
  await page.goto("./#notes");
  await expect(page.locator("#validation table").first()).toBeVisible();
  await expect(page.locator("#validation")).toContainText("0.682118");
});

test("mobile 390 px: no horizontal scroll", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const view of ["", "#replay", "#notes"]) {
    await page.goto(`./${view}`);
    if (!view) await ready(page);
    const [sw, iw] = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
    expect(sw, view || "planner").toBeLessThanOrEqual(iw);
  }
  // Inputs start folded so the guide sign is in the first viewport; the toggle opens them.
  await page.goto("./");
  await ready(page);
  await expect(page.locator("#sign")).toBeInViewport({ ratio: 0.9 });
  const toggle = page.locator("#inputs-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#ram")).toBeHidden();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#ram")).toBeVisible();
  const [sw, iw] = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
  expect(sw, "planner with inputs open").toBeLessThanOrEqual(iw);
});
