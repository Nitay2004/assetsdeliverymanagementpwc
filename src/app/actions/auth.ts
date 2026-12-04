"use server";

import { prisma } from "@/lib/prisma";
import {
  createSession,
  setPendingTwoFactor,
  getPendingTwoFactor,
  clearPendingTwoFactor,
} from "@/lib/auth";
import {
  decryptTotpSecret,
  hashRecoveryCode,
  isRecoveryCodeShaped,
  verifyTotp,
} from "@/lib/two-factor";
import bcrypt from "bcryptjs";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { checkRateLimit, resetRateLimit } from "@/lib/rate-limit";
import { getClientIp } from "@/lib/client-ip";
import { recordAuditEvent } from "@/lib/audit-log";

const LOGIN_WINDOW = 15 * 60 * 1000;
const LOGIN_MAX = 5;
const LOGIN_IP_MAX = 50;
const LOGIN_EMAIL_MAX = 50;
// A 6-digit TOTP has a 1-in-a-million chance per guess, so cap attempts tightly.
const TWO_FACTOR_WINDOW = 10 * 60 * 1000;
const TWO_FACTOR_MAX = 5;

async function allowAttempt(key: string, max: number, windowMs: number): Promise<boolean> {
  try {
    return (await checkRateLimit(key, max, windowMs)).allowed;
  } catch (error) {
    console.error("[auth] rate limit unavailable", { error });
    return false;
  }
}

export async function loginAction(formData: FormData) {
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");

  if (!email || !password) {
    return { error: "Email and password are required." };
  }

  const ip = getClientIp(await headers());
  const [ipAllowed, pairAllowed, emailAllowed] = await Promise.all([
    allowAttempt(`login-ip:${ip}`, LOGIN_IP_MAX, LOGIN_WINDOW),
    allowAttempt(`login-pair:${ip}:${email}`, LOGIN_MAX, LOGIN_WINDOW),
    // A wider per-email budget limits distributed spraying without letting a
    // single caller lock a known address out after five bad guesses.
    allowAttempt(`login-email:${email}`, LOGIN_EMAIL_MAX, LOGIN_WINDOW),
  ]);

  if (!ipAllowed || !pairAllowed || !emailAllowed) {
    return { error: "Too many login attempts. Please try again later." };
  }

  const user = await prisma.user.findUnique({
    where: { email },
  });

  if (!user) {
    await recordAuditEvent({ action: "login.failed", actorEmail: email, metadata: { reason: "unknown_account" } });
    return { error: "Invalid email or password." };
  }

  const isValidPassword = await bcrypt.compare(password, user.passwordHash);

  // Disabled accounts use the same message after a password check so the login
  // endpoint does not reveal account status to someone who only knows the email.
  if (!isValidPassword || user.isActive === false) {
    await recordAuditEvent({
      action: "login.failed",
      actorUserId: user.id,
      actorEmail: email,
      metadata: { reason: isValidPassword ? "disabled" : "bad_password" },
    });
    return { error: "Invalid email or password." };
  }

  // Password is correct but a second factor is required: hand off to the OTP
  // step instead of creating a session.
  if (user.twoFactorEnabled && user.twoFactorSecret) {
    await resetRateLimit(`login-pair:${ip}:${email}`, LOGIN_WINDOW);
    await resetRateLimit(`login-email:${email}`, LOGIN_WINDOW);
    await setPendingTwoFactor(user.id);
    return { needsTwoFactor: true, email: user.email };
  }

  await resetRateLimit(`login-pair:${ip}:${email}`, LOGIN_WINDOW);
  await resetRateLimit(`login-email:${email}`, LOGIN_WINDOW);
  await createSession(user.id);
  await recordAuditEvent({
    action: "login.succeeded",
    actorUserId: user.id,
    actorEmail: user.email,
    metadata: { twoFactor: false },
  });
  redirect("/dashboard");
}

export async function verifyTwoFactorAction(formData: FormData) {
  const code = (formData.get("code") as string) ?? "";
  const useRecoveryCode = formData.get("useRecoveryCode") === "true";

  const userId = await getPendingTwoFactor();
  if (!userId) {
    return { error: "Your sign-in attempt expired. Please enter your password again." };
  }

  const ip = getClientIp(await headers());
  if (!(await allowAttempt(`2fa:${userId}:${ip}`, TWO_FACTOR_MAX, TWO_FACTOR_WINDOW))) {
    await clearPendingTwoFactor();
    return { error: "Too many verification attempts. Please sign in again." };
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
  });

  if (!user || !user.isActive || !user.twoFactorEnabled || !user.twoFactorSecret) {
    await clearPendingTwoFactor();
    return { error: "Two-factor authentication is not set up for this account." };
  }

  if (useRecoveryCode) {
    if (!isRecoveryCodeShaped(code)) {
      await recordAuditEvent({
        action: "login.2fa_failed",
        actorUserId: user.id,
        actorEmail: user.email,
        metadata: { method: "recovery_code" },
      });
      return { error: "That recovery code is not valid." };
    }

    const stored = await prisma.twoFactorRecoveryCode.findFirst({
      where: { userId: user.id, codeHash: hashRecoveryCode(code), usedAt: null },
    });

    if (!stored) {
      await recordAuditEvent({
        action: "login.2fa_failed",
        actorUserId: user.id,
        actorEmail: user.email,
        metadata: { method: "recovery_code" },
      });
      return { error: "That recovery code is not valid." };
    }

    // Single use: the row is removed the moment it is redeemed.
    await prisma.twoFactorRecoveryCode.delete({ where: { id: stored.id } });

    const remaining = await prisma.twoFactorRecoveryCode.count({ where: { userId: user.id } });
    await clearPendingTwoFactor();
    await resetRateLimit(`2fa:${user.id}:${ip}`, TWO_FACTOR_WINDOW);
    await createSession(user.id);
    await recordAuditEvent({
      action: "login.succeeded",
      actorUserId: user.id,
      actorEmail: user.email,
      metadata: { twoFactor: true, method: "recovery_code", recoveryCodesRemaining: remaining },
    });
    redirect(`/dashboard${remaining <= 2 ? "?recovery=low" : ""}`);
  }

  let verified: ReturnType<typeof verifyTotp>;
  try {
    verified = verifyTotp(
      code,
      decryptTotpSecret(user.twoFactorSecret),
      user.twoFactorLastStep
    );
  } catch (error) {
    console.error("2FA secret could not be decrypted", error);
    await clearPendingTwoFactor();
    return { error: "Two-factor authentication is unavailable. Please contact the administrator." };
  }

  if (!verified.ok) {
    await recordAuditEvent({
      action: "login.2fa_failed",
      actorUserId: user.id,
      actorEmail: user.email,
      metadata: { method: "totp", reason: verified.reason },
    });
    if (verified.reason === "replayed") {
      return { error: "That code was already used. Wait for the next code." };
    }
    return { error: "That code is not valid." };
  }

  // Record the accepted time step so the same code cannot be replayed.
  await prisma.user.update({
    where: { id: user.id },
    data: { twoFactorLastStep: verified.timeStep },
  });

  await clearPendingTwoFactor();
  await resetRateLimit(`2fa:${user.id}:${ip}`, TWO_FACTOR_WINDOW);
  await createSession(user.id);
  await recordAuditEvent({
    action: "login.succeeded",
    actorUserId: user.id,
    actorEmail: user.email,
    metadata: { twoFactor: true, method: "totp" },
  });
  redirect("/dashboard");
}

export async function cancelTwoFactorAction() {
  await clearPendingTwoFactor();
  return { cancelled: true };
}
