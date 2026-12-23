import { describe, expect, test } from "bun:test";

import { parsePaidMemberSheet, SheetFormatError } from "../src/registry/paid_members.ts";

// The paid-member sheet's header row, with its stray space and blank column, as officers keep it.
const HEADER = [
  "n",
  "DATE",
  "NAME",
  "PAYMENT",
  "MavID",
  "Email",
  "$15 SEM",
  "$20 YEAR",
  "$25",
  "$15 SHIRT",
  "15$ count ",
  "20$ count",
  "25$ count",
  "15$ shirt count",
  "",
  "FALL",
  "SPRING",
  "SHIRT",
  "SIZE",
];

// 2026-09-15 and 2027-02-03 as Google Sheets date serial numbers (days since 1899-12-30).
const SEPT_15_2026 = 46280;
const FEB_3_2027 = 46421;
// Sync time inside fall 2026.
const SYNCED_ON = "2026-10-19";

interface Row {
  readonly date?: unknown;
  readonly name?: string;
  readonly mavId?: unknown;
  readonly email?: string;
  readonly semester?: unknown;
  readonly year?: unknown;
  readonly yearAndShirt?: unknown;
  readonly shirt?: unknown;
}

function row(fields: Row): unknown[] {
  return [
    1,
    fields.date ?? "",
    fields.name ?? "",
    "Venmo",
    fields.mavId ?? "",
    fields.email ?? "",
    fields.semester ?? "",
    fields.year ?? "",
    fields.yearAndShirt ?? "",
    fields.shirt ?? "",
    1,
    0,
    0,
    0,
    "",
    "",
    "",
    "",
    "M",
  ];
}

const FALL_2026 = { coversFrom: "2026-08-01", coversUntil: "2026-12-31" };
const SPRING_2027 = { coversFrom: "2027-01-01", coversUntil: "2027-07-31" };
const FALL_2027 = { coversFrom: "2027-08-01", coversUntil: "2027-12-31" };
const SCHOOL_YEAR_2026_27 = { coversFrom: "2026-08-01", coversUntil: "2027-07-31" };

