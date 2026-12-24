/**
 * Bulk event import from CSV/TSV/XLSX — uses createEventAdmin from events-writes.
 */
import { randomBytes } from "crypto";
import * as XLSX from "xlsx";
import prisma from "../../../config/prisma";
import { normalizeYoutubeVideoUrlForStorage } from "../../../utils/youtube-url";
import { eventDateRangeError } from "../../../utils/event-date-range";
import { inferImportDateOrder, type ImportDateOrder } from "./event-import-parse";
import { createEventAdmin } from "../../events/events-writes.service";
import { sendEventImportThankYouEmail, FRONTEND_BASE } from "../../../services/email.service";
import { parseDateString, parseImportTimezone, parseImportedDateTime } from "./event-import-parse";
import { normalizeImportRow } from "./event-import-row";
import {
  buildImportDuplicateFingerprint,
  duplicateKeyFromFingerprint,
  duplicateSkipMessage,
  findExistingEventDuplicate,
} from "./event-import-dedupe";

export { parseDateString } from "./event-import-parse";

const BATCH_PAUSE_MS = 5;

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

export function cleanPhone(phone: unknown): string | undefined {
  if (phone === null || phone === undefined || phone === "") return undefined;
  const phoneStr = String(phone);
  if (phoneStr.startsWith("-")) return `+${phoneStr.substring(1)}`;
  const cleaned = phoneStr.replace(/[^\d+\-()]/g, "");
  return cleaned || undefined;
}

export function parseArray(value: unknown, delimiter: string = ","): string[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value.split(delimiter).map((s) => s.trim()).filter(Boolean);
  }
  return String(value)
    .split(delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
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

async function ensureUniqueSlug(base: string): Promise<string> {
  let s = slugBase(base) || `event-${randomBytes(4).toString("hex")}`;
  let n = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const hit = await prisma.event.findUnique({
      where: { slug: s },
      select: { id: true },
    });
    if (!hit) return s;
    n += 1;
    s = `${slugBase(base) || "event"}-${n}`;
  }
}

function parseBool(v: unknown, defaultTrue = true): boolean {
  if (v === null || v === undefined || v === "") return defaultTrue;
  return String(v).toLowerCase() === "true";
}

/** Prefer Excel display text (`.w`) so `01-08-2026` stays DD-MM, not Excel's internal MM/DD Date. */
function cellImportValue(cell: XLSX.CellObject | undefined): unknown {
  if (!cell) return "";
  const displayed = cell.w != null ? String(cell.w).trim() : "";
  if (displayed && !displayed.includes("#")) return displayed;
  if (cell.v == null || cell.v === "") return "";
  if (typeof cell.v === "number" && cell.t === "n" && cell.z) {
    try {
      const formatted = XLSX.SSF.format(cell.z, cell.v);
      if (formatted && !formatted.includes("#")) return String(formatted).trim();
    } catch {
      /* fall through to raw serial */
    }
  }
  return cell.v;
}

function normalizeImportHeader(header: string): string {
  return header.replace(/^\uFEFF/, "").trim();
}

export function parseWorkbookToRows(buffer: Buffer, _fileName: string): Record<string, unknown>[] {
  const workbook = XLSX.read(buffer, {
    type: "buffer",
    cellDates: false,
    cellNF: true,
  });
  const sheetName = workbook.SheetNames[0];
  const sheet = workbook.Sheets[sheetName];
  if (!sheet?.["!ref"]) return [];

  const range = XLSX.utils.decode_range(sheet["!ref"]);
  const headers: string[] = [];
  for (let c = range.s.c; c <= range.e.c; c++) {
    const addr = XLSX.utils.encode_cell({ r: range.s.r, c });
    headers.push(normalizeImportHeader(String(cellImportValue(sheet[addr]) || "")));
  }

  const rows: Record<string, unknown>[] = [];
  for (let r = range.s.r + 1; r <= range.e.r; r++) {
    const row: Record<string, unknown> = {};
    let hasData = false;
    for (let c = range.s.c; c <= range.e.c; c++) {
      const header = headers[c - range.s.c];
      if (!header) continue;
      const addr = XLSX.utils.encode_cell({ r, c });
      const value = cellImportValue(sheet[addr]);
      if (value !== "" && value != null) hasData = true;
      row[header] = value;
    }
    if (hasData) rows.push(row);
  }
  return rows;
}

