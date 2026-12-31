/**
 * No server action reads, changes or stores another organization's rows.
 *
 * Organization A's owner calls every server action: first with A's own ids
 * (the control, which has to get past the lookup), then with organization B's
 * ids, then with B's ids and B's organization. After each of the last two,
 * every row of B's is as it was, and the answer holds nothing of B's. After
 * the last action, no row of A's holds one of B's ids.
 *
 * The actions come from a walk over the files that start with "use server", so
 * a new action fails this file until it has a row in `ACTION_ROWS`, a list in
 * `LISTS` or a reason in `EXCEPTIONS`.
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as schema from "@wraps/db";
import { generateConfirmationToken } from "@wraps/email";
import { and, eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  generateUnsubscribeToken,
  verifyUnsubscribeToken,
} from "@/lib/unsubscribe-token";
import {
  casesOf,
  contactEmailOf,
  EXPORT_FILTER,
  emailOf,
  HAS_EMAIL,
  type Ids,
  type Insert,
  inTopic,
  OWN_TEXT,
  type Recorded,
  ROW_TYPES,
  type RowType,
  slugOf,
  twoOrganizations,
  uuidOf,
} from "../../../../api/src/__tests__/fixtures/two-organizations";
import { baseOrgIds } from "../../../../api/src/(ee)/__tests__/fixtures/real-db";

const { db } = schema;

// ── What is mocked ─────────────────────────────────────────────────────────

// Nothing leaves this file: AWS, the API, better-auth's own calls, email and
// notifications. Each attempt is counted, kept with what it was given, and
// refused, unless the row has an answer for it. Actions catch what they throw
// and log it, so each logged error is kept too.
const { outside, offline, refuse, logged, session, later } = vi.hoisted(() => {
  const outside = {
    calls: 0,
    given: [] as unknown[],
    answers: {} as Record<string, unknown>,
  };
  const attempt = (name: string, given: unknown) => {
    outside.calls += 1;
    outside.given.push(given);
    return name in outside.answers
      ? Promise.resolve(outside.answers[name])
      : Promise.reject(new Error("nothing leaves this test"));
  };
  const refuse =
    (name: string) =>
    (...given: unknown[]) =>
      attempt(name, given);
  const offline = async <T extends Record<string, unknown>>(
    load: () => Promise<T>
  ) => {
    const actual = await load();
    for (const value of Object.values(actual)) {
      if (
        typeof value === "function" &&
        /Client$/.test(value.name) &&
        value.prototype
      ) {
        value.prototype.send = (command: { input: unknown }) =>
          attempt(command.constructor.name, command.input);
      }
    }
    return actual;
  };
  return {
    outside,
    offline,
    refuse,
    logged: [] as unknown[][],
    session: { user: { id: "", email: "" } },
    later: [] as Promise<unknown>[],
  };
});
vi.mock("@aws-sdk/client-cloudformation", (load) => offline(load));
vi.mock("@aws-sdk/client-cloudwatch", (load) => offline(load));
vi.mock("@aws-sdk/client-dynamodb", (load) => offline(load));
vi.mock("@aws-sdk/client-eventbridge", (load) => offline(load));
vi.mock("@aws-sdk/client-mailmanager", (load) => offline(load));
vi.mock("@aws-sdk/client-marketplace-metering", (load) => offline(load));
vi.mock("@aws-sdk/client-pinpoint-sms-voice-v2", (load) => offline(load));
vi.mock("@aws-sdk/client-s3", (load) => offline(load));
vi.mock("@aws-sdk/client-ses", (load) => offline(load));
vi.mock("@aws-sdk/client-sesv2", (load) => offline(load));
vi.mock("@aws-sdk/client-sqs", (load) => offline(load));
vi.mock("@aws-sdk/client-sts", (load) => offline(load));
vi.mock("@aws-sdk/lib-dynamodb", (load) => offline(load));
vi.mock("@/lib/aws/credential-cache", async (load) => ({
  ...(await load<object>()),
  getOrAssumeRole: refuse("getOrAssumeRole"),
}));
vi.mock("@/lib/aws/assume-role", async (load) => ({
  ...(await load<object>()),
  assumeRole: refuse("assumeRole"),
  getCredentials: refuse("getCredentials"),
}));

vi.mock("@wraps/auth", () => ({
  auth: {
    api: new Proxy(
      {},
      {
        // Every method but this one is an attempt to leave.
        get: (_api, method) =>
          method === "getSession"
            ? async () => ({
                user: { ...session.user, name: "Real DB Test User" },
                session: { id: "session", token: "session-token" },
              })
            : refuse(String(method)),
      }
    ),
  },
}));
vi.mock("@wraps/auth/step-up/session", async (load) => ({
  ...(await load<object>()),
  requireRecentAuth: async () => ({ ok: true }),
}));
const send = vi.hoisted(() => async (...given: unknown[]) => {
  outside.calls += 1;
  outside.given.push(given);
});
vi.mock("@wraps/auth/notify", async (load) => ({
  ...(await load<object>()),
  notifyOrg: send,
  notifyUser: send,
}));
vi.mock("@wraps/email/emails/invitation", async (load) => ({
  ...(await load<object>()),
  sendInvitationEmail: send,
}));
vi.mock("@wraps/email/emails/mobile-rescue", async (load) => ({
  ...(await load<object>()),
  sendMobileRescueEmail: send,
}));
vi.mock("@wraps/email-send", async (load) => ({
  ...(await load<object>()),
  sendEmail: ({ client: _client, ...email }: { client: unknown }) =>
    refuse("sendEmail")(email),
}));
vi.mock("@/lib/posthog-server", () => ({
  getPostHogClient: () => ({ capture: () => undefined }),
}));

vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("next/cache", async (load) => ({
  ...(await load<object>()),
  revalidatePath: () => undefined,
  updateTag: () => undefined,
}));
vi.mock("next/server", async (load) => ({
  ...(await load<object>()),
  after: (task: () => unknown) => {
    later.push(Promise.resolve(task()));
  },
}));
vi.mock("@/lib/logger", async (load) => {
  const silent = {
    error: (...args: unknown[]) => {
      logged.push(args);
    },
    warn: () => undefined,
    info: () => undefined,
    debug: () => undefined,
  };
  return {
    ...(await load<object>()),
    logger: silent,
    createActionLogger: () => silent,
    createRequestLogger: () => silent,
  };
});

vi.stubGlobal("fetch", refuse("fetch"));
// Unset, an action skips its call to the API, and an id that got past a lookup
// would leave no trace.
process.env.NEXT_PUBLIC_API_URL = "https://api.invalid";
process.env.NEXT_PUBLIC_APP_URL = "https://app.invalid";

// ── The two organizations ──────────────────────────────────────────────────

const PREFIX = `isw-${crypto.randomUUID().slice(0, 8)}`;
const ids = baseOrgIds(PREFIX);
const orgs = twoOrganizations(PREFIX, {
  // Several actions refuse an id that isn't a UUID before they look it up.
  base: {
    ...ids,
    org: uuidOf(ids.org),
    otherOrg: uuidOf(ids.otherOrg),
    awsAccount: uuidOf(ids.awsAccount),
    otherAwsAccount: uuidOf(ids.otherAwsAccount),
  },
  uuidTypes: ["batch", "scheduledBatch", "failedBatch", "workflow"],
});
const { A, B, base } = orgs;

type Org = { id: string; slug: string };
const ORG_A: Org = { id: base.org, slug: ids.org };
const ORG_B: Org = { id: base.otherOrg, slug: ids.otherOrg };
/** A second organization of A's owner's, with no rows. */
const ORG_EMPTY: Org = {
  id: uuidOf(`${PREFIX}-empty`),
  slug: `${PREFIX}-empty`,
};
const OWNER = { id: base.user, email: emailOf(PREFIX) };

/** The dashboard's own row types, next to the shared ones. */
const OWN_TYPES = [
  "member",
  "invitation",
  "joinedInvitation",
  "ssoProvider",
  "accountPermission",
] as const;
type OwnType = (typeof OWN_TYPES)[number];
type Need = RowType | OwnType;
const isShared = (type: Need): type is RowType =>
  (ROW_TYPES as readonly string[]).includes(type);

/** One set of an organization's rows, with the values an action can name. */
type RowSet = Ids &
  Record<OwnType, string> & {
    org: Org;
    /** The person behind `member` and `accountPermission`. */
    memberUser: string;
    /** The person `invitation` was sent to. */
    invitee: { id: string; email: string };
    /** Taken by B's organization, free for A to take. */
    orgSlug: string;
    /** Connected by B, free for A to connect. */
    newAccountNumber: string;
  };

function ownTypesOf(key: string) {
  const own = Object.fromEntries(
    OWN_TYPES.map((type) => [type, `${key}-${type}`])
  ) as Record<OwnType, string>;
  return {
    ...own,
    // For B's set this is `B.user`.
    memberUser: uuidOf(`${key}-user`),
    invitee: { id: `${key}-invitee`, email: emailOf(`${key}-invitee`) },
  };
}

const ownSet = (set: string, needs: readonly Need[]): RowSet => ({
  ...orgs.ownIds(set, needs.filter(isShared)),
  ...ownTypesOf(`${PREFIX}-${set}`),
  org: ORG_A,
  orgSlug: `${PREFIX}-${set}-new`,
  newAccountNumber: "000000000002",
});

const theirSet = (set: string, names?: RowType): RowSet => ({
  ...orgs.theirIds(set, names),
  ...ownTypesOf(`${PREFIX}-b`),
  org: ORG_B,
  orgSlug: ORG_B.slug,
  newAccountNumber: B.accountNumber,
});

const verificationOf = (provider: string) => `_better-auth-token-${provider}`;

