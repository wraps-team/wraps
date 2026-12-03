// Types for renderer-esbuild-plugins.mjs, imported by the renderer's tests.
// Structural on purpose: infra/ has no node_modules to resolve esbuild from.
declare const plugins: Array<{
  name: string;
  setup(build: unknown): void;
}>;
export default plugins;
