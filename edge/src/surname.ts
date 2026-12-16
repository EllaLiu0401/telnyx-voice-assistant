/**
 * All surname rules in one module (docs/contracts.md, Spelled surname): the
 * one shared comparison form used by the book_room spelling check and by
 * the Actor's sameName — Unicode NFD, strip combining marks, keep letters
 * A–Z only, uppercase — plus the letter-by-letter spelling helpers both
 * booking tools share. The normaliser only makes matching more lenient, so
 * existing bookings still match: "O'Brien" == "Obrien", "Muñoz" ==
 * "M-U-N-O-Z", "Smith-Jones" == "SMITHJONES".
 */
export function normalizeSurname(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^A-Za-z]/g, "")
    .toUpperCase();
}

/** Fewest letters a spelled surname must carry to count as a spelling (I-16). */
export const MIN_SPELLING_LETTERS = 2;

/** Tokens a spelled form splits into: on hyphens and spaces, empty ones dropped. */
export function spellingTokens(raw: string): string[] {
  return raw
    .trim()
    .split(/[-\s]+/)
    .filter((token) => token.length > 0);
}

/**
 * Letters the caller spelled, uppercased, or null when the input is not one
 * letter per token (I-16): every token must be a single letter A–Z,
 * case-insensitive, with apostrophe tokens skipped (O'Brien); a standalone
 * hyphen drops out as a separator, so Smith-Jones spells without its own
 * hyphen.
 */
export function spelledLetters(spelled: string): string | null {
  let letters = "";
  for (const token of spellingTokens(spelled)) {
    if (token === "'") {
      continue;
    }
    if (!/^[A-Za-z]$/.test(token)) {
      return null;
    }
    letters += token.toUpperCase();
  }
  return letters.length >= MIN_SPELLING_LETTERS ? letters : null;
}

/**
 * True when the value is itself a spelled form (I-16): two or more tokens,
 * every token one letter, e.g. "T-A-Y-L-O-R" or "t a y l o r"; book_room
 * uses it so a spelling the model put into guest_last_name never reaches
 * the Actor.
 */
export function looksLikeSpelling(raw: string): boolean {
  const tokens = spellingTokens(raw);
  return (
    tokens.length >= MIN_SPELLING_LETTERS &&
    tokens.every((token) => /^[A-Za-z]$/.test(token))
  );
}
