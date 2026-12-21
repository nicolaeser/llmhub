import { fileURLToPath } from "node:url";
import { build } from "bun";

const root = fileURLToPath(new URL("..", import.meta.url));

export const KEEPER_OUT_DIR = ".next/keeper";

const serverOnly = {
  name: "server-only",
  setup(builder) {
    builder.onResolve({ filter: /^server-only$/ }, () => ({
      path: fileURLToPath(new URL("../node_modules/server-only/empty.js", import.meta.url)),
    }));
  },
};

const result = await build({
  root: `${root}src/keeper`,
  entrypoints: [`${root}src/keeper/main.ts`],
  outdir: `${root}${KEEPER_OUT_DIR}`,
  naming: { entry: "keeper.mjs", chunk: "chunks/[name]-[hash].mjs" },
  splitting: true,
  format: "esm",
  target: "bun",
  external: ["pg-native"],
  plugins: [serverOnly],
  throw: false,
});

for (const message of result.logs) console.warn(message);
if (!result.success) process.exit(1);
