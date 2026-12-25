// Pressing Undo. The editor keeps the draft 5 s after an edit lands and has nothing to undo from then on, so what a case
// compares is read first, in one go, and Undo is pressed as soon as it is on.

/** How long Undo may take to come on, while no keep has gone. */
const ON_MS = 30_000;

/**
 * Runs `read`, then presses Undo (`press`, or the button) and returns what `read` returned. Says so at once if the
 * draft was kept meanwhile, instead of waiting on a button that stays off.
 */
export async function undo({ page, drafts }, { read, press } = {}) {
  const compared = await read?.();
  const button = page.getByRole("button", { name: "Undo", exact: true });
  const kept = () => {
    if (drafts.keptSinceEdit()) {
      throw new Error(
        "the draft was already kept, so there is nothing left to undo"
      );
    }
  };
  const t0 = Date.now();
  for (;;) {
    const on = await button.isEnabled();
    kept();
    if (on) break;
    if (Date.now() - t0 > ON_MS) throw new Error("Undo did not come on");
    await page.waitForTimeout(50);
  }
  try {
    // Short: a keep that goes between the check and the press leaves the button off.
    await (press ? press() : button.click({ timeout: 5000 }));
  } catch (e) {
    kept();
    throw e;
  }
  return compared;
}
