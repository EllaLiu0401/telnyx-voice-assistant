import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  guestHmac,
  guestStatus,
  makeGuestRecorder,
  normalizePhone,
  todayInSydney,
  type GuestKvWriter,
  type GuestRecord,
} from "../src/guest";
import { guestKey } from "../src/keys";

describe("normalizePhone", () => {
  it("strips everything but the digits", () => {
    expect(normalizePhone("+61 491 570 006")).toBe("61491570006");
    expect(normalizePhone("+61-491-570-006")).toBe("61491570006");
    expect(normalizePhone("(02) 9123 4567")).toBe("0291234567");
  });

  it("returns null for null input", () => {
    expect(normalizePhone(null)).toBeNull();
  });

  it("returns null when fewer than 8 digits remain", () => {
    expect(normalizePhone("+61 491 57")).toBeNull();
    expect(normalizePhone("12")).toBeNull();
    expect(normalizePhone("no digits here")).toBeNull();
  });
});

describe("guestHmac", () => {
  it("produces the known lowercase hex HMAC-SHA256 digest", async () => {
    // Vector computed independently with openssl/node:crypto for the same inputs.
    expect(await guestHmac("61491570006", "unit-test-key")).toBe(
      "35521a4b81e66144e3bab71ea8ff2eb89c4cd5589d34d438c75049491b1ed078",
    );
  });

  it("depends on both the phone and the key", async () => {
    const hmac = await guestHmac("61491570006", "unit-test-key");
    expect(await guestHmac("61491570007", "unit-test-key")).not.toBe(hmac);
    expect(await guestHmac("61491570006", "other-key")).not.toBe(hmac);
  });
});

describe("guestStatus", () => {
  const stay = {
    booking_ref: "TV-ABCD",
    check_in: "2026-12-10",
    check_out: "2026-12-16",
  };

  it("classifies a missing record as new", () => {
    expect(guestStatus(null, "2026-12-14")).toBe("new");
  });

  it("classifies a record failing the shape check as unknown", () => {
    expect(guestStatus({}, "2026-12-14")).toBe("unknown");
    expect(guestStatus({ booking_ref: "TV-ABCD" }, "2026-12-14")).toBe(
      "unknown",
    );
    expect(guestStatus({ ...stay, check_in: "yesterday" }, "2026-12-14")).toBe(
      "unknown",
    );
    expect(guestStatus("guest", "2026-12-14")).toBe("unknown");
  });

  it("is in_house on the check-in day", () => {
    expect(guestStatus(stay, "2026-12-10")).toBe("in_house");
  });

  it("is in_house mid-stay", () => {
    expect(guestStatus(stay, "2026-12-14")).toBe("in_house");
  });

  it("is in_house on the check-out day and booked the day after", () => {
    expect(guestStatus(stay, "2026-12-16")).toBe("in_house");
    expect(guestStatus(stay, "2026-12-17")).toBe("booked");
  });

  it("is booked before the stay and after check-out", () => {
    expect(guestStatus(stay, "2026-12-09")).toBe("booked");
    expect(guestStatus(stay, "2026-12-20")).toBe("booked");
  });
});

describe("todayInSydney", () => {
  it("formats as YYYY-MM-DD in the Sydney time zone", () => {
    expect(todayInSydney(new Date("2026-12-14T02:30:00Z"))).toBe("2026-12-14");
  });

  it("is already the next day in Sydney for late UTC times", () => {
    // 2026-12-14T15:00:00Z is 2026-12-15T02:00 in Sydney (AEDT, UTC+11).
    expect(todayInSydney(new Date("2026-12-14T15:00:00Z"))).toBe("2026-12-15");
  });

  it("always assembles YYYY-MM-DD without relying on locale ordering", () => {
    expect(todayInSydney(new Date())).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(todayInSydney(new Date("2026-07-01T02:00:00Z"))).toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    );
  });
});

