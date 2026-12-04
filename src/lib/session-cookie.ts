export const SESSION_COOKIE_BASE_NAME = "devit_session";
export const SESSION_COOKIE_SECURE_NAME = "__Host-devit_session";

export function isSecureSessionCookie(): boolean {
  return process.env.SESSION_COOKIE_SECURE === "true";
}

export function getSessionCookieName(): string {
  // __Host- requires Secure, Path=/, and no Domain. Production sets
  // SESSION_COOKIE_SECURE=true; staging intentionally serves plain HTTP.
  return isSecureSessionCookie() ? SESSION_COOKIE_SECURE_NAME : SESSION_COOKIE_BASE_NAME;
}

export function getSessionCookieCandidates(): string[] {
  // Accept the old name during the transition so an upgrade does not log
  // everyone out immediately. New sessions use getSessionCookieName().
  return [getSessionCookieName(), SESSION_COOKIE_BASE_NAME, SESSION_COOKIE_SECURE_NAME];
}
