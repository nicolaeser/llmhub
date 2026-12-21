const empty = Bun.fileURLToPath(new URL("../../node_modules/next/dist/compiled/server-only/empty.js", import.meta.url));

Bun.plugin({
  name: "server-only",
  setup(build) {
    build.onResolve({ filter: /^server-only$/ }, () => ({ path: empty }));
  },
});