describe("parsePaidMemberSheet", () => {
  test("finds columns by trimmed, case-insensitive header name in any order", () => {
    const parsed = parsePaidMemberSheet(
      [
        ["  email ", "name", "mavid", "date", "$20 year", "$15 sem ", " $25"],
        ["Test.Student@Example.com ", "Test Student", " 1000000001 ", SEPT_15_2026, 20, "", ""],
      ],
      SYNCED_ON,
      "2026-27",
    );

    expect(parsed.entries).toEqual([
      {
        name: "Test Student",
        email: "test.student@example.com",
        mavId: "1000000001",
        membership: "year",
        paidOn: "2026-09-15",
        ...SCHOOL_YEAR_2026_27,
      },
    ]);
  });

  test("the filled column decides the membership, so sale prices still count", () => {
    const parsed = parsePaidMemberSheet(
      [
        HEADER,
        row({ date: SEPT_15_2026, name: "Sale Semester", mavId: 1000000001, semester: 10 }),
        row({ date: SEPT_15_2026, name: "Sale Year", mavId: 1000000002, year: 15 }),
        row({ date: SEPT_15_2026, name: "Sale Shirt Year", mavId: 1000000003, yearAndShirt: 20 }),
      ],
      SYNCED_ON,
      "2026-27",
    );

    expect(parsed.entries.map((entry) => [entry.name, entry.membership])).toEqual([
      ["Sale Semester", "semester"],
      ["Sale Year", "year"],
      ["Sale Shirt Year", "year"],
    ]);
  });

  test("a shirt-only purchase is not a membership", () => {
    const parsed = parsePaidMemberSheet(
      [HEADER, row({ date: SEPT_15_2026, name: "Shirt Only", mavId: 1000000004, shirt: 15 })],
      SYNCED_ON,
      "2026-27",
    );

    expect(parsed).toEqual({
      entries: [],
      undatedSemesterRows: 0,
      rowsWithoutId: 0,
      outsideSchoolYearRows: 0,
    });
  });

  test("a 0 or an unticked box in a membership column is not a payment", () => {
    const parsed = parsePaidMemberSheet(
      [
        HEADER,
        row({ date: SEPT_15_2026, name: "Zero", mavId: 1000000015, year: 0 }),
        row({ date: SEPT_15_2026, name: "Unticked", mavId: 1000000016, semester: false }),
        row({ date: SEPT_15_2026, name: "Ticked", mavId: 1000000017, semester: true }),
      ],
      SYNCED_ON,
      "2026-27",
    );

    expect(parsed.entries.map((entry) => entry.name)).toEqual(["Ticked"]);
  });

  test("a semester membership covers the semester of its paid date", () => {
    const parsed = parsePaidMemberSheet(
      [
        HEADER,
        row({ date: SEPT_15_2026, name: "Fall Serial", mavId: 1000000005, semester: 15 }),
        row({ date: FEB_3_2027, name: "Spring Serial", mavId: 1000000006, semester: 15 }),
        row({ date: "12/31/2026", name: "Fall Text", mavId: 1000000007, semester: 15 }),
        row({ date: "1/2/2027", name: "Spring Text", mavId: 1000000008, semester: 15 }),
        row({ date: "2027-06-30", name: "Spring Iso", mavId: 1000000009, semester: 15 }),
      ],
      SYNCED_ON,
      "2026-27",
    );

    expect(parsed.entries.map((entry) => [entry.name, entry.paidOn, entry.coversFrom])).toEqual([
      ["Fall Serial", "2026-09-15", FALL_2026.coversFrom],
      ["Spring Serial", "2027-02-03", SPRING_2027.coversFrom],
      ["Fall Text", "2026-12-31", FALL_2026.coversFrom],
      ["Spring Text", "2027-01-02", SPRING_2027.coversFrom],
      ["Spring Iso", "2027-06-30", SPRING_2027.coversFrom],
    ]);
    expect(parsed.entries.map((entry) => entry.coversUntil)).toEqual([
      FALL_2026.coversUntil,
      SPRING_2027.coversUntil,
      FALL_2026.coversUntil,
      SPRING_2027.coversUntil,
      SPRING_2027.coversUntil,
    ]);
  });

  test("a semester paid in July covers the coming fall", () => {
    const parsed = parsePaidMemberSheet(
      [
        HEADER,
        row({ date: "6/30/2027", name: "June 30", mavId: 1000000023, semester: 15 }),
        row({ date: "7/1/2027", name: "July 1", mavId: 1000000024, semester: 15 }),
        row({ date: "7/31/2027", name: "July 31", mavId: 1000000025, semester: 15 }),
      ],
      SYNCED_ON,
      "2027-28",
    );

    expect(
      parsed.entries.map((entry) => [entry.name, entry.coversFrom, entry.coversUntil]),
    ).toEqual([
      ["June 30", SPRING_2027.coversFrom, SPRING_2027.coversUntil],
      // From July 1, so a July payer can register right away.
      ["July 1", "2027-07-01", FALL_2027.coversUntil],
      ["July 31", "2027-07-01", FALL_2027.coversUntil],
    ]);
  });

  test("a year membership covers the whole school year whatever its date", () => {
    const parsed = parsePaidMemberSheet(
      [
        HEADER,
        row({ date: FEB_3_2027, name: "Spring Year", mavId: 1000000010, year: 20 }),
        row({ date: "", name: "Undated Year", mavId: 1000000011, yearAndShirt: 25 }),
      ],
      SYNCED_ON,
      "2026-27",
    );

    expect(parsed.entries).toEqual([
      {
        name: "Spring Year",
        email: null,
        mavId: "1000000010",
        membership: "year",
        paidOn: "2027-02-03",
        ...SCHOOL_YEAR_2026_27,
      },
      {
        name: "Undated Year",
        email: null,
        mavId: "1000000011",
        membership: "year",
        paidOn: null,
        ...SCHOOL_YEAR_2026_27,
      },
    ]);
    expect(parsed.undatedSemesterRows).toBe(0);
  });

  test("a semester row with an unreadable date covers the semester of the sync, and is counted", () => {
    const parsed = parsePaidMemberSheet(
      [
        HEADER,
        row({ date: "sometime", name: "Bad Date", mavId: 1000000012, semester: 15 }),
        row({ date: "13/45/2026", name: "Impossible Date", mavId: 1000000013, semester: 15 }),
        row({ date: "2/30/2027", name: "No Such Day", mavId: 1000000014, semester: 15 }),
      ],
      "2027-03-01",
      "2026-27",
    );

    expect(parsed.entries.map((entry) => [entry.name, entry.paidOn, entry.coversFrom])).toEqual([
      ["Bad Date", null, SPRING_2027.coversFrom],
      ["Impossible Date", null, SPRING_2027.coversFrom],
      ["No Such Day", null, SPRING_2027.coversFrom],
    ]);
    expect(parsed.undatedSemesterRows).toBe(3);
  });

  test("skips and counts paid rows with no MavID or email, and ignores blank rows", () => {
    const parsed = parsePaidMemberSheet(
      [
        HEADER,
        row({ date: SEPT_15_2026, name: "No Identifiers", year: 20 }),
        row({}),
        [],
        row({ date: SEPT_15_2026, name: "Email Only", email: "only@example.com", year: 20 }),
      ],
      SYNCED_ON,
      "2026-27",
    );

    expect(parsed.entries.map((entry) => [entry.name, entry.email, entry.mavId])).toEqual([
      ["Email Only", "only@example.com", null],
    ]);
    expect(parsed.rowsWithoutId).toBe(1);
  });

  test("counts saved rows dated outside the school year, as a sign of the wrong school year", () => {
    const parsed = parsePaidMemberSheet(
      [
        HEADER,
        // July payments are for the coming fall, so the year's payments run July to June.
        row({ date: "6/30/2026", name: "Day Before", mavId: 1000000018, year: 20 }),
        row({ date: "7/1/2026", name: "First Day", mavId: 1000000019, year: 20 }),
        row({ date: "7/31/2026", name: "July", mavId: 1000000026, year: 20 }),
        row({ date: "6/30/2027", name: "Last Day", mavId: 1000000020, semester: 15 }),
        row({ date: "7/1/2027", name: "Day After", mavId: 1000000021, semester: 15 }),
        row({ date: "8/1/2027", name: "Next Fall", mavId: 1000000027, semester: 15 }),
        row({ date: "", name: "Undated", mavId: 1000000022, year: 20 }),
        row({ date: "1/1/2020", name: "Not Saved", year: 20 }),
      ],
      SYNCED_ON,
      "2026-27",
    );

    expect(parsed.entries).toHaveLength(7);
    expect(parsed.outsideSchoolYearRows).toBe(3);
  });

  test("rejects a sheet missing a needed column, naming the column", () => {
    const withoutEmail = HEADER.map((header) => (header === "Email" ? "Contact" : header));

    expect(() => parsePaidMemberSheet([withoutEmail], SYNCED_ON, "2026-27")).toThrow(
      new SheetFormatError('the sheet has no "Email" column'),
    );
  });

  test("rejects an empty sheet", () => {
    expect(() => parsePaidMemberSheet([], SYNCED_ON, "2026-27")).toThrow(SheetFormatError);
  });
});
