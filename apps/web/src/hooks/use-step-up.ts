"use client";

import { useContext } from "react";
import { StepUpContext } from "@/contexts/step-up-context";

export { isReauthRequired } from "@/lib/step-up";

/**
 * `const { run } = useStepUp();` then `await run(() => gatedAction(...))`.
 * See `StepUpContextType.run`.
 */
export function useStepUp() {
  const context = useContext(StepUpContext);
  if (context === undefined) {
    throw new Error("useStepUp must be used within a StepUpProvider");
  }
  return context;
}
