import { fileURLToPath } from "node:url";
import { build } from "bun";

const root = fileURLToPath(new URL("..", import.meta.url));

export const KEEPER_OUT_DIR = ".next/keeper";
export const BACKUP_OUT_DIR = ".next/backup";

const serverOnly = {
  name: "server-only",
  setup(builder) {
    builder.onResolve({ filter: /^server-only$/ }, () => ({
      path: fileURLToPath(new URL("../node_modules/server-only/empty.js", import.meta.url)),
    }));
  },
};

async function bundle(name, outDir) {
  const result = await build({
    root: `${root}src/${name}`,
    entrypoints: [`${root}src/${name}/main.ts`],
    outdir: `${root}${outDir}`,
    naming: { entry: `${name}.mjs`, chunk: "chunks/[name]-[hash].mjs" },
    splitting: true,
    format: "esm",
    target: "bun",
    external: ["pg-native"],
    plugins: [serverOnly],
    throw: false,
  });
  for (const message of result.logs) console.warn(message);
  if (!result.success) process.exit(1);
}

await bundle("keeper", KEEPER_OUT_DIR);
await bundle("backup", BACKUP_OUT_DIR);
