import { getUpgradeTarget } from "@/actions/subscriptions";

type UpgradeTargetParams =
  | { subscriptionId: string }
  | { customerType: "organization" };

/**
 * The upgrade request fields that pick which Stripe customer is billed. An org
 * that already pays changes the plan on its subscription, on the customer
 * that subscription already bills. Otherwise the checkout runs on a customer
 * of the org's own.
 */
export async function upgradeTargetParams(
  organizationId: string
): Promise<UpgradeTargetParams> {
  const target = await getUpgradeTarget(organizationId);
  if (!target.success) {
    throw new Error(target.error);
  }
  return target.subscriptionId
    ? { subscriptionId: target.subscriptionId }
    : { customerType: "organization" };
}
