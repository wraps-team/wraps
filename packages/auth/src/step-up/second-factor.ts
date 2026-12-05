/**
 * The TOTP and backup-code checks for a step-up password re-verify. better-auth
 * keeps these private (`decryptTOTPSecret`; `verifyBackupCode` is exported as a
 * type only), so they are copied from better-auth 1.7.16:
 * `plugins/two-factor/totp/index.mjs:14-23, :148, :157-160` and
 * `plugins/two-factor/backup-codes/index.mjs:33-57, :222-233`.
 *
 * Only the default `storeBackupCodes: "encrypted"` is handled, which is what
 * our `twoFactor({ issuer })` uses (`two-factor/index.mjs:59-62`).
 */
import type { AuthContext } from "@better-auth/core";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";

type TwoFactorRow = {
  id: string;
  userId: string;
  secret: string;
  backupCodes: string;
  verified?: boolean | null;
};

/** Secrets imported from other providers are stored as `base32:<secret>`. */
const BASE32_PREFIX = "base32:";

export function findTwoFactor(
  context: AuthContext,
  userId: string
): Promise<TwoFactorRow | null> {
  return context.adapter.findOne<TwoFactorRow>({
    model: "twoFactor",
    where: [{ field: "userId", value: userId }],
  });
}

/** Our `twoFactor()` sets no period or digits: better-auth's 30 s and 6. */
export async function verifyTotp(
  context: AuthContext,
  row: TwoFactorRow,
  code: string
): Promise<boolean> {
  if (row.verified === false) {
    return false;
  }
  const decrypted = await symmetricDecrypt({
    key: context.secretConfig,
    data: row.secret,
  });
  const secret = decrypted.startsWith(BASE32_PREFIX)
    ? base32.decode(decrypted.slice(BASE32_PREFIX.length).toUpperCase())
    : decrypted;
  return createOTP(secret, { period: 30, digits: 6 }).verify(code);
}

/** The codes left after `code` is spent, or null when it isn't one of them. */
export async function backupCodesAfter(
  context: AuthContext,
  row: TwoFactorRow,
  code: string
): Promise<string[] | null> {
  const decrypted = await symmetricDecrypt({
    key: context.secretConfig,
    data: row.backupCodes,
  });
  let codes: unknown;
  try {
    codes = JSON.parse(decrypted);
  } catch {
    return null;
  }
  if (!(Array.isArray(codes) && codes.includes(code))) {
    return null;
  }
  return codes.filter((c): c is string => typeof c === "string" && c !== code);
}

/**
 * Spends a backup code with better-auth's compare-and-swap: the write only
 * lands while `backupCodes` still holds the ciphertext we read, so two
 * requests with the same code can't both succeed.
 */
export async function consumeBackupCode(
  context: AuthContext,
  row: TwoFactorRow,
  remaining: string[]
): Promise<boolean> {
  const updated = await symmetricEncrypt({
    key: context.secretConfig,
    data: JSON.stringify(remaining),
  });
  const swapped = await context.adapter.incrementOne({
    model: "twoFactor",
    where: [
      { field: "id", value: row.id },
      { field: "backupCodes", value: row.backupCodes },
    ],
    increment: {},
    set: { backupCodes: updated },
  });
  return Boolean(swapped);
}