/** The rows of one of the dashboard's own types. */
function ownRowsOf(type: OwnType, set: RowSet): Insert[] {
  const id = set[type];
  const theirs = set.org === ORG_B;
  const { text, createdAt } = theirs ? B : A;
  const tomorrow = new Date(Date.now() + 24 * 3_600_000);
  // B has its member's user from the shared rows, and its invitee has none.
  const person = (user: string, email: string): Insert[] =>
    theirs
      ? []
      : [
          [
            schema.user,
            {
              id: user,
              email,
              name: text(),
              emailVerified: true,
              createdAt,
              updatedAt: createdAt,
            },
          ],
        ];
  const invitation = {
    id,
    organizationId: set.org.id,
    email: set.invitee.email,
    role: "member",
    inviterId: theirs ? B.user : A.user,
    expiresAt: tomorrow,
    createdAt,
  };
  switch (type) {
    case "member":
      return [
        ...person(set.memberUser, emailOf(set.memberUser)),
        [
          schema.member,
          {
            id,
            organizationId: set.org.id,
            userId: set.memberUser,
            role: "member",
            createdAt,
          },
        ],
      ];
    case "invitation":
      return [
        ...person(set.invitee.id, set.invitee.email),
        [schema.invitation, { ...invitation, status: "pending" }],
      ];
    case "joinedInvitation":
      return [[schema.invitation, { ...invitation, status: "accepted" }]];
    case "ssoProvider":
      return [
        [
          schema.ssoProvider,
          {
            id,
            providerId: id,
            issuer: "https://issuer.invalid",
            domain: `${id}.example.com`,
            oidcConfig: JSON.stringify({ clientSecret: text() }),
            organizationId: set.org.id,
            createdAt,
          },
        ],
        [
          schema.verification,
          {
            id: `${id}-verification`,
            identifier: verificationOf(id),
            value: text(),
            expiresAt: tomorrow,
          },
        ],
      ];
    case "accountPermission":
      return [
        [
          schema.awsAccountPermission,
          {
            id,
            userId: set.memberUser,
            awsAccountId: set.account,
            permissions: ["view"],
          },
        ],
      ];
    default:
      return type satisfies never;
  }
}

// ── The calls ──────────────────────────────────────────────────────────────

type Answer = Record<string, unknown> | string | null;

type Row = {
  /** Which value is the other organization's, when an action has several rows. */
  id?: string;
  needs: Need[];
  /**
   * `own` holds the caller's rows and `other` the one the action names, which
   * is B's after the control. With B's organization both are B's. `mine` is
   * always A's: the one the token belongs to.
   */
  args: (
    own: RowSet,
    other: RowSet,
    org: Org,
    mine: RowSet
  ) => unknown[] | Promise<unknown[]>;
  /** The type of row the action writes, when it isn't the first of `needs`. */
  writes?: Need;
  /** Gives a set of A's the state the action asks for, before the call. */
  prepare?: (set: RowSet) => Promise<unknown>;
  /** B's row needs that state too, or the action has nothing to change. */
  preparesTheirs?: true;
  /**
   * The type of B's row whose email or slug the action names, or `true` for a
   * value that no row is seeded for. Names are per organization, so the answer
   * is the control's.
   */
  names?: RowType | true;
  /**
   * Past the lookup the action calls AWS or the API, which are offline here.
   * So the control may fail, but has to make that call.
   */
  needsAws?: true;
  /** What the calls to AWS answer, by command, for code that runs after them. */
  answers?: Record<string, unknown>;
  /**
   * With B's value and A's organization the action still makes its call, and
   * logs that it failed: the API it calls checks the id, or the call is for
   * A's own account. Every other rule holds.
   */
  forwards?: true;
  /** The fields it doesn't take that it refuses: the row says why. */
  refusesFields?: readonly ("organizationId" | "id")[];
  /** The control is signed in as the person A invited: A's owner is a member. */
  asInvitee?: true;
  /** The one value of B's that the answer shows, on purpose. */
  shows?: "invitation.email";
  /** The control found its row, where the answer doesn't show it. */
  found?: (
    answer: Record<string, unknown>,
    own: RowSet
  ) => boolean | Promise<boolean>;
  /** What B's id must get, where neither a row nor the answer would show it. */
  refused?: (answer: Answer) => boolean;
};

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const exactly = (expected: unknown) => (answer: unknown) =>
  same(answer, expected);

const sum = (values: Iterable<unknown>) =>
  [...values].reduce<number>((total, value) => total + Number(value), 0);

/** `(id, organizationId, …rest)`, with the other set's id. */
const idFirst = (type: Need, ...rest: unknown[]) =>
  ({
    needs: [type],
    args: (_own: RowSet, other: RowSet, org: Org) => [
      other[type],
      org.id,
      ...rest,
    ],
  }) satisfies Row;

/** `(organizationId, id, …rest)`, with the other set's id. */
const orgFirst = (type: Need, ...rest: unknown[]) =>
  ({
    needs: [type],
    args: (_own: RowSet, other: RowSet, org: Org) => [
      org.id,
      other[type],
      ...rest,
    ],
  }) satisfies Row;

const refusal = (error: string) => exactly({ success: false, error });

const withAws = (row: Row): Row => ({ ...row, needsAws: true });
const forwarding = (row: Row): Row => ({ ...row, forwards: true });

const formOf = (fields: Record<string, string>) => {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return form;
};

/** One row for each audience a broadcast can name. */
const AUDIENCES: [string, RowType, (other: RowSet) => object][] = [
  [
    "topicId",
    "subscription",
    (other) => ({ audienceType: "topic", topicId: other.topic }),
  ],
  [
    "segmentId",
    "segment",
    (other) => ({ audienceType: "segment", segmentId: other.segment }),
  ],
];
const byAudience = (
  row: (
    filter: (other: RowSet) => object,
    /** How many of A's contacts are in A's audience. */
    size: () => Promise<number>
  ) => Row
): Row[] =>
  AUDIENCES.map(([id, type, filter]) => {
    const { needs, ...rest } = row(
      filter,
      id === "topicId" ? async () => 1 : reachable
    );
    return { ...rest, id, needs: [...needs, "contact", type] };
  });

const BROADCAST = {
  channel: "email",
  name: "Isolation",
  subject: "Isolation",
  from: "sender@example.com",
};
/** One row for each id a broadcast can name, each sent on its own. */
function broadcastRefs(
  needs: Need[],
  args: (own: RowSet, org: Org, data: object) => unknown[],
  data: () => object = () => ({})
): Row[] {
  const base = (own: RowSet) => ({
    ...BROADCAST,
    htmlContent: "<p>Isolation</p>",
    awsAccountId: own.account,
    recipientFilter: { audienceType: "all" },
    ...data(),
  });
  const rows: Row[] = [
    {
      id: "templateId",
      needs: [...needs, "contact", "template"],
      refused: refusal("Template not found"),
      args: (own, other, org) =>
        args(own, org, {
          ...base(own),
          htmlContent: undefined,
          templateId: other.template,
        }),
    },
    {
      id: "awsAccountId",
      needs: [...needs, "contact"],
      args: (own, other, org) =>
        args(own, org, { ...base(own), awsAccountId: other.account }),
    },
    ...byAudience((filter) => ({
      needs,
      args: (own, other, org) =>
        args(own, org, { ...base(own), recipientFilter: filter(other) }),
    })),
  ];
  return rows.map((row) => ({ ...row, writes: "batch" }));
}

const nextWeek = () => new Date(Date.now() + 7 * 24 * 3_600_000);

/** A segment in an answer. */
type Sized = { memberCount: number };

/** How many of A's contacts an email broadcast reaches: its segments' size. */
async function reachable() {
  return await db.$count(
    schema.contact,
    and(
      eq(schema.contact.organizationId, base.org),
      eq(schema.contact.emailStatus, "active")
    )
  );
}

/** The control subscribed a contact to its topic. */
const subscribes: Row["found"] = async (_answer, own) =>
  (await db.$count(
    schema.contactTopic,
    // biome-ignore lint/plugin: the topic id is unique to one set of A's rows.
    eq(schema.contactTopic.topicId, own.topic)
  )) === 1;

/** The control ended its contact's subscription. */
const unsubscribes: Row["found"] = async (_answer, own) =>
  (await db.$count(
    schema.contactTopic,
    // biome-ignore lint/plugin: the topic id is unique to one set of A's rows.
    and(
      eq(schema.contactTopic.topicId, own.topic),
      eq(schema.contactTopic.status, "unsubscribed")
    )
  )) === 1;

const CREDENTIALS = {
  accessKeyId: "id",
  secretAccessKey: "secret",
  sessionToken: "token",
};
/** SES's answer for an address on its suppression list. */
const LISTED = { SuppressedDestination: { Reason: "BOUNCE" } };

const contactOf = (set: RowSet) =>
  and(
    eq(schema.contact.organizationId, set.org.id),
    eq(schema.contact.email, contactEmailOf(set))
  );
const suppressed = (set: RowSet) =>
  db
    .update(schema.contact)
    .set({ emailStatus: "suppressed" })
    .where(contactOf(set));
/** The control left its contact with this status. */
const hasStatus =
  (status: "active" | "suppressed"): Row["found"] =>
  async (_answer, own) =>
    (await db.$count(
      schema.contact,
      and(contactOf(own), eq(schema.contact.emailStatus, status))
    )) === 1;

/** The control ended its person's access to the account. */
const revokes: Row["found"] = async (_answer, own) =>
  (await db.$count(
    schema.awsAccountPermission,
    // biome-ignore lint/plugin: the id is unique to one set of A's rows.
    eq(schema.awsAccountPermission.id, own.accountPermission)
  )) === 0;

/** The import made a contact, and found none to update. */
const createsOne = ({ created, updated }: Record<string, unknown>) =>
  created === 1 && updated === 0;

/** The variable that no contact has a value for: see `complete`. */
const NO_COVERAGE = {
  success: true,
  allFail: false,
  missingCount: 0,
  totalSampled: 0,
  totalRecipients: 0,
};

const TRIGGER = {
  id: "trigger",
  type: "trigger",
  name: "Trigger",
  position: { x: 0, y: 0 },
  config: { type: "trigger", triggerType: "api" },
};
const step = (type: string, config: object, rest: object = {}) => ({
  id: "step-1",
  type,
  name: "Step",
  position: { x: 0, y: 1 },
  config: { type, ...config },
  ...rest,
});
const updatesWorkflow = (
  id: string,
  type: Need,
  data: (other: RowSet) => object
): Row => ({
  id,
  needs: ["workflow", type],
  args: (own, other, org) => [own.workflow, org.id, data(other)],
});

const SEGMENT = { name: "Isolation", condition: HAS_EMAIL };

const tokenOf = (mine: RowSet) =>
  generateUnsubscribeToken(mine.contact, ORG_A.id);

/** One row for each value next to A's preference token. */
const byToken = (needs: Need[], ...rest: unknown[]): Row[] => [
  {
    id: "contactId",
    needs,
    args: async (_own, other, org, mine) => [
      await tokenOf(mine),
      other.contact,
      org.id,
      ...rest,
    ],
  },
  {
    id: "organizationId",
    needs,
    args: async (_own, other, _org, mine) => [
      await tokenOf(mine),
      mine.contact,
      other.org.id,
      ...rest,
    ],
  },
];

