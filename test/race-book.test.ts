import { describe, expect, it } from "vitest";
import { parseRaceBookArgs, RACE_CALLER } from "../scripts/race-book";

const ENV = {
  MCP_URL: "https://telnyxview-hotel-ac31a055-b.telnyxcompute.com/mcp",
  MCP_BEARER_TOKEN: "race-test-token-never-printed",
};

/** Successful-parse fixture for flag overrides. */
function validArgs(appended: string[] = []): string[] {
  return [
    "--room",
    "DELUXE_KING",
    "--check-in",
    "2026-12-25",
    "--check-out",
    "2026-12-27",
    ...appended,
  ];
}

describe("parseRaceBookArgs", () => {
  it("accepts a full argument set and both env vars", () => {
    const config = parseRaceBookArgs(
      validArgs(["--n", "5", "--surname", "Testperson"]),
      ENV,
    );
    expect(config).toEqual({
      url: ENV.MCP_URL,
      roomType: "DELUXE_KING",
      checkIn: "2026-12-25",
      checkOut: "2026-12-27",
      n: 5,
      surname: "Testperson",
    });
  });

  it("defaults --n to 10 and --surname to Racetest", () => {
    const config = parseRaceBookArgs(validArgs(), ENV);
    expect(config.n).toBe(10);
    expect(config.surname).toBe("Racetest");
  });

  it("refuses to run without --check-in", () => {
    const argv = ["--room", "DELUXE_KING", "--check-out", "2026-12-27"];
    expect(() => parseRaceBookArgs(argv, ENV)).toThrow(/--check-in/);
  });

  it("refuses to run without --check-out", () => {
    const argv = ["--room", "DELUXE_KING", "--check-in", "2026-12-25"];
    expect(() => parseRaceBookArgs(argv, ENV)).toThrow(/--check-out/);
  });

  it("refuses a room type the hotel does not sell", () => {
    expect(() =>
      parseRaceBookArgs(["--room", "PENTHOUSE", ...validArgs().slice(2)], ENV),
    ).toThrow(/STANDARD_QUEEN, DELUXE_KING or HARBOUR_SUITE/);
  });

  it("refuses a reversed or non-ISO stay", () => {
    expect(() =>
      parseRaceBookArgs(
        [
          "--room",
          "DELUXE_KING",
          "--check-in",
          "2026-12-28",
          "--check-out",
          "2026-12-25",
        ],
        ENV,
      ),
    ).toThrow(/--check-in must be before --check-out/);
    expect(() =>
      parseRaceBookArgs(
        [
          "--room",
          "DELUXE_KING",
          "--check-in",
          "2026-12-25",
          "--check-out",
          "soon",
        ],
        ENV,
      ),
    ).toThrow(/--check-out/);
  });

  it("refuses a non-whole or non-positive --n", () => {
    // parseArgs rejects a bare "--n -1" as ambiguous, so the negative goes through the = form.
    for (const n of ["0", "2.5", "many"]) {
      expect(() => parseRaceBookArgs(validArgs(["--n", n]), ENV)).toThrow(
        /--n must be a positive whole number/,
      );
    }
    expect(() => parseRaceBookArgs(validArgs(["--n=-1"]), ENV)).toThrow(
      /--n must be a positive whole number/,
    );
  });

  it("refuses an unknown flag with parseArgs's own error", () => {
    expect(() => parseRaceBookArgs(validArgs(["--nope", "1"]), ENV)).toThrow();
  });

  it("refuses to run without MCP_URL", () => {
    expect(() =>
      parseRaceBookArgs(validArgs(), { ...ENV, MCP_URL: undefined }),
    ).toThrow(/MCP_URL/);
  });

  it("refuses to run without MCP_BEARER_TOKEN and never echoes the token", () => {
    expect(() =>
      parseRaceBookArgs(validArgs(), { ...ENV, MCP_BEARER_TOKEN: undefined }),
    ).toThrow(/MCP_BEARER_TOKEN is not set/);
    expect(() =>
      parseRaceBookArgs(validArgs(), { ...ENV, MCP_BEARER_TOKEN: undefined }),
    ).toThrow(/^((?!race-test-token).)*$/s);
  });

  it("keeps the token out of parsed arguments entirely", () => {
    const config = parseRaceBookArgs(validArgs(), ENV);
    expect(JSON.stringify(config)).not.toContain(ENV.MCP_BEARER_TOKEN);
  });

  it("speaks with an ACMA fiction number, never the edge tests' caller", () => {
    expect(RACE_CALLER).toBe("61491570156");
    // 61491570006 is the number edge/test/mcp.test.ts books under; the race
    // script must keep its own caller so the two never share a guest record.
    expect(RACE_CALLER).not.toBe("61491570006");
  });
});
