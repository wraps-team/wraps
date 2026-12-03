/**
 * Stands in for `@react-email/code-block` in the TemplateRenderer bundle only
 * (infra/renderer-esbuild-plugins.mjs). `@react-email/tailwind` imports
 * CodeBlock statically, which loads Prism's whole language registry: about
 * 730 ms of a cold start and 567 KB. CodeBlock is not on the engine's
 * allowlist, so no template can render one; 087 found compile output
 * byte-identical on all 46 corpus templates with this stub.
 */
export function CodeBlock(): never {
  throw new Error("CodeBlock is not available in the template renderer");
}