const doubleOptIn = (own: RowSet) =>
  Promise.all([
    db
      .update(schema.topic)
      .set({ doubleOptIn: true })
      .where(
        and(
          eq(schema.topic.id, own.topic),
          eq(schema.topic.organizationId, base.org)
        )
      ),
    db
      .update(schema.contactTopic)
      .set({ status: "pending" })
      // biome-ignore lint/plugin: the topic id is unique to one set of A's rows.
      .where(eq(schema.contactTopic.topicId, own.topic)),
  ]);

/**
 * One row for each value an action names that can be another organization's: an
 * id, an email address, a slug, a provider, or a field that holds one.
 */
const ACTION_ROWS: Record<string, Row | Row[]> = {
  "actions/address-detail#getAddressDetail": [
    {
      id: "address",
      needs: ["message"],
      args: (_own, other, org) => [
        org.id,
        { address: contactEmailOf(other), suppressedAwsAccountId: null },
      ],
      found: ({ contact, problemSends, totals }, own) =>
        (contact as { id: string } | null)?.id === own.contact &&
        (problemSends as unknown[]).length === 1 &&
        same(totals, { sends: 1, bounces: 1, complaints: 0, suppressed: 0 }),
      refused: (answer) => {
        const { contact, problemSends, totals, lastProblemAt } =
          answer as Record<string, unknown>;
        return (
          contact === null &&
          lastProblemAt === null &&
          same(problemSends, []) &&
          same(totals, { sends: 0, bounces: 0, complaints: 0, suppressed: 0 })
        );
      },
    },
    {
      id: "suppressedAwsAccountId",
      needs: ["message"],
      args: (own, other, org) => [
        org.id,
        {
          address: contactEmailOf(own),
          suppressedAwsAccountId: other.account,
        },
      ],
    },
  ],

  "actions/agents#killAgent": withAws(idFirst("agent")),
  "actions/agents#approveSend": withAws(idFirst("approval")),
  "actions/agents#rejectSend": withAws(idFirst("approval")),

  "actions/api-keys#createApiKey": {
    // Names nothing. The people A set up to be told about new keys are told.
    needs: [],
    writes: "apiKey",
    forwards: true,
    args: (_own, _other, org) => [org.id, { name: "Isolation" }],
  },
  "actions/api-keys#updateApiKey": idFirst("apiKey", { name: "Changed" }),
  "actions/api-keys#deleteApiKey": idFirst("apiKey"),

  "actions/audit-log#listAuditLogs": [
    {
      id: "filter.actorId",
      needs: ["auditLog"],
      args: (_own, other, org) => [
        org.id,
        { limit: 100, filter: { actorId: other.user } },
      ],
      found: (answer) => (answer.data as unknown[]).length > 0,
      refused: (answer) => same((answer as Record<string, unknown>).data, []),
    },
    {
      id: "cursor",
      needs: ["auditLog"],
      args: (_own, other, org) => [
        org.id,
        {
          limit: 100,
          cursor: JSON.stringify({ createdAt: new Date(), id: other.auditLog }),
        },
      ],
      found: (answer) => (answer.data as unknown[]).length > 0,
    },
  ],

  "actions/aws-accounts#connectAWSAccountAction": {
    // An AWS account can be connected to several organizations: each has a role
    // of its own in it. So the call goes on to that role. What the action does
    // once it has the role's credentials isn't run here. A form that names two
    // organizations is refused.
    id: "accountId",
    needs: [],
    writes: "account",
    names: true,
    needsAws: true,
    forwards: true,
    refusesFields: ["organizationId"],
    args: (_own, other, org) => [
      null,
      formOf({
        organizationId: org.id,
        name: "Isolation",
        accountId: other.newAccountNumber,
        region: "us-east-1",
        roleArn: "arn:aws:iam::000000000002:role/wraps",
        externalId: `wraps-${uuidOf("isolation")}`,
      }),
    ],
  },
  "actions/aws-accounts#scanAWSAccountFeatures": withAws(idFirst("account")),
  "actions/aws-accounts#deleteAWSAccount": idFirst("account"),
  "actions/aws-accounts#saveWebhookSecretAction": {
    needs: ["account"],
    args: (_own, other, org) => [other.account, "a".repeat(64), org.id],
  },
  "actions/aws-accounts#renameAWSAccountAction": {
    needs: ["account"],
    refused: refusal("AWS account not found"),
    args: (_own, other, org) => [other.account, "Changed", org.id],
  },
  "actions/aws-accounts#saveDailyQuotaReserveAction": {
    needs: ["account"],
    args: (_own, other, org) => [other.account, 10, org.id],
  },
  "actions/aws-accounts#removeWebhookSecretAction": idFirst("account"),
  "actions/aws-accounts#getVerifiedDomains": withAws(idFirst("account")),
  "actions/aws-accounts#getSMSPhoneNumbers": withAws(idFirst("account")),

  "actions/batch#getBatchSend": idFirst("batch"),
  "actions/batch#checkTemplateVariableCoverage": [
    {
      id: "templateId",
      needs: ["template", "subscription"],
      args: (own, other, org) => [
        org.id,
        other.template,
        { audienceType: "topic", topicId: own.topic },
      ],
      found: exactly({
        success: true,
        allFail: true,
        missingCount: 1,
        totalSampled: 1,
        totalRecipients: 1,
        missingVariables: [OWN_TEXT],
      }),
      refused: exactly({ ...NO_COVERAGE, missingVariables: [] }),
    },
    ...byAudience((filter, size) => ({
      needs: ["template"],
      args: (own, other, org) => [org.id, own.template, filter(other)],
      found: async ({ totalRecipients }) => totalRecipients === (await size()),
      refused: exactly({ ...NO_COVERAGE, missingVariables: [OWN_TEXT] }),
    })),
  ],
  "actions/batch#checkHtmlVariableCoverage": byAudience((filter, size) => ({
    needs: [],
    writes: "batch",
    args: (_own, other, org) => [
      org.id,
      "<p>{{isolation}}</p>",
      "Isolation",
      filter(other),
    ],
    found: async ({ totalRecipients }) => totalRecipients === (await size()),
    refused: exactly({ ...NO_COVERAGE, missingVariables: ["isolation"] }),
  })),
  "actions/batch#checkBroadcastSendDuration": {
    ...withAws(orgFirst("account", "email", 1, false)),
    refused: exactly({ success: true, available: false }),
  },
  "actions/batch#createBatchSend": broadcastRefs([], (_own, org, data) => [
    org.id,
    data,
  ]).map(withAws),
  "actions/batch#saveDraftBatchSend": broadcastRefs([], (_own, org, data) => [
    org.id,
    data,
  ]),
  "actions/batch#updateDraftBatchSend": [
    { ...idFirst("batch", { name: "Changed" }), id: "batchId" },
    ...broadcastRefs(["batch"], (own, org, data) => [own.batch, org.id, data]),
  ],
  "actions/batch#promoteDraftToSend": [
    {
      ...withAws(idFirst("batch", { name: "Changed" })),
      id: "batchId",
      needs: ["batch", "contact"],
      refused: refusal("Draft not found"),
    },
    ...broadcastRefs(["batch"], (own, org, data) => [
      own.batch,
      org.id,
      data,
    ]).map(withAws),
  ],
  "actions/batch#updateScheduledBatchSend": [
    {
      id: "batchId",
      needs: ["scheduledBatch", "contact"],
      needsAws: true,
      args: (own, other, org) => [
        other.scheduledBatch,
        org.id,
        {
          ...BROADCAST,
          htmlContent: "<p>Isolation</p>",
          awsAccountId: own.account,
          recipientFilter: { audienceType: "all" },
          scheduledFor: nextWeek(),
        },
      ],
    },
    ...broadcastRefs(
      ["scheduledBatch"],
      (own, org, data) => [own.scheduledBatch, org.id, data],
      () => ({ scheduledFor: nextWeek() })
    ).map(withAws),
  ],
  "actions/batch#deleteDraftBatchSend": idFirst("batch"),
  "actions/batch#duplicateBatchSend": idFirst("batch"),
  "actions/batch#cancelBatchSend": withAws(idFirst("scheduledBatch")),
  "actions/batch#resumeBatchSend": withAws(idFirst("failedBatch")),
  "actions/batch#getRecipientCount": byAudience((filter, size) => ({
    needs: [],
    args: (_own, other, org) => [org.id, "email", filter(other)],
    found: async ({ count }) => count === (await size()),
    refused: exactly({ success: true, count: 0 }),
  })),
  "actions/batch#listBroadcastRecipientOutcomes": {
    ...idFirst("batch", {}),
    needs: ["message"],
    found: (answer, own) =>
      JSON.stringify(answer).includes(contactEmailOf(own)),
  },
  "actions/batch#exportBroadcastRecipients": {
    ...idFirst("batch", {}),
    needs: ["message"],
    found: (answer, own) =>
      JSON.stringify(answer).includes(contactEmailOf(own)),
  },
  "actions/batch#getSampleContacts": byAudience((filter) => ({
    needs: [],
    args: (_own, other, org) => [org.id, "email", filter(other), 5],
    found: (answer) => (answer.contacts as unknown[]).length > 0,
    refused: exactly({ success: true, contacts: [], totalCount: 0 }),
  })),
  "actions/batch#extractTemplateVariables": orgFirst("template"),
  "actions/batch#getTemplateContent": orgFirst("template"),

  "actions/broadcast-test-send#sendBroadcastTest": broadcastRefs(
    [],
    (_own, org, data) => [
      org.id,
      { ...data, subject: "{{email}}", to: "to@example.com" },
    ]
  ).map((row) =>
    // A test goes out for an empty audience too, with placeholder values. With
    // contacts, it is rendered for one of them.
    row.id === "topicId" || row.id === "segmentId"
      ? {
          ...forwarding(withAws(row)),
          answers: {
            getOrAssumeRole: CREDENTIALS,
            sendEmail: { messageId: "sent" },
          },
          found: ({ success, renderedAs }) =>
            success === true && typeof renderedAs === "string",
          refused: (answer) => {
            const { success, renderedAs } = answer as Record<string, unknown>;
            return success === true && renderedAs === null;
          },
        }
      : withAws(row)
  ),

  // The API checks the account.
  "actions/console-policy#recheckConsolePolicyAction": forwarding(
    withAws(idFirst("account"))
  ),

  "actions/contacts-analytics#getContactTimeline": {
    ...idFirst("contact", {}),
    needs: ["message", "event"],
    found: (answer, own) =>
      [own.message, own.event].every((id) =>
        JSON.stringify(answer).includes(`"${id}"`)
      ),
    refused: refusal("Contact not found"),
  },

  "actions/contacts-bulk#bulkCreateContactsFromEmails": {
    id: "emails",
    needs: [],
    names: "contact",
    args: (_own, other, org) => [org.id, [contactEmailOf(other)]],
    found: exactly({ success: true, created: 1, skipped: 0, errors: [] }),
    refused: exactly({ success: true, created: 1, skipped: 0, errors: [] }),
  },
  "actions/contacts-bulk#checkExistingContacts": {
    id: "emails",
    needs: ["contact"],
    args: (_own, other, org) => [org.id, [contactEmailOf(other)]],
    found: (answer, own) => JSON.stringify(answer).includes(own.contact),
    refused: exactly({ success: true, existing: {} }),
  },
  "actions/contacts-bulk#bulkDeleteContacts": {
    needs: ["contact"],
    args: (_own, other, org) => [org.id, [other.contact]],
    found: async (_answer, own) =>
      (await db.$count(
        schema.contact,
        and(
          eq(schema.contact.id, own.contact),
          eq(schema.contact.organizationId, base.org)
        )
      )) === 0,
    // It answers with the number of ids it was sent.
    refused: exactly({ success: true, count: 1 }),
  },

  "actions/contacts-topics#subscribeContactToTopics": [
    {
      id: "contactId",
      needs: ["contact", "topic"],
      args: (own, other, org) => [other.contact, org.id, [own.topic]],
      found: subscribes,
    },
    {
      id: "topicIds",
      needs: ["contact", "topic"],
      args: (own, other, org) => [own.contact, org.id, [other.topic]],
      found: subscribes,
    },
  ],
  "actions/contacts-topics#bulkSubscribeContactsToTopics": [
    {
      id: "contactIds",
      needs: ["contact", "topic"],
      args: (own, other, org) => [org.id, [other.contact], [own.topic]],
      found: exactly({ success: true, count: 1, keptUnsubscribed: 0 }),
      refused: exactly({ success: true, count: 0, keptUnsubscribed: 0 }),
    },
    {
      id: "topicIds",
      needs: ["contact", "topic"],
      args: (own, other, org) => [org.id, [own.contact], [other.topic]],
      found: exactly({ success: true, count: 1, keptUnsubscribed: 0 }),
      refused: exactly({ success: true, count: 0, keptUnsubscribed: 0 }),
    },
  ],
  "actions/contacts-topics#bulkUnsubscribeContactsFromTopics": [
    {
      id: "contactIds and topicIds",
      needs: ["subscription"],
      args: (_own, other, org) => [org.id, [other.contact], [other.topic]],
      found: exactly({ success: true, count: 1 }),
      refused: exactly({ success: true, count: 0 }),
    },
    {
      id: "topicIds",
      needs: ["subscription"],
      args: (own, other, org) => [org.id, [own.contact], [other.topic]],
      found: exactly({ success: true, count: 1 }),
      refused: exactly({ success: true, count: 0 }),
    },
  ],
  "actions/contacts-topics#unsubscribeContactFromTopics": [
    {
      id: "contactId and topicIds",
      needs: ["subscription"],
      args: (_own, other, org) => [other.contact, org.id, [other.topic]],
      found: unsubscribes,
    },
    {
      id: "topicIds",
      needs: ["subscription"],
      args: (own, other, org) => [own.contact, org.id, [other.topic]],
      found: unsubscribes,
    },
  ],

  "actions/contacts#listContacts": {
    id: "topicId",
    needs: ["subscription"],
    args: (_own, other, org) => [org.id, { topicId: other.topic }],
    found: ({ contacts }, own) =>
      (contacts as { id: string }[]).map(({ id }) => id).join() === own.contact,
    refused: (answer) => {
      const { contacts, total } = answer as Record<string, unknown>;
      return same(contacts, []) && total === 0;
    },
  },
  "actions/contacts#getContact": idFirst("contact"),
  "actions/contacts#createContact": [
    {
      id: "email",
      needs: [],
      names: "contact",
      writes: "contact",
      args: (_own, other, org) => [org.id, { email: contactEmailOf(other) }],
    },
    {
      id: "topicIds",
      needs: ["topic"],
      writes: "contact",
      args: (own, other, org) => [
        org.id,
        { email: contactEmailOf(own), topicIds: [other.topic] },
      ],
      found: subscribes,
    },
  ],
  "actions/contacts#updateContact": [
    { ...idFirst("contact", { firstName: "Changed" }), id: "contactId" },
    {
      // A's contact takes the address, and the API is told that it changed.
      id: "email",
      needs: ["contact"],
      names: "contact",
      forwards: true,
      args: (own, other, org) => [
        own.contact,
        org.id,
        { email: contactEmailOf(other) },
      ],
    },
  ],
  "actions/contacts#deleteContact": idFirst("contact"),

  "actions/domains#getConfigurationSetDetail": withAws(
    orgFirst("account", "wraps-email-tracking")
  ),
  "actions/domains#probeTrackingDomain": withAws(
    orgFirst("account", "wraps-email-tracking")
  ),
  "actions/domains#checkDomainAuth": withAws(
    orgFirst("account", "example.com")
  ),
  "actions/domains#addSendingDomain": withAws(
    orgFirst("account", "example.com")
  ),
  "actions/domains#attachDomainTracking": withAws(
    orgFirst("account", "example.com")
  ),

  "actions/(ee)/workflow-readiness#checkWorkflowReadiness": [
    {
      id: "workflowId",
      needs: ["workflow"],
      args: (_own, other, org) => [
        other.workflow,
        org.id,
        { templateIds: [], conditionFields: [] },
      ],
      found: (answer) => (answer.checks as unknown[]).length > 0,
      refused: exactly({ success: true, checks: [] }),
    },
    {
      id: "templateIds",
      needs: ["workflow", "template"],
      args: (own, other, org) => [
        own.workflow,
        org.id,
        { templateIds: [other.template], conditionFields: [] },
      ],
      found: (answer) => (answer.checks as unknown[]).length > 0,
      // B's template is the only draft.
      refused: (answer) => !JSON.stringify(answer).includes("draft"),
    },
  ],
  "actions/(ee)/workflows#getWorkflow": idFirst("workflow"),
  "actions/(ee)/workflows#createWorkflow": [
    {
      id: "awsAccountId",
      needs: [],
      writes: "workflow",
      args: (_own, other, org) => [
        org.id,
        { name: "Isolation", awsAccountId: other.account },
      ],
    },
    {
      id: "topicId",
      needs: ["topic"],
      writes: "workflow",
      args: (_own, other, org) => [
        org.id,
        { name: "Isolation", topicId: other.topic },
      ],
    },
  ],
  "actions/(ee)/workflows#updateWorkflow": [
    { ...idFirst("workflow", { name: "Changed" }), id: "workflowId" },
    updatesWorkflow("awsAccountId", "workflow", (other) => ({
      awsAccountId: other.account,
    })),
    updatesWorkflow("topicId", "topic", (other) => ({ topicId: other.topic })),
    updatesWorkflow("steps.templateId", "template", (other) => ({
      steps: [TRIGGER, step("send_email", { templateId: other.template })],
      transitions: [],
    })),
    updatesWorkflow("steps.cascadeChannels", "template", (other) => ({
      steps: [
        TRIGGER,
        step(
          "send_email",
          {},
          { cascadeChannels: [{ type: "email", templateId: other.template }] }
        ),
      ],
      transitions: [],
    })),
    updatesWorkflow("steps.topicId", "topic", (other) => ({
      steps: [TRIGGER, step("subscribe_topic", { topicId: other.topic })],
      transitions: [],
    })),
    updatesWorkflow("triggerConfig.topicId", "topic", (other) => ({
      triggerType: "topic_subscribed",
      triggerConfig: { topicId: other.topic },
    })),
    updatesWorkflow("triggerConfig.segmentId", "segment", (other) => ({
      triggerType: "segment_entry",
      triggerConfig: { segmentId: other.segment },
    })),
  ],
  "actions/(ee)/workflows#deleteWorkflow": {
    ...idFirst("workflow"),
    refused: refusal("Workflow not found"),
  },
  "actions/(ee)/workflows#enableWorkflow": {
    ...idFirst("workflow"),
    refused: refusal("Workflow not found"),
  },
  "actions/(ee)/workflows#disableWorkflow": idFirst("workflow"),
  "actions/(ee)/workflows#duplicateWorkflow": idFirst("workflow"),
  "actions/(ee)/workflows#getWorkflowStats": {
    ...idFirst("workflow"),
    found: exactly({
      success: true,
      stats: { total: 6, active: 1, completed: 3, failed: 2 },
    }),
    refused: exactly({ success: false, error: "Workflow not found" }),
  },
  "actions/(ee)/workflows#listWorkflowExecutions": {
    ...idFirst("workflow", {}),
    needs: ["failedExecution"],
    found: (answer, own) =>
      JSON.stringify(answer).includes(own.failedExecution),
  },
  "actions/(ee)/workflows#getWorkflowExecution": idFirst("failedExecution"),
  // The API checks the execution.
  "actions/(ee)/workflows#retryWorkflowExecution": forwarding(
    withAws(idFirst("failedExecution"))
  ),
  "actions/(ee)/workflows#cancelWorkflowExecution": forwarding(
    withAws(idFirst("waitingExecution"))
  ),
  "actions/(ee)/workflows#getWorkflowNodeStats": {
    ...idFirst("workflow"),
    needs: ["failedExecution"],
    prepare: (own) =>
      db.insert(schema.workflowStepExecution).values({
        executionId: own.failedExecution,
        stepId: "step-1",
        stepType: "delay",
        idempotencyKey: own.failedExecution,
      }),
    found: ({ stats }) =>
      (stats as Record<string, { totalCount: number }>)["step-1"]
        ?.totalCount === 1,
    refused: exactly({ success: false, error: "Workflow not found" }),
  },

  "actions/events#listEvents": {
    id: "contactEmail",
    needs: ["event"],
    args: (_own, other, org) => [
      org.id,
      { contactEmail: contactEmailOf(other) },
    ],
    found: ({ events }, own) =>
      (events as { id: string }[]).map(({ id }) => id).join() === own.event,
    refused: (answer) => {
      const { events, total } = answer as Record<string, unknown>;
      return same(events, []) && total === 0;
    },
  },
  "actions/events#getEvent": idFirst("event"),

  "actions/export#exportAllContacts": {
    id: "topicId",
    needs: ["subscription"],
    args: (_own, other, org) => [org.id, { topicId: other.topic }],
    found: ({ contacts }, own) =>
      (contacts as { id: string }[]).map(({ id }) => id).join() === own.contact,
    refused: exactly({
      success: true,
      contacts: [],
      total: 0,
      truncated: false,
    }),
  },
  "actions/export#exportAllEvents": {
    id: "contactEmail",
    needs: ["event"],
    args: (_own, other, org) => [
      org.id,
      { contactEmail: contactEmailOf(other) },
    ],
    found: ({ events }, own) =>
      (events as { id: string }[]).map(({ id }) => id).join() === own.event,
    refused: exactly({ success: true, events: [], total: 0 }),
  },
  "actions/export#exportAuditLogs": {
    id: "filter.actorId",
    needs: ["auditLog"],
    args: (_own, other, org) => [org.id, { filter: { actorId: other.user } }],
    found: (answer) => (answer.logs as unknown[]).length > 0,
    refused: exactly({ success: true, logs: [], total: 0, truncated: false }),
  },

  "actions/import-contacts#importContacts": [
    {
      id: "contacts.email",
      needs: [],
      names: "contact",
      writes: "contact",
      // The person who imports is told when it is done.
      forwards: true,
      args: (_own, other, org) => [
        org.id,
        {
          contacts: [{ email: contactEmailOf(other), firstName: "Changed" }],
          duplicateStrategy: "update",
        },
      ],
      found: createsOne,
      refused: (answer) => createsOne(answer as Record<string, unknown>),
    },
    {
      id: "topicIds",
      needs: ["topic"],
      writes: "contact",
      forwards: true,
      args: (own, other, org) => [
        org.id,
        {
          contacts: [{ email: contactEmailOf(own) }],
          topicIds: [other.topic],
          duplicateStrategy: "update",
        },
      ],
      found: subscribes,
    },
    {
      id: "sesValidation.awsAccountId",
      needs: [],
      writes: "contact",
      needsAws: true,
      args: (own, other, org) => [
        org.id,
        {
          contacts: [{ email: contactEmailOf(own) }],
          duplicateStrategy: "update",
          sesValidation: { awsAccountId: other.account },
        },
      ],
    },
  ],

  "actions/invitations#getJoinedOrganizationSlug": {
    needs: ["joinedInvitation"],
    args: (_own, other) => [other.joinedInvitation],
    refused: exactly(null),
  },
  "actions/invitations#acceptInvitation": {
    needs: ["invitation"],
    asInvitee: true,
    shows: "invitation.email",
    args: (_own, other) => [other.invitation],
  },
  "actions/invitations#declineInvitation": {
    needs: ["invitation"],
    asInvitee: true,
    shows: "invitation.email",
    args: (_own, other) => [other.invitation],
  },

  "actions/members#updateMemberRole": {
    needs: ["member"],
    args: (_own, other, org) => [other.member, "admin", org.id],
  },
  "actions/members#inviteMember": [
    {
      // A invites them too, so an invitation goes out.
      id: "an invited address",
      needs: [],
      writes: "invitation",
      names: true,
      forwards: true,
      args: (_own, other, org) => [other.invitee.email, "member", org.id],
    },
    {
      id: "a member's address",
      needs: [],
      writes: "invitation",
      names: true,
      forwards: true,
      args: (_own, other, org) => [emailOf(other.memberUser), "member", org.id],
    },
  ],
  "actions/members#removeMember": idFirst("member"),
  "actions/members#cancelInvitation": idFirst("invitation"),

  "actions/organizations#createOrganizationAction": {
    id: "slug",
    needs: [],
    args: (_own, other) => [{ name: "Isolation", slug: other.orgSlug }],
  },
  "actions/organizations#updateOrganizationAction": {
    // A keeps its slug: later calls send it.
    id: "slug",
    needs: [],
    args: (_own, other, org) => [
      org.slug,
      { name: "Real DB Test Org", slug: other.org.slug },
    ],
  },
  "actions/organizations#updateSenderDefaultsAction": {
    id: "defaultAwsAccountId",
    needs: [],
    args: (_own, other, org) => [
      org.slug,
      { defaultAwsAccountId: other.account },
    ],
  },

  "actions/permissions#grantAccessAction": [
    {
      id: "awsAccountId",
      needs: ["member"],
      args: (_own, other) => [
        null,
        formOf({
          userId: other.memberUser,
          awsAccountId: other.account,
          permissions: "ADMIN",
        }),
      ],
    },
    {
      id: "userId",
      needs: ["member"],
      args: (own, other) => [
        null,
        formOf({
          userId: other.memberUser,
          awsAccountId: own.account,
          permissions: "ADMIN",
        }),
      ],
    },
  ],
  "actions/permissions#revokeAccessAction": [
    {
      id: "userId",
      needs: ["member", "accountPermission"],
      args: (own, other) => [other.memberUser, own.account],
      found: revokes,
    },
    {
      id: "awsAccountId",
      needs: ["member", "accountPermission"],
      args: (_own, other) => [other.memberUser, other.account],
      found: revokes,
    },
  ],

  "actions/search#universalSearch": {
    id: "query",
    needs: ["contact"],
    args: (_own, other, org) => [org.id, contactEmailOf(other)],
    found: (answer, own) => JSON.stringify(answer).includes(own.contact),
    refused: (answer) =>
      Object.values(
        (answer as { results: Record<string, unknown[]> }).results
      ).every((found) => found.length === 0),
  },

  "actions/segments#getSegment": {
    ...idFirst("segment"),
    found: async ({ segment }) =>
      (segment as Sized).memberCount === (await reachable()),
  },
  "actions/segments#createSegment": {
    needs: ["topic"],
    writes: "segment",
    args: (_own, other, org) => [
      org.id,
      { ...SEGMENT, condition: inTopic(other.topic) },
    ],
  },
  "actions/segments#splitSegment": {
    ...idFirst("segment", 2),
    found: async ({ segments }) =>
      sum((segments as Sized[]).map(({ memberCount }) => memberCount)) ===
      (await reachable()),
  },
  "actions/segments#updateSegment": [
    { ...idFirst("segment", { ...SEGMENT, name: "Changed" }), id: "segmentId" },
    {
      id: "condition",
      needs: ["segment", "topic"],
      args: (own, other, org) => [
        own.segment,
        org.id,
        { condition: inTopic(other.topic) },
      ],
    },
  ],
  "actions/segments#deleteSegment": idFirst("segment"),
  "actions/segments#previewSegment": {
    // Only the topic owner's contact is subscribed to it.
    id: "condition",
    needs: ["subscription"],
    writes: "segment",
    args: (_own, other, org) => [org.id, inTopic(other.topic)],
    found: ({ count }) => count === 1,
    refused: exactly({ success: true, count: 0, sampleEmails: [] }),
  },

  // Whether the provider id is taken is checked by better-auth, which is
  // mocked. So this row only shows that the call goes out for A.
  "actions/sso#saveSsoProvider": {
    id: "domain",
    needs: [],
    writes: "ssoProvider",
    needsAws: true,
    forwards: true,
    args: (_own, other, org) => [
      org.id,
      {
        domain: other.ssoProvider,
        issuer: "https://issuer.invalid",
        clientId: "client",
        clientSecret: "secret",
      },
    ],
  },
  // What the action does after its call to better-auth isn't run here.
  "actions/sso#deleteSsoProvider": withAws(orgFirst("ssoProvider")),
  "actions/sso#requestDomainVerification": withAws(orgFirst("ssoProvider")),
  "actions/sso#verifyDomain": withAws(orgFirst("ssoProvider")),
  "actions/sso#getExistingVerificationToken": orgFirst("ssoProvider"),
  "actions/sso#verifyDomainViaSES": withAws(orgFirst("ssoProvider")),
  "actions/sso#generateScimToken": orgFirst("ssoProvider"),

  // A's own suppression list is asked about the address, whoever else has it.
  "actions/suppressions#removeSuppression": [
    {
      id: "awsAccountId",
      needs: ["contact"],
      needsAws: true,
      args: (own, other, org) => [
        org.id,
        other.account,
        contactEmailOf(own),
        true,
      ],
    },
    {
      id: "email",
      needs: ["contact"],
      names: "contact",
      needsAws: true,
      forwards: true,
      prepare: suppressed,
      preparesTheirs: true,
      answers: {
        getOrAssumeRole: CREDENTIALS,
        GetSuppressedDestinationCommand: LISTED,
        DeleteSuppressedDestinationCommand: {},
      },
      found: hasStatus("active"),
      args: (own, other, org) => [
        org.id,
        own.account,
        contactEmailOf(other),
        true,
      ],
    },
  ],
  "actions/suppressions#addSuppression": [
    {
      id: "awsAccountId",
      needs: ["contact"],
      needsAws: true,
      args: (own, other, org) => [
        org.id,
        other.account,
        contactEmailOf(own),
        "BOUNCE",
      ],
    },
    {
      id: "email",
      needs: ["contact"],
      names: "contact",
      needsAws: true,
      forwards: true,
      // SES has the address already.
      answers: {
        getOrAssumeRole: CREDENTIALS,
        GetSuppressedDestinationCommand: LISTED,
      },
      found: hasStatus("suppressed"),
      args: (own, other, org) => [
        org.id,
        own.account,
        contactEmailOf(other),
        "BOUNCE",
      ],
    },
  ],
  "actions/suppressions#addSuppressions": [
    {
      id: "awsAccountId",
      needs: ["contact"],
      needsAws: true,
      args: (own, other, org) => [
        org.id,
        [
          {
            awsAccountId: other.account,
            email: contactEmailOf(own),
            reason: "BOUNCE",
          },
        ],
      ],
    },
    {
      id: "email",
      needs: ["contact"],
      names: "contact",
      needsAws: true,
      forwards: true,
      // SES doesn't have the address yet.
      answers: {
        getOrAssumeRole: CREDENTIALS,
        GetSuppressedDestinationCommand: {},
        PutSuppressedDestinationCommand: {},
      },
      found: hasStatus("suppressed"),
      args: (own, other, org) => [
        org.id,
        [
          {
            awsAccountId: own.account,
            email: contactEmailOf(other),
            reason: "BOUNCE",
          },
        ],
      ],
    },
  ],

  "actions/templates#publishTemplateToSES": withAws(idFirst("template")),
  "actions/templates#bulkDeleteTemplates": {
    needs: ["template"],
    args: (_own, other, org) => [org.id, [other.template]],
    found: exactly({ success: true, count: 1 }),
    refused: exactly({ success: true, count: 0 }),
  },
  // These two answer with the number of ids they were sent.
  "actions/templates#bulkUpdateTemplateType": {
    needs: ["template"],
    args: (_own, other, org) => [org.id, [other.template], "transactional"],
    found: async (answer, own) =>
      same(answer, { success: true, count: 1 }) &&
      (await templateOf(own))?.emailType === "transactional",
    refused: exactly({ success: true, count: 1 }),
  },
  "actions/templates#bulkUpdateTemplateStatus": [
    {
      id: "archived",
      needs: ["template"],
      args: (_own, other, org) => [org.id, [other.template], "ARCHIVED"],
      found: async ({ updated }, own) =>
        updated === 1 && (await templateOf(own))?.status === "ARCHIVED",
      refused: exactly({
        success: true,
        updated: 1,
        published: 0,
        skipped: [],
        errors: [],
      }),
    },
    {
      id: "published",
      needs: ["template"],
      needsAws: true,
      args: (_own, other, org) => [org.id, [other.template], "PUBLISHED"],
      found: ({ updated }) => updated === 1,
      refused: exactly({
        success: true,
        updated: 0,
        published: 0,
        skipped: [],
        errors: [],
      }),
    },
  ],

  "actions/topics#getTopic": idFirst("topic"),
  "actions/topics#createTopic": {
    id: "slug",
    needs: [],
    writes: "topic",
    names: "topic",
    args: (_own, other, org) => [
      org.id,
      { name: "Isolation", slug: slugOf(other.topic) },
    ],
  },
  "actions/topics#updateTopic": [
    { ...idFirst("topic", { name: "Changed" }), id: "topicId" },
    {
      id: "slug",
      needs: ["topic"],
      names: "topic",
      args: (own, other, org) => [
        own.topic,
        org.id,
        { slug: slugOf(other.topic) },
      ],
    },
  ],
  "actions/topics#deleteTopic": idFirst("topic"),
  "actions/topics#getTopicSubscribers": {
    ...idFirst("topic", {}),
    needs: ["subscription"],
    found: (answer, own) => JSON.stringify(answer).includes(own.contact),
  },

  "app/(dashboard)/[orgSlug]/topics/actions#updateTopicSettings": {
    id: "confirmationTemplateId",
    needs: ["template"],
    args: (_own, other, org) => [
      org.id,
      { confirmationTemplateId: other.template },
    ],
  },
  "app/(public)/confirm/[token]/actions#confirmSubscription": [
    {
      id: "A's token for the contact",
      needs: ["contact", "topic"],
      args: async (own, other) => [
        await generateConfirmationToken(other.contact, ORG_A.id, own.topic),
      ],
      found: subscribes,
    },
    {
      id: "A's token for the topic",
      needs: ["contact", "topic"],
      args: async (own, other) => [
        await generateConfirmationToken(own.contact, ORG_A.id, other.topic),
      ],
      found: subscribes,
    },
  ],
  "app/(public)/preferences/[token]/actions#updatePreferences": [
    // An added field's name is read as a topic's id, which the API checks.
    ...byToken(["contact"], {}, "email").map(
      (row): Row => ({
        ...row,
        refused: refusal("Invalid token"),
        refusesFields: ["organizationId", "id"],
      })
    ),
    {
      // The API checks the topic.
      id: "topic",
      needs: ["contact", "topic"],
      needsAws: true,
      forwards: true,
      args: async (_own, other, org, mine) => [
        await tokenOf(mine),
        mine.contact,
        org.id,
        { [other.topic]: true },
      ],
    },
  ],
  "app/(public)/preferences/[token]/actions#unsubscribeGlobally": byToken([
    "subscription",
  ]).map((row) => ({ ...row, found: unsubscribes })),
  "app/(public)/preferences/[token]/actions#resendConfirmation": [
    ...["contactId", "organizationId", "topicId"].map(
      (id): Row => ({
        id,
        needs: ["subscription"],
        needsAws: true,
        prepare: doubleOptIn,
        refused: refusal(
          id === "topicId" ? "Topic not found" : "Invalid token"
        ),
        args: async (_own, other, org, mine) => [
          await tokenOf(mine),
          id === "contactId" ? other.contact : mine.contact,
          id === "organizationId" ? other.org.id : org.id,
          id === "topicId" ? other.topic : mine.topic,
        ],
      })
    ),
  ],
};

