import { auth } from "@wraps/auth";
import { db } from "@wraps/db";
import { headers } from "next/headers";

export type OrgAccess = {
  /**
   * The caller's session, for the step-up check in `orgAction`. Read with `?.`
   * so a session object without one still resolves membership;
   * `requireRecentAuth` fails closed on a missing id.
   */
  sessionId: string | undefined;
  userId: string;
  userEmail: string;
  userName: string | null | undefined;
  role: string;
  orgSlug: string;
};

/**
 * Verify user has access to organization.
 * Returns session user info + org membership, or null if unauthorized.
 */
export async function verifyOrgAccess(
  organizationId: string
): Promise<OrgAccess | null> {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session?.user) {
    return null;
  }

  const membership = await db.query.member.findFirst({
    where: (m, { and, eq }) =>
      and(eq(m.organizationId, organizationId), eq(m.userId, session.user.id)),
    with: {
      organization: {
        columns: { slug: true },
      },
    },
  });

  if (!membership?.organization.slug) {
    return null;
  }

  return {
    sessionId: session.session?.id,
    userId: session.user.id,
    userEmail: session.user.email,
    userName: session.user.name,
    role: membership.role,
    orgSlug: membership.organization.slug,
  };
}
