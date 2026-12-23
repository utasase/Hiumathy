// The paid-member list (#18): read daily from this school year's Google Sheet, stored with emails
// and MavIDs only as keyed hashes, and looked up by /register (#19).

import { and, asc, eq, gte, lte } from "drizzle-orm";

import { count, postAction, recordAction } from "../core/action_logger.ts";
import type { PaidMembersConfig } from "../core/config.ts";
import type { Database } from "../core/db.ts";
import type { BotContext, ModuleSetup } from "../core/module.ts";
import { chicagoDate, nextChicagoTime, schedule } from "../core/scheduler.ts";
import { type MembershipKind, paidMembers } from "../core/schema.ts";

import { readSheetRows, SheetReadError } from "./google_sheets.ts";
import { importHashKey, keyedHash } from "./keyed_hash.ts";

export const PAID_MEMBERS_SYNC_JOB = "paid-members-sync";
// After the 4:00 data cleanup.
const SYNC_HOUR = 5;
const SYNC_ACTION = "paid_members.sync";
const SYNC_FAILED_ACTION = "paid_members.sync_failed";

// Google Sheets counts dates in days from 1899-12-30.
const SHEETS_EPOCH_MS = Date.UTC(1899, 11, 30);
const DAY_MS = 86_400_000;

// Headers as officers write them; matched trimmed and case-insensitive. The other columns
// (payment method, counts, FALL, SPRING, SHIRT, SIZE) are not needed.
const COLUMNS = {
  date: "DATE",
  name: "NAME",
  mavId: "MavID",
  email: "Email",
  semester: "$15 SEM",
  year: "$20 YEAR",
  yearAndShirt: "$25",
} as const;

type Column = keyof typeof COLUMNS;

export type MemberIdentifier = { readonly email: string } | { readonly mavId: string };

interface PaidMemberEntry {
  readonly name: string;
  readonly email: string | null;
  readonly mavId: string | null;
  readonly membership: MembershipKind;
  // `YYYY-MM-DD`, or null when the DATE cell is blank or unreadable.
  readonly paidOn: string | null;
  readonly coversFrom: string;
  readonly coversUntil: string;
}

interface ParsedSheet {
  readonly entries: PaidMemberEntry[];
  // Semester rows whose DATE could not be read, counted for the semester of the sync instead.
  readonly undatedSemesterRows: number;
  // Rows with a membership but neither a MavID nor an email, which nobody could register with.
  readonly rowsWithoutId: number;
  // Saved rows whose DATE is outside the school year: a sign the sheet ID was changed for a new
  // year without PAID_MEMBERS_SCHOOL_YEAR.
  readonly outsideSchoolYearRows: number;
}

// A sync that would leave no members, or fewer than half, is more likely a broken sheet than
// real departures. Its message holds only counts.
class SyncRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncRefusedError";
  }
}

// Names only the column: the sheet's cells hold personal data.
export class SheetFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SheetFormatError";
  }
}

function text(cell: unknown): string {
  return cell === undefined || cell === null ? "" : String(cell).trim();
}

// A membership column counts as paid when anything is in it: the amount varies with sales.
function isFilled(cell: unknown): boolean {
  return cell !== false && cell !== 0 && text(cell) !== "";
}

function isoDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1) {
    return null;
  }
  return date.toISOString().slice(0, 10);
}

// Real date cells arrive as serial numbers. Dates typed as text are read as M/D/YYYY (the US
// format Google Sheets shows by default) or YYYY-MM-DD.
function parsePaidDate(cell: unknown): string | null {
  if (typeof cell === "number") {
    return Number.isFinite(cell) && cell >= 1
      ? new Date(SHEETS_EPOCH_MS + Math.floor(cell) * DAY_MS).toISOString().slice(0, 10)
      : null;
  }
  const value = text(cell);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/.exec(value);
  if (us) {
    const year = Number(us[3]) + (us[3]?.length === 2 ? 2000 : 0);
    return isoDate(year, Number(us[1]), Number(us[2]));
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return iso ? isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3])) : null;
}