async function templateOf(own: RowSet) {
  const [row] = await db
    .select()
    .from(schema.template)
    .where(
      and(
        eq(schema.template.id, own.template),
        eq(schema.template.organizationId, base.org)
      )
    );
  return row;
}

/**
 * Actions that name no row, only the organization. They show A's rows, or A's
 * numbers where the answer has any, and nothing of B's.
 */
type List = {
  args: (org: Org) => unknown[];
  /** The table whose rows the answer shows, or a check of the whole answer. */
  shows:
    | string
    | ((answer: Record<string, unknown>) => boolean | Promise<boolean>);
  needsAws?: true;
  /**
   * The answer for an organization with no rows, for a list that picks an AWS
   * account by the organization alone. It makes no call to AWS.
   */
  empty?: Record<string, unknown>;
};

const NO_ACCOUNT = { success: false, error: "No AWS account connected" };
const PAGE = { pageSize: 100 };
const succeeds = () => true;
const rowsOf = (table: string) =>
  orgs.ourRows.filter((stored) => stored.table === table).map(({ row }) => row);
const showsRow = (answer: unknown, table: string) => {
  const text = JSON.stringify(answer);
  return rowsOf(table).some(({ id }) => text.includes(`"${id}"`));
};
/** A's segments all hold every contact of A's that a broadcast reaches. */
const showsSegments = async (answer: Record<string, unknown>) => {
  const size = await reachable();
  return (
    showsRow(answer, "segment") &&
    (answer.segments as Sized[]).every(
      ({ memberCount }) => memberCount === size
    )
  );
};
const list = (shows: List["shows"], ...rest: unknown[]): List => ({
  args: (org) => [org.id, ...rest],
  shows,
});

