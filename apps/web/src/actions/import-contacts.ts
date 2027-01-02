"use server";

import { SESv2Client } from "@aws-sdk/client-sesv2";
import { notifyUser } from "@wraps/auth/notify";
import { isSesPricingPlan } from "@wraps/core/ses-plans";
import {
  auditLog,
  awsAccount,
  type ContactUpdate,
  contact,
  contactUniqueFieldForConstraint,
  db,
  type EmailStatus,
  effectiveEmailStatus,
  existingContactEmailStatusUpdate,
  fetchTopicsForSubscription,
  findContactIdsByEmailHashes,
  findContactIdsByPhoneHashes,
  firstBlockingStatusByEmail,
  hashContactValue,
  hashPhone,
  insertContacts,
  insertContactTopics,
  invalidImportEmailStatusMessage,
  isEmailSendable,
  newContactEmailFields,
  ownScope,
  parseImportEmailStatus,
  updateContactFields,
} from "@wraps/db";
import { and, eq, sql } from "drizzle-orm";
import { trackContactsImported } from "@/lib/activation-tracking";
import { auditLogEntry, getAuditContext } from "@/lib/audit";
import { getOrAssumeRole } from "@/lib/aws/credential-cache";
import type { ImportContactsResult, ImportDuplicateRow } from "@/lib/contacts";
import { SMS_STATUSES } from "@/lib/contacts";
import { createActionLogger } from "@/lib/logger";
import { checkContactLimit } from "@/lib/plan-limits";
import {
  SesValidationAccessDeniedError,
  validateEmailAddressesWithSes,
} from "@/lib/ses-email-validation";
import { revalidateContacts } from "./contacts";
import { checkPermission } from "./shared/permissions";
import { verifyOrgAccess } from "./shared/verify-org-access";

// ═══════════════════════════════════════════════════════════════════════════
// VALIDATION
// ═══════════════════════════════════════════════════════════════════════════

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmail(email: string): boolean {
  return EMAIL_REGEX.test(email);
}

/**
 * Pull the Postgres error out of whatever Drizzle wrapped it in.
 *
 * A failed query arrives as a DrizzleQueryError whose `cause` chain ends at
 * the pg error carrying `code` and `constraint`. Reading the top-level error
 * alone gets you the whole parameterized INSERT as a message and none of the
 * detail that says what went wrong.
 */
function findPostgresError(
  error: unknown
): { code: string; constraint?: string } | null {
  let current = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current === "object" && "code" in current) {
      const { code, constraint } = current as {
        code?: unknown;
        constraint?: unknown;
      };
      if (typeof code === "string") {
        return {
          code,
          constraint: typeof constraint === "string" ? constraint : undefined,
        };
      }
    }
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Turn a thrown import failure into a sentence the operator can act on.
 *
 * Returns null when we genuinely don't recognise it, so the caller keeps a
 * generic message rather than inventing a confident wrong one.
 */
function describeImportFailure(error: unknown): string | null {
  const pgError = findPostgresError(error);
  if (!pgError) {
    return null;
  }

  // Unique violation — the class that actually reached a customer (WEB-W),
  // and the only one the import path is known to produce. Anything else keeps
  // the generic message rather than a guess dressed up as a diagnosis.
  if (pgError.code === "23505") {
    const field = contactUniqueFieldForConstraint(pgError.constraint);
    if (field === "phone") {
      return "Two rows in this file share a phone number. Remove the repeat and import again.";
    }
    if (field === "email") {
      return "Two rows in this file share an email address. Remove the repeat and import again.";
    }
    return "This file repeats a contact that has to be unique. Remove the repeat and import again.";
  }

  return null;
}

function parseDate(value: string): Date | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) {
    return null;
  }
  return d;
}

// ═══════════════════════════════════════════════════════════════════════════
// IMPORT ACTION
// ═══════════════════════════════════════════════════════════════════════════