// July to December pays for fall (July is for the coming fall); January to June for spring.
// A July payment counts from July 1, so its payer can register right away.
function semesterOf(day: string): { coversFrom: string; coversUntil: string } {
  const year = day.slice(0, 4);
  const month = Number(day.slice(5, 7));
  if (month < 7) {
    return { coversFrom: `${year}-01-01`, coversUntil: `${year}-07-31` };
  }
  return { coversFrom: `${year}-${month === 7 ? "07" : "08"}-01`, coversUntil: `${year}-12-31` };
}

function columnIndexes(header: readonly unknown[]): Record<Column, number> {
  const names = header.map((cell) => text(cell).toLowerCase());
  const indexes = {} as Record<Column, number>;
  for (const [column, label] of Object.entries(COLUMNS) as [Column, string][]) {
    const index = names.indexOf(label.toLowerCase());
    if (index === -1) {
      throw new SheetFormatError(`the sheet has no "${label}" column`);
    }
    indexes[column] = index;
  }
  return indexes;
}

// `syncedOn` is the Chicago date of the sync; `schoolYear` is the sheet's, e.g. `2026-27`.
export function parsePaidMemberSheet(
  rows: readonly (readonly unknown[])[],
  syncedOn: string,
  schoolYear: string,
): ParsedSheet {
  const [header, ...body] = rows;
  if (!header) {
    throw new SheetFormatError("the sheet is empty");
  }
  const at = columnIndexes(header);
  const startYear = Number(schoolYear.slice(0, 4));
  const wholeYear = { coversFrom: `${startYear}-08-01`, coversUntil: `${startYear + 1}-07-31` };

  const entries: PaidMemberEntry[] = [];
  let undatedSemesterRows = 0;
  let rowsWithoutId = 0;
  let outsideSchoolYearRows = 0;
  for (const row of body) {
    const membership: MembershipKind | undefined =
      isFilled(row[at.year]) || isFilled(row[at.yearAndShirt])
        ? "year"
        : isFilled(row[at.semester])
          ? "semester"
          : undefined;
    if (!membership) {
      continue;
    }
    const email = text(row[at.email]).toLowerCase() || null;
    const mavId = text(row[at.mavId]) || null;
    if (!email && !mavId) {
      rowsWithoutId++;
      continue;
    }
    const paidOn = parsePaidDate(row[at.date]);
    if (membership === "semester" && !paidOn) {
      undatedSemesterRows++;
    }
    // ISO dates compare in date order. Payments for the year run July to June.
    if (paidOn && (paidOn < `${startYear}-07-01` || paidOn > `${startYear + 1}-06-30`)) {
      outsideSchoolYearRows++;
    }
    entries.push({
      name: text(row[at.name]),
      email,
      mavId,
      membership,
      paidOn,
      ...(membership === "year" ? wholeYear : semesterOf(paidOn ?? syncedOn)),
    });
  }
  return { entries, undatedSemesterRows, rowsWithoutId, outsideSchoolYearRows };
}

export function hashMemberId(key: CryptoKey, identifier: MemberIdentifier): Promise<string> {
  // Prefixed so an email and a MavID never hash alike.
  const value =
    "email" in identifier
      ? `email:${identifier.email.trim().toLowerCase()}`
      : `mavid:${identifier.mavId.trim()}`;
  return keyedHash(key, value);
}

async function paidOn(
  db: Database,
  column: typeof paidMembers.emailHash | typeof paidMembers.mavIdHash,
  hash: string,
  on: Date,
): Promise<boolean> {
  const day = chicagoDate(on);
  const [row] = await db
    .select({ id: paidMembers.id })
    .from(paidMembers)
    .where(
      and(eq(column, hash), lte(paidMembers.coversFrom, day), gte(paidMembers.coversUntil, day)),
    )
    .limit(1);
  return row !== undefined;
}