export async function resolveOrganizerForImport(
  row: Record<string, unknown>,
): Promise<{ id: string; email: string }> {
  const orgEmailRaw = String(row.organizerEmail ?? "").trim().toLowerCase();
  const orgName = String(row.organizerName ?? "").trim();
  const hasValidEmail = Boolean(orgEmailRaw && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(orgEmailRaw));

  if (!hasValidEmail && !orgName) {
    throw new Error("Provide organizerEmail or organizerName");
  }

  if (hasValidEmail) {
    const emailMatches = await prisma.user.findMany({
      where: {
        role: "ORGANIZER",
        email: { equals: orgEmailRaw, mode: "insensitive" },
      },
      select: { id: true, email: true },
      take: 2,
    });
    if (emailMatches.length > 1) {
      throw new Error(
        `ORGANIZER_MULTIPLE_MATCHES (needs review): multiple organizers match email "${orgEmailRaw}"`,
      );
    }
    if (emailMatches.length === 1) {
      return { id: emailMatches[0].id, email: emailMatches[0].email ?? orgEmailRaw };
    }
  }

  if (orgName) {
    const nameMatches = await prisma.user.findMany({
      where: {
        role: "ORGANIZER",
        organizationName: { equals: orgName, mode: "insensitive" },
      },
      select: { id: true, email: true },
      take: 2,
    });
    if (nameMatches.length > 1) {
      throw new Error(
        `ORGANIZER_MULTIPLE_MATCHES (needs review): multiple organizers match organization name "${orgName}"`,
      );
    }
    if (nameMatches.length === 1) {
      return { id: nameMatches[0].id, email: nameMatches[0].email ?? "" };
    }
  }

  throw new Error(
    `ORGANIZER_NOT_FOUND: no organizer matched${hasValidEmail ? ` email "${orgEmailRaw}"` : ""}${hasValidEmail && orgName ? " or" : ""}${orgName ? ` organization name "${orgName}"` : ""}`,
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeVenueField(value: unknown): string {
  return String(value ?? "").trim().replace(/\s+/g, " ");
}

function firstListValue(value: unknown): string {
  return parseArray(value)[0] ?? "";
}

export type VenueImportMatchOptions = {
  allowUnmatchedVenue?: boolean;
};

export async function resolveVenueFromRow(
  row: Record<string, unknown>,
  options: VenueImportMatchOptions = {},
): Promise<string | null> {
  const allowUnmatchedVenue = options.allowUnmatchedVenue === true;
  const venueIdRaw = normalizeVenueField(row.venueId);
  const venueEmailRaw = normalizeVenueField(row.venueEmail).toLowerCase();
  const venueName = normalizeVenueField(row.venueName);
  const venueCity = normalizeVenueField(
    row.venueCity ?? row.city ?? row.cityName ?? firstListValue(row.cityNames),
  );
  const venueAddress = normalizeVenueField(row.venueAddress ?? row.address);
  const venueCountry = normalizeVenueField(
    row.venueCountry ?? row.country ?? row.countryName ?? firstListValue(row.countryNames),
  );

  if (!venueIdRaw && !venueEmailRaw && !venueName) {
    return null;
  }

  // 1. Existing venueId
  if (venueIdRaw && UUID_RE.test(venueIdRaw)) {
    const byId = await prisma.user.findFirst({
      where: { id: venueIdRaw, role: "VENUE_MANAGER" },
      select: { id: true },
    });
    if (byId?.id) return byId.id;
  }

  // 2. Exact normalized venue email
  if (venueEmailRaw) {
    const byEmail = await prisma.user.findMany({
      where: {
        role: "VENUE_MANAGER",
        OR: [
          { email: { equals: venueEmailRaw, mode: "insensitive" } },
          { venueEmail: { equals: venueEmailRaw, mode: "insensitive" } },
        ],
      },
      select: { id: true },
      take: 2,
    });
    if (byEmail.length > 1) {
      throw new Error(
        `VENUE_MULTIPLE_MATCHES (needs review): multiple venues match email "${venueEmailRaw}"`,
      );
    }
    if (byEmail.length === 1) return byEmail[0].id;
  }

  // 3. Exact normalized venue name + city
  if (venueName && venueCity) {
    const byNameCity = await prisma.user.findMany({
      where: {
        role: "VENUE_MANAGER",
        venueName: { equals: venueName, mode: "insensitive" },
        venueCity: { equals: venueCity, mode: "insensitive" },
      },
      select: { id: true },
      take: 2,
    });
    if (byNameCity.length > 1) {
      throw new Error(
        `VENUE_MULTIPLE_MATCHES (needs review): multiple venues match name "${venueName}" and city "${venueCity}"`,
      );
    }
    if (byNameCity.length === 1) return byNameCity[0].id;
  }

  // 4. Venue name + address + country
  if (venueName && venueAddress && venueCountry) {
    const byNameAddressCountry = await prisma.user.findMany({
      where: {
        role: "VENUE_MANAGER",
        venueName: { equals: venueName, mode: "insensitive" },
        venueAddress: { equals: venueAddress, mode: "insensitive" },
        venueCountry: { equals: venueCountry, mode: "insensitive" },
      },
      select: { id: true },
      take: 2,
    });
    if (byNameAddressCountry.length > 1) {
      throw new Error(
        `VENUE_MULTIPLE_MATCHES (needs review): multiple venues match name "${venueName}", address "${venueAddress}", and country "${venueCountry}"`,
      );
    }
    if (byNameAddressCountry.length === 1) return byNameAddressCountry[0].id;
  }

  if (allowUnmatchedVenue) {
    return null;
  }

  const details = [
    venueIdRaw ? `id: ${venueIdRaw}` : "",
    venueEmailRaw ? `email: ${venueEmailRaw}` : "",
    venueName ? `name: ${venueName}` : "",
    venueCity ? `city: ${venueCity}` : "",
    venueAddress ? `address: ${venueAddress}` : "",
    venueCountry ? `country: ${venueCountry}` : "",
  ]
    .filter(Boolean)
    .join(", ");

  throw new Error(
    `VENUE_NOT_FOUND (needs review): no venue matched${details ? ` (${details})` : ""}`,
  );
}

function buildSpeakerSessions(
  row: Record<string, unknown>,
  start: Date,
): Record<string, unknown>[] {
  const emails = parseArray(row.speakerEmails, "|");
  if (emails.length === 0) return [];
  const names = parseArray(row.speakerNames, "|");
  const end = new Date(start.getTime() + 45 * 60 * 1000);
  return emails.map((email, i) => ({
    speakerEmail: email,
    speakerName: names[i] || `Speaker ${i + 1}`,
    title: `Presentation by ${names[i] || "Speaker"}`,
    description: "Imported speaker session",
    sessionType: "PRESENTATION",
    duration: 45,
    startTime: start.toISOString(),
    endTime: end.toISOString(),
  }));
}

function buildExhibitorBooths(row: Record<string, unknown>): Record<string, unknown>[] {
  const emails = parseArray(row.exhibitorEmails, "|");
  if (emails.length === 0) return [];
  const names = parseArray(row.exhibitorNames, "|");
  return emails.map((email, i) => ({
    exhibitorEmail: email,
    exhibitorName: names[i] || `Exhibitor ${i + 1}`,
    company: names[i] || `Company ${i + 1}`,
    totalCost: 0,
    currency: "USD",
  }));
}

async function rowToEventBody(
  row: Record<string, unknown>,
  organizerId: string,
  venueId: string | null,
  dateOrder: ImportDateOrder,
): Promise<Record<string, unknown>> {
  const title = String(row.eventTitle ?? "").trim();
  if (!title) throw new Error("eventTitle is required");

  const timeZone = parseImportTimezone(row.timezone);

  const startDate = parseImportedDateTime(row.startDate, row.startTime, "10:00", timeZone, "startDate", dateOrder);
  const endDate = parseImportedDateTime(
    row.endDate || row.startDate,
    row.endTime,
    "18:00",
    timeZone,
    "endDate",
    dateOrder,
  );
  const dateError = eventDateRangeError(startDate, endDate);
  if (dateError) throw new Error(dateError);
  const registrationStart = row.registrationStart
    ? parseImportedDateTime(row.registrationStart, row.startTime, "10:00", timeZone, "registrationStart", dateOrder)
    : startDate;
  const registrationEnd = row.registrationEnd
    ? parseImportedDateTime(row.registrationEnd, row.endTime, "18:00", timeZone, "registrationEnd", dateOrder)
    : endDate;

  const categories = [
    ...parseArray(row.category),
    ...parseArray(row.eventCategoryNames),
  ].filter(Boolean);

  const eventTypes = parseArray(row.eventType);
  const tags = parseArray(row.tags);
  const images = parseArray(row.images);
  const videos = parseArray(row.videos);
  const documents = parseArray(row.documents);

  let youtubeVideoUrl: string | undefined;
  if (videos.length > 0) {
    const yt = normalizeYoutubeVideoUrlForStorage(videos[0]);
    if (yt.ok && yt.value) youtubeVideoUrl = yt.value;
  }

  const slug = await ensureUniqueSlug(String(row.slug || row.eventSlug || row.eventTitle || "event"));
  const computedSubtitle = String(row.subTitle ?? row.eventSubTitle ?? row.shortDescription ?? title).trim();

  let metaDescription = row.metaDescription ? String(row.metaDescription) : "";
  const countries = parseArray(row.countryNames);
  const cities = parseArray(row.cityNames);
  if (countries.length) metaDescription = [metaDescription, `Countries: ${countries.join(", ")}`].filter(Boolean).join(" | ");
  if (cities.length) metaDescription = [metaDescription, `Cities: ${cities.join(", ")}`].filter(Boolean).join(" | ");

  const body: Record<string, unknown> = {
    title,
    description: String(row.eventDescription ?? ""),
    shortDescription: row.shortDescription ? String(row.shortDescription) : computedSubtitle,
    subTitle: computedSubtitle,
    slug,
    edition: row.edition ? String(row.edition) : undefined,
    startDate: startDate.toISOString(),
    endDate: endDate.toISOString(),
    registrationStart: registrationStart.toISOString(),
    registrationEnd: registrationEnd.toISOString(),
    timezone: timeZone,
    categories,
    category: categories,
    eventType: eventTypes.length > 0 ? eventTypes : parseArray(row.eventTypes),
    tags,
    status: row.status ? String(row.status) : "PUBLISHED",
    isFeatured: parseBool(row.isFeatured, false),
    isVIP: parseBool(row.isVIP, false),
    isPublic: parseBool(row.isPublic, true),
    requiresApproval: parseBool(row.requiresApproval, false),
    allowWaitlist: parseBool(row.allowWaitlist, false),
    maxAttendees: row.maxAttendees ? parseInt(String(row.maxAttendees), 10) : undefined,
    currency: row.currency ? String(row.currency) : "USD",
    isVirtual: parseBool(row.isVirtual, false),
    virtualLink: row.virtualLink ? String(row.virtualLink) : undefined,
    images,
    videos,
    brochure: row.brochure ? String(row.brochure) : undefined,
    layoutPlan: row.layoutPlan ? String(row.layoutPlan) : undefined,
    documents,
    bannerImage: images[0] || undefined,
    thumbnailImage: images[0] || undefined,
    metaTitle: row.metaTitle ? String(row.metaTitle) : undefined,
    metaDescription: metaDescription || undefined,
    refundPolicy: row.refundPolicy ? String(row.refundPolicy) : undefined,
    organizerId,
    venueId,
    importSource: "spreadsheet",
    speakerSessions: buildSpeakerSessions(row, startDate),
    exhibitorBooths: buildExhibitorBooths(row),
  };

  if (youtubeVideoUrl) body.youtubeVideoUrl = youtubeVideoUrl;

  return body;
}

export async function createImportJob(params: {
  buffer: Buffer;
  fileName: string;
  createdByAdminId: string;
  createdByAdminRole?: "SUPER_ADMIN" | "SUB_ADMIN";
  allowUnmatchedVenue?: boolean;
}): Promise<{ jobId: string }> {
  const rows = parseWorkbookToRows(params.buffer, params.fileName);
  if (rows.length === 0) {
    throw new Error("No data rows found in file");
  }

  const job = await prisma.eventImportJob.create({
    data: {
      status: "PENDING",
      fileName: params.fileName,
      totalRows: rows.length,
      rowsPayload: rows as object,
      createdByAdminId: params.createdByAdminId,
      createdByAdminRole: params.createdByAdminRole ?? "SUPER_ADMIN",
    },
  });

  void runImportJob(job.id, {
    allowUnmatchedVenue: params.allowUnmatchedVenue === true,
  }).catch((e) => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars no-console 
    console.error("[event-import] job failed", job.id, e);
  });

  return { jobId: job.id };
}

async function runImportJob(jobId: string, options: VenueImportMatchOptions = {}) {
  const job = await prisma.eventImportJob.findUnique({ where: { id: jobId } });
  if (!job || !job.rowsPayload) return;

  await prisma.eventImportJob.update({
    where: { id: jobId },
    data: { status: "PROCESSING", processedRows: 0 },
  });

  const rows = (job.rowsPayload as Record<string, unknown>[]).map((r) => normalizeImportRow(r));
  let dateOrder: ImportDateOrder;
  try {
    dateOrder = inferImportDateOrder(rows);
  } catch (error) {
    await prisma.eventImportJob.update({
      where: { id: jobId },
      data: { status: "FAILED", errorCount: rows.length, errors: [{ row: 1, message: (error as Error).message }] },
    });
    return;
  }
  const errors: { row: number; message: string }[] = [];
  const importedSummary: { title: string; organizerEmail: string; organizerWasNew: boolean }[] = [];

  const adminId = job.createdByAdminId || "00000000-0000-0000-0000-000000000000";
  const adminType = job.createdByAdminRole === "SUB_ADMIN" ? "SUB_ADMIN" : "SUPER_ADMIN";
  const seenDuplicateKeys = new Set<string>();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNum = i + 2;

    try {
      const dupFp = buildImportDuplicateFingerprint(row, dateOrder);
      if (!dupFp.titleNorm) {
        throw new Error("eventTitle is required");
      }

      const dupKey = duplicateKeyFromFingerprint(dupFp);
      if (seenDuplicateKeys.has(dupKey)) {
        throw new Error(duplicateSkipMessage(dupFp, "spreadsheet"));
      }

      if (await findExistingEventDuplicate(dupFp)) {
        seenDuplicateKeys.add(dupKey);
        throw new Error(duplicateSkipMessage(dupFp, "database"));
      }

      const organizer = await resolveOrganizerForImport(row);
      const organizerWasNew = false;

      const venueId = await resolveVenueFromRow(row, {
        allowUnmatchedVenue: options.allowUnmatchedVenue === true,
      });

      const body = await rowToEventBody(row, organizer.id, venueId, dateOrder);
      body.organizerId = organizer.id;

      const result = await createEventAdmin({
        body,
        adminId,
        adminType,
      });

      if ("error" in result) {
        throw new Error(
          result.error === "MISSING_FIELDS"
            ? `Missing: ${(result as { missing?: string[] }).missing?.join(", ")}`
            : String(result.error),
        );
      }

      const title = String(row.eventTitle ?? "").trim();
      importedSummary.push({
        title,
        organizerEmail: organizer.email,
        organizerWasNew: organizerWasNew,
      });
      seenDuplicateKeys.add(dupKey);

      await prisma.eventImportJob.update({
        where: { id: jobId },
        data: {
          processedRows: i + 1,
          successCount: importedSummary.length,
          importedSummary: importedSummary as object,
          errors: errors.length ? (errors as object) : undefined,
        },
      });

      if (i % 20 === 0) await sleep(BATCH_PAUSE_MS);
    } catch (e: any) {
      errors.push({ row: rowNum, message: e?.message || String(e) });
      await prisma.eventImportJob.update({
        where: { id: jobId },
        data: {
          processedRows: i + 1,
          errorCount: errors.length,
          errors: errors as object,
        },
      });
    }
  }

  const duplicateCount = errors.filter((e) =>
    String(e.message).includes("Duplicate (skipped)"),
  ).length;
  const realErrorCount = errors.length - duplicateCount;

  await prisma.eventImportJob.update({
    where: { id: jobId },
    data: {
      status: realErrorCount === 0 ? "COMPLETED" : importedSummary.length === 0 ? "FAILED" : "COMPLETED",
      processedRows: rows.length,
      successCount: importedSummary.length,
      errorCount: errors.length,
      errors: errors as object,
      importedSummary: importedSummary as object,
    },
  });

  if (job.createdByAdminId) {
    await prisma.adminLog.create({
      data: {
        adminId: job.createdByAdminId,
        adminType,
        action: "ADMIN_EVENT_BULK_IMPORT_COMPLETED",
        resource: "EVENT_IMPORT",
        resourceId: jobId,
        details: {
          fileName: job.fileName,
          processed: rows.length,
          successCount: importedSummary.length,
          createdCount: importedSummary.length,
          updatedCount: 0,
          errorCount: errors.length,
        },
      },
    });
  }

  // Manual dispatch only (from Admin Events -> Mail tab).
  // await sendThankYouEmails(importedSummary);
}

