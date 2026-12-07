import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { cookies } from "next/headers";
import crypto from "crypto";
import { getSessionCookieCandidates } from "@/lib/session-cookie";

export async function GET(request: NextRequest) {
  const cookieStore = await cookies();

  for (const name of getSessionCookieCandidates()) {
    const token = cookieStore.get(name)?.value;
    if (token) {
      const hash = crypto.createHash("sha256").update(token).digest("hex");
      await prisma.session.deleteMany({ where: { token: hash } });
    }
    cookieStore.delete(name);
  }

  // Also clear the pending 2FA handoff cookie if present.
  cookieStore.delete("devit_2fa_pending");
  return NextResponse.redirect(new URL("/", request.url));
}
