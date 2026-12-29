import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import crypto from 'crypto';
import { prisma } from '@/lib/prisma';
import { resolveModuleFromPath, canViewModule } from '@/lib/permissions';
import { checkRateLimit } from '@/lib/rate-limit';
import { abuseKey } from '@/lib/abuse-key';
import { getClientIp, UNTRUSTED_IP } from '@/lib/client-ip';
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

// Per-user, per-flow abuse budgets. These complement the per-IP burst caps
// above so a single authenticated user cannot repeatedly bulk-import, export
// whole tables, or hammer creation actions by rotating source IPs, and several
// users behind one NAT do not share one another's flow quota.
const ABUSE_WINDOW = 15 * 60 * 1000;
const IMPORT_FLOW_MAX = 10;
const EXPORT_FLOW_MAX = 30;
const MUTATING_API_FLOW_MAX = 60;
const SERVER_ACTION_USER_MAX = 600;

function heavyApiFlow(pathname: string): { scope: string; max: number } | null {
  if (
    pathname === '/api/import-csv' ||
    pathname === '/api/import-provisioning' ||
    pathname === '/api/import-reverse-pickup'
  ) {
    return { scope: 'api-import', max: IMPORT_FLOW_MAX };
  }
  if (pathname.startsWith('/api/export-')) {
    return { scope: 'api-export', max: EXPORT_FLOW_MAX };
  }
  if (pathname === '/api/upload' || pathname === '/api/sync-docket-to-inventory') {
    return { scope: 'api-mutating', max: MUTATING_API_FLOW_MAX };
  }
  return null;
}

async function allowFlowBudget(
  scope: string,
  identity: string,
  max: number,
  windowMs: number
): Promise<NextResponse | null> {
  try {
    // Identity-only key: rotating or spoofing an IP cannot reset the budget.
    const decision = await checkRateLimit(abuseKey(scope, identity), max, windowMs);
    if (decision.allowed) return null;
    return NextResponse.json(
      { error: 'Too many requests. Try again later.' },
      { status: 429, headers: { 'Retry-After': String(decision.retryAfterSeconds), 'Cache-Control': 'no-store' } }
    );
  } catch {
    // Fail closed: an unreachable counter store must not become a bypass.
    return NextResponse.json(
      { error: 'Service temporarily unavailable.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}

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
  user: { id: string; role: string; permissions: unknown; isActive: boolean };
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
        user: { select: { id: true, role: true, permissions: true, isActive: true } },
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
  const hasTrustedIp = ip !== UNTRUSTED_IP;
  const pathname = request.nextUrl.pathname;
  const isApiRoute = pathname.startsWith("/api/");

  if (isApiRoute) {
    // Per-IP bursts only apply to an authenticated proxy peer. An untrusted
    // IP (direct hit, or forged forwarding headers) must not collapse every
    // client into one shared global bucket; identity-based budgets below and
    // inside the handlers carry the throttling instead.
    if (hasTrustedIp) {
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
    }

    // Route handlers still perform their own module-permission checks; this is
    // the authentication boundary that used to be missing entirely for /api/.
    let session: SessionAuth | null = null;
    if (!PUBLIC_API_ROUTES.has(pathname)) {
      session = await loadValidSession(getSessionToken(request));
      if (!session) {
        return deleteCookie(
          NextResponse.json(
            { error: "Unauthorized" },
            { status: 401, headers: { "Cache-Control": "no-store" } }
          )
        );
      }
    }

    const flow = heavyApiFlow(pathname);
    if (flow && session) {
      const blocked = await allowFlowBudget(flow.scope, session.user.id, flow.max, ABUSE_WINDOW);
      if (blocked) return blocked;
    }

    return NextResponse.next();
  }

  // Server Actions are POSTs to page routes, not /api/*, so the API limiter
  // above never saw them. Limit the Next-Action transport by authenticated
  // client IP; the per-user budget below and the login/2FA limits in auth.ts
  // do not depend on IP at all.
  if (hasTrustedIp && request.method === "POST" && request.headers.get("next-action")) {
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

  // Per-user budget covering every authenticated Server Action (resource
  // creation, edits, imports, deletions), complementing the per-IP transport
  // burst limit above. Login/2FA actions are unauthenticated here and keep
  // their dedicated per-account limits in actions/auth.ts and actions/two-factor.ts.
  if (request.method === "POST" && request.headers.get("next-action")) {
    const blocked = await allowFlowBudget(
      "server-action-user",
      session.user.id,
      SERVER_ACTION_USER_MAX,
      ABUSE_WINDOW
    );
    if (blocked) return blocked;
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