export type ImportContactInput = {
  email?: string;
  phone?: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  jobTitle?: string;
  createdAt?: string;
  /** Raw CSV value; validated against EMAIL_STATUSES in the row loop. */
  emailStatus?: string;
  /** Raw CSV value; validated against SMS_STATUSES in the row loop. */
  smsStatus?: string;
  /** Raw CSV value; the date consent was given, not the date of the import. */
  smsConsentedAt?: string;
  properties?: Record<string, string>;
};

export type ImportContactsData = {
  contacts: ImportContactInput[];
  topicIds?: string[];
  duplicateStrategy: "skip" | "update";
  /**
   * Set on every chunk of a client-side chunked import except the last.
   *
   * The importer splits a large file across several calls so no single request
   * body hits the Server Action limit. Each call still writes its own contacts,
   * but the audit entry, notification, activation event and cache revalidation
   * are the *import's* side effects, not the chunk's — a 40,000-row file should
   * read as one import in the audit log, not twenty. Deferring them here lets
   * the final chunk emit them once, for the whole run.
   */
  deferSummary?: boolean;
  /**
   * Totals from the chunks already committed, folded into this call's summary
   * so the single audit entry and notification describe the whole import.
   */
  priorTotals?: {
    created: number;
    updated: number;
    skipped: number;
    errorCount: number;
  };
  /**
   * Opt-in email validation via SES's Email Address Insights API (plan 373
   * Phase C). Off by default. `awsAccountId` must be an org-owned AWS
   * account whose last-measured SES pricing plan is PRO or ENTERPRISE —
   * re-checked here rather than trusted from the client, since the plan can
   * change between when the import dialog loaded and when this runs.
   */
  sesValidation?: { awsAccountId: string };
};

const BATCH_SIZE = 100;

