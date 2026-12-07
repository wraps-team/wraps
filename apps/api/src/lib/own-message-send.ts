import { type db, messageSend } from "@wraps/db";
import { and, eq } from "drizzle-orm";
import { log } from "./logger";

/**
 * The webhook's view of this org's message_send row for a provider message
 * id. A message id is unique per org, so the lookup is always org-scoped.
 * `client` may be a transaction.
 */
export async function findOwnMessageSend(
  client: Pick<typeof db, "select">,
  organizationId: string,
  messageId: string
) {
  const rows = await client
    .select({
      id: messageSend.id,
      status: messageSend.status,
      batchSendId: messageSend.batchSendId,
      contactId: messageSend.contactId,
      openedAt: messageSend.openedAt,
      clickedAt: messageSend.clickedAt,
      recipient: messageSend.recipient,
      sourceType: messageSend.sourceType,
    })
    .from(messageSend)
    .where(
      and(
        eq(messageSend.messageId, messageId),
        eq(messageSend.organizationId, organizationId)
      )
    )
    .limit(1);
  return rows.at(0);
}

export type OwnMessageSend = NonNullable<
  Awaited<ReturnType<typeof findOwnMessageSend>>
>;

/**
 * An insert created no row and this org has none for the message id:
 * another org's message holds it. This org's event is still applied to its
 * own contact; only the row is missing.
 */
export function logMessageIdHeldByAnotherOrg(
  organizationId: string,
  messageId: string
): void {
  log.warn("Webhook: message id is held by another organization", {
    organizationId,
    messageId,
  });
}