describe("makeGuestRecorder", () => {
  const booking: GuestRecord = {
    booking_ref: "TV-AB2C",
    check_in: "2026-12-25",
    check_out: "2026-12-27",
  };

  let stdoutLines: string[];
  let stderrLines: string[];

  beforeEach(() => {
    stdoutLines = [];
    stderrLines = [];
    vi.spyOn(console, "log").mockImplementation((line) =>
      stdoutLines.push(String(line)),
    );
    vi.spyOn(console, "error").mockImplementation((line) =>
      stderrLines.push(String(line)),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A recorder over a capturing KV, pinned clock and the known test key. */
  function recorder(kv: GuestKvWriter = { put: vi.fn(async () => {}) }) {
    const remember = makeGuestRecorder({
      kv,
      getHmacKey: () => "unit-test-key",
      now: () => new Date("2026-12-14T02:30:00Z"),
    });
    return { remember, put: kv.put };
  }

  it("writes the guest key, the JSON record and a check-out-plus-one-day TTL", async () => {
    const { remember, put } = recorder();
    await remember("+61 491 570 006", booking, "conv-r-1");
    expect(put).toHaveBeenCalledWith(
      guestKey(await guestHmac("61491570006", "unit-test-key")),
      JSON.stringify(booking),
      // 2026-12-14T02:30:00Z → 2026-12-28T00:00:00Z is 13d 21h 30m.
      { expirationTtl: 1_200_600 },
    );
    const logged = JSON.parse(stdoutLines[0] as string) as Record<
      string,
      unknown
    >;
    expect(stdoutLines).toHaveLength(1);
    expect(logged).toMatchObject({
      level: "info",
      event: "kv.write",
      conversation_id: "conv-r-1",
      node: "guest",
      outcome: "ok",
    });
  });

  it("carries the booking call's conversation id on every kv.write line", async () => {
    const ok = recorder();
    await ok.remember("61491570006", booking, "conv-r-2");
    const { remember } = recorder({
      put: vi.fn(async (): Promise<unknown> => {
        throw new Error("kv write failed");
      }),
    });
    await remember("+61 491 570 006", booking, "conv-r-3");
    await remember("sip:web@voice.telnyx.com", booking, "conv-r-4");

    const lines = [...stdoutLines, ...stderrLines]
      .filter((line) => line.includes('"kv.write"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    // ok, kv_error and skipped_no_phone all name the booking call (O3).
    expect(lines.map((line) => [line.outcome, line.conversation_id])).toEqual(
      expect.arrayContaining([
        ["ok", "conv-r-2"],
        ["kv_error", "conv-r-3"],
        ["skipped_no_phone", "conv-r-4"],
      ]),
    );
  });

  it("skips the write without a phone, logging skipped_no_phone at info", async () => {
    // A web call's caller is a SIP address, not a phone number (I-3).
    for (const caller of ["sip:webcaller@voice.telnyx.com", "12", null]) {
      const { remember, put } = recorder();
      const linesBefore = stdoutLines.length;
      await expect(
        remember(caller, booking, "conv-r-5"),
      ).resolves.toBeUndefined();
      expect(put).not.toHaveBeenCalled();
      expect(stderrLines).toHaveLength(0);
      expect(stdoutLines).toHaveLength(linesBefore + 1);
      expect(JSON.parse(stdoutLines[linesBefore] as string)).toMatchObject({
        level: "info",
        event: "kv.write",
        conversation_id: "conv-r-5",
        node: "guest",
        outcome: "skipped_no_phone",
      });
    }
  });

  it("never writes a key when the HMAC secret is missing", async () => {
    const kv = { put: vi.fn(async () => {}) };
    const remember = makeGuestRecorder({
      kv,
      getHmacKey: () => undefined,
      now: () => new Date("2026-12-14T02:30:00Z"),
    });
    await expect(
      remember("61491570006", booking, "conv-r-6"),
    ).resolves.toBeUndefined();
    expect(kv.put).not.toHaveBeenCalled();
    expect(JSON.parse(stderrLines[0] as string)).toMatchObject({
      outcome: "kv_error",
      conversation_id: "conv-r-6",
      error: "missing hmac key",
    });
  });

  it("never writes an off-shape record", async () => {
    const { remember, put } = recorder();
    const broken = {
      booking_ref: "TV-AB2C",
      check_in: "2026-12-25",
    } as never as GuestRecord;
    await expect(
      remember("61491570006", broken, "conv-r-7"),
    ).resolves.toBeUndefined();
    expect(put).not.toHaveBeenCalled();
    expect(JSON.parse(stderrLines[0] as string)).toMatchObject({
      outcome: "kv_error",
      conversation_id: "conv-r-7",
      error: "invalid guest record",
    });
  });

  it("swallows a KV failure, logging kv_error without phone or record", async () => {
    const { remember } = recorder({
      put: vi.fn(async (): Promise<unknown> => {
        throw new Error("kv write failed");
      }),
    });
    await expect(
      remember("+61 491 570 006", booking, "conv-r-8"),
    ).resolves.toBeUndefined();
    const logged = JSON.parse(stderrLines[0] as string) as Record<
      string,
      unknown
    >;
    expect(stderrLines).toHaveLength(1);
    expect(logged).toMatchObject({
      level: "error",
      event: "kv.write",
      conversation_id: "conv-r-8",
      node: "guest",
      outcome: "kv_error",
      error: "Error: kv write failed",
    });
    expect(JSON.stringify(logged)).not.toContain("61491570006");
    expect(JSON.stringify(logged)).not.toContain("TV-AB2C");
  });

  it("clamps the TTL to 60 seconds for an already past check-out", async () => {
    const { remember, put } = recorder();
    await remember(
      "61491570006",
      {
        ...booking,
        check_in: "2026-12-12",
        check_out: "2026-12-13",
      },
      "conv-r-9",
    );
    expect(put).toHaveBeenCalledWith(expect.any(String), expect.any(String), {
      expirationTtl: 60,
    });
  });
});
