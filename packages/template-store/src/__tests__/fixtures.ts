import {
  db,
  eq,
  organization,
  template,
  templateLibraryFile,
  user,
} from "@wraps/db";
import { compile } from "@wraps/template-engine";
import { inArray } from "drizzle-orm";
import type {
  StoreContext,
  StoreLogger,
  TemplateCompiler,
  TemplateOrigin,
} from "../context";

/** Tests compile in process; production injects the app's compiler. */
export const inProcessCompiler: TemplateCompiler = (moduleSet) =>
  compile(moduleSet);

/** Per-file, per-run ids so parallel files never touch the same rows. */
export function fixtureIds(prefix: string) {
  const run = crypto.randomUUID().slice(0, 8);
  const p = `${prefix}-${run}`;
  return {
    prefix: p,
    org: `${p}-org`,
    otherOrg: `${p}-org2`,
    user: `${p}-user`,
  };
}

export type Ids = ReturnType<typeof fixtureIds>;

export async function seed(ids: Ids): Promise<void> {
  await db.insert(user).values({
    id: ids.user,
    email: `${ids.user}@example.com`,
    name: "Store Test",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.insert(organization).values([
    { id: ids.org, name: ids.org, slug: ids.org, createdAt: new Date() },
    {
      id: ids.otherOrg,
      name: ids.otherOrg,
      slug: ids.otherOrg,
      createdAt: new Date(),
    },
  ]);
}

/** Templates, versions and library files cascade with the orgs. */
export async function cleanup(ids: Ids): Promise<void> {
  await db
    .delete(organization)
    .where(inArray(organization.id, [ids.org, ids.otherOrg]));
  await db.delete(user).where(eq(user.id, ids.user));
}

export async function resetOrg(ids: Ids): Promise<void> {
  await db
    .delete(template)
    .where(inArray(template.organizationId, [ids.org, ids.otherOrg]));
  await db
    .delete(templateLibraryFile)
    .where(
      inArray(templateLibraryFile.organizationId, [ids.org, ids.otherOrg])
    );
}

export function recordingLogger() {
  const warns: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const errors: Array<{ message: string; error?: unknown }> = [];
  const log: StoreLogger = {
    warn: (message, data) => warns.push({ message, data }),
    error: (message, error) => errors.push({ message, error }),
  };
  return { log, warns, errors };
}

export function ctxFor(
  ids: Ids,
  origin: TemplateOrigin,
  overrides: Partial<StoreContext> = {}
): StoreContext {
  return {
    db,
    organizationId: ids.org,
    userId: ids.user,
    apiKeyId: null,
    origin,
    compile: inProcessCompiler,
    ...overrides,
  };
}

export async function addLibraryFile(
  organizationId: string,
  path: string,
  source: string
): Promise<void> {
  const { sourceHash } = await import("@wraps/template-engine");
  await db.insert(templateLibraryFile).values({
    organizationId,
    path,
    source,
    sourceHash: sourceHash(source),
  });
}

export const SIMPLE = `import { Html, Text } from "@react-email/components";
export default function Welcome() {
  return (
    <Html>
      <Text>Hello {"{{firstName|there}}"}</Text>
    </Html>
  );
}
`;

export const SIMPLE_V2 = SIMPLE.replace("Hello", "Hi there");

export const FOOTER_PATH = "templates/_components/footer.tsx";

export const FOOTER = `import { Text } from "@react-email/components";
export function Footer() {
  return <Text>Sent by Acme</Text>;
}
`;

export const WITH_FOOTER = `import { Html, Text } from "@react-email/components";
import { Footer } from "./_components/footer";
export default function Welcome() {
  return (
    <Html>
      <Text>Hi {"{{name}}"}</Text>
      <Footer />
    </Html>
  );
}
`;

export const CODE_ONLY = `import { Html } from "@react-email/components";
import _ from "lodash";
export default function T() {
  return <Html>{_.x}</Html>;
}
`;

export const SYNTAX_ERROR = "export default function (";

export const CLIENT_HTML = "<html><body>client compiled</body></html>";
