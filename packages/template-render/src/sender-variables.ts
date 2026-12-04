/**
 * The SES variable names the batch sender fills itself
 * (apps/api/src/workers/batch-sender.ts, where it builds each recipient's
 * render data). A template variable whose `sesName` is one of these, or starts
 * with `contactProperties`, is never required of the sender's caller.
 *
 * `firstName`, `lastName`, `company` and `jobTitle` are deliberately absent:
 * they are the contact columns a template author most plausibly forgets, and
 * a missing value is what the send-time check exists to catch (plan 099a).
 * The list is the sender's own namespaced keys, not its fill conditions:
 * several are filled only when non-empty.
 *
 * This answers a different question from apps/web `BATCH_SENDER_SHORT_NAMES`
 * ("may a contact column fill this?"); keep the two separate.
 */
export const SENDER_SUPPLIED_VARIABLES: readonly string[] = [
  "unsubscribeUrl",
  "preferencesUrl",
  "organizationName",
  "email",
  "contactEmail",
  "contactFirstName",
  "contactLastName",
  "contactCompany",
  "contactJobTitle",
];

const SENDER_SUPPLIED = new Set(SENDER_SUPPLIED_VARIABLES);

/** Whether the batch sender fills `sesName` itself (match on the SES name, never the dotted one). */
export function isSenderSupplied(sesName: string): boolean {
  return (
    SENDER_SUPPLIED.has(sesName) || sesName.startsWith("contactProperties")
  );
}