export async function importContacts(
  organizationId: string,
  data: ImportContactsData
): Promise<ImportContactsResult> {
  let orgSlug: string | undefined;
  try {
    const access = await verifyOrgAccess(organizationId);
    if (!access) {
      return {
        success: false,
        error: "You don't have access to this organization",
      };
    }
    const permError = checkPermission(access.role, "contacts", ["import"]);
    if (permError) return permError;
    orgSlug = access.orgSlug;

    if (data.contacts.length === 0) {
      return { success: false, error: "No contacts provided" };
    }

    const MAX_IMPORT_SIZE = 10_000;
    if (data.contacts.length > MAX_IMPORT_SIZE) {
      return {
        success: false,
        error: `Import size exceeds maximum of ${MAX_IMPORT_SIZE} contacts per batch.`,
      };
    }

    const scope = ownScope(organizationId);

    // Validate topicIds belong to this organization to prevent cross-org IDOR
    let validatedTopicIds: string[] = [];
    if (data.topicIds && data.topicIds.length > 0) {
      const ownedTopics = await fetchTopicsForSubscription(
        data.topicIds,
        scope
      );
      validatedTopicIds = ownedTopics.map((t) => t.id);
    }

    // Check contact limit once up-front
    const limitCheck = await checkContactLimit(organizationId);
    if (!limitCheck.allowed) {
      return {
        success: false,
        error:
          limitCheck.message ??
          "You've reached your contact limit. Please upgrade your plan.",
      };
    }

    const remainingSlots =
      limitCheck.limit === -1
        ? Number.POSITIVE_INFINITY
        : limitCheck.limit - limitCheck.current;

    // Opt-in SES email validation (plan 373 Phase C). Re-verified here rather
    // than trusted from the client: the account's plan can change between
    // when the import dialog loaded and when this runs, and the account must
    // belong to this org either way (cross-org IDOR guard).
    let validationSesClient: SESv2Client | undefined;
    if (data.sesValidation) {
      const validationAccount = await db.query.awsAccount.findFirst({
        where: and(
          eq(awsAccount.id, data.sesValidation.awsAccountId),
          eq(awsAccount.organizationId, organizationId)
        ),
      });
      if (!validationAccount) {
        return {
          success: false,
          error: "AWS account for SES validation was not found.",
        };
      }
      const plan = validationAccount.healthDetail?.sesPricingPlan?.current;
      if (
        !(
          plan &&
          isSesPricingPlan(plan) &&
          (plan === "PRO" || plan === "ENTERPRISE")
        )
      ) {
        return {
          success: false,
          error:
            "This AWS account's SES plan no longer includes email validation. Refresh the import dialog and try again.",
        };
      }

      let validationCredentials: Awaited<ReturnType<typeof getOrAssumeRole>>;
      try {
        validationCredentials = await getOrAssumeRole({
          roleArn: validationAccount.roleArn,
          externalId: validationAccount.externalId,
          region: validationAccount.region,
        });
      } catch {
        return {
          success: false,
          error:
            "Wraps couldn't connect to this AWS account to validate addresses. Check the account's IAM role.",
        };
      }

      validationSesClient = new SESv2Client({
        region: validationAccount.region,
        credentials: {
          accessKeyId: validationCredentials.accessKeyId,
          secretAccessKey: validationCredentials.secretAccessKey,
          sessionToken: validationCredentials.sessionToken,
        },
      });
    }

    const auditCtx = await getAuditContext();

    let created = 0;
    let updated = 0;
    let skipped = 0;
    const errors: Array<{ row: number; error: string }> = [];
    const allCreatedContactIds: string[] = [];
    const allUpdatedContactIds: string[] = [];

    // Identities already claimed by an earlier row of this same file, mapped to
    // the row that claimed them. The duplicate lookups below only compare a row
    // against contacts already in the database, so two rows sharing an email or
    // phone both landed in the INSERT and tripped
    // contact_unique_own_{email,phone}_idx — aborting the whole batch
    // transaction and importing nothing. Held across batches, not per batch, so
    // the guard holds no matter how the rows are chunked.
    const seenEmailHashes = new Map<string, number>();
    const seenPhoneHashes = new Map<string, number>();
    const duplicates: ImportDuplicateRow[] = [];

    // The dashboard's `splitRepeats` folds a repeated address's status into
    // its first row before anything is sent; this covers a caller that sends
    // the repeat itself, so the rule holds wherever the rows come from.
    const blockingByEmail = firstBlockingStatusByEmail(data.contacts);

    // Process in batches
    for (let i = 0; i < data.contacts.length; i += BATCH_SIZE) {
      const batch = data.contacts.slice(i, i + BATCH_SIZE);

      // Validate rows in this batch
      type ValidatedRow = {
        index: number;
        email: string | null;
        phone: string | null;
        emailHash: string | null;
        phoneHash: string | null;
        firstName: string | null;
        lastName: string | null;
        company: string | null;
        jobTitle: string | null;
        createdAt: Date | null;
        emailStatus: EmailStatus | null;
        smsStatus: (typeof SMS_STATUSES)[number] | null;
        smsConsentedAt: Date | null;
        properties: Record<string, string>;
      };

      let validRows: ValidatedRow[] = [];

      for (let j = 0; j < batch.length; j++) {
        const row = batch[j];
        const rowIndex = i + j + 1; // 1-based row number (for user display)
        const email = row.email?.toLowerCase().trim() || null;
        const phone = row.phone?.trim() || null;

        if (!(email || phone)) {
          errors.push({
            row: rowIndex,
            error: "Row must have at least an email or phone number",
          });
          continue;
        }

        if (email && !isValidEmail(email)) {
          errors.push({ row: rowIndex, error: `Invalid email: ${email}` });
          continue;
        }

        // The email status the file carries. A bad value is one bad row,
        // never a silent `active`; a readable one on a row without an email is
        // ignored, as `smsStatus` is without a phone.
        const parsedEmailStatus = parseImportEmailStatus(row.emailStatus);
        if (!parsedEmailStatus.ok) {
          errors.push({
            row: rowIndex,
            error: invalidImportEmailStatusMessage(row.emailStatus as string),
          });
          continue;
        }

        // Consent the file already carries. A status is only meaningful
        // alongside a phone number, and a bad value is one bad row — never a
        // silent downgrade, because quietly turning a claimed opt-in into
        // pending_consent hides a migration problem, and quietly accepting
        // garbage would fabricate one.
        let smsStatus: (typeof SMS_STATUSES)[number] | null = null;
        const rawSmsStatus = row.smsStatus?.trim().toLowerCase();
        if (rawSmsStatus) {
          const match = SMS_STATUSES.find((s) => s === rawSmsStatus);
          if (!match) {
            errors.push({
              row: rowIndex,
              error: `Invalid SMS status: ${row.smsStatus}. Use one of ${SMS_STATUSES.join(", ")}.`,
            });
            continue;
          }
          if (phone) {
            smsStatus = match;
          }
        }

        // The consent date is the record that proves consent, so an
        // unparseable one is an error rather than a silent fallback to import
        // time — unlike `createdAt`, where a wrong guess costs nothing.
        let smsConsentedAt: Date | null = null;
        const rawConsentDate = row.smsConsentedAt?.trim();
        if (rawConsentDate) {
          const parsedConsent = parseDate(rawConsentDate);
          if (!parsedConsent) {
            errors.push({
              row: rowIndex,
              error: `Invalid SMS consent date: ${row.smsConsentedAt}`,
            });
            continue;
          }
          if (smsStatus === "opted_in") {
            smsConsentedAt = parsedConsent;
          }
        }
        if (smsStatus === "opted_in" && !smsConsentedAt) {
          smsConsentedAt = new Date();
        }

        const emailHash = email ? hashContactValue(email) : null;
        const phoneHash = phone ? hashPhone(phone) : null;

        // A repeat of a row this file already carried. Not a validation error
        // — the file just lists someone twice — so it counts as skipped the
        // way a duplicate of an existing contact does, but it is reported by
        // row so the operator can fix the source file.
        const firstEmailRow = emailHash
          ? seenEmailHashes.get(emailHash)
          : undefined;
        const firstPhoneRow = phoneHash
          ? seenPhoneHashes.get(phoneHash)
          : undefined;
        if (firstEmailRow !== undefined || firstPhoneRow !== undefined) {
          skipped++;
          duplicates.push(
            firstEmailRow !== undefined
              ? {
                  row: rowIndex,
                  firstRow: firstEmailRow,
                  field: "email",
                  value: email as string,
                }
              : {
                  row: rowIndex,
                  firstRow: firstPhoneRow as number,
                  field: "phone",
                  value: phone as string,
                }
          );
          continue;
        }
        if (emailHash) {
          seenEmailHashes.set(emailHash, rowIndex);
        }
        if (phoneHash) {
          seenPhoneHashes.set(phoneHash, rowIndex);
        }

        validRows.push({
          index: rowIndex,
          email,
          phone,
          emailHash,
          phoneHash,
          firstName: row.firstName?.trim() || null,
          lastName: row.lastName?.trim() || null,
          company: row.company?.trim() || null,
          jobTitle: row.jobTitle?.trim() || null,
          createdAt: row.createdAt ? parseDate(row.createdAt) : null,
          emailStatus: email
            ? effectiveEmailStatus(
                parsedEmailStatus.status,
                blockingByEmail.get(email)
              )
            : null,
          smsStatus,
          smsConsentedAt,
          properties: row.properties ?? {},
        });
      }

      // Opt-in SES validation (plan 373 Phase C) — only rows that already
      // passed the syntax check above are candidates. A LOW-confidence
      // verdict removes the row from this batch's import and reports it the
      // same way any other row failure is reported; MEDIUM/HIGH import as
      // today. Nothing new is stored on the contact — the verdict is used
      // once, here. A row whose status blocks mail is not checked: AWS bills
      // per address, and the row exists to record that nobody mails it, so no
      // verdict may drop it.
      if (validationSesClient && validRows.length > 0) {
        const emailsToCheck = validRows
          .filter((row) => isEmailSendable(row.emailStatus))
          .map((row) => row.email)
          .filter((email): email is string => email !== null);

        if (emailsToCheck.length > 0) {
          let validation: Awaited<
            ReturnType<typeof validateEmailAddressesWithSes>
          >;
          try {
            validation = await validateEmailAddressesWithSes(
              validationSesClient,
              emailsToCheck
            );
          } catch (validationError) {
            if (validationError instanceof SesValidationAccessDeniedError) {
              return {
                success: false,
                error:
                  "Wraps can't validate addresses: this account's wraps-console-access-role is missing ses:GetEmailAddressInsights. Run wraps platform update-role, then try again.",
              };
            }
            throw validationError;
          }

          const lowConfidenceEmails = new Set(
            Object.entries(validation.verdicts)
              .filter(([, verdict]) => verdict === "LOW")
              .map(([email]) => email)
          );

          if (lowConfidenceEmails.size > 0) {
            validRows = validRows.filter((row) => {
              if (
                row.email &&
                isEmailSendable(row.emailStatus) &&
                lowConfidenceEmails.has(row.email)
              ) {
                errors.push({ row: row.index, error: "Failed SES validation" });
                return false;
              }
              return true;
            });
          }

          // AWS publishes no rate for this API — stop the whole import
          // cleanly on the first throttling error rather than silently
          // importing addresses the rest of the file never got checked.
          if (validation.stoppedEarly) {
            return {
              success: false,
              error: `SES validation was throttled after checking ${validation.validatedCount.toLocaleString()} address${validation.validatedCount === 1 ? "" : "es"}. ${created.toLocaleString()} contact${created === 1 ? "" : "s"} from this file were imported before this happened — re-run the import to pick up the rest.`,
            };
          }
        }
      }

      if (validRows.length === 0) {
        continue;
      }

      // Batch-lookup duplicates by email hash
      const emailHashes = validRows
        .map((r) => r.emailHash)
        .filter((h): h is string => h !== null);

      const existingByEmail = await findContactIdsByEmailHashes(
        scope,
        emailHashes
      );

      const existingEmailHashMap = new Map(
        existingByEmail.map((c) => [c.emailHash, c.id])
      );

      // Batch-lookup duplicates by phone hash
      const phoneHashes = validRows
        .map((r) => r.phoneHash)
        .filter((h): h is string => h !== null);

      const existingByPhone = await findContactIdsByPhoneHashes(
        scope,
        phoneHashes
      );

      const existingPhoneHashMap = new Map(
        existingByPhone.map((c) => [c.phoneHash, c.id])
      );

      // Separate new vs duplicate rows
      const newRows: ValidatedRow[] = [];
      const duplicateRows: Array<{
        row: ValidatedRow;
        existingContactId: string;
        matchedByEmail: boolean;
      }> = [];

      for (const row of validRows) {
        const existingByEmailId = row.emailHash
          ? existingEmailHashMap.get(row.emailHash)
          : undefined;
        const existingId =
          existingByEmailId ||
          (row.phoneHash && existingPhoneHashMap.get(row.phoneHash)) ||
          null;

        if (existingId) {
          if (data.duplicateStrategy === "update") {
            duplicateRows.push({
              row,
              existingContactId: existingId,
              matchedByEmail: Boolean(existingByEmailId),
            });
          } else {
            skipped++;
          }
        } else {
          newRows.push(row);
        }
      }

      // Check capacity for new contacts
      if (created + newRows.length > remainingSlots) {
        const canAdd = Math.max(0, remainingSlots - created);
        const overflow = newRows.splice(canAdd);
        for (const row of overflow) {
          errors.push({
            row: row.index,
            error: "Contact limit reached on your current plan",
          });
        }
      }

      // Batch INSERT new contacts + UPDATE duplicates in one transaction per batch
      const now = new Date();
      await db.transaction(async (tx) => {
        // Batch INSERT new contacts
        if (newRows.length > 0) {
          const insertedContacts = await insertContacts(
            newRows.map((row) => ({
              organizationId,
              tenantId: null,
              email: row.email,
              emailHash: row.emailHash,
              ...newContactEmailFields({
                hasEmail: Boolean(row.email),
                status: row.emailStatus,
                now,
              }),
              phone: row.phone,
              phoneHash: row.phoneHash,
              smsStatus: row.phone
                ? (row.smsStatus ?? ("pending_consent" as const))
                : null,
              smsConsentedAt: row.smsConsentedAt,
              smsOptedOutAt: row.smsStatus === "opted_out" ? new Date() : null,
              smsInvalidAt: row.smsStatus === "invalid" ? new Date() : null,
              firstName: row.firstName,
              lastName: row.lastName,
              company: row.company,
              jobTitle: row.jobTitle,
              properties: row.properties,
              createdBy: access.userId,
              // The deprecated `status`/`confirmedAt` columns are not written
              // here. `status` keeps its schema default; `confirmedAt` stays
              // null because nobody confirmed anything — an import is not an
              // opt-in. Read sendability from `emailStatus`.
              ...(row.createdAt ? { createdAt: row.createdAt } : {}),
            })),
            tx
          );

          created += insertedContacts.length;
          allCreatedContactIds.push(...insertedContacts.map((c) => c.id));
        }

        // UPDATE duplicate contacts (individual updates for varied data)
        for (const {
          row,
          existingContactId,
          matchedByEmail,
        } of duplicateRows) {
          try {
            const updateData: ContactUpdate = {};
            if (row.firstName) {
              updateData.firstName = row.firstName;
            }
            if (row.lastName) {
              updateData.lastName = row.lastName;
            }
            if (row.company) {
              updateData.company = row.company;
            }
            if (row.jobTitle) {
              updateData.jobTitle = row.jobTitle;
            }
            if (row.properties && Object.keys(row.properties).length > 0) {
              // Merge, never replace. A CSV carries only the columns the
              // operator exported; assigning the object wholesale deleted every
              // custom property the file happened not to mention — including
              // the ones segments filter on, with no undo.
              // `properties` is a `json` column and `||` is jsonb-only, so the
              // merge round-trips through jsonb.
              updateData.properties = sql`(COALESCE(${contact.properties}, '{}'::json)::jsonb || ${JSON.stringify(row.properties)}::jsonb)::json`;
            }

            // A status can only make an existing contact less mailable, and
            // only from a row that matched by address: a row that matched by
            // phone may carry another address, and its status is about that.
            if (matchedByEmail) {
              Object.assign(
                updateData,
                existingContactEmailStatusUpdate(row.emailStatus, now)
              );
            }

            // Consent a re-import carries is only ever *filled in*, never
            // overwritten. A stale export must not flip an opt-out back to
            // opted-in, and must not restart the clock on an existing consent
            // record. The guard is in SQL so it is evaluated against the row
            // as it stands at write time, not against a value read earlier.
            if (row.smsStatus) {
              const undecided = sql`(${contact.smsStatus} IS NULL OR ${contact.smsStatus} = 'pending_consent')`;
              updateData.smsStatus = sql`CASE WHEN ${undecided} THEN ${row.smsStatus} ELSE ${contact.smsStatus} END`;
              if (row.smsConsentedAt) {
                updateData.smsConsentedAt = sql`CASE WHEN ${undecided} THEN ${row.smsConsentedAt.toISOString()}::timestamp ELSE ${contact.smsConsentedAt} END`;
              }
            }

            if (Object.keys(updateData).length > 0) {
              await updateContactFields(
                existingContactId,
                scope,
                updateData,
                tx
              );
            }
            updated++;
            allUpdatedContactIds.push(existingContactId);
          } catch {
            errors.push({
              row: row.index,
              error: "Failed to update existing contact",
            });
          }
        }
      });
    }

    // What this run has done, counting the chunks that came before it. `created`
    // and friends stay per-call — they are this call's return value — while the
    // audit entry, notification and activation event describe the whole import.
    const runTotals = {
      created: created + (data.priorTotals?.created ?? 0),
      updated: updated + (data.priorTotals?.updated ?? 0),
      skipped: skipped + (data.priorTotals?.skipped ?? 0),
      errorCount: errors.length + (data.priorTotals?.errorCount ?? 0),
    };

    // Topic subscriptions + audit log in one final transaction
    await db.transaction(async (tx) => {
      // Topic subscriptions for all created + updated contacts
      const allContactIds = [...allCreatedContactIds, ...allUpdatedContactIds];
      if (validatedTopicIds.length > 0 && allContactIds.length > 0) {
        // A contact who already has a row for a topic keeps it as it is,
        // including one they unsubscribed from.
        // Batch insert topic subscriptions
        const topicValues = allContactIds.flatMap((contactId) =>
          validatedTopicIds.map((topicId) => ({
            contactId,
            topicId,
            status: "subscribed",
          }))
        );

        // Insert in chunks to avoid query size limits
        const TOPIC_BATCH = 500;
        for (let i = 0; i < topicValues.length; i += TOPIC_BATCH) {
          await insertContactTopics(
            scope,
            topicValues.slice(i, i + TOPIC_BATCH),
            "ignore",
            tx
          );
        }
      }

      // Whole-import side effects. A deferred chunk writes its contacts and
      // their topic subscriptions above, then leaves the summary to the chunk
      // that finishes the run.
      if (!data.deferSummary) {
        await tx.insert(auditLog).values(
          auditLogEntry(auditCtx, {
            organizationId,
            actorId: access.userId,
            actorEmail: access.userEmail,
            action: "contact.imported",
            resource: "contact",
            metadata: { count: runTotals.created, updated: runTotals.updated },
          })
        );
      }
    });

    if (data.deferSummary) {
      return { success: true, created, updated, skipped, errors, duplicates };
    }

    // Post-processing
    revalidateContacts(orgSlug);

    if (runTotals.created > 0) {
      trackContactsImported(access.userEmail, organizationId, {
        count: runTotals.created,
        firstContact: data.contacts[0],
      });
    }

    try {
      await notifyUser({
        userId: access.userId,
        organizationId,
        type: "contact.imported",
        title: `Contact import finished: ${runTotals.created} created, ${runTotals.updated} updated`,
        body:
          runTotals.skipped > 0 || runTotals.errorCount > 0
            ? `${runTotals.skipped} skipped, ${runTotals.errorCount} rows had errors.`
            : undefined,
        href: `/${orgSlug}/contacts`,
        data: {
          created: runTotals.created,
          updated: runTotals.updated,
          skipped: runTotals.skipped,
          errorCount: runTotals.errorCount,
        },
      });
    } catch (notifyError) {
      const log = createActionLogger("importContacts", { orgSlug });
      log.error(
        { err: notifyError },
        "Failed to write contact-import notification"
      );
    }

    return { success: true, created, updated, skipped, errors, duplicates };
  } catch (error) {
    const log = createActionLogger("importContacts", { orgSlug });
    const pgError = findPostgresError(error);
    log.error(
      {
        err: error,
        contactCount: data.contacts.length,
        pgCode: pgError?.code,
        pgConstraint: pgError?.constraint,
      },
      "Failed to import contacts"
    );
    return {
      success: false,
      error:
        describeImportFailure(error) ??
        "Failed to import contacts. The error has been logged and we're looking at it.",
    };
  }
}
