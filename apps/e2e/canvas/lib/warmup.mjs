// `next dev` compiles a route on its first request. On a loaded machine that takes longer than the 10 s the editor waits
// for a reply, so the first case to use a route would fail for that alone. This sends one request to each of the editor's
// routes before the first case: a throwaway edit, its undo and a keep on a scratch template.

/** A first compile has taken over 12 s on a loaded machine; nothing is checked against this. */
const COMPILE_MS = 180_000;

/** Throws if the edit, the undo or the keep is refused: the cases would all fail on the same thing. */
export async function warmEditorRoutes({ ctx, base, slug }, templateId) {
  const editor = `${base}/api/${slug}/emails/templates/${templateId}/editor`;
  const send = (method, path, data) =>
    ctx.request.fetch(`${editor}${path}`, {
      method,
      data,
      timeout: COMPILE_MS,
    });
  const need = async (method, path, data) => {
    const reply = await send(method, path, data);
    if (!reply.ok())
      throw new Error(`${method} editor${path} answered ${reply.status()}`);
    return reply.json();
  };

  const read = await need("GET", "/tree");
  const node = read.nodes.find((n) => n.tag === "Text");
  if (!node) throw new Error("the scratch template has no Text block");
  const turnId = `warmup-${Date.now().toString(36)}`;
  const edit = (text) => ({
    ops: [{ op: "setText", id: node.id, text }],
    bundleHash: read.bundleHash,
    turnId,
    client: "canvas",
  });

  const applied = await need("POST", "/ops", edit("warm-up"));
  await need("POST", `/drafts/${turnId}/undo`, { seq: applied.seq });
  // Keep refuses a draft with nothing left in it, so edit again first.
  await need("POST", "/ops", edit("warm-up kept"));
  await need("POST", `/drafts/${turnId}/keep`);
  // Compiled only; what they answer here doesn't matter.
  await send("POST", "/render", { nodeIds: true });
  await send("GET", `/inline?nodeId=${encodeURIComponent(node.id)}`);
  await send("DELETE", `/drafts/${turnId}`);
}
