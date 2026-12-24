// Templates made through the app's own route, and their source as the Code view holds it.
import { fixture } from "./paths.mjs";

/** Creates a template from a fixture. Returns the response, for a scenario that checks it. */
export function postTemplate(
  { ctx, base, slug },
  { fixtureName, name, subject }
) {
  return ctx.request.post(`${base}/api/${slug}/emails/templates`, {
    data: {
      name,
      subject,
      source: fixture(fixtureName),
      emailType: "transactional",
    },
    timeout: 180_000,
  });
}

/** Creates a template from a fixture and returns its id. */
export async function createTemplate(scenario, template) {
  const created = await postTemplate(scenario, template);
  if (created.status() !== 201) {
    throw new Error(`create ${created.status()} ${await created.text()}`);
  }
  return (await created.json()).id;
}

/** The template's source after switching to Code, which keeps the draft. */
export async function templateSource(
  { page, ctx, base, slug, sleep, shot },
  id,
  label
) {
  await page.getByRole("tab", { name: "Code" }).click();
  await page.locator(".monaco-editor").first().waitFor({ timeout: 90_000 });
  await sleep(5000);
  await shot(`${label}-code`);
  const row = await (
    await ctx.request.get(`${base}/api/${slug}/emails/templates/${id}`)
  ).json();
  return row.source ?? row.template?.source ?? "";
}
