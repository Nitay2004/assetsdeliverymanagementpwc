import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import crypto from 'crypto';
import { prisma } from '@/lib/prisma';
import { resolveModuleFromPath, canViewModule } from '@/lib/permissions';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import { getSessionCookieCandidates } from '@/lib/session-cookie';

const ABSOLUTE_TIMEOUT_MS = 8 * 60 * 60 * 1000; // 8 hours absolute maximum

// API routes that handle their own authentication. Everything else under /api/
// requires a valid session here before the route handler runs.
// - /api/auth/clear-session: clears a stale/invalid cookie (no session needed)
// - /api/pafex/sync: accepts either a logged-in logistics/warehouse editor or a
//   server-to-server x-api-key (PAFEX_SYNC_API_KEY); proxy must not block the key path.
// - /api/pods/upload: accepts either a logged-in logistics/warehouse editor or a
//   server-to-server x-api-key (POD_API_KEY); proxy must not block the key path.
const PUBLIC_API_ROUTES = new Set(['/api/auth/clear-session', '/api/pafex/sync', '/api/pods/upload']);

const UPLOAD_WINDOW = 60 * 1000;
const UPLOAD_MAX = 10;
const GENERAL_WINDOW = 60 * 1000;
const GENERAL_MAX = 120;
const ACTION_WINDOW = 60 * 1000;
const ACTION_MAX = 240;

function getSessionToken(req: NextRequest): string | undefined {
  for (const name of getSessionCookieCandidates()) {
    const value = req.cookies.get(name)?.value;
    if (value) return value;
  }
  return undefined;
}

function deleteCookie(response: NextResponse) {
  for (const name of getSessionCookieCandidates()) {
    response.cookies.delete(name);
  }
  return response;
}

interface SessionAuth {
  expiresAt: Date;
  createdAt: Date;
  user: { role: string; permissions: unknown; isActive: boolean };
}

// Shared by the page gate and the API gate so an expired/absent session can
// never be honoured on one path but rejected on the other.
async function loadValidSession(sessionToken?: string): Promise<SessionAuth | null> {
  if (!sessionToken) return null;

  let session: SessionAuth | null = null;
  try {
    const hash = crypto.createHash("sha256").update(sessionToken).digest("hex");
    session = await prisma.session.findUnique({
      where: { token: hash },
      select: {
        expiresAt: true,
        createdAt: true,
        user: { select: { role: true, permissions: true, isActive: true } },
      },
    });
  } catch {
    session = null;
  }

  if (!session) return null;

  const now = Date.now();
  const isValid =
    session.user.isActive &&
    session.expiresAt.getTime() > now &&
    now - session.createdAt.getTime() < ABSOLUTE_TIMEOUT_MS;

  return isValid ? session : null;
}

export async function proxy(request: NextRequest) {
  const ip = getClientIp(request.headers);
  const pathname = request.nextUrl.pathname;
  const isApiRoute = pathname.startsWith("/api/");

  if (isApiRoute) {
    const isUpload = pathname === "/api/upload" || pathname === "/api/pods/upload";

    const windowMs = isUpload ? UPLOAD_WINDOW : GENERAL_WINDOW;
    const max = isUpload ? UPLOAD_MAX : GENERAL_MAX;
    const key = `api:${isUpload ? "upload" : "general"}:${ip}`;

    let decision;
    try {
      decision = await checkRateLimit(key, max, windowMs);
    } catch {
      // Fail closed: if the shared store is unavailable we cannot prove the
      // request is within its quota, so refusing is safer than silently
      // resetting every process to an empty in-memory counter.
      return NextResponse.json(
        { error: "Service temporarily unavailable." },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }

    if (!decision.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Try again later." },
        { status: 429, headers: { "Retry-After": String(decision.retryAfterSeconds), "Cache-Control": "no-store" } }
      );
    }

    // Route handlers still perform their own module-permission checks; this is
    // the authentication boundary that used to be missing entirely for /api/.
    if (!PUBLIC_API_ROUTES.has(pathname)) {
      const session = await loadValidSession(getSessionToken(request));
      if (!session) {
        return deleteCookie(
          NextResponse.json(
            { error: "Unauthorized" },
            { status: 401, headers: { "Cache-Control": "no-store" } }
          )
        );
      }
    }

    return NextResponse.next();
  }

  // Server Actions are POSTs to page routes, not /api/*, so the API limiter
  // above never saw them. Limit the Next-Action transport by client IP; the
  // login action also has its own account/IP limiter in auth.ts.
  if (request.method === "POST" && request.headers.get("next-action")) {
    let decision;
    try {
      decision = await checkRateLimit(`action:${ip}`, ACTION_MAX, ACTION_WINDOW);
    } catch {
      return NextResponse.json(
        { error: "Service temporarily unavailable." },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }
    if (!decision.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Try again later." },
        { status: 429, headers: { "Retry-After": String(decision.retryAfterSeconds), "Cache-Control": "no-store" } }
      );
    }
  }

  const sessionToken = getSessionToken(request);
  const isLoginPage = pathname === "/";

  if (!sessionToken) {
    if (!isLoginPage) {
      return NextResponse.redirect(new URL("/", request.url));
    }
    return NextResponse.next();
  }

  const session = await loadValidSession(sessionToken);

  if (!session) {
    // Invalid/expired session — drop the cookie and send back to login.
    const response = isLoginPage
      ? NextResponse.next()
      : NextResponse.redirect(new URL("/", request.url));
    return deleteCookie(response);
  }

  if (isLoginPage) {
    return NextResponse.redirect(new URL("/dashboard", request.url));
  }

  // Server-side module permission gate (bare /dashboard is always allowed to
  // avoid a redirect loop; client ModuleGuard handles UX there).
  if (pathname !== "/dashboard") {
    const moduleId = resolveModuleFromPath(pathname);
    if (moduleId && !canViewModule(session.user.permissions, session.user.role, moduleId)) {
      return NextResponse.redirect(new URL("/dashboard", request.url));
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt|.*\\.[^/]+$).*)',
  ],
};
