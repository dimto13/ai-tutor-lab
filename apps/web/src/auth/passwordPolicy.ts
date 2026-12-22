/**
 * Password rules of the platform account, shown before a password is submitted.
 *
 * The auth provider stays authoritative and rejects non-compliant passwords itself. These rules
 * mirror the deployed policy so that learners see the reason instead of a generic failure (#648).
 */
export interface PasswordRule {
  id: "length" | "uppercase" | "lowercase" | "number" | "symbol";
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
  {
    id: "symbol",
    label: "ein Sonderzeichen, z. B. ! ? # - _",
    // Only these characters count as symbols; for example "§" and "€" do not. A space counts
    // unless it is the first or last character.
    isMet: (password) =>
      /[\^$*.[\]{}()?"!@#%&/\\,><':;|_~`=+-]/.test(password) || /\S +\S/.test(password),
  },
];

export function passwordPolicyError(password: string): string | null {
  const missing = passwordRules.filter((rule) => !rule.isMet(password));
  if (missing.length === 0) return null;
  return `Dein Passwort erfüllt noch nicht alle Regeln. Es fehlt: ${missing
    .map((rule) => rule.label)
    .join(", ")}.`;
}
