import { defineConfig } from "tsup";
import { azureStubPlugin } from "./scripts/azure-stub-plugin.mjs";

// One ESM file for npm / `node dist/beaver.mjs`; ssh2 and pg stay dependencies (ssh2's optional native parts
// load when present). The SQL Server driver (tedious, a dev dependency) is bundled without its Azure SDKs,
// which an npm install of it would pull in (~50 MB) and the CLI never uses.
// Single binaries are built with `bun build --compile` (scripts/build-binaries.sh).
export default defineConfig({
  entry: { beaver: "src/main.ts" },
  format: ["esm"],
  platform: "node",
  target: "node20",
  outExtension: () => ({ js: ".mjs" }),
  // The bundled driver is CommonJS: it needs a `require` for Node's own modules.
  banner: { js: '#!/usr/bin/env node\nimport { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);' },
  external: ["ssh2"],
  // One file: the driver is still only loaded when used (esbuild runs its modules on the first import).
  splitting: false,
  esbuildPlugins: [azureStubPlugin],
  clean: true,
  sourcemap: false,
});
