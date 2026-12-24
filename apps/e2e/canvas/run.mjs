// Browser checks of the template editor's canvas, against the checkout this file is in. See README.md.
import { parse, UsageError } from "./lib/args.mjs";

try {
  const options = parse(process.argv.slice(2));
  if (options.command === "serve") {
    const { serve } = await import("./lib/servers.mjs");
    process.exit(await serve(options));
  }
  if (options.command === "stop") {
    const { stop } = await import("./lib/servers.mjs");
    process.exit(await stop());
  }
  if (options.command === "setup") {
    const { setup } = await import("./lib/setup.mjs");
    process.exit(await setup());
  }
  const { runScenarios } = await import("./lib/run-scenarios.mjs");
  process.exit(await runScenarios(options));
} catch (e) {
  console.log(
    e instanceof UsageError ? e.message : `failed: ${e.message.split("\n")[0]}`
  );
  process.exit(1);
}
