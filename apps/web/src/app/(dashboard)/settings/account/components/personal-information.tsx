"use client";

import { mergeForm, useForm } from "@tanstack/react-form";
import { initialFormState, useTransform } from "@tanstack/react-form-nextjs";
import { useStore } from "@tanstack/react-store";
import { Panel, PanelTitle } from "@wraps/ui/components/ui/panel";
import { useActionState, useCallback, useEffect, useRef } from "react";
import { z } from "zod";
import { updateAccountAction } from "@/actions/account";
import { Button } from "@/components/ui/button";
import { Field, FieldContent, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { isReauthRequired, useStepUp } from "@/hooks/use-step-up";
import { authClient } from "@/lib/auth-client";
import {
  splitFullName,
  updateAccountFormOpts,
} from "@/lib/forms/update-account";

export function PersonalInformation() {
  const { data: session, refetch } = authClient.useSession();
  const { run: runStepUp } = useStepUp();

  // Account update form. An email change needs a recent sign-in: `runStepUp`
  // verifies and retries with the same FormData. If the user closes the
  // dialog they cancelled, so the form keeps its previous state.
  const [accountState, accountAction, isAccountPending] = useActionState<
    any,
    FormData
  >(async (prev, formData) => {
    const result = await runStepUp(() => updateAccountAction(prev, formData));
    return isReauthRequired(result) ? prev : result;
  }, initialFormState);

  const accountForm = useForm({
    ...updateAccountFormOpts,
    transform: useTransform(
      (baseForm) => {
        if (
          accountState &&
          typeof accountState === "object" &&
          "values" in accountState
        ) {
          return mergeForm(baseForm, accountState);
        }
        return baseForm;
      },
      [accountState]
    ),
  });

  const seedFromSession = useCallback(() => {
    if (!session?.user) {
      return;
    }
    const { firstName, lastName } = splitFullName(session.user.name || "");
    accountForm.setFieldValue("firstName", firstName);
    accountForm.setFieldValue("lastName", lastName);
    accountForm.setFieldValue("email", session.user.email || "");
  }, [session, accountForm]);

  // Seed the inputs from the session once per user. Re-seeding on every session
  // change would wipe out whatever the user is typing whenever useSession
  // refetches (window focus, etc.).
  const seededUserIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!session?.user || seededUserIdRef.current === session.user.id) {
      return;
    }
    seededUserIdRef.current = session.user.id;
    seedFromSession();
  }, [session, seedFromSession]);

  const accountFormErrors = useStore(
    accountForm.store,
    (formState) => formState.errors
  );

  const isAccountSuccess =
    accountState &&
    typeof accountState === "object" &&
    "success" in accountState &&
    accountState.success === true;

  // The server action refreshes the session cookie; pull the new values into
  // the client store and re-seed so the form shows what was actually saved.
  const refetchedForStateRef = useRef<unknown>(null);
  useEffect(() => {
    if (!isAccountSuccess || refetchedForStateRef.current === accountState) {
      return;
    }
    refetchedForStateRef.current = accountState;
    seededUserIdRef.current = null;
    refetch();
  }, [isAccountSuccess, accountState, refetch]);

  return (
    <form
      action={accountAction as never}
      className="space-y-6"
      onSubmit={() => accountForm.handleSubmit()}
    >
      <Panel
        description={
          <>
            Update your personal information that will be displayed on your
            profile.
          </>
        }
        label={<PanelTitle>Personal Information</PanelTitle>}
      >
        <div className="space-y-4">
          {/* Form-level errors */}
          {accountFormErrors.length > 0 && (
            <div className="rounded-lg border border-destructive/30 bg-destructive/15 p-4">
              {accountFormErrors.map((error) => (
                <p className="text-destructive text-sm" key={String(error)}>
                  {String(error)}
                </p>
              ))}
            </div>
          )}

          {/* Success message */}
          {isAccountSuccess && (
            <div className="rounded-lg border border-success/30 bg-success/15 p-4">
              <p className="text-success text-sm">
                {accountState &&
                typeof accountState === "object" &&
                "message" in accountState
                  ? String(accountState.message)
                  : "Account updated successfully"}
              </p>
            </div>
          )}

          {/* Error message */}
          {accountState &&
            typeof accountState === "object" &&
            "error" in accountState &&
            accountState.error && (
              <div className="rounded-lg border border-destructive/30 bg-destructive/15 p-4">
                <p className="font-medium text-destructive text-sm">
                  {String(accountState.error)}
                </p>
              </div>
            )}

          <div className="grid grid-cols-2 gap-4">
            <accountForm.Field
              name="firstName"
              validators={{
                onChange: ({ value }) =>
                  value.length < 1 ? "First name is required" : undefined,
              }}
            >
              {(field) => {
                const isInvalid =
                  field.state.meta.isTouched && !field.state.meta.isValid;
                return (
                  <Field data-invalid={isInvalid}>
                    <FieldLabel htmlFor={field.name}>First Name</FieldLabel>
                    <FieldContent>
                      <Input
                        aria-invalid={isInvalid}
                        id={field.name}
                        name={field.name}
                        onBlur={field.handleBlur}
                        onChange={(e) => field.handleChange(e.target.value)}
                        placeholder="Enter your first name"
                        value={field.state.value}
                      />
                      {isInvalid && field.state.meta.errors.length > 0 && (
                        <p className="text-destructive text-sm">
                          {String(field.state.meta.errors[0])}
                        </p>
                      )}
                    </FieldContent>
                  </Field>
                );
              }}
            </accountForm.Field>

            {/* No required validator: accounts signed up with a single-word
                name have no last name and must still be able to save. */}
            <accountForm.Field name="lastName">
              {(field) => {
                const isInvalid =
                  field.state.meta.isTouched && !field.state.meta.isValid;
                return (
                  <Field data-invalid={isInvalid}>
                    <FieldLabel htmlFor={field.name}>Last Name</FieldLabel>
                    <FieldContent>
                      <Input
                        aria-invalid={isInvalid}
                        id={field.name}
                        name={field.name}
                        onBlur={field.handleBlur}
                        onChange={(e) => field.handleChange(e.target.value)}
                        placeholder="Enter your last name"
                        value={field.state.value}
                      />
                      {isInvalid && field.state.meta.errors.length > 0 && (
                        <p className="text-destructive text-sm">
                          {String(field.state.meta.errors[0])}
                        </p>
                      )}
                    </FieldContent>
                  </Field>
                );
              }}
            </accountForm.Field>
          </div>

          <accountForm.Field
            name="email"
            validators={{
              onChange: ({ value }) => {
                const result = z.string().email().safeParse(value);
                if (!result.success) {
                  return (
                    result.error.issues[0]?.message ?? "Invalid email address"
                  );
                }
                return;
              },
            }}
          >
            {(field) => {
              const isInvalid =
                field.state.meta.isTouched && !field.state.meta.isValid;
              return (
                <Field data-invalid={isInvalid}>
                  <FieldLabel htmlFor={field.name}>Email Address</FieldLabel>
                  <FieldContent>
                    <Input
                      aria-invalid={isInvalid}
                      id={field.name}
                      name={field.name}
                      onBlur={field.handleBlur}
                      onChange={(e) => field.handleChange(e.target.value)}
                      placeholder="Enter your email"
                      type="email"
                      value={field.state.value}
                    />
                    {isInvalid && field.state.meta.errors.length > 0 && (
                      <p className="text-destructive text-sm">
                        {String(field.state.meta.errors[0])}
                      </p>
                    )}
                  </FieldContent>
                </Field>
              );
            }}
          </accountForm.Field>
        </div>
      </Panel>

      <accountForm.Subscribe selector={(formState) => [formState.canSubmit]}>
        {([canSubmit]) => (
          <div className="flex space-x-2">
            <Button
              className="cursor-pointer"
              disabled={!canSubmit || isAccountPending}
              loading={isAccountPending}
              type="submit"
            >
              {isAccountPending ? "Saving..." : "Save Changes"}
            </Button>
            <Button
              className="cursor-pointer"
              onClick={() => {
                accountForm.reset();
                seedFromSession();
              }}
              type="button"
              variant="outline"
            >
              Cancel
            </Button>
          </div>
        )}
      </accountForm.Subscribe>
    </form>
  );
}
