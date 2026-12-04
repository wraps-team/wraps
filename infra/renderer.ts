/**
 * TemplateRenderer: the isolated Lambda that compiles template TSX (plan 097,
 * design §5.13.1).
 *
 * Templates are untrusted code from any org. If one escapes the engine's
 * interpreter, this function is where it lands, so it has nothing to steal:
 * - No secrets. The environment is set explicitly below, and SST's own
 *   SST_RESOURCE_App, SST_KEY and SST_KEY_FILE are dropped. The handler
 *   deletes the role's AWS credential variables at init.
 * - No grants. An explicit role whose only policy writes this function's log
 *   group and manages its ENIs. No managed policies.
 * - No network. A VPC with no internet gateway, NAT, endpoints or DNS, and a
 *   security group with no rules. Logs still reach CloudWatch through the
 *   Lambda service. Lambda creates the Hyperplane ENIs when the function is
 *   created or updated, so deploys and `sst remove` are slower, but calls pay
 *   no per-cold-start VPC cost.
 * - No other org. The function is tenant-isolated (PER_TENANT): the API
 *   invokes it with TenantId = organizationId, and an execution environment
 *   only ever serves one tenant. Tenancy is set at creation and can't be
 *   changed; changing it means replacing the function.
 *
 * Reserved concurrency 50 also bounds tenant environments: Lambda allows
 * 2,500 of them (active or idle) per 1,000 concurrency, so about 125 here.
 * When the Throttles alarm (infra/alarms.ts) fires, raise `reserved`; each +1
 * buys 2.5 environments.
 */

const tags = { ManagedBy: "sst", Service: "wraps-api" };
const functionName = $interpolate`wraps-template-renderer-${$app.stage}`;

const zones = aws.getAvailabilityZonesOutput({ state: "available" });
/** The renderer's exact ARN, for the deny below (the function can't be referenced there: it waits on the policy). */
const functionArn = $interpolate`arn:${aws.getPartitionOutput().partition}:lambda:${aws.getRegionOutput().region}:${aws.getCallerIdentityOutput().accountId}:function:${functionName}`;

export const rendererVpc = new aws.ec2.Vpc("RendererVpc", {
  cidrBlock: "10.42.0.0/24",
  enableDnsSupport: false,
  enableDnsHostnames: false,
  tags: { ...tags, Name: $interpolate`wraps-renderer-${$app.stage}` },
});

// Both subnets use the VPC's main route table, which holds only the `local`
// route: nothing here routes anywhere else.
const rendererSubnets = [0, 1].map(
  (i) =>
    new aws.ec2.Subnet(`RendererSubnet${i === 0 ? "A" : "B"}`, {
      vpcId: rendererVpc.id,
      cidrBlock: i === 0 ? "10.42.0.0/25" : "10.42.0.128/25",
      availabilityZone: zones.names[i],
      mapPublicIpOnLaunch: false,
      tags: {
        ...tags,
        Name: $interpolate`wraps-renderer-${$app.stage}-${i === 0 ? "a" : "b"}`,
      },
    })
);

// Explicit empty lists. The provider already drops AWS's default allow-all
// egress rule when it creates a VPC security group; the explicit `[]` is what
// also removes any rule added later outside this code.
export const rendererSg = new aws.ec2.SecurityGroup("RendererSg", {
  vpcId: rendererVpc.id,
  description: "TemplateRenderer: no inbound, no outbound",
  ingress: [],
  egress: [],
  tags: { ...tags, Name: $interpolate`wraps-renderer-${$app.stage}` },
});

// Named as Lambda names it, so the function writes here and SST creates none.
export const rendererLogGroup = new aws.cloudwatch.LogGroup(
  "TemplateRendererLogGroup",
  {
    name: $interpolate`/aws/lambda/${functionName}`,
    retentionInDays: 7,
    tags,
  }
);

export const rendererRole = new aws.iam.Role("TemplateRendererRole", {
  name: $interpolate`wraps-renderer-${$app.stage}`,
  assumeRolePolicy: JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { Service: "lambda.amazonaws.com" },
        Action: "sts:AssumeRole",
      },
    ],
  }),
  tags,
});