// Whether the person had paid on `on`'s date in Chicago, by email or MavID.
export async function isPaidMember(
  db: Database,
  hashKey: string,
  identifier: MemberIdentifier,
  on: Date,
): Promise<boolean> {
  const hash = await hashMemberId(await importHashKey(hashKey), identifier);
  const column = "email" in identifier ? paidMembers.emailHash : paidMembers.mavIdHash;
  return paidOn(db, column, hash, on);
}

// The same, for an email already hashed with `hashMemberId`.
export function isPaidEmailHash(db: Database, emailHash: string, on: Date): Promise<boolean> {
  return paidOn(db, paidMembers.emailHash, emailHash, on);
}

// Discord's longest nickname.
const MAX_NICKNAME_LENGTH = 32;

// The first word of the member's name on the school year's list, for their nickname. The lowest
// row ID wins if the sheet lists the email twice.
export async function paidMemberFirstName(
  db: Database,
  emailHash: string,
  schoolYear: string,
): Promise<string | null> {
  const [row] = await db
    .select({ name: paidMembers.name })
    .from(paidMembers)
    .where(and(eq(paidMembers.emailHash, emailHash), eq(paidMembers.schoolYear, schoolYear)))
    .orderBy(asc(paidMembers.id))
    .limit(1);
  const first = row?.name.trim().split(/\s+/)[0];
  return first ? first.slice(0, MAX_NICKNAME_LENGTH) : null;
}

interface SavedCounts {
  readonly saved: number;
  readonly added: number;
  readonly removed: number;
}

interface Hashes {
  readonly emailHash: string | null;
  readonly mavIdHash: string | null;
}

function matchesAny(row: Hashes, known: ReadonlySet<string>): boolean {
  return [row.emailHash, row.mavIdHash].some((hash) => hash !== null && known.has(hash));
}

function allHashes(rows: readonly Hashes[]): Set<string> {
  return new Set(
    rows.flatMap((row) => [row.emailHash, row.mavIdHash].filter((hash) => hash !== null)),
  );
}

// Replaces the school year's list and records the sync, in one transaction. A row counts as
// added or removed when neither its email nor its MavID is on the other list.
async function replacePaidMembers(
  db: Database,
  settings: Pick<PaidMembersConfig, "schoolYear" | "hashKey">,
  entries: readonly PaidMemberEntry[],
  botId: string,
): Promise<SavedCounts> {
  const key = await importHashKey(settings.hashKey);
  const rows = await Promise.all(
    entries.map(async (entry) => ({
      schoolYear: settings.schoolYear,
      emailHash: entry.email ? await hashMemberId(key, { email: entry.email }) : null,
      mavIdHash: entry.mavId ? await hashMemberId(key, { mavId: entry.mavId }) : null,
      name: entry.name,
      membership: entry.membership,
      paidOn: entry.paidOn,
      coversFrom: entry.coversFrom,
      coversUntil: entry.coversUntil,
    })),
  );
  return db.transaction(async (tx) => {
    const forYear = eq(paidMembers.schoolYear, settings.schoolYear);
    const previous = await tx
      .select({ emailHash: paidMembers.emailHash, mavIdHash: paidMembers.mavIdHash })
      .from(paidMembers)
      .where(forYear);
    if (previous.length > 0 && (rows.length === 0 || rows.length * 2 < previous.length)) {
      throw new SyncRefusedError(
        `the new sheet would drop most members (${count(previous.length, "row", "rows")} now, ` +
          `${rows.length} on the sheet)`,
      );
    }
    await tx.delete(paidMembers).where(forYear);
    if (rows.length > 0) {
      await tx.insert(paidMembers).values(rows);
    }
    await recordAction(tx, { actorId: botId, action: SYNC_ACTION, targetId: settings.schoolYear });
    const before = allHashes(previous);
    const after = allHashes(rows);
    return {
      saved: rows.length,
      added: rows.filter((row) => !matchesAny(row, before)).length,
      removed: previous.filter((row) => !matchesAny(row, after)).length,
    };
  });
}

