import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Plan 097: the TemplateRenderer's deploy config, read as text (both SST
 * configs sit outside the workspace, and nothing short of a deploy runs
 * them). It pins:
 * - which functions may reach the renderer: the API, and the
 *   CanvasDraftReaper cron job, which compiles when it keeps an idle canvas
 *   draft. Never the workflow processor or any other handler;
 * - what the renderer itself carries: no links, no SST-made grants, an
 *   explicit role and log group, an empty security group, a VPC with no
 *   route out, and an environment of exactly three variables.
 */

const read = (path: string) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf-8");

/** The `{ ... }` object literal that starts at the first `{` after `from`. */
function objectAt(
  source: string,
  from: number
): { start: number; end: number; text: string } {
  const start = source.indexOf("{", from);
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === "{") {
      depth += 1;
    } else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        return { start, end: i + 1, text: source.slice(start, i + 1) };
      }
    }
  }
  throw new Error("unbalanced braces");
}

function functionBlock(source: string, name: string) {
  const at = source.indexOf(`new sst.aws.Function("${name}"`);
  expect(at, `sst.aws.Function("${name}")`).toBeGreaterThan(-1);
  return objectAt(source, at);
}

function cronBlock(source: string, name: string) {
  const at = source.indexOf(`new sst.aws.CronV2("${name}"`);
  expect(at, `sst.aws.CronV2("${name}")`).toBeGreaterThan(-1);
  return objectAt(source, at);
}

const RENDERER_GRANT =
  /actions: \["lambda:InvokeFunction"\],\s*resources: \[templateRenderer\.arn\]/;

/** The renderer's name, isolation mode and invoke grant, as the API carries them. */
function expectRendererCaller(block: string) {
  expect(block).toContain("TEMPLATE_RENDERER_FUNCTION: templateRenderer.name");
  // "none" until AWS enables tenant isolation for the account (infra/renderer.ts).
  expect(block).toContain('TEMPLATE_RENDERER_ISOLATION: "none"');
  expect(block).toMatch(RENDERER_GRANT);
}

function workflowProcessorBlock(source: string) {
  const handler = source.search(
    /handler: "[./]*apps\/api\/src\/\(ee\)\/workers\/workflow-processor\.handler"/
  );
  expect(handler).toBeGreaterThan(-1);
  return objectAt(source, source.lastIndexOf(".subscribe(", handler));
}

function indexesOf(source: string, needle: RegExp): number[] {
  return [...source.matchAll(new RegExp(needle, "g"))].map((m) => m.index);
}

const insideAny = (
  index: number,
  blocks: Array<{ start: number; end: number }>
) => blocks.some((b) => index > b.start && index < b.end);

/** The actions the renderer role's inline policy allows, and denies. */
function policyActions(source: string, policyName: string) {
  const block = objectAt(
    source,
    source.indexOf(`new aws.iam.RolePolicy("${policyName}"`)
  ).text;
  const actions = { Allow: [] as string[], Deny: [] as string[] };
  for (const m of block.matchAll(
    /Effect: "(Allow|Deny)",\s*Action: \[([^\]]*)\]/g
  )) {
    const effect = m[1] as "Allow" | "Deny";
    actions[effect].push(
      ...[...(m[2] ?? "").matchAll(/"([^"]+)"/g)].map((a) => a[1] as string)
    );
  }
  return { ...actions, text: block };
}

/** What AWS documents as required for VPC placement, plus its own log writes. */
const RENDERER_ALLOWS = [
  "logs:CreateLogStream",
  "logs:PutLogEvents",
  "ec2:CreateNetworkInterface",
  "ec2:DeleteNetworkInterface",
  "ec2:AssignPrivateIpAddresses",
  "ec2:UnassignPrivateIpAddresses",
  "ec2:DescribeNetworkInterfaces",
  "ec2:DescribeSubnets",
];

