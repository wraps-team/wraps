// esbuild plugins for the TemplateRenderer bundle (plan 097). Both SST
// configs pass this file as the renderer's `nodejs.plugins`, and the
// renderer's tests (apps/api/src/__tests__/fixtures/renderer-bundle.ts)
// build with it, so the tested bundle is the deployed one.
//
// Plain .mjs with node builtins only: SST loads it outside the workspace, and
// infra/ has no node_modules.
import { fileURLToPath } from "node:url";

const CODE_BLOCK_STUB = fileURLToPath(
  new URL("../apps/api/src/lib/code-block-stub.ts", import.meta.url)
);

export default [
  {
    // @react-email/tailwind imports CodeBlock statically, and CodeBlock loads
    // Prism. Templates can't use CodeBlock (it isn't on the engine's
    // allowlist), so the renderer gets a stub instead.
    name: "renderer-code-block-stub",
    setup(build) {
      build.onResolve({ filter: /^@react-email\/code-block$/ }, () => ({
        path: CODE_BLOCK_STUB,
      }));
    },
  },
];
