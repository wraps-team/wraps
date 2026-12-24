// Signs up a throwaway account on this checkout's test branch, finishes onboarding and saves the login.
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { chromium } from "playwright-core";
import { STATE_FILE, saveLogin } from "./login.mjs";
import { ensureOut, outFile } from "./paths.mjs";
import { serving } from "./servers.mjs";

export async function setup() {
  const { base } = await serving();
  ensureOut();
  rmSync(STATE_FILE, { force: true });
  rmSync(outFile("login.json"), { force: true });

  const run = Date.now().toString(36);
  const slug = `canvas-${run}`;
  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const page = await ctx.newPage();
  // A first visit compiles the route.
  page.setDefaultTimeout(120_000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const press = async (name) => {
    await button(name).waitFor({ state: "visible" });
    await button(name).click();
    console.log(`setup: pressed ${name}`);
  };
  try {
    await page.goto(`${base}/auth`);
    await page.getByRole("button", { name: "Sign up" }).click();
    await page.getByLabel("Name").fill("Canvas Harness");
    await page.getByLabel("Email").fill(`owner+${slug}@e2e.wraps.test`);
    await page
      .getByLabel("Password")
      .fill(randomBytes(18).toString("base64url"));
    await page.getByRole("button", { name: "Create Account" }).click();
    await page.waitForURL(/\/onboarding/);
    await page.getByLabel("Organization Name").fill("Canvas Harness");
    await page.getByLabel("URL Slug").fill(slug);
    await page.getByRole("button", { name: "Create Organization" }).click();
    await press("Continue with Free");
    await press("Skip — I'll do this later");
    await button("Explore Wraps!").waitFor({ state: "visible" });
    const completed = page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname === `/api/${slug}/onboarding/complete`
    );
    // Also awaited below; this keeps a failed click from leaving it unhandled.
    completed.catch(() => {});
    await press("Explore Wraps!");
    const answer = await completed;
    if (answer.status() !== 200)
      throw new Error(`onboarding/complete answered ${answer.status()}`);
    await page.waitForURL((url) => url.pathname === `/${slug}`);
    await saveLogin(ctx, slug);
    console.log(`setup: signed in, organization ${slug}`);
    return 0;
  } catch (e) {
    await page.screenshot({ path: outFile("setup-fail.png") }).catch(() => {});
    console.log(
      `setup failed at ${new URL(page.url()).pathname}: ${e.message.split("\n")[0]}`
    );
    console.log(`screenshot: ${outFile("setup-fail.png")}`);
    return 1;
  } finally {
    await browser.close();
  }
}