const rendererPolicy = new aws.iam.RolePolicy("TemplateRendererPolicy", {
  role: rendererRole.name,
  policy: $jsonStringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
        Resource: [$interpolate`${rendererLogGroup.arn}:*`],
      },
      // VPC placement: the actions and "*" resource AWS documents as required
      // (configuration-vpc.html, "Required IAM permissions"), the same as
      // AWSLambdaVPCAccessExecutionRole.
      {
        Effect: "Allow",
        Action: [
          "ec2:CreateNetworkInterface",
          "ec2:DescribeNetworkInterfaces",
          "ec2:DescribeSubnets",
          "ec2:DeleteNetworkInterface",
          "ec2:AssignPrivateIpAddresses",
          "ec2:UnassignPrivateIpAddresses",
        ],
        Resource: ["*"],
      },
      // ...but never from the function's own code: lambda:SourceFunctionArn
      // is set only on calls the code makes, not on Lambda's own ENI work
      // (AWS's recommended least-privilege deny).
      {
        Effect: "Deny",
        Action: [
          "ec2:CreateNetworkInterface",
          "ec2:DeleteNetworkInterface",
          "ec2:DescribeNetworkInterfaces",
          "ec2:DescribeSubnets",
          "ec2:DetachNetworkInterface",
          "ec2:AssignPrivateIpAddresses",
          "ec2:UnassignPrivateIpAddresses",
        ],
        Resource: ["*"],
        Condition: {
          ArnEquals: { "lambda:SourceFunctionArn": [functionArn] },
        },
      },
    ],
  }),
});

/** The renderer's whole environment. Nothing else is set; see transform below. */
const rendererEnvironment = {
  NODE_ENV: "production",
  // "none" until AWS enables Lambda tenant isolation for this account: CreateFunction
  // with tenancyConfig fails with "Tenancy configuration is not supported for this
  // account in the us-east-1 Region" (deploy run 47267049615). Warm environments
  // are shared across orgs meanwhile. To restore: set "per-tenant" here and on
  // ApiHandler, and add `args.tenancyConfig = { tenantIsolationMode: "PER_TENANT" }`
  // to transform.function below. Tenancy is fixed at creation: that replaces the function.
  TEMPLATE_RENDERER_ISOLATION: "none",
  RENDERER_RSS_LIMIT_MB: "768",
};

export const templateRenderer = new sst.aws.Function("TemplateRenderer", {
  name: functionName,
  handler: "apps/api/src/renderer.handler",
  runtime: "nodejs24.x",
  // 1024 MB for CPU, not memory: at 512 MB a cold first call took 6 s and RSS
  // passed 512 MB (plans/097-evidence.md).
  memory: "1024 MB",
  timeout: "10 seconds",
  environment: rendererEnvironment,
  // Waits for the inline policy too: with `vpc` set, Lambda checks the ENI
  // permissions when it creates the function.
  role: $resolve([rendererRole.arn, rendererPolicy.id]).apply(([arn]) => arn),
  logging: { logGroup: rendererLogGroup.name },
  vpc: {
    privateSubnets: rendererSubnets.map((s) => s.id),
    securityGroups: [rendererSg.id],
  },
  url: false,
  // `sst dev` deploys the real bundle, not SST's bridge stub: the stub needs
  // internet access to reach the local process, and this VPC has none.
  // Dev-session compiles reach this deployed renderer like any other stage's.
  dev: false,
  concurrency: { reserved: 50 },
  nodejs: {
    // Resolves @react-email/code-block to a stub, leaving Prism out.
    plugins: "infra/renderer-esbuild-plugins.mjs",
  },
  transform: {
    function: (args) => {
      // Drop SST_RESOURCE_App, SST_KEY and SST_KEY_FILE: the handler links
      // nothing and starts without them, in every stage (`dev: false`).
      args.environment = { variables: rendererEnvironment };
      args.tags = tags;
    },
  },
});
