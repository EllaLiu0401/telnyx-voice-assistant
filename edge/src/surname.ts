/**
 * The one shared surname comparison form (docs/contracts.md, book_room
 * spelled surname), used by book_room's spelling check and by the Actor's
 * sameName: Unicode NFD, strip combining marks, keep letters A-Z only,
 * uppercase. It only makes matching more lenient, so existing bookings
 * still match: "O'Brien" == "Obrien", "Muñoz" == "M-U-N-O-Z",
 * "Smith-Jones" == "SMITHJONES".
 */
export function normalizeSurname(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^A-Za-z]/g, "")
    .toUpperCase();
}