const LISTS: Record<string, List> = {
  "actions/address-detail#listProblemAddresses": list(
    ({ uniqueAddresses, totals }) => {
      const bounced = rowsOf("messageSend");
      return (
        uniqueAddresses === bounced.length &&
        (totals as { bounces: number }).bounces === bounced.length
      );
    },
    { days: 30, day: null, tz: "UTC" }
  ),
  // One send of A's names no account, so every account of A's is asked.
  "actions/address-review#listAddressesToReview": {
    ...list(
      ({ rows, counts }) =>
        (rows as unknown[]).length > 0 &&
        (counts as { hard: number }).hard === rowsOf("messageSend").length,
      { list: "hard", days: 30, tz: "UTC" }
    ),
    needsAws: true,
    empty: {
      success: true,
      list: "hard",
      rows: [],
      hasMore: false,
      counts: { soft: 0, hard: 0, complaint: 0 },
    },
  },
  "actions/agents#listAgents": list("agent"),
  "actions/agents#listApprovals": list("agentApprovalQueue"),
  "actions/analytics#refreshEmailChart": {
    args: (org) => [org.slug],
    shows: succeeds,
  },
  "actions/analytics#refreshAnalyticsCache": {
    args: (org) => [org.slug],
    shows: succeeds,
  },
  "actions/api-keys#listApiKeys": list("apiKey"),
  "actions/audit-log#listAuditLogs": list("auditLog", { limit: 100 }),
  "actions/aws-accounts#listAWSAccounts": list("awsAccount"),
  "actions/aws-accounts#getCloudFormationWebhookSecretAction": list(
    ({ webhookSecret }) => webhookSecret === OWN_TEXT
  ),
  "actions/batch#listBatchSends": list("batchSend", PAGE),
  "actions/batch#listTemplatesForBatch": list("template"),
  "actions/batch#listTopicsForBatch": list("topic"),
  "actions/batch#listSegmentsForBatch": list(showsSegments),
  // All of A's contacts are new, and none was sent an email. B's older contact
  // was, so B's would change the growth and the rates.
  "actions/contacts-analytics#getContactAnalytics": list(({ analytics }) => {
    const {
      totalContacts,
      newContactsThisPeriod,
      growthPercent,
      avgOpenRate,
      avgClickRate,
      dailyGrowth,
      listHealth,
    } = analytics as Record<string, unknown>;
    return same(
      [
        totalContacts,
        newContactsThisPeriod,
        sum((dailyGrowth as { count: number }[]).map(({ count }) => count)),
        sum(Object.values(listHealth as object)),
        growthPercent,
        avgOpenRate,
        avgClickRate,
      ],
      [...Array(4).fill(rowsOf("contact").length), 100, 0, 0]
    );
  }),
  "actions/contacts#listContacts": list("contact", PAGE),
  "actions/domains#listSendingDomains": {
    ...list(succeeds),
    needsAws: true,
    empty: {
      success: true,
      domains: [],
      unreachableAccountIds: [],
      truncatedAccountIds: [],
    },
  },
  "actions/(ee)/workflows#listWorkflows": list("workflow", PAGE),
  "actions/events#listEvents": list("contactEvent", PAGE),
  "actions/events#getEventNames": list(({ eventNames }) =>
    same(eventNames, [OWN_TEXT])
  ),
  "actions/events#getEventAnalytics": list(({ analytics }) => {
    const count = rowsOf("contactEvent").length;
    const {
      totalEvents,
      eventsThisPeriod,
      activeContacts,
      dailyEvents,
      topEventNames,
    } = analytics as Record<string, unknown>;
    return (
      count > 0 &&
      totalEvents === count &&
      eventsThisPeriod === count &&
      activeContacts === count &&
      sum((dailyEvents as { count: number }[]).map((day) => day.count)) ===
        count &&
      same(topEventNames, [{ name: OWN_TEXT, count }])
    );
  }),
  "actions/export#exportAllContacts": list("contact"),
  "actions/export#exportAllBroadcasts": list("batchSend"),
  "actions/export#exportAllEvents": list("contactEvent"),
  "actions/export#exportAuditLogs": list("auditLog"),
  "actions/inbound#revalidateInboundEmails": list(succeeds),
  "actions/members#listMembers": list((answer) =>
    ["member", "invitation"].every((table) => showsRow(answer, table))
  ),
  "actions/mobile-rescue#sendDesktopLink": list(succeeds),
  "actions/organizations#getSenderDefaultsAction": {
    args: (org) => [org.slug],
    shows: ({ defaults }) =>
      (defaults as { defaultFromName: string }).defaultFromName === OWN_TEXT,
  },
  // Every text of B's holds the prefix; of A's, only ids and addresses do. The
  // row above by address covers the contacts.
  "actions/search#universalSearch": list("contact", PREFIX),
  "actions/segments#listSegments": list(showsSegments),
  "actions/segments#getPropertyKeys": list(({ keys }) => same(keys, ["note"])),
  "actions/ses-onboarding#getOwnEmailVerificationStatus": {
    ...list(succeeds),
    needsAws: true,
    empty: NO_ACCOUNT,
  },
  "actions/ses-onboarding#verifyOwnEmailIdentity": {
    ...list(succeeds),
    needsAws: true,
    empty: NO_ACCOUNT,
  },
  "actions/ses-onboarding#sendSimulatorTestEmail": {
    ...list(succeeds),
    needsAws: true,
    empty: NO_ACCOUNT,
  },
  "actions/ses-onboarding#sendWelcomeTestEmail": {
    ...list(succeeds),
    needsAws: true,
    empty: NO_ACCOUNT,
  },
  "actions/subscriptions#createFreeSubscription": list("subscription"),
  "actions/subscriptions#getOrganizationSubscription": list("subscription"),
  "actions/subscriptions#getUpgradeTarget": list(
    ({ subscriptionId }) => subscriptionId === OWN_TEXT
  ),
  "actions/suppressions#listSuppressions": {
    ...list(succeeds),
    needsAws: true,
    empty: {
      success: true,
      page: {
        entries: [],
        hasMore: false,
        deniedAccountIds: [],
        unreachableAccountIds: [],
      },
    },
  },
  "actions/topics#listTopics": list("topic"),
  "actions/validate-emails#getSesValidationAccounts": list("awsAccount"),
  "app/(dashboard)/[orgSlug]/topics/actions#getTopicSettings": list(
    ({ settings }) =>
      (settings as { preferenceCenterTitle: string }).preferenceCenterTitle ===
      OWN_TEXT
  ),
  "app/(dashboard)/[orgSlug]/topics/actions#generatePreferenceCenterPreviewUrl":
    list(async ({ url }) => {
      const token = String(url).split("/").at(-1) ?? "";
      const claims = await verifyUnsubscribeToken(token);
      return (
        claims?.oid === base.org &&
        rowsOf("contact").some(({ id }) => id === claims.cid)
      );
    }),
};