async function sendThankYouEmails(
  importedSummary: { title: string; organizerEmail: string; organizerWasNew: boolean }[],
) {
  if (importedSummary.length === 0) return;

  const byEmail = new Map<string, { titles: string[]; wasNew: boolean }>();
  for (const item of importedSummary) {
    const cur = byEmail.get(item.organizerEmail) || { titles: [], wasNew: false };
    cur.titles.push(item.title);
    if (item.organizerWasNew) cur.wasNew = true;
    byEmail.set(item.organizerEmail, cur);
  }

  const base = FRONTEND_BASE.replace(/\/$/, "");

  for (const [email, { titles, wasNew }] of byEmail) {
    const user = await prisma.user.findFirst({
      where: { email, role: "ORGANIZER" },
      select: { id: true, firstName: true },
    });
    const firstName = user?.firstName || "there";

    let setPasswordUrl: string | undefined;
    if (wasNew && user) {
      const resetToken = randomBytes(32).toString("hex");
      const resetTokenExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      await prisma.user.update({
        where: { id: user.id },
        data: { resetToken, resetTokenExpiry },
      });
      const encodedEmail = encodeURIComponent(email);
      setPasswordUrl = `${base}/reset-password?token=${resetToken}&email=${encodedEmail}`;
    }

    try {
      await sendEventImportThankYouEmail({
        toEmail: email,
        firstName,
        eventTitles: titles,
        setPasswordUrl,
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[event-import] thank-you email failed", email, err);
    }
  }
}

export async function getImportJob(jobId: string) {
  const job = await prisma.eventImportJob.findUnique({ where: { id: jobId } });
  return job;
}
