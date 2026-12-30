import { awsAccountPermission, type DbOrTx, db } from "@wraps/db";
import { and, eq } from "drizzle-orm";

export async function revokeAWSAccountAccess(
  params: {
    userId: string;
    awsAccountId: string;
  },
  dbOrTx: DbOrTx = db
) {
  // biome-ignore lint/plugin: revokeAccessAction, the only caller, checks manage access in the account's organization first.
  await dbOrTx
    .delete(awsAccountPermission)
    .where(
      and(
        eq(awsAccountPermission.userId, params.userId),
        eq(awsAccountPermission.awsAccountId, params.awsAccountId)
      )
    );
}
