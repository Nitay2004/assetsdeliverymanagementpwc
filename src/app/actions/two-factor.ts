"use server";

import { prisma } from "@/lib/prisma";
import { requireAuth } from "@/lib/auth";
import bcrypt from "bcryptjs";
import {
  buildOtpAuthUri,
  buildOtpQrDataUrl,
  createTotpSecret,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  verifyTotp,
} from "@/lib/two-factor";
import { recordAuditEvent } from "@/lib/audit-log";
import { allowAbuseBudget, resetAbuseBudget } from "@/lib/abuse-limit";

// Password checks and TOTP enrolment are security-sensitive: without a
// per-user/IP budget a stolen session or a script could brute-force the current
// password or spray guesses at the enrolment code.
const SETUP_WINDOW = 15 * 60 * 1000;
const PASSWORD_CHECK_MAX = 5;
const TOTP_CHECK_MAX = 5;

async function assertPassword(userId: string, password: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { passwordHash: true },
  });
  if (!user?.passwordHash) return false;
  return bcrypt.compare(password, user.passwordHash);
}

// Step 1 of enrolment: mint a secret, stash it encrypted, and hand back the QR
// the user scans. 2FA stays OFF until the code is confirmed.
export async function startTwoFactorSetupAction(formData: FormData) {
  const user = await requireAuth();

  if (!(await allowAbuseBudget("2fa-setup-start", user.id, PASSWORD_CHECK_MAX, SETUP_WINDOW))) {
    return { error: "Too many attempts. Please try again later." };
  }

  // Re-enrolment must go through the disable flow (which requires the current
  // password). Without this guard a stolen session could call this action,
  // overwrite the secret and silently switch 2FA off.
  if (user.twoFactorEnabled) {
    return {
      error:
        "Two-factor authentication is already enabled. Disable it with your password before setting it up again.",
    };
  }

  // Enrolling changes an authentication factor, so a stolen session alone must
  // not be enough to start it.
  const password = formData.get("password") as string;
  if (!(await assertPassword(user.id, password ?? ""))) {
    return { error: "Incorrect password." };
  }

  const secret = createTotpSecret();

  await prisma.user.update({
    where: { id: user.id },
    data: {
      twoFactorSecret: encryptTotpSecret(secret),
      twoFactorEnabled: false,
      twoFactorLastStep: null,
    },
  });

  const otpAuthUri = buildOtpAuthUri(user.email, secret);
  await resetAbuseBudget("2fa-setup-start", user.id, SETUP_WINDOW);

  return {
    secret,
    otpAuthUri,
    qrDataUrl: await buildOtpQrDataUrl(otpAuthUri),
  };
}

// Step 2: the scanned app must produce a valid code before 2FA is switched on,
// which also proves the device is set up correctly.
export async function confirmTwoFactorSetupAction(formData: FormData) {
  const user = await requireAuth();
  const code = (formData.get("code") as string) ?? "";

  if (!(await allowAbuseBudget("2fa-setup-confirm", user.id, TOTP_CHECK_MAX, SETUP_WINDOW))) {
    return { error: "Too many verification attempts. Please try again later." };
  }

  if (!user.twoFactorSecret) {
    return { error: "Setup expired. Please start again." };
  }

  let verified: ReturnType<typeof verifyTotp>;
  try {
    verified = verifyTotp(code, decryptTotpSecret(user.twoFactorSecret), null);
  } catch (error) {
    console.error("2FA secret could not be decrypted", error);
    return { error: "Two-factor authentication is unavailable. Please contact the administrator." };
  }

  if (!verified.ok) {
    return { error: "That code is not valid. Check your authenticator app and try again." };
  }

  const { codes, hashes } = generateRecoveryCodes();

  await prisma.$transaction([
    prisma.user.update({
      where: { id: user.id },
      data: { twoFactorEnabled: true, twoFactorLastStep: verified.timeStep },
    }),
    prisma.twoFactorRecoveryCode.deleteMany({ where: { userId: user.id } }),
    prisma.twoFactorRecoveryCode.createMany({
      data: hashes.map((codeHash) => ({ userId: user.id, codeHash })),
    }),
  ]);

  await recordAuditEvent({
    action: "2fa.enabled",
    actorUserId: user.id,
    actorEmail: user.email,
    targetType: "user",
    targetId: user.id,
  });
  await resetAbuseBudget("2fa-setup-confirm", user.id, SETUP_WINDOW);

  return { success: true as const, recoveryCodes: codes };
}

export async function disableTwoFactorAction(formData: FormData) {
  const user = await requireAuth();
  const password = (formData.get("password") as string) ?? "";

  if (!(await allowAbuseBudget("2fa-disable", user.id, PASSWORD_CHECK_MAX, SETUP_WINDOW))) {
    return { error: "Too many attempts. Please try again later." };
  }

  if (!(await assertPassword(user.id, password))) {
    return { error: "Incorrect password." };
  }

  await prisma.$transaction([
    prisma.user.update({
      where: { id: user.id },
      data: {
        twoFactorEnabled: false,
        twoFactorSecret: null,
        twoFactorLastStep: null,
      },
    }),
    prisma.twoFactorRecoveryCode.deleteMany({ where: { userId: user.id } }),
  ]);

  await recordAuditEvent({
    action: "2fa.disabled",
    actorUserId: user.id,
    actorEmail: user.email,
    targetType: "user",
    targetId: user.id,
  });
  await resetAbuseBudget("2fa-disable", user.id, SETUP_WINDOW);

  return { success: true as const };
}

export async function regenerateRecoveryCodesAction(formData: FormData) {
  const user = await requireAuth();
  const password = (formData.get("password") as string) ?? "";

  if (!(await allowAbuseBudget("2fa-recovery", user.id, PASSWORD_CHECK_MAX, SETUP_WINDOW))) {
    return { error: "Too many attempts. Please try again later." };
  }

  if (!user.twoFactorEnabled) {
    return { error: "Two-factor authentication is not enabled." };
  }

  if (!(await assertPassword(user.id, password))) {
    return { error: "Incorrect password." };
  }

  const { codes, hashes } = generateRecoveryCodes();

  await prisma.$transaction([
    prisma.twoFactorRecoveryCode.deleteMany({ where: { userId: user.id } }),
    prisma.twoFactorRecoveryCode.createMany({
      data: hashes.map((codeHash) => ({ userId: user.id, codeHash })),
    }),
  ]);

  await recordAuditEvent({
    action: "2fa.recovery_codes_regenerated",
    actorUserId: user.id,
    actorEmail: user.email,
    targetType: "user",
    targetId: user.id,
  });
  await resetAbuseBudget("2fa-recovery", user.id, SETUP_WINDOW);

  return { success: true as const, recoveryCodes: codes };
}