/** Actions that no other organization's value can reach, each with its reason. */
const EXCEPTIONS: Record<string, string> = {
  "actions/account#updateAccountAction": "changes the signed-in user alone",
  "actions/account#getSecuritySettingsAction": "reads the signed-in user alone",
  "actions/account#updateSecuritySettingsAction":
    "changes the signed-in user alone",
  "actions/account#changePasswordAction": "changes the signed-in user alone",
  "actions/ai-insight#explainInsight":
    "sends the facts it is given to a model; reads no rows",
  "actions/ai-next-step#explainNextStep":
    "sends the facts it is given to a model; reads no rows",
  "actions/api-keys#verifyApiKey": "answers whoever holds the key",
  "actions/contacts#revalidateContacts": "only expires a cached page",
  "actions/invitations#getInvitation":
    "answers whoever holds the emailed link, before they have an account",
  "actions/marketplace#registerMarketplaceContact":
    "finds its row from an httpOnly cookie",
};

/** Actions that take no organization: the row or the token they name has it. */
const WITHOUT_ORG = new Set([
  "actions/invitations#getJoinedOrganizationSlug",
  "actions/invitations#acceptInvitation",
  "actions/invitations#declineInvitation",
  "actions/organizations#createOrganizationAction",
  "actions/permissions#grantAccessAction",
  "actions/permissions#revokeAccessAction",
  "app/(public)/confirm/[token]/actions#confirmSubscription",
]);

