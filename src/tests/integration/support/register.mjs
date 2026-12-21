const nextRequest = Bun.fileURLToPath(new URL("./next-request.mjs", import.meta.url));

Bun.plugin({
  name: "next-request",
  setup(build) {
    build.onResolve({ filter: /^next\/headers$/ }, () => ({ path: nextRequest }));
  },
});
