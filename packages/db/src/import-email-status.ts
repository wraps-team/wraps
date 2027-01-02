/**
 * What a contact import may do to a contact's email status.
 *
 * One rule, in one place, for every importer: an import can block somebody, and
 * can never make anybody mailable again. A status in a file is the file's
 * opinion of an address, and a stale or hand-edited file must not undo an
 * opt-out, a bounce or a complaint that Wraps recorded.
 *
 * - A new contact gets the row's status, or `active` without one.
 * - An existing contact is only ever moved to a status that is not sendable,
 *   and only from one that is sendable. `suppressed` is the one blocked status
 *   the product itself turns back into `active` (taking an address off the SES
 *   list), so an opt-out in a file (`unsubscribed`, `complained`) is also
 *   written over `suppressed`.
 * - The status and the timestamp that goes with it are written under the same
 *   condition, evaluated in SQL against the stored row, so a click on the
 *   unsubscribe link between the lookup and the write is not overwritten.
 */

import { type AnyColumn, type SQL, sql } from "drizzle-orm";
import {
  contact,
  EMAIL_STATUSES,
  type EmailStatus,
  isEmailSendable,
  SENDABLE_EMAIL_STATUSES,
} from "./schema/contacts";

export type ImportEmailStatusParse =
  | { ok: true; status: EmailStatus | null }
  | { ok: false };

/**
 * Read the raw value of a row's status: trimmed and lower-cased, blank or
 * missing meaning "no status". Anything that is not one of the six statuses is
 * `ok: false`, which an importer reports as a row error and never turns into
 * `active`.
 */
export function parseImportEmailStatus(
  raw: string | null | undefined
): ImportEmailStatusParse {
  const value = raw?.trim().toLowerCase();
  if (!value) {
    return { ok: true, status: null };
  }
  const match = EMAIL_STATUSES.find((s) => s === value);
  return match ? { ok: true, status: match } : { ok: false };
}

/** The sentence a row error carries for a value `parseImportEmailStatus` refused. */
export function invalidImportEmailStatusMessage(raw: string): string {
  return `Invalid email status: ${raw}. Use one of ${EMAIL_STATUSES.join(", ")}.`;
}

/**
 * The status columns of a contact an import creates. A row without an email
 * has no email status at all, whatever the row says.
 *
 * `soft_bounced` sets no timestamp and leaves the counter at 0: Wraps did not
 * see that bounce, and the next delivery makes the contact `active`.
 */
export function newContactEmailFields(input: {
  hasEmail: boolean;
  status: EmailStatus | null;
  now: Date;
}) {
  if (!input.hasEmail) {
    return { emailStatus: null, emailVerifiedAt: null };
  }
  const status = input.status ?? "active";
  return {
    emailStatus: status,
    emailVerifiedAt: status === "active" ? input.now : null,
    ...(status === "unsubscribed" ? { emailUnsubscribedAt: input.now } : {}),
    ...(status === "bounced" ? { emailBouncedAt: input.now } : {}),
    ...(status === "complained" ? { emailComplainedAt: input.now } : {}),
    ...(status === "suppressed" ? { emailSuppressedAt: input.now } : {}),
  };
}

/** The column that records when each blocking status began, by its property name. */
const STATUS_TIMESTAMP: Partial<
  Record<EmailStatus, readonly [string, AnyColumn]>
> = {
  unsubscribed: ["emailUnsubscribedAt", contact.emailUnsubscribedAt],
  bounced: ["emailBouncedAt", contact.emailBouncedAt],
  complained: ["emailComplainedAt", contact.emailComplainedAt],
  suppressed: ["emailSuppressedAt", contact.emailSuppressedAt],
};

/**
 * The SET fragments for an existing contact matched by email, or null when the
 * row can change nothing (no status, or one that is sendable).
 *
 * The condition is on the stored status: sendable, or null, or `suppressed`
 * while the row is an opt-out. `emailSoftBounceCount`, `emailLastSoftBouncedAt`
 * and `emailVerifiedAt` are never touched.
 */
export function existingContactEmailStatusUpdate(
  status: EmailStatus | null,
  now: Date
): Record<string, SQL> | null {
  if (status === null || isEmailSendable(status)) {
    return null;
  }
  const sendable = sql.join(
    SENDABLE_EMAIL_STATUSES.map((s) => sql`${s}`),
    sql`, `
  );
  const writable =
    status === "unsubscribed" || status === "complained"
      ? sql`(${contact.emailStatus} IS NULL OR ${contact.emailStatus} IN (${sendable}) OR ${contact.emailStatus} = 'suppressed')`
      : sql`(${contact.emailStatus} IS NULL OR ${contact.emailStatus} IN (${sendable}))`;
  const stamp = STATUS_TIMESTAMP[status];
  if (!stamp) {
    // A status that blocks mail and has no timestamp column here must not be
    // dropped silently: an import would then report success and block nobody.
    throw new Error(`No timestamp column for email status ${status}`);
  }
  const [stampKey, stampColumn] = stamp;
  return {
    emailStatus: sql`CASE WHEN ${writable} THEN ${status} ELSE ${contact.emailStatus} END`,
    [stampKey]: sql`CASE WHEN ${writable} THEN ${now.toISOString()}::timestamp ELSE ${stampColumn} END`,
  };
}

/**
 * The first status in a file that is not sendable, for each address that the
 * file lists more than once. A file is a master list with an unsubscribe list
 * pasted under it as often as not, and only the first row of an address is
 * imported: without this, `active` in row 2 would hide `unsubscribed` in row
 * 900. Only recognized values count; the key is the lower-cased, trimmed
 * address.
 */
export function firstBlockingStatusByEmail(
  rows: Iterable<{ email?: string | null; emailStatus?: string | null }>
): Map<string, EmailStatus> {
  const found = new Map<string, EmailStatus>();
  for (const row of rows) {
    const email = row.email?.toLowerCase().trim();
    if (!email || found.has(email)) {
      continue;
    }
    const parsed = parseImportEmailStatus(row.emailStatus);
    if (
      parsed.ok &&
      parsed.status !== null &&
      !isEmailSendable(parsed.status)
    ) {
      found.set(email, parsed.status);
    }
  }
  return found;
}

/**
 * The status an address's one imported row carries: its own when that blocks
 * mail, else the first blocking status a later row of the same address has.
 */
export function effectiveEmailStatus(
  own: EmailStatus | null,
  blockingFromFile: EmailStatus | undefined
): EmailStatus | null {
  if (own !== null && !isEmailSendable(own)) {
    return own;
  }
  return blockingFromFile ?? own;
}