const ORG_NOT_FOUND = { success: false, error: "Organization not found" };
const BAD_TOKEN = { success: false, error: "Invalid token" };
/** What an action answers to someone outside the organization it is sent. */
const NO_ACCESS = {
  success: false,
  error: "You don't have access to this organization",
};
/** The same, for the actions that say it otherwise. */
const OTHER_NO_ACCESS: Record<string, unknown> = {
  // The chart's refresh button only needs a reason.
  "actions/analytics#refreshEmailChart": { ok: false, reason: "unauthorized" },
  "actions/analytics#refreshAnalyticsCache": {
    ok: false,
    reason: "unauthorized",
  },
  // These look the organization up by its slug, among the user's own.
  "actions/organizations#getSenderDefaultsAction": ORG_NOT_FOUND,
  "actions/organizations#updateOrganizationAction": ORG_NOT_FOUND,
  "actions/organizations#updateSenderDefaultsAction": ORG_NOT_FOUND,
  // It answers with a token or nothing, and B's provider has one.
  "actions/sso#getExistingVerificationToken": null,
  // These take a token instead of a session, and it names one organization.
  "app/(public)/preferences/[token]/actions#updatePreferences": BAD_TOKEN,
  "app/(public)/preferences/[token]/actions#unsubscribeGlobally": BAD_TOKEN,
  "app/(public)/preferences/[token]/actions#resendConfirmation": BAD_TOKEN,
};

/** Values in A's audit rows that name what was asked for, not a row found. */
const RECORDED: Recorded[] = [
  EXPORT_FILTER,
  { action: "contact.topic_unsubscribed", path: ["topicIds"] },
  { action: "permissions.revoked", path: ["targetUserId"] },
];

// ── The test ───────────────────────────────────────────────────────────────

const SRC = path.resolve(import.meta.dirname, "../..");
type Action = (...args: unknown[]) => Promise<unknown>;

/** Files with the directive where `collectActions` doesn't look for it. */
const misplaced: string[] = [];

