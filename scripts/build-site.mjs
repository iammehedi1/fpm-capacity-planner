// Bundle the browser app and worker (same core as the CLI) into site/ for GitHub Pages.
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";

rmSync("site", { recursive: true, force: true });
mkdirSync("site/fonts", { recursive: true });
const common = { bundle: true, format: "esm", target: "es2022", minify: true, sourcemap: false, legalComments: "none", loader: { ".txt": "text", ".json": "text" }, logLevel: "warning" };
await build({ ...common, entryPoints: ["web/app.ts"], outfile: "site/app.js" });
await build({ ...common, entryPoints: ["web/worker.ts"], outfile: "site/worker.js" });
for (const f of ["index.html", "styles.css", "favicon.svg"]) cpSync(`web/${f}`, `site/${f}`);
cpSync("web/fonts", "site/fonts", { recursive: true });
cpSync("docs/validation.json", "site/validation.json");
console.log("site/ built");
