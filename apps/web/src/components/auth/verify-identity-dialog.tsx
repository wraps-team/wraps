"use client";

import { startAuthentication } from "@simplewebauthn/browser";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@wraps/ui/components/ui/dialog";
import { Label } from "@wraps/ui/components/ui/label";
import { KeyRound } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth-client";
import type {
  StepUpMethods,
  StepUpRedirectProvider,
} from "@/lib/step-up-client";

type ErrorLike = { code?: string; status?: number; message?: string };

const FAILED = "That didn't match. Try again.";
const LOCKED = "Too many attempts. Sign out and sign in again to continue.";

/** Messages for the plugin's error codes (`STEP_UP_ERROR_CODES`). */
const ERROR_MESSAGES: Record<string, string> = {
  STEP_UP_FAILED: FAILED,
  STEP_UP_LOCKED: LOCKED,
  STEP_UP_SECOND_FACTOR_REQUIRED:
    "Enter a code from your authenticator app, or one backup code.",
  STEP_UP_NOT_AVAILABLE: "That method isn't available for your account.",
  STEP_UP_INVALID_RETURN:
    "We couldn't start verification from this page. Try again from the dashboard.",
};

const PROVIDER_LABELS: Record<string, string> = {
  google: "Google",
  github: "GitHub",
};

function messageFor(error: ErrorLike | null | undefined): string {
  if (error?.code && ERROR_MESSAGES[error.code]) {
    return ERROR_MESSAGES[error.code];
  }
  // The per-minute rate limit answers 429 without a step-up code.
  if (error?.status === 429) {
    return "Too many attempts. Wait a minute and try again.";
  }
  return "Something went wrong. Try again.";
}

function supportsPasskeys(): boolean {
  return typeof window !== "undefined" && "PublicKeyCredential" in window;
}

type Props = {
  open: boolean;
  /** The server moved this session's `verified_at`: carry on. */
  onVerified: () => void;
  /** The user closed the dialog. */
  onCancel: () => void;
};

export function VerifyIdentityDialog({ open, onVerified, onCancel }: Props) {
  const [busy, setBusy] = useState(false);
  return (
    // Escape, the X button and an outside click all arrive here: while a
    // check is in flight they must not cancel, like the disabled Cancel button.
    <Dialog onOpenChange={(next) => !(next || busy) && onCancel()} open={open}>
      <DialogContent>
        <VerifyIdentityBody
          onBusyChange={setBusy}
          onCancel={onCancel}
          onVerified={onVerified}
        />
      </DialogContent>
    </Dialog>
  );
}

