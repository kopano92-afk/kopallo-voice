// Bundles the Lambda into dist/index.mjs (Node.js 22, ES module).
import { build } from "esbuild";

await build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/index.mjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: true,
  sourcemap: false,
  legalComments: "linked",
  // Some bundled CommonJS code calls require(); give ESM output one.
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
});
console.log("Built dist/index.mjs");
