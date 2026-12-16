import { describe, expect, it } from "vitest";
import { sameName } from "../src/hotel";
import {
  looksLikeSpelling,
  normalizeSurname,
  spelledLetters,
  spellingTokens,
} from "../src/surname";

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

describe("spellingTokens", () => {
  it("splits on hyphens and spaces and drops empty tokens", () => {
    expect(spellingTokens("T-A-Y L-O-R")).toEqual([
      "T",
      "A",
      "Y",
      "L",
      "O",
      "R",
    ]);
    expect(spellingTokens("  t  a  y  ")).toEqual(["t", "a", "y"]);
    expect(spellingTokens("")).toEqual([]);
    expect(spellingTokens(" - - ")).toEqual([]);
  });
});

describe("spelledLetters", () => {
  it("collects one letter per token, case-insensitive", () => {
    expect(spelledLetters("T-A-Y-L-O-R")).toBe("TAYLOR");
    expect(spelledLetters("t a y l o r")).toBe("TAYLOR");
  });

  it("skips apostrophe tokens and standalone hyphens (O'Brien, Smith-Jones)", () => {
    expect(spelledLetters("O-'-B-R-I-E-N")).toBe("OBRIEN");
    expect(spelledLetters("S M I T H - J O N E S")).toBe("SMITHJONES");
  });

  it("rejects multi-letter tokens, non-letters and spellings under two letters", () => {
    expect(spelledLetters("Tyler")).toBeNull();
    expect(spelledLetters("T-A-YL-O-R")).toBeNull();
    expect(spelledLetters("T-A-Y-L-4-R")).toBeNull();
    expect(spelledLetters("T")).toBeNull();
    expect(spelledLetters("")).toBeNull();
  });
});

describe("looksLikeSpelling", () => {
  it("flags letter-by-letter forms with at least two one-letter tokens", () => {
    expect(looksLikeSpelling("T-A-Y-L-O-R")).toBe(true);
    expect(looksLikeSpelling("v a s q u e z")).toBe(true);
    expect(looksLikeSpelling("T-A Y-L-O-R")).toBe(true);
  });

  it("does not flag spoken names, single letters or non-letters", () => {
    expect(looksLikeSpelling("Taylor")).toBe(false);
    expect(looksLikeSpelling("Alvarez")).toBe(false);
    expect(looksLikeSpelling("T")).toBe(false);
    expect(looksLikeSpelling("T-A-Y-L-4-R")).toBe(false);
    expect(looksLikeSpelling("")).toBe(false);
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
