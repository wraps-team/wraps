// The installed Firefox is moved by the system's package manager, and `moz-firefox` is a channel Playwright doesn't
// document. This says in one line what broke, before a scenario spends minutes finding out.
import { launch } from "./engines.mjs";
import { INSTALLED } from "./firefox.mjs";
import { bounded } from "./stall.mjs";

const PAGE = `<input aria-label="outside"><iframe title="smoke" sandbox="allow-scripts" srcdoc="<p>inside</p>"></iframe>`;

/** Launches it, reads a sandboxed frame, and checks that a click into the frame blurs the page. Throws if not. */
export async function smokeInstalled() {
  const browser = await launch(INSTALLED);
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(30_000);
    await page.setContent(PAGE);
    const inside = page.frameLocator('iframe[title="smoke"]').locator("p");
    const read = await inside.textContent();
    if (read !== "inside") throw new Error(`the frame read as "${read}"`);
    await page.getByLabel("outside").click();
    await page.evaluate(() => {
      window.__blurs = 0;
      window.addEventListener("blur", () => window.__blurs++);
    });
    await inside.click();
    await page
      .waitForFunction(() => window.__blurs > 0, null, { timeout: 5000 })
      .catch(() => {
        throw new Error("a click into the frame did not blur the page");
      });
    console.log(
      `${INSTALLED} ${browser.version()}: launch, frame read and parent blur work`
    );
  } finally {
    await bounded(browser.close());
  }
}
