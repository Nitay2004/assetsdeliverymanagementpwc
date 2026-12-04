const MIN_PASSWORD_LENGTH = 12;
// bcrypt only hashes the first 72 bytes; reject longer values instead of
// silently truncating them.
const MAX_PASSWORD_BYTES = 72;

const BLOCKED_PASSWORDS = new Set([
  "password",
  "password1",
  "password123",
  "123456789012",
  "qwertyuiop12",
  "admin123456",
  "letmein12345",
]);

/** Returns a user-facing error, or null when the password is acceptable. */
export function validatePassword(password: string): string | null {
  const value = password ?? "";

  if ([...value].length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (Buffer.byteLength(value, "utf8") > MAX_PASSWORD_BYTES) {
    return `Password must be at most ${MAX_PASSWORD_BYTES} bytes.`;
  }
  if (BLOCKED_PASSWORDS.has(value.toLowerCase())) {
    return "That password is too common. Choose a different one.";
  }
  if (!/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) {
    return "Password must include at least one letter and one number.";
  }
  if (new Set(value).size < 6) {
    return "Password is too repetitive. Use a wider mix of characters.";
  }

  return null;
}
