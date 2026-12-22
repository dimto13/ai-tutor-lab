/**
 * Password rules of the platform account, shown before a password is submitted.
 *
 * The auth provider stays authoritative and rejects non-compliant passwords itself. These rules
 * mirror the policy in amplify/backend.ts so that learners see the reason instead of a generic
 * failure. Symbols are allowed but not required, because password generators often omit them (#648).
 */
export interface PasswordRule {
  id: "length" | "uppercase" | "lowercase" | "number";
  label: string;
  isMet: (password: string) => boolean;
}

export const passwordRules: readonly PasswordRule[] = [
  { id: "length", label: "mindestens 8 Zeichen", isMet: (password) => password.length >= 8 },
  {
    id: "uppercase",
    label: "ein Großbuchstabe (A–Z)",
    isMet: (password) => /[A-Z]/.test(password),
  },
  {
    id: "lowercase",
    label: "ein Kleinbuchstabe (a–z)",
    isMet: (password) => /[a-z]/.test(password),
  },
  { id: "number", label: "eine Ziffer", isMet: (password) => /[0-9]/.test(password) },
];

export function passwordPolicyError(password: string): string | null {
  const missing = passwordRules.filter((rule) => !rule.isMet(password));
  if (missing.length === 0) return null;
  return `Dein Passwort erfüllt noch nicht alle Regeln. Es fehlt: ${missing
    .map((rule) => rule.label)
    .join(", ")}.`;
}