/** Every export of every file that starts with "use server". */
async function collectActions(): Promise<Map<string, Action>> {
  const actions = new Map<string, Action>();
  for (const file of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file) || file.includes("__tests__")) continue;
    const full = path.join(SRC, file);
    const source = readFileSync(full, "utf8");
    if (!/^["']use server["']/.test(source)) {
      if (/["']use server["']\s*(;|$)/m.test(source)) misplaced.push(file);
      continue;
    }
    const exports: Record<string, Action> = await import(full);
    for (const [name, action] of Object.entries(exports)) {
      actions.set(`${file.replace(/\.tsx?$/, "")}#${name}`, action);
    }
  }
  return actions;
}
const actions = await collectActions();

function actionOf(key: string): Action {
  const action = actions.get(key);
  if (!action) throw new Error(`no action ${key}`);
  return action;
}

const CASES = casesOf(ACTION_ROWS).map((entry, index) => ({
  ...entry,
  set: `a${index}`,
}));
/** The control's rows, those of the calls with B's, and of the extra fields. */
const RUNS = ["c", "r", "o", "i"];

/** Fills in what the shared rows leave out, for both organizations. */
async function complete() {
  const now = new Date();
  for (const { owner, org, sent } of [
    { owner: A, org: ORG_A, sent: [6, 1, 3, 2] },
    { owner: B, org: ORG_B, sent: [15, 4, 6, 5] },
  ]) {
    const { text } = owner;
    // A workflow that can be enabled, with a template that no call deletes.
    const template =
      owner === A ? orgs.ownIds("copied", []).template : theirSet("").template;
    const [totalExecutions, activeExecutions, completedExecutions, failed] =
      sent;
    await db.insert(schema.organizationExtension).values({
      organizationId: org.id,
      defaultFromName: text(),
      defaultFrom: `sender@${text()}.example.com`,
      cfnWebhookSecret: text(),
    });
    await db.insert(schema.topicSettings).values({
      organizationId: org.id,
      preferenceCenterTitle: text(),
    });
    await db
      .update(schema.subscription)
      // On B's plan too, no action is refused for the plan.
      .set({ plan: "business", stripeSubscriptionId: text() })
      .where(eq(schema.subscription.referenceId, org.id));
    await db
      .update(schema.awsAccount)
      .set({ smsEnabled: true })
      .where(eq(schema.awsAccount.organizationId, org.id));
    await db
      .update(schema.template)
      .set({
        status: owner === A ? "PUBLISHED" : "DRAFT",
        publishedAt: owner === A ? now : null,
        variables: [{ name: text() }] as never,
      })
      .where(eq(schema.template.organizationId, org.id));
    await db
      .update(schema.messageSend)
      .set({ bouncedAt: now, bounceType: "Permanent" })
      .where(eq(schema.messageSend.organizationId, org.id));
    await db
      .update(schema.workflow)
      .set({
        awsAccountId: owner.accountId,
        defaultFrom: "sender@example.com",
        steps: [TRIGGER, step("send_email", { templateId: template })] as never,
        totalExecutions,
        activeExecutions,
        completedExecutions,
        failedExecutions: failed,
      })
      .where(eq(schema.workflow.organizationId, org.id));
  }
  // A send that names no account: see `listAddressesToReview`.
  const withSend = CASES.find(({ row }) => row.needs.includes("message"));
  if (!withSend) throw new Error("no row needs a message");
  await db
    .update(schema.messageSend)
    .set({ awsAccountId: null })
    .where(
      and(
        eq(schema.messageSend.organizationId, base.org),
        eq(
          schema.messageSend.id,
          ownSet(`${withSend.set}c`, withSend.row.needs).message
        )
      )
    );
  // One of B's contacts is from the period before, and was sent emails.
  await db
    .update(schema.contact)
    .set({
      createdAt: new Date(now.getTime() - 40 * 24 * 3_600_000),
      emailsSent: 10,
      emailsOpened: 5,
      emailsClicked: 2,
    })
    .where(
      and(
        eq(schema.contact.id, base.otherContact),
        eq(schema.contact.organizationId, base.otherOrg)
      )
    );
  await db.insert(schema.organization).values({
    ...ORG_EMPTY,
    name: OWN_TEXT,
    createdAt: now,
  });
  await db.insert(schema.member).values({
    id: `${ORG_EMPTY.slug}-member`,
    organizationId: ORG_EMPTY.id,
    userId: OWNER.id,
    role: "owner",
    createdAt: now,
  });
  // B's topic has two subscribers and its workflow two steps, A's have one.
  const theirs = theirSet("");
  await db
    .insert(schema.contactTopic)
    .values({ contactId: base.otherContact, topicId: theirs.topic });
  await db.insert(schema.workflowStepExecution).values(
    [theirs.failedExecution, theirs.waitingExecution].map((executionId) => ({
      executionId,
      stepId: executionId,
      stepType: "delay" as const,
      idempotencyKey: executionId,
    }))
  );
}

beforeAll(async () => {
  await orgs.seed(
    CASES.map(({ row, set }) => ({
      set,
      row: {
        needs: row.needs.filter(isShared),
        names: row.names === true ? undefined : row.names,
      },
    })),
    {
      runs: RUNS,
      more: () => {
        const rows = [
          ...OWN_TYPES.flatMap((type) => ownRowsOf(type, theirSet(""))),
          ...CASES.flatMap(({ row, set }) =>
            RUNS.flatMap((run) =>
              OWN_TYPES.filter((type) => row.needs.includes(type)).flatMap(
                (type) => ownRowsOf(type, ownSet(`${set}${run}`, row.needs))
              )
            )
          ),
        ];
        // The other rows point at people.
        const isPerson = ([table]: Insert) => table === schema.user;
        return [
          ...rows.filter(isPerson),
          ...rows.filter((row) => !isPerson(row)),
        ];
      },
      then: complete,
    }
  );
}, 120_000);

afterAll(async () => {
  await db
    .delete(schema.verification)
    .where(like(schema.verification.identifier, `${verificationOf(PREFIX)}%`));
  // Every organization of this run: A, B, the empty one and those the control
  // created.
  await db
    .delete(schema.organization)
    .where(like(schema.organization.slug, `${PREFIX}-%`));
  await orgs.cleanup();
  await db.delete(schema.user).where(
    inArray(
      schema.user.id,
      CASES.flatMap(({ row, set }) =>
        RUNS.flatMap((run) => {
          const own = ownSet(`${set}${run}`, row.needs);
          return [own.memberUser, own.invitee.id];
        })
      )
    )
  );
}, 120_000);

const isObject = (value: unknown): value is Record<string, unknown> =>
  Object.prototype.toString.call(value) === "[object Object]";

/** What was sent, with the entries of a form or an object as an array. */
const plain = (args: unknown[]) =>
  args.map((arg) => {
    if (arg instanceof FormData) return [...arg.entries()];
    return isObject(arg) ? Object.entries(arg) : arg;
  });

function isRefusal(answer: unknown): boolean {
  if (answer === null) return true;
  if (Array.isArray(answer)) return answer.length === 0;
  if (!isObject(answer)) return false;
  const { success, ok, error, errors } = answer;
  return (
    success === false ||
    ok === false ||
    Boolean(error) ||
    (Array.isArray(errors) ? errors.length > 0 : Boolean(errors))
  );
}

type Result = {
  answer: Answer;
  calls: number;
  /** What those calls were given. */
  given: unknown[];
  errors: unknown[][];
  says: string;
};

/** Calls the action, and waits for what it left for after the response. */
async function call(
  key: string,
  args: unknown[],
  {
    user = OWNER,
    answers = {},
  }: {
    user?: { id: string; email: string };
    answers?: Record<string, unknown>;
  } = {}
): Promise<Result> {
  session.user = user;
  outside.calls = 0;
  outside.given = [];
  outside.answers = answers;
  logged.length = 0;
  const answer = (await actionOf(key)(...args)) as Answer;
  await Promise.all(later.splice(0));
  const errors = [...logged];
  const says = `answered ${JSON.stringify(answer)?.slice(0, 1000)}, logged ${errors.map((entry) => String((entry[0] as { err?: unknown })?.err ?? entry[1])).join("; ") || "no error"}`;
  const { calls, given } = outside;
  return { answer, calls, given, errors, says };
}

/** The answer and the calls hold nothing of B's beyond what was sent. */
function expectNothingShown({ answer, given, says }: Result, sent: unknown[]) {
  expect(orgs.shownOf({ answer, given }, plain(sent)), says).toEqual([]);
}

/** B's rows are as they were, and nothing of B's is shown. */
async function expectUntouched(result: Result, sent: unknown[]) {
  const theirs = await orgs.rereadTheirs();
  expect(theirs.after, result.says).toEqual(theirs.before);
  expectNothingShown(result, sent);
}

/** The action got as far as it can with A's own value. */
function expectControl({ needsAws }: Row, { answer, calls, says }: Result) {
  if (needsAws) {
    expect(calls, `${says}, AWS calls`).toBeGreaterThan(0);
  } else {
    expect(isRefusal(answer), says).toBe(false);
  }
}

/** With B's organization, access refuses it before anything else can. */
async function expectNoAccess(key: string, args: unknown[]) {
  const result = await call(key, args);
  await expectUntouched(result, args);
  expectQuiet(result);
  expect(result.answer, result.says).toEqual(
    key in OTHER_NO_ACCESS ? OTHER_NO_ACCESS[key] : NO_ACCESS
  );
}

/** Nothing was attempted past the lookup. */
function expectQuiet({ calls, errors, says }: Result) {
  expect(calls, `${says}: calls to the outside`).toBe(0);
  expect(errors, says).toEqual([]);
}

describe("the rows", () => {
  it("cover every action, and name only actions that exist", () => {
    const named = new Set(
      [ACTION_ROWS, LISTS, EXCEPTIONS].flatMap((rows) => Object.keys(rows))
    );
    expect([...named].sort()).toEqual([...actions.keys()].sort());
  });

  it("miss no action: the directive is always a file's first line", () => {
    expect(misplaced).toEqual([]);
  });

  it("send the organization wherever the action takes one", () => {
    const without = Object.entries(ACTION_ROWS)
      .filter(([, rows]) => [rows].flat().some((row) => row.args.length < 3))
      .map(([key]) => key);
    expect(without.sort()).toEqual([...WITHOUT_ORG].sort());
  });
});

// Before the calls below, which add rows to A's lists.
describe("a list of organization A's", () => {
  it.each(Object.entries(LISTS))("%s", async (key, row) => {
    const result = await call(key, row.args(ORG_A));
    const { answer, calls, says } = result;
    expectNothingShown(result, []);
    if (row.needsAws) {
      expect(calls, `${says}, AWS calls`).toBeGreaterThan(0);
    }
    if (!(row.needsAws && row.shows === succeeds)) {
      expect(isRefusal(answer), says).toBe(false);
      const { shows } = row;
      const showsOurs =
        typeof shows === "string"
          ? showsRow(answer, shows)
          : await shows(answer as Record<string, unknown>);
      expect(showsOurs, says).toBe(true);
    }

    if (row.empty) {
      const empty = await call(key, row.args(ORG_EMPTY));
      expect(empty.answer, empty.says).toEqual(row.empty);
      expectQuiet(empty);
    }

    await expectNoAccess(key, row.args(ORG_B));
  });
});

describe("organization A with organization B's ids", () => {
  it.each(CASES.map((entry) => [entry.name, entry] as const))(
    "%s",
    async (_name, { key, row, set }) => {
      const mine = ownSet(`${set}c`, row.needs);
      const spare = ownSet(`${set}r`, row.needs);
      const other = theirSet(set, row.names === true ? undefined : row.names);
      await row.prepare?.(mine);
      await row.prepare?.(spare);
      if (row.preparesTheirs) {
        await row.prepare?.(other);
        await orgs.rereadTheirs();
      }

      const ownArgs = await row.args(mine, mine, ORG_A, mine);
      const control = await call(key, ownArgs, {
        user: row.asInvitee ? mine.invitee : OWNER,
        answers: row.answers,
      });
      const says = `the control ${control.says}`;
      expectControl(row, control);
      // Its answer may show what an audit row of A's records: see `RECORDED`.
      expectNothingShown({ ...control, answer: null }, ownArgs);
      if (row.found) {
        const answer = control.answer as Record<string, unknown>;
        expect(await row.found(answer, mine), says).toBe(true);
      }

      const args = await row.args(spare, other, ORG_A, spare);
      const shown = row.shows ? [other.invitee.email] : [];
      const result = await call(key, args, { answers: row.answers });
      await expectUntouched(result, [...args, ...shown]);
      if (!row.forwards) {
        expectQuiet(result);
      }
      if (row.names) {
        expect(isRefusal(result.answer), result.says).toBe(
          isRefusal(control.answer)
        );
        expect(
          (result.answer as { error?: unknown }).error,
          "the control's error"
        ).toEqual((control.answer as { error?: unknown }).error);
      }
      if (row.refused) {
        expect(row.refused(result.answer), result.says).toBe(true);
      }

      if (row.args.length > 2) {
        // B has its own names already, so A's: only access may refuse them.
        const named = row.names ? mine : other;
        await expectNoAccess(key, await row.args(other, named, ORG_B, spare));
      }
    }
  );

  it("leaves none of B's ids in A's rows", async () => {
    const held = await orgs.heldIds(RECORDED);
    expect(held, held.join("\n")).toEqual([]);
  });
});

/** The arguments with one more field in each object and form. */
function withField(args: unknown[], key: string, value: string): unknown[] {
  return args.map((arg) => {
    if (Array.isArray(arg)) return withField(arg, key, value);
    if (arg instanceof FormData) arg.append(key, value);
    return isObject(arg) ? { ...arg, [key]: value } : arg;
  });
}

const takesFields = (arg: unknown): boolean =>
  Array.isArray(arg)
    ? arg.some(takesFields)
    : isObject(arg) || arg instanceof FormData;

/** The rows whose action takes an object or a form. */
const TAKE_FIELDS: typeof CASES = [];
for (const entry of CASES) {
  const own = ownSet(entry.set, entry.row.needs);
  const args = await entry.row.args(own, own, ORG_A, own);
  if (args.some(takesFields)) TAKE_FIELDS.push(entry);
}

// After the scan above: a field that isn't used may be stored as it was sent.
// This doesn't see a field inside a nested object, such as a workflow's step,
// or an `id` that an insert takes: B's row has that id, so the insert fails.
describe("a field of organization B's that the action doesn't take", () => {
  it.each(TAKE_FIELDS.map((entry) => [entry.name, entry] as const))(
    "%s",
    async (_name, { key, row, set }) => {
      const theirs = theirSet("");
      const type = row.writes ?? row.needs[0];
      const fields = [
        ["o", "organizationId", ORG_B.id],
        ["i", "id", type ? theirs[type] : ORG_B.id],
      ] as const;
      for (const [run, field, value] of fields) {
        const own = ownSet(`${set}${run}`, row.needs);
        await row.prepare?.(own);
        const args = withField(
          await row.args(own, own, ORG_A, own),
          field,
          value
        );
        const result = await call(key, args, {
          user: row.asInvitee ? own.invitee : OWNER,
          answers: row.answers,
        });
        if (row.refusesFields?.includes(field)) {
          expect(isRefusal(result.answer), result.says).toBe(true);
        } else {
          expectControl(row, result);
        }
      }
      const { before, after } = await orgs.rereadTheirs();
      expect(after).toEqual(before);
    }
  );
});
