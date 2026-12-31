import { z } from "zod";

/** The same rule as the SDK's `email.tenants`. */
export const nameSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_-]{1,64}$/,
    "use 1 to 64 letters, digits, hyphens or underscores"
  );
