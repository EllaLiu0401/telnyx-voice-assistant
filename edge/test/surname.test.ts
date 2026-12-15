import { describe, expect, it } from "vitest";
import { sameName } from "../src/hotel";
import { normalizeSurname } from "../src/surname";

describe("normalizeSurname", () => {
  it("agrees on accented, punctuated and padded forms of one surname", () => {
    for (const [raw, canonical] of [
      ["O'Brien", "OBRIEN"],
      ["Obrien", "OBRIEN"],
      ["o'brien", "OBRIEN"],
      ["Muñoz", "MUNOZ"],
      ["Müller", "MULLER"],
      ["Angström", "ANGSTROM"],
      ["Smith-Jones", "SMITHJONES"],
      ["  smItH ", "SMITH"],
    ] as const) {
      expect(normalizeSurname(raw)).toBe(canonical);
    }
  });

  it("drops everything that is not an A-Z letter", () => {
    expect(normalizeSurname("123 !?-")).toBe("");
    expect(normalizeSurname("V4squez !")).toBe("VSQUEZ");
  });
});

describe("sameName", () => {
  it("matches a booking surname against lenient forms of the same name", () => {
    expect(sameName("O'Brien", "Obrien")).toBe(true);
    expect(sameName("Muñoz", "MUNOZ")).toBe(true);
    expect(sameName("Muñoz", "M-U-N-O-Z")).toBe(true);
    expect(sameName("Smith-Jones", "SMITHJONES")).toBe(true);
    expect(sameName("Vasquez", "  VASQUEZ  ")).toBe(true);
  });

  it("still rejects a different surname", () => {
    expect(sameName("O'Brien", "Jones")).toBe(false);
    expect(sameName("Smith", "Smithers")).toBe(false);
  });
});
