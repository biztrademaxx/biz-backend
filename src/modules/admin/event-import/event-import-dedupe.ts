/**
 * Duplicate detection for bulk event import.
 *
 * Same spreadsheet row / existing event when both:
 *   eventTitle (normalized) + organizerName (normalized) match.
 * If both match, skip uploading. Otherwise, upload proceeds.
 */
import prisma from "../../../config/prisma";
import {
  calendarPartsInTimeZone,
  DEFAULT_IMPORT_TIMEZONE,
  formatCalendarParts,
  parseCalendarParts,
  parseImportTimezone,
  parseImportedDateTime,
  type CalendarParts,
  type ImportDateOrder,
} from "./event-import-parse";

export function normalizeImportLabel(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatCalendarDay(parts: CalendarParts): string {
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

function calendarFromRow(row: Record<string, unknown>, dateOrder?: ImportDateOrder): CalendarParts {
  const fromCell = parseCalendarParts(row.startDate, dateOrder);
  if (fromCell) return fromCell;
  const timeZone = parseImportTimezone(row.timezone);
  const instant = parseImportedDateTime(row.startDate, row.startTime, "10:00", timeZone, "startDate", dateOrder);
  return calendarPartsInTimeZone(instant, timeZone);
}

function slugBase(s: string): string {
  return s
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

export type ImportDuplicateFingerprint = {
  title: string;
  titleNorm: string;
  organizerName: string;
  organizerNameNorm: string;
  calendar: CalendarParts;
  calendarDay: string;
  startDate: Date;
  venueNameNorm: string;
  cityNorm: string;
  slug: string;
};

export function buildImportDuplicateFingerprint(
  row: Record<string, unknown>,
  dateOrder?: ImportDateOrder,
): ImportDuplicateFingerprint {
  const title = String(row.eventTitle ?? "").trim();
  const titleNorm = normalizeImportLabel(title);
  const organizerName = String(row.organizerName ?? "").trim();
  const organizerNameNorm = normalizeImportLabel(organizerName);
  const calendar = calendarFromRow(row, dateOrder);
  const calendarDay = formatCalendarDay(calendar);
  const timeZone = parseImportTimezone(row.timezone);
  const startDate = parseImportedDateTime(row.startDate, row.startTime, "10:00", timeZone, "startDate", dateOrder);
  const venueNameNorm = normalizeImportLabel(row.venueName);
  const cityNorm = normalizeImportLabel(row.city ?? row.cityNames ?? row.cityName);
  const slug = slugBase(String(row.slug || row.eventSlug || title || ""));
  return {
    title,
    titleNorm,
    organizerName,
    organizerNameNorm,
    calendar,
    calendarDay,
    startDate,
    venueNameNorm,
    cityNorm,
    slug,
  };
}

export function duplicateKeyFromFingerprint(fp: ImportDuplicateFingerprint): string {
  return `${fp.titleNorm}|${fp.organizerNameNorm}`;
}

export function formatDuplicateKeyForMessage(fp: ImportDuplicateFingerprint): string {
  const organizerPart = fp.organizerNameNorm ? fp.organizerName : "(no organizer)";
  return `"${fp.title}" by "${organizerPart}"`;
}

/**
 * Two named venues on the same day are different editions.
 * Empty venue on either side is treated as the same event (re-upload / venue not linked).
 */
export function venuesAreDistinctEdition(incomingNorm: string, existingNorm: string): boolean {
  if (!incomingNorm || !existingNorm) return false;
  return incomingNorm !== existingNorm;
}

export function titlesMatch(existingTitle: string, incomingNorm: string): boolean {
  return normalizeImportLabel(existingTitle) === incomingNorm;
}

export function eventMatchesSpreadsheetDay(
  startDate: Date,
  timezone: string | null | undefined,
  sheet: CalendarParts,
): boolean {
  const zones = [timezone, DEFAULT_IMPORT_TIMEZONE, "UTC"].filter(
    (z, i, arr): z is string => Boolean(z) && arr.indexOf(z) === i,
  );
  return zones.some((tz) => {
    const p = calendarPartsInTimeZone(startDate, tz);
    return p.year === sheet.year && p.month === sheet.month && p.day === sheet.day;
  });
}

type ExistingOrganizerForDedupe = {
  organizationName?: string | null;
  company?: string | null;
  firstName?: string | null;
  lastName?: string | null;
};

type ExistingEventForDedupe = {
  title: string;
  startDate: Date;
  timezone?: string | null;
  city?: string | null;
  slug?: string | null;
  venue?: { venueName?: string | null } | null;
  organizer?: ExistingOrganizerForDedupe | null;
};

export function organizerNamesMatch(
  organizer: ExistingOrganizerForDedupe | null | undefined,
  incomingOrganizerNorm: string,
): boolean {
  if (!organizer) return false;
  const fullName = [organizer.firstName, organizer.lastName].filter(Boolean).join(" ");
  const candidates = [organizer.organizationName, organizer.company, fullName]
    .map((v) => normalizeImportLabel(v))
    .filter(Boolean);
  if (!incomingOrganizerNorm) {
    return candidates.length === 0;
  }
  return candidates.includes(incomingOrganizerNorm);
}

export function eventMatchesFingerprint(
  existing: ExistingEventForDedupe,
  fp: ImportDuplicateFingerprint,
): boolean {
  if (!titlesMatch(existing.title, fp.titleNorm)) return false;
  if (!organizerNamesMatch(existing.organizer, fp.organizerNameNorm)) return false;
  return true;
}

/**
 * True if an event already exists for this spreadsheet row
 * (both event name and organizer name match).
 */
export async function findExistingEventDuplicate(
  fp: ImportDuplicateFingerprint,
): Promise<boolean> {
  if (!fp.titleNorm) return false;

  const select = {
    title: true,
    startDate: true,
    timezone: true,
    city: true,
    slug: true,
    venue: { select: { venueName: true } },
    organizer: {
      select: {
        organizationName: true,
        company: true,
        firstName: true,
        lastName: true,
      },
    },
  } as const;

  if (fp.slug) {
    const bySlug = await prisma.event.findUnique({
      where: { slug: fp.slug },
      select,
    });
    if (bySlug && eventMatchesFingerprint(bySlug, fp)) return true;
  }

  const titleToken = fp.titleNorm
    .split(" ")
    .filter((w) => w.length >= 3)
    .sort((a, b) => b.length - a.length)[0];
  const candidates = await prisma.event.findMany({
    where: titleToken
      ? { title: { contains: titleToken, mode: "insensitive" } }
      : { title: { equals: fp.title, mode: "insensitive" } },
    select,
    take: 2000,
  });

  return candidates.some((ev) => eventMatchesFingerprint(ev, fp));
}

export function duplicateSkipMessage(
  fp: ImportDuplicateFingerprint,
  reason: "spreadsheet" | "database",
  detail?: string,
): string {
  const base = formatDuplicateKeyForMessage(fp);
  if (reason === "spreadsheet") {
    return `Duplicate (skipped) — same event name and organizer name as another row in this file: ${base}${detail ? ` (${detail})` : ""}`;
  }
  return `Duplicate (skipped) — event with same event name and organizer name already exists in database: ${base}`;
}

/** @deprecated Use spreadsheet calendar day; kept for older tests. */
export function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}