function VerifyIdentityBody({
  onVerified,
  onCancel,
  onBusyChange,
}: Pick<Props, "onVerified" | "onCancel"> & {
  onBusyChange: (busy: boolean) => void;
}) {
  const [methods, setMethods] = useState<StepUpMethods | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [useBackupCode, setUseBackupCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);

  useEffect(() => {
    onBusyChange(busy);
    return () => onBusyChange(false);
  }, [busy, onBusyChange]);

  // Back from the provider through the bfcache: the page is restored as it was,
  // still "busy" waiting for a navigation that already happened.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setBusy(false);
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  // loadAttempt re-runs the effect for "Try again".
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  useEffect(() => {
    let cancelled = false;
    setLoadError(false);
    authClient.stepUp
      .methods()
      .then(({ data }) => {
        if (cancelled) {
          return;
        }
        if (data) {
          setMethods(data);
        } else {
          setLoadError(true);
        }
      })
      .catch(() => !cancelled && setLoadError(true));
    return () => {
      cancelled = true;
    };
  }, [loadAttempt]);

  /** Shows a failure; true when the attempt succeeded. */
  const settle = (error: ErrorLike | null | undefined): boolean => {
    if (!error) {
      return true;
    }
    if (error.code === "STEP_UP_LOCKED") {
      setLocked(true);
    }
    setError(messageFor(error));
    return false;
  };

  const attempt = async (
    work: () => Promise<{ error: ErrorLike | null } | null>
  ) => {
    setBusy(true);
    setError(null);
    try {
      const result = await work();
      // null: the user backed out of the browser's own prompt.
      if (result && settle(result.error)) {
        onVerified();
        return;
      }
    } catch {
      setError("Something went wrong. Try again.");
    }
    setBusy(false);
  };

  const submitPassword = (event: FormEvent) => {
    event.preventDefault();
    attempt(() =>
      authClient.stepUp.password({
        password,
        ...(methods?.twoFactor
          ? useBackupCode
            ? { backupCode: code.trim() }
            : { code }
          : {}),
      })
    );
  };

  const usePasskey = () =>
    attempt(async () => {
      const options = await authClient.$fetch<
        Parameters<typeof startAuthentication>[0]["optionsJSON"]
      >("/passkey/generate-authenticate-options", {
        method: "GET",
        throw: false,
      });
      if (!options.data) {
        return options;
      }
      let assertion: Awaited<ReturnType<typeof startAuthentication>>;
      try {
        assertion = await startAuthentication({ optionsJSON: options.data });
      } catch {
        setError(
          "Passkey verification didn't finish. Try again or use another method."
        );
        return null;
      }
      const { clientExtensionResults: _, ...response } = assertion;
      return authClient.stepUp.passkey(response);
    });

  const continueWith = (provider: StepUpRedirectProvider) =>
    attempt(async () => {
      const started = await authClient.stepUp.redirectStart({
        provider,
        returnTo: window.location.pathname + window.location.search,
      });
      if (!started.data) {
        return started;
      }
      const callbackURL = started.data.callbackURL;
      const signedIn =
        provider === "sso" && methods?.ssoProviderId
          ? await authClient.signIn.sso({
              providerId: methods.ssoProviderId,
              callbackURL,
            })
          : await authClient.signIn.social({ provider, callbackURL });
      if (signedIn?.error) {
        return { error: signedIn.error };
      }
      // better-auth only navigates when it says so; without that the page stays.
      if (signedIn?.data?.redirect === false) {
        return { error: { message: "No redirect" } };
      }
      // The browser is leaving for the provider: stay busy until it does (a
      // throw above lands in `attempt`'s catch; a bfcache restore resets via
      // the `pageshow` listener).
      return new Promise<never>(() => {});
    });

  const signOutAndRestart = async () => {
    await authClient.signOut();
    window.location.assign("/auth?mode=signin");
  };

  const passkeyOffered = Boolean(methods?.passkey) && supportsPasskeys();
  const providers: { id: StepUpRedirectProvider; label: string }[] = [];
  for (const id of methods?.social ?? []) {
    if (id === "google" || id === "github") {
      providers.push({ id, label: PROVIDER_LABELS[id] });
    }
  }
  if (methods?.ssoProviderId) {
    providers.push({ id: "sso", label: "SSO" });
  }
  const nothingOffered =
    methods !== null &&
    !(passkeyOffered || methods.password || providers.length > 0);

  return (
    <>
      <DialogHeader>
        <DialogTitle>Verify it&apos;s you</DialogTitle>
        <DialogDescription>
          This action needs a recent sign-in. Confirm it&apos;s you to continue.
        </DialogDescription>
      </DialogHeader>

      {loadError && (
        <div className="space-y-3 py-2">
          <p className="text-destructive text-sm" role="alert">
            We couldn&apos;t load your sign-in options.
          </p>
          <Button
            onClick={() => setLoadAttempt((n) => n + 1)}
            type="button"
            variant="outline"
          >
            Try again
          </Button>
        </div>
      )}

      {!(loadError || methods) && (
        <p className="py-2 text-muted-foreground text-sm">Loading...</p>
      )}

      {methods && locked && (
        <div className="space-y-3 py-2">
          <p className="text-destructive text-sm" role="alert">
            {LOCKED}
          </p>
          <Button onClick={signOutAndRestart} type="button">
            Sign out
          </Button>
        </div>
      )}

      {methods && !locked && (
        <div className="space-y-4 py-2">
          {passkeyOffered && (
            <Button
              className="w-full"
              disabled={busy}
              onClick={usePasskey}
              type="button"
              variant={methods.password ? "outline" : "default"}
            >
              <KeyRound className="mr-2 h-4 w-4" />
              Use passkey
            </Button>
          )}

          {methods.password && (
            <form className="space-y-3" onSubmit={submitPassword}>
              <div className="space-y-2">
                <Label htmlFor="step-up-password">Password</Label>
                <Input
                  autoComplete="current-password"
                  // autoFocus: the dialog's primary input, mounted once the
                  // methods have loaded, after Radix has placed focus.
                  autoFocus
                  disabled={busy}
                  id="step-up-password"
                  onChange={(e) => setPassword(e.target.value)}
                  type="password"
                  value={password}
                />
              </div>
              {methods.twoFactor && (
                <div className="space-y-2">
                  <Label htmlFor="step-up-code">
                    {useBackupCode ? "Backup code" : "Authenticator code"}
                  </Label>
                  <Input
                    autoComplete="one-time-code"
                    className={
                      useBackupCode ? "font-mono" : "font-mono tracking-widest"
                    }
                    disabled={busy}
                    id="step-up-code"
                    inputMode={useBackupCode ? "text" : "numeric"}
                    maxLength={useBackupCode ? undefined : 6}
                    onChange={(e) =>
                      setCode(
                        useBackupCode
                          ? e.target.value
                          : e.target.value.replace(/\D/g, "").slice(0, 6)
                      )
                    }
                    placeholder={useBackupCode ? "" : "000000"}
                    value={code}
                  />
                  <button
                    className="text-muted-foreground text-xs underline underline-offset-2"
                    onClick={() => {
                      setUseBackupCode((v) => !v);
                      setCode("");
                    }}
                    type="button"
                  >
                    {useBackupCode
                      ? "Use an authenticator code"
                      : "Use a backup code"}
                  </button>
                </div>
              )}
              <Button
                className="w-full"
                disabled={
                  busy ||
                  !password ||
                  (methods.twoFactor &&
                    (useBackupCode ? !code.trim() : code.length !== 6))
                }
                loading={busy}
                type="submit"
              >
                Verify
              </Button>
            </form>
          )}

          {providers.length > 0 && (
            <div className="space-y-2">
              {providers.map((provider) => (
                <Button
                  className="w-full"
                  disabled={busy}
                  key={provider.id}
                  onClick={() => continueWith(provider.id)}
                  type="button"
                  variant="outline"
                >
                  Continue with {provider.label}
                </Button>
              ))}
            </div>
          )}

          {nothingOffered && (
            <p className="text-muted-foreground text-sm">
              {methods.passkey && !supportsPasskeys()
                ? "This browser can't use your passkey. Sign out and sign in again to continue."
                : "No way to verify is set up for this account. Sign out and sign in again to continue."}
            </p>
          )}

          {error && (
            <p className="text-destructive text-sm" role="alert">
              {error}
            </p>
          )}
        </div>
      )}

      <DialogFooter>
        {nothingOffered && (
          <Button onClick={signOutAndRestart} type="button">
            Sign out
          </Button>
        )}
        <Button
          disabled={busy}
          onClick={onCancel}
          type="button"
          variant="outline"
        >
          Cancel
        </Button>
      </DialogFooter>
    </>
  );
}
