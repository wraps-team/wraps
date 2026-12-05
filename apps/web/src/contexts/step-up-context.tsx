"use client";

import {
  createContext,
  type ReactNode,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { VerifyIdentityDialog } from "@/components/auth/verify-identity-dialog";
import { isReauthRequired } from "@/lib/step-up";

export type StepUpContextType = {
  /**
   * Runs `fn`. If it comes back `REAUTH_REQUIRED`, asks the user to verify and
   * runs `fn` once more, returning that result, unless `options.verifiedMessage`
   * is set: then it toasts that message and returns the original failure
   * without calling `fn` again. If the user closes the dialog it also returns
   * the original failure. Either way, check it with `isReauthRequired` and show
   * nothing more: the user cancelled, or has been told to click again.
   */
  run: <T>(fn: () => Promise<T>, options?: RunOptions) => Promise<T>;
};

export type RunOptions = {
  /**
   * For a call that needs a fresh user gesture (WebAuthn registration: Safari
   * can drop the click across the verify round trips). After a successful
   * verify, don't call `fn` again: toast this message and return the original
   * failure, so the caller shows nothing and the user clicks again.
   */
  verifiedMessage?: string;
};

export const StepUpContext = createContext<StepUpContextType | undefined>(
  undefined
);

type Pending = { promise: Promise<boolean>; settle: (ok: boolean) => void };

export function StepUpProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const pending = useRef<Pending | null>(null);

  // One dialog at a time: a second gated call while it is open waits on the
  // same verification instead of stacking another dialog.
  const requestVerification = useCallback(() => {
    if (pending.current) {
      return pending.current.promise;
    }
    let settle: (ok: boolean) => void = () => {};
    const promise = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    pending.current = { promise, settle };
    setOpen(true);
    return promise;
  }, []);

  const finish = useCallback((verified: boolean) => {
    const current = pending.current;
    pending.current = null;
    setOpen(false);
    current?.settle(verified);
  }, []);

  const run = useCallback(
    async <T,>(fn: () => Promise<T>, options?: RunOptions): Promise<T> => {
      const first = await fn();
      if (!isReauthRequired(first)) {
        return first;
      }
      if (!(await requestVerification())) {
        return first;
      }
      if (options?.verifiedMessage) {
        toast.success(options.verifiedMessage);
        return first;
      }
      const second = await fn();
      if (isReauthRequired(second)) {
        // Verified, yet the server still says stale. Don't loop.
        toast.error("We couldn't confirm your sign-in. Try again.");
      }
      return second;
    },
    [requestVerification]
  );

  const value = useMemo(() => ({ run }), [run]);

  return (
    <StepUpContext.Provider value={value}>
      {children}
      <VerifyIdentityDialog
        onCancel={() => finish(false)}
        onVerified={() => finish(true)}
        open={open}
      />
    </StepUpContext.Provider>
  );
}
