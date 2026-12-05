"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@wraps/ui/components/ui/alert-dialog";
import { Panel, PanelTitle } from "@wraps/ui/components/ui/panel";
import { Laptop, Loader2, LogOut, Smartphone } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { UAParser } from "ua-parser-js";
import { Button } from "@/components/ui/button";
import { isReauthRequired, useStepUp } from "@/hooks/use-step-up";
import { authClient, useSession } from "@/lib/auth-client";

type ActiveSession = {
  id: string;
  token: string;
  userAgent?: string;
  ipAddress?: string;
};

export function ActiveSessions() {
  const { data: session } = useSession();
  const { run: runStepUp } = useStepUp();
  const [activeSessions, setActiveSessions] = useState<ActiveSession[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  // The user closed the verify dialog, so the list was never fetched.
  const [needsVerify, setNeedsVerify] = useState(false);
  const [isTerminating, setIsTerminating] = useState<string>();
  const [isRevokingAll, setIsRevokingAll] = useState(false);
  const [_selectedSession, _setSelectedSession] =
    useState<ActiveSession | null>(null);

  // /list-sessions is step-up gated: it returns every session's token. The
  // page holds other settings, so a stale session is not asked to verify on
  // load: the card offers a Verify button, which passes `verify` and so goes
  // through the dialog.
  const fetchSessions = useCallback(
    async (verify: boolean) => {
      setIsLoading(true);
      try {
        const load = () => authClient.listSessions();
        const sessions = await (verify ? runStepUp(load) : load());
        if (isReauthRequired(sessions)) {
          setNeedsVerify(true);
        } else if (sessions.data) {
          setNeedsVerify(false);
          setActiveSessions(sessions.data as ActiveSession[]);
        }
      } catch (error) {
        console.error("Failed to fetch sessions:", error);
        toast.error("Failed to load active sessions");
      } finally {
        setIsLoading(false);
      }
    },
    [runStepUp]
  );

  // Fetch all active sessions on mount
  useEffect(() => {
    fetchSessions(false);
  }, [fetchSessions]);

  const removeActiveSession = (id: string) =>
    setActiveSessions(activeSessions.filter((s) => s.id !== id));

  const handleRevokeSession = async (sessionToRevoke: ActiveSession) => {
    setIsTerminating(sessionToRevoke.id);
    const res = await authClient.revokeSession({
      token: sessionToRevoke.token,
    });

    if (res.error) {
      toast.error(res.error.message || "Failed to revoke session");
    } else {
      toast.success("Session terminated successfully");
      removeActiveSession(sessionToRevoke.id);
    }
    setIsTerminating(undefined);
  };

  const handleRevokeAllSessions = async () => {
    setIsRevokingAll(true);
    // Revoke all sessions except current
    const otherSessions = activeSessions.filter(
      (s) => s.id !== session?.session.id
    );

    for (const sess of otherSessions) {
      const res = await authClient.revokeSession({
        token: sess.token,
      });

      if (res.error) {
        toast.error(`Failed to revoke session: ${res.error.message}`);
      } else {
        removeActiveSession(sess.id);
      }
    }

    toast.success("All other sessions revoked successfully");
    setIsRevokingAll(false);
  };

  const getDeviceIcon = (userAgent?: string) => {
    if (!userAgent) {
      return <Laptop className="h-5 w-5 text-muted-foreground" />;
    }

    const deviceType = new UAParser(userAgent).getDevice().type;
    if (deviceType === "mobile" || deviceType === "tablet") {
      return <Smartphone className="h-5 w-5 text-muted-foreground" />;
    }
    return <Laptop className="h-5 w-5 text-muted-foreground" />;
  };

  const otherSessions = activeSessions.filter(
    (s) => s.id !== session?.session.id
  );

  return (
    <>
      <Panel
        actions={
          otherSessions.length > 0 && (
            <Button
              className="cursor-pointer"
              onClick={() => setIsRevokingAll(true)}
              variant="destructive"
            >
              Revoke All Other Sessions
            </Button>
          )
        }
        description={
          <>Manage devices and sessions where you're currently signed in.</>
        }
        label={<PanelTitle>Active Sessions</PanelTitle>}
      >
        <div className="space-y-3">
          {isLoading ? (
            <div className="flex items-center justify-center p-8">
              <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
            </div>
          ) : needsVerify ? (
            <div className="flex flex-col items-center justify-center rounded-lg border border-dashed p-8 text-center">
              <Laptop className="mb-4 h-12 w-12 text-muted-foreground" />
              <h3 className="mb-2 font-semibold text-lg">
                Verify it&apos;s you to see your sessions
              </h3>
              <p className="mb-4 max-w-sm text-muted-foreground text-sm">
                Your active sessions need a recent sign-in to load.
              </p>
              <Button onClick={() => fetchSessions(true)} variant="outline">
                Verify
              </Button>
            </div>
          ) : activeSessions.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-lg border border-dashed p-8 text-center">
              <Laptop className="mb-4 h-12 w-12 text-muted-foreground" />
              <h3 className="mb-2 font-semibold text-lg">No active sessions</h3>
              <p className="max-w-sm text-muted-foreground text-sm">
                Your active sessions will appear here once you sign in.
              </p>
            </div>
          ) : (
            activeSessions
              .filter((sess) => sess.userAgent)
              .map((sess) => {
                const parser = new UAParser(sess.userAgent || "");
                const os = parser.getOS().name || sess.userAgent;
                const browser = parser.getBrowser().name;
                const isCurrent = sess.id === session?.session.id;

                return (
                  <div
                    className="flex items-center justify-between rounded-lg border p-4"
                    key={sess.id}
                  >
                    <div className="flex items-center gap-3">
                      {getDeviceIcon(sess.userAgent)}
                      <div>
                        <div className="flex items-center gap-2">
                          <p className="font-medium text-sm">
                            {os}
                            {browser && `, ${browser}`}
                          </p>
                          {isCurrent && (
                            <span className="rounded-full bg-success/15 px-2 py-0.5 text-success text-xs">
                              Current
                            </span>
                          )}
                        </div>
                        {sess.ipAddress && (
                          <p className="text-muted-foreground text-xs">
                            IP: {sess.ipAddress}
                          </p>
                        )}
                      </div>
                    </div>
                    <Button
                      className="cursor-pointer"
                      disabled={isTerminating === sess.id}
                      onClick={() => handleRevokeSession(sess)}
                      size="sm"
                      variant="ghost-destructive"
                    >
                      {isTerminating === sess.id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <>
                          <LogOut className="mr-2 h-4 w-4" />
                          {isCurrent ? "Sign Out" : "Terminate"}
                        </>
                      )}
                    </Button>
                  </div>
                );
              })
          )}
        </div>
      </Panel>

      {/* Revoke All Sessions Confirmation */}
      <AlertDialog onOpenChange={setIsRevokingAll} open={isRevokingAll}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke All Other Sessions</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to revoke all other sessions? All other
              devices will be signed out immediately. Your current session will
              remain active.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setIsRevokingAll(false)}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={handleRevokeAllSessions}
              variant="destructive"
            >
              Revoke All Sessions
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
