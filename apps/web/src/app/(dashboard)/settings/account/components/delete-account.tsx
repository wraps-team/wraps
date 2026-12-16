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
  AlertDialogTrigger,
} from "@wraps/ui/components/ui/alert-dialog";
import { Panel, PanelTitle } from "@wraps/ui/components/ui/panel";
import { Separator } from "@wraps/ui/components/ui/separator";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { isReauthRequired, useStepUp } from "@/hooks/use-step-up";
import { authClient } from "@/lib/auth-client";

export function DeleteAccount() {
  const { run: runStepUp } = useStepUp();
  const [isDeleting, setIsDeleting] = useState(false);

  async function handleDeleteAccount() {
    setIsDeleting(true);
    try {
      const result = await runStepUp(() => authClient.deleteUser());
      // The user closed the verify dialog: they cancelled, so say nothing.
      if (isReauthRequired(result)) {
        return;
      }
      const { error } = result;
      if (error) {
        toast.error(error.message || "Failed to delete account");
        return;
      }
      window.location.href = "/";
    } catch {
      toast.error("Failed to delete account. Please try again.");
    } finally {
      setIsDeleting(false);
    }
  }

  return (
    <Panel
      description={<>Irreversible and destructive actions.</>}
      label={<PanelTitle>Danger Zone</PanelTitle>}
    >
      <div className="space-y-4">
        <Separator />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="font-semibold">Delete Account</h4>
            <p className="text-muted-foreground text-sm">
              Permanently delete your account and all associated data.
            </p>
          </div>
          <AlertDialog>
            <AlertDialogTrigger
              render={
                <Button type="button" variant="destructive">
                  Delete Account
                </Button>
              }
            />
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete your account?</AlertDialogTitle>
                <AlertDialogDescription>
                  This action cannot be undone. This will permanently delete
                  your account and remove all associated data from our servers.
                  Organizations where you are the only member are deleted too,
                  and their paid subscriptions are canceled immediately.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={isDeleting}>
                  Cancel
                </AlertDialogCancel>
                <AlertDialogAction
                  disabled={isDeleting}
                  onClick={handleDeleteAccount}
                  variant="destructive"
                >
                  {isDeleting ? "Deleting..." : "Delete Account"}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>
    </Panel>
  );
}