/** Resources that could open a way out of the renderer's VPC or security group. */
const NETWORK_WAY_OUT =
  /aws\.(ec2|ec2transitgateway|vpc)\.\w*(Gateway|Route|Endpoint|Peering|Attachment|Rule)\w*\(/;

/** Checks shared by the SaaS and self-host renderer definitions. */
function expectIsolatedRenderer(
  source: string,
  fnName: string,
  policyName: string
) {
  const fn = functionBlock(source, fnName).text;
  expect(fn).not.toMatch(/\blink:/);
  expect(fn).not.toMatch(/\bpermissions:/);
  expect(fn).toMatch(
    /\brole: \$resolve\(\[rendererRole\.arn, rendererPolicy\.id\]\)/
  );
  expect(fn).toMatch(/logging: \{ logGroup: \w+LogGroup\.name \}/);
  expect(fn).toContain("url: false");
  expect(fn).toContain('memory: "1024 MB"');
  expect(fn).toContain('timeout: "10 seconds"');
  // `sst dev` deploys the real bundle (its bridge stub needs internet), and
  // the environment is replaced wholesale in every stage, dropping SST's
  // SST_RESOURCE_App, SST_KEY and SST_KEY_FILE.
  expect(fn).toContain("dev: false");
  expect(fn).not.toContain("$dev");
  expect(fn).toMatch(
    /\n\s*args\.environment = \{ variables: rendererEnvironment \};/
  );

  const env = objectAt(
    source,
    source.indexOf("const rendererEnvironment =")
  ).text;
  expect([...env.matchAll(/^\s*(\w+):/gm)].map((m) => m[1])).toEqual([
    "NODE_ENV",
    "TEMPLATE_RENDERER_ISOLATION",
    "RENDERER_RSS_LIMIT_MB",
  ]);

  const policy = policyActions(source, policyName);
  expect(policy.Allow.sort()).toEqual([...RENDERER_ALLOWS].sort());
  // Every EC2 action is denied to the function's own code.
  expect(policy.Deny.filter((a) => a.startsWith("ec2:")).sort()).toEqual(
    [
      ...RENDERER_ALLOWS.filter((a) => a.startsWith("ec2:")),
      "ec2:DetachNetworkInterface",
    ].sort()
  );
  // The exact ARN, partition, region and account included.
  expect(policy.text).toMatch(/ArnEquals: \{\s*"lambda:SourceFunctionArn":/);
  expect(source).toContain(
    "arn:${aws.getPartitionOutput().partition}:lambda:${aws.getRegionOutput().region}:${aws.getCallerIdentityOutput().accountId}:function:"
  );

  // No route out of the VPC, and a security group with no rules.
  // No gateway, route, route table (default or associated), endpoint,
  // peering, attachment or standalone security group rule anywhere in the
  // file, and no SST-managed VPC (which brings its own routes).
  expect(source).not.toMatch(NETWORK_WAY_OUT);
  expect(source).not.toContain("sst.aws.Vpc(");
  expect(source).toMatch(/ingress: \[\],\s*egress: \[\],/);
  expect(source).toContain('cidrBlock: "10.42.0.0/24"');
  expect(source).toContain("enableDnsSupport: false");
}

describe("the way-out pattern", () => {
  it("catches the resources that would route or open the renderer's network", () => {
    for (const line of [
      "new aws.ec2.InternetGateway(",
      "new aws.ec2.NatGateway(",
      "new aws.ec2.Route(",
      "new aws.ec2.RouteTable(",
      "new aws.ec2.DefaultRouteTable(",
      "new aws.ec2.RouteTableAssociation(",
      "new aws.ec2.MainRouteTableAssociation(",
      "new aws.ec2.VpcEndpoint(",
      "new aws.ec2.VpcPeeringConnection(",
      "new aws.ec2.VpnGateway(",
      "new aws.ec2.SecurityGroupRule(",
      "new aws.vpc.SecurityGroupEgressRule(",
      "new aws.ec2transitgateway.VpcAttachment(",
    ]) {
      expect(line).toMatch(NETWORK_WAY_OUT);
    }
    for (const line of [
      "new aws.ec2.Vpc(",
      "new aws.ec2.Subnet(",
      "new aws.ec2.SecurityGroup(",
    ]) {
      expect(line).not.toMatch(NETWORK_WAY_OUT);
    }
  });
});

describe("SaaS (sst.config.ts + infra/)", () => {
  const api = read("infra/api.ts");
  const renderer = read("infra/renderer.ts");
  const queues = read("infra/queues.ts");
  const cron = read("infra/cron.ts");

  it("gives the API and the canvas draft reaper, and no one else, the renderer's name and invoke grant", () => {
    const apiHandler = functionBlock(api, "ApiHandler");
    expectRendererCaller(apiHandler.text);
    const reaper = cronBlock(cron, "CanvasDraftReaper");
    expectRendererCaller(reaper.text);
    expect(reaper.text).not.toContain("link:");

    for (const file of [api, queues, cron, read("infra/marketplace.ts")]) {
      let allowed: Array<{ start: number; end: number }> = [];
      if (file === api) {
        allowed = [apiHandler];
      } else if (file === cron) {
        allowed = [reaper];
      }
      for (const i of indexesOf(
        file,
        /TEMPLATE_RENDERER_FUNCTION|templateRenderer\.arn/
      )) {
        expect(insideAny(i, allowed)).toBe(true);
      }
    }
    const processor = workflowProcessorBlock(queues).text;
    expect(processor).not.toContain("TEMPLATE_RENDERER");
    expect(processor).not.toContain("lambda:InvokeFunction");
  });

  it("isolates the renderer", () => {
    expectIsolatedRenderer(
      renderer,
      "TemplateRenderer",
      "TemplateRendererPolicy"
    );
    const fn = functionBlock(renderer, "TemplateRenderer").text;
    // Stopgap: AWS rejects tenancyConfig for this account (deploy run
    // 47267049615). Restore PER_TENANT and "per-tenant" together.
    expect(fn).not.toContain("tenancyConfig");
    expect(
      objectAt(renderer, renderer.indexOf("const rendererEnvironment =")).text
    ).toContain('TEMPLATE_RENDERER_ISOLATION: "none"');
    expect(fn).toContain("concurrency: { reserved: 50 }");
    expect(fn).toContain('plugins: "infra/renderer-esbuild-plugins.mjs"');
    expect(
      existsSync(
        new URL("../../infra/renderer-esbuild-plugins.mjs", import.meta.url)
      )
    ).toBe(true);
  });

  it("alarms on the API's throttled line, which matches the adapter's message", () => {
    const alarms = read("infra/alarms.ts");
    const filter = objectAt(
      alarms,
      alarms.indexOf('"TemplateRendererThrottledFilter"')
    ).text;
    expect(filter).toContain("logGroupName: apiHandler.nodes.logGroup");
    expect(filter).toContain(
      '{ $.kind = "throttled" && $.msg = "template renderer throttled" }'
    );
    const adapter = read("apps/api/src/lib/template-compiler.ts");
    expect(adapter).toMatch(
      /new RendererError\("throttled", "template renderer throttled"\)/
    );
    expect(adapter).toMatch(/log\.warn\(err\.message, \{ kind: err\.kind/);
    const alarm = objectAt(
      alarms,
      alarms.indexOf('"TemplateRendererThrottledAlarm"')
    ).text;
    expect(alarm).toContain('metricName: "TemplateRendererThrottled"');
  });

  it("alarms on renderer throttles", () => {
    const alarm = objectAt(
      read("infra/alarms.ts"),
      read("infra/alarms.ts").indexOf('"TemplateRendererThrottlesAlarm"')
    ).text;
    expect(alarm).toContain('metricName: "Throttles"');
    expect(alarm).toContain("FunctionName: templateRenderer.name");
    expect(alarm).toContain("threshold: 0");
    expect(alarm).toContain('comparisonOperator: "GreaterThanThreshold"');
  });
});

describe("self-host (infra/selfhost.config.ts)", () => {
  const config = read("infra/selfhost.config.ts");

  it("gives SelfhostApi, and only it, the renderer's name and invoke grant", () => {
    const selfhostApi = functionBlock(config, "SelfhostApi");
    expect(selfhostApi.text).toContain(
      "TEMPLATE_RENDERER_FUNCTION: renderer.name"
    );
    expect(selfhostApi.text).toContain('TEMPLATE_RENDERER_ISOLATION: "none"');
    expect(selfhostApi.text).toMatch(
      /actions: \["lambda:InvokeFunction"\],\s*resources: \[renderer\.arn\]/
    );
    for (const i of indexesOf(
      config,
      /TEMPLATE_RENDERER_FUNCTION|\brenderer\.arn/
    )) {
      expect(insideAny(i, [selfhostApi])).toBe(true);
    }
    const processor = workflowProcessorBlock(config).text;
    expect(processor).not.toContain("TEMPLATE_RENDERER");
    expect(processor).not.toContain("lambda:InvokeFunction");
  });

  it("isolates the renderer, single-tenant", () => {
    expectIsolatedRenderer(
      config,
      "SelfhostRenderer",
      "SelfhostRendererPolicy"
    );
    const fn = functionBlock(config, "SelfhostRenderer").text;
    expect(fn).not.toContain("tenancyConfig");
    expect(fn).not.toContain("reserved");
    expect(fn).toContain('plugins: "renderer-esbuild-plugins.mjs"');
    expect(config).toContain(
      'TEMPLATE_RENDERER_ISOLATION: "none",\n      RENDERER_RSS_LIMIT_MB'
    );
    for (const name of ["vpc", "sg", "role"]) {
      expect(config).toContain(`"wraps-selfhost-renderer-${name}"`);
    }
    expect(config).toContain("`wraps-selfhost-renderer-subnet-${zone}`");
  });
});