function summarize(schoolYear: string, saved: SavedCounts, parsed: ParsedSheet): string {
  const sentences = [
    `Paid-member sync for ${schoolYear}: ${count(saved.saved, "row", "rows")} saved, ` +
      `${saved.added} added and ${saved.removed} removed.`,
  ];
  const undated = parsed.undatedSemesterRows;
  if (undated > 0) {
    sentences.push(
      `${count(undated, "semester row", "semester rows")} had an unreadable date and ` +
        `${undated === 1 ? "was" : "were"} counted for the current semester.`,
    );
  }
  const skipped = parsed.rowsWithoutId;
  if (skipped > 0) {
    sentences.push(
      `${count(skipped, "row", "rows")} ${skipped === 1 ? "was" : "were"} skipped for having ` +
        "no MavID or email.",
    );
  }
  const outside = parsed.outsideSchoolYearRows;
  if (outside > 0) {
    sentences.push(
      `${count(outside, "row", "rows")} ${outside === 1 ? "is" : "are"} dated outside ` +
        `${schoolYear}; check PAID_MEMBERS_SCHOOL_YEAR.`,
    );
  }
  return sentences.join(" ");
}

// Runs whenever the registry module is enabled. Queues a sync for startup, which the scheduler
// runs once Discord is ready, and the daily one. Both are keyed by date, so a restart the same
// day queues neither again.
export async function paidMembersSetup(
  { client, config, db, logger }: BotContext,
  now: Date = new Date(),
): Promise<ModuleSetup> {
  const settings = config.paidMembers;
  if (!settings) {
    logger.warn(
      "Paid-member sync is off: PAID_MEMBERS_SHEET_ID, PAID_MEMBERS_SCHOOL_YEAR, " +
        "MEMBER_HASH_KEY and GOOGLE_SERVICE_ACCOUNT_* are not set",
    );
    return {};
  }
  await schedule(db, {
    kind: PAID_MEMBERS_SYNC_JOB,
    key: `${PAID_MEMBERS_SYNC_JOB}:startup:${chicagoDate(now)}`,
    runAt: now,
  });
  await schedule(db, {
    kind: PAID_MEMBERS_SYNC_JOB,
    runAt: nextChicagoTime(now, SYNC_HOUR),
    repeat: "daily",
  });

  return {
    jobs: {
      [PAID_MEMBERS_SYNC_JOB]: async (job, signal) => {
        // Jobs start only once the client is ready, so the bot's user is known.
        if (!client.user) {
          throw new Error("Discord client is not ready");
        }
        const botId = client.user.id;
        let content: string;
        try {
          const rows = await readSheetRows(settings.serviceAccount, settings.sheetId, signal);
          const parsed = parsePaidMemberSheet(rows, chicagoDate(job.runAt), settings.schoolYear);
          const saved = await replacePaidMembers(db, settings, parsed.entries, botId);
          content = summarize(settings.schoolYear, saved, parsed);
        } catch (err) {
          // Nothing was replaced, so yesterday's list stays. Our own errors name only what
          // failed; any other error's message could hold personal data.
          const reason =
            err instanceof SheetReadError ||
            err instanceof SheetFormatError ||
            err instanceof SyncRefusedError
              ? err.message
              : "unexpected error";
          logger.error("Paid-member sync failed", { reason });
          await recordAction(db, {
            actorId: botId,
            action: SYNC_FAILED_ACTION,
            targetId: settings.schoolYear,
          });
          await postAction(client, config.channels.actionLog, {
            content: `Paid-member sync for ${settings.schoolYear} failed: ${reason}. Kept the previous list.`,
          });
          throw err;
        }
        // The new list is already committed: if this post fails the job is marked failed and
        // the next run is tomorrow.
        await postAction(client, config.channels.actionLog, { content });
      },
    },
  };
}
