/**
 * Rows the step-up plugin tests need: users, orgs and memberships, all named
 * with a per-file prefix so `cleanup` removes exactly them.
 */

import { db } from "@wraps/db";
import {
  member,
  organization,
  user,
  verification,
} from "@wraps/db/schema/auth";
import { and, eq, inArray, like } from "drizzle-orm";

export function fixtures(prefix: string) {
  const stamp = Date.now();
  let n = 0;
  const id = (name: string) => `${prefix}-${stamp}-${name}-${++n}`;

  return {
    id,
    email: () => `${id("user")}@example.com`,

    async createUser(): Promise<string> {
      const userId = id("user");
      await db.insert(user).values({
        id: userId,
        name: "Step-up Test",
        email: `${userId}@example.com`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      return userId;
    },

    async createOrg(): Promise<string> {
      const orgId = id("org");
      await db.insert(organization).values({
        id: orgId,
        name: orgId,
        slug: orgId,
        createdAt: new Date(),
      });
      return orgId;
    },

    async addMember(
      orgId: string,
      userId: string,
      createdAt: Date = new Date()
    ): Promise<void> {
      await db.insert(member).values({
        id: id("member"),
        organizationId: orgId,
        userId,
        role: "owner",
        createdAt,
      });
    },

    async removeMember(orgId: string, userId: string): Promise<void> {
      await db
        .delete(member)
        .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)));
    },

    /** Deletes this prefix's users (sessions, accounts, audit rows cascade or null), orgs and attempt rows. */
    async cleanup(): Promise<void> {
      const users = await db
        .select({ id: user.id })
        .from(user)
        .where(like(user.email, `${prefix}-%`));
      if (users.length > 0) {
        await db.delete(verification).where(
          inArray(
            verification.identifier,
            users.map((u) => `step-up-attempt:${u.id}`)
          )
        );
      }
      await db.delete(organization).where(like(organization.id, `${prefix}-%`));
      await db.delete(user).where(like(user.email, `${prefix}-%`));
    },
  };
}
