import { create } from "zustand";
import type { PlanId } from "@/lib/plans";

export type PlanFeatures = {
  batch: boolean;
  topics: boolean;
  segments: boolean;
  campaigns: boolean;
  workflows: boolean;
  events: boolean;
};

export type ProductsStatus = {
  emailEnabled: boolean;
  smsEnabled: boolean;
  hasAwsAccounts: boolean;
  /** `true` in the SES sandbox, `false` in production, `null` never scanned. */
  sandboxStatus: boolean | null;
  /**
   * SES's production-access review state, independent of `sandboxStatus`.
   * `null` when AWS reported no review (or the account hasn't been scanned).
   */
  productionAccessRequest: {
    status: "PENDING" | "GRANTED" | "DENIED" | "FAILED" | null;
    caseId: string | null;
  } | null;
  /** Region of the account `sandboxStatus` was read from; `null` if none was scanned. */
  sandboxRegion: string | null;
  planId: PlanId;
  planFeatures: PlanFeatures;
  /**
   * The org is in the `template-editor` rollout (`@wraps/auth/rollout`).
   * For showing or hiding UI only: the editor's routes gate themselves.
   */
  hasTemplateEditor: boolean;
  memberCount: number;
  userRole: string;
};

type ProductsStore = {
  status: ProductsStatus | null;
  orgId: string | null;
  setStatus: (orgId: string, status: ProductsStatus) => void;
  clear: () => void;
};

export const useProductsStore = create<ProductsStore>((set) => ({
  status: null,
  orgId: null,
  setStatus: (orgId, status) => set({ orgId, status }),
  clear: () => set({ status: null, orgId: null }),
}));
