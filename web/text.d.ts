// esbuild bundles these as plain text (see scripts/build-site.mjs).
declare module "*.txt" {
  const text: string;
  export default text;
}
declare module "*.json" {
  const text: string;
  export default text;
}
