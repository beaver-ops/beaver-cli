// One build plugin for both bundlers (esbuild through tsup, and Bun): `@azure/*` → scripts/stubs/azure.cjs.
import { fileURLToPath } from "node:url";

const stub = fileURLToPath(new URL("./stubs/azure.cjs", import.meta.url));

export const azureStubPlugin = {
  name: "azure-stub",
  setup(build) {
    build.onResolve({ filter: /^@azure\/(identity|core-auth|keyvault-keys)$/ }, () => ({ path: stub }));
  },
};
