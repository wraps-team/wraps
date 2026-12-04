import type { EmailStatus } from "../types";

/**
 * Maps a `message_send.status` value to the `EmailStatus` the emails surface
 * renders. The list, the detail page and the detail API route all read this one
 * mapper, so a new enum value is handled once.
 *
 * `skipped` maps to itself: the row never reached SES (a required template
 * variable was missing), and it must not read as "sent".
 */
export function pgStatusToEmailStatus(
  status: string | null | undefined
): EmailStatus {
  switch (status) {
    case "pending":
    case "queued":
      return "sent";
    case "opted_out":
      return "suppressed";
    case "skipped":
      return "skipped";
    default:
      return (status as EmailStatus) ?? "sent";
  }
}
