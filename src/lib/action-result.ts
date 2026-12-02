// Expected Server Action failures must be returned, not thrown. Thrown errors
// cross the RSC boundary as an opaque digest and show up in production as
// "Minified React error #441" instead of a useful message.
export type ActionResult =
  | { ok: true }
  | { ok: false; error: string };

export function actionSuccess(): ActionResult {
  return { ok: true };
}

export function actionFailure(error: string): ActionResult {
  return { ok: false, error };
}

// Useful when an expected failure happens inside a prisma.$transaction callback,
// where an early `return` would only exit the callback and continue the action.
export class ActionFailure extends Error {}

export function failWith(message: string): never {
  throw new ActionFailure(message);
}
