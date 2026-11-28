// One single binary with Bun (run by scripts/build-binaries.sh): bun scripts/compile.mjs <target> <outfile>
import { azureStubPlugin } from "./azure-stub-plugin.mjs";

const [target, outfile] = process.argv.slice(2);
if (!target || !outfile) throw new Error("usage: bun scripts/compile.mjs <target> <outfile>");
const result = await Bun.build({
  entrypoints: ["src/main.ts"],
  compile: { target: `bun-${target}`, outfile },
  minify: true,
  plugins: [azureStubPlugin],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log(`compiled ${outfile}`);
