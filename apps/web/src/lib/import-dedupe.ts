/**
 * Finding rows a CSV repeats, before any of it is sent.
 *
 * The server also guards against this, but it can only see one chunk at a
 * time: a repeat whose two copies land either side of a chunk boundary reaches
 * the second call as an ordinary "this contact already exists" and is counted
 * as skipped, with no way to know it came from the same file. The browser holds
 * the whole file, so this is the only place the question can be answered
 * completely — and answering it here means the server never receives a repeat
 * at all.
 *
 * Normalization mirrors actions/import-contacts.ts: email lowercased and
 * trimmed, phone by its digits, empty treated as absent.
 *
 * A status that blocks mail is the one thing a dropped repeat must not lose:
 * a master list with an unsubscribe list pasted under it is an ordinary file,
 * and only the first row of an address is imported. See `blockingStatusByEmail`.
 */

import type { ImportContactInput } from "@/actions/import-contacts";
import {
  type EmailStatus,
  type ImportDuplicateRow,
  isEmailStatus,
  isEmailStatusSendable,
} from "@/lib/contacts";

/** A row that survived deduplication, with the file row it came from. */
export type KeptRow = {
  contact: ImportContactInput;
  /** 1-based position among the file's data rows, header excluded. */
  row: number;
};

export type DedupeResult = {
  kept: KeptRow[];
  duplicates: ImportDuplicateRow[];
};

function normalizeEmail(value: string | undefined): string | null {
  return value?.toLowerCase().trim() || null;
}

function normalizePhone(value: string | undefined): string | null {
  const digits = value?.replace(/\D/g, "");
  return digits ? digits : null;
}

/** A row's raw status, when it is one of the six: trimmed and lower-cased. */
function recognizedStatus(value: string | undefined): EmailStatus | null {
  const status = value?.trim().toLowerCase();
  return isEmailStatus(status) ? status : null;
}

/**
 * The first status in the file that is not sendable, for each address it
 * lists. Mirrors `firstBlockingStatusByEmail` in @wraps/db, which a client
 * bundle cannot import. Only recognized values count.
 */
function blockingStatusByEmail(
  contacts: ImportContactInput[]
): Map<string, EmailStatus> {
  const found = new Map<string, EmailStatus>();
  for (const contact of contacts) {
    const email = normalizeEmail(contact.email);
    const status = recognizedStatus(contact.emailStatus);
    if (
      email &&
      !found.has(email) &&
      status &&
      !isEmailStatusSendable(status)
    ) {
      found.set(email, status);
    }
  }
  return found;
}

/**
 * Split mapped rows into the ones to import and the ones the file repeated.
 *
 * The first row to claim an email or phone wins; every later row carrying
 * either is reported against it. A row is reported once, even when it repeats
 * both fields, because it is one row the operator has to go and look at.
 * One kind of row is never reported this way: a status that isn't blank and
 * isn't one of the six. That row is kept and claims nothing, so the server
 * refuses it as a row error, and a later row of the same address can still be
 * the one that is imported.
 *
 * The kept row of an address takes the first status that is not sendable among
 * all the rows with that address, when its own is missing or sendable: `active`
 * in row 2 and `unsubscribed` in row 900 imports as `unsubscribed`. Its other
 * fields, the counts and `duplicates` are as they were. A status of a row that
 * is left out only because its phone repeats, and whose address is in no other
 * row, changes nothing.
 *
 * Rows with neither an email nor a phone are kept: they cannot collide, and
 * rejecting them is the server's job so there is one place that decides what a
 * valid row is.
 */
export function splitRepeats(contacts: ImportContactInput[]): DedupeResult {
  const kept: KeptRow[] = [];
  const duplicates: ImportDuplicateRow[] = [];
  const emailFirstSeen = new Map<string, number>();
  const phoneFirstSeen = new Map<string, number>();
  const blocking = blockingStatusByEmail(contacts);

  for (const [index, contact] of contacts.entries()) {
    const row = index + 1;
    const email = normalizeEmail(contact.email);
    const phone = normalizePhone(contact.phone);

    // A status that isn't blank and isn't one of the six is an error the
    // server reports for that row. It has to reach the server whatever else
    // the row repeats, and it claims neither its email nor its phone, as on
    // the server: dropping it as a repeat would lose the error, and the person
    // would be imported as whatever the first row said.
    const own = recognizedStatus(contact.emailStatus);
    if (contact.emailStatus?.trim() && own === null) {
      kept.push({ contact, row });
      continue;
    }

    const firstEmailRow = email ? emailFirstSeen.get(email) : undefined;
    const firstPhoneRow = phone ? phoneFirstSeen.get(phone) : undefined;

    if (firstEmailRow !== undefined) {
      duplicates.push({
        row,
        firstRow: firstEmailRow,
        field: "email",
        value: email as string,
      });
      continue;
    }
    if (firstPhoneRow !== undefined) {
      duplicates.push({
        row,
        firstRow: firstPhoneRow,
        field: "phone",
        value: contact.phone?.trim() as string,
      });
      continue;
    }

    if (email) {
      emailFirstSeen.set(email, row);
    }
    if (phone) {
      phoneFirstSeen.set(phone, row);
    }
    const blockingStatus = email ? blocking.get(email) : undefined;
    // Its own status stands when it blocks mail; a missing or sendable one
    // takes a later row's block.
    const ownYields = own === null || isEmailStatusSendable(own);
    kept.push({
      contact:
        blockingStatus !== undefined && ownYields
          ? { ...contact, emailStatus: blockingStatus }
          : contact,
      row,
    });
  }

  return { kept, duplicates };
}
