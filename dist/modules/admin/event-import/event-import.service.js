"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseDateString = void 0;
exports.cleanPhone = cleanPhone;
exports.parseArray = parseArray;
exports.parseWorkbookToRows = parseWorkbookToRows;
exports.resolveOrganizerForImport = resolveOrganizerForImport;
exports.resolveVenueFromRow = resolveVenueFromRow;
exports.createImportJob = createImportJob;
exports.getImportJob = getImportJob;
/**
 * Bulk event import from CSV/TSV/XLSX — uses createEventAdmin from events-writes.
 */
const crypto_1 = require("crypto");
const XLSX = __importStar(require("xlsx"));
const prisma_1 = __importDefault(require("../../../config/prisma"));
const youtube_url_1 = require("../../../utils/youtube-url");
const event_date_range_1 = require("../../../utils/event-date-range");
const event_import_parse_1 = require("./event-import-parse");
const events_writes_service_1 = require("../../events/events-writes.service");
const email_service_1 = require("../../../services/email.service");
const event_import_parse_2 = require("./event-import-parse");
const event_import_row_1 = require("./event-import-row");
const event_import_dedupe_1 = require("./event-import-dedupe");
var event_import_parse_3 = require("./event-import-parse");
Object.defineProperty(exports, "parseDateString", { enumerable: true, get: function () { return event_import_parse_3.parseDateString; } });
const BATCH_PAUSE_MS = 5;
function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
function cleanPhone(phone) {
    if (phone === null || phone === undefined || phone === "")
        return undefined;
    const phoneStr = String(phone);
    if (phoneStr.startsWith("-"))
        return `+${phoneStr.substring(1)}`;
    const cleaned = phoneStr.replace(/[^\d+\-()]/g, "");
    return cleaned || undefined;
}
function parseArray(value, delimiter = ",") {
    if (value === null || value === undefined)
        return [];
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
function slugBase(s) {
    return s
        .toLowerCase()
        .replace(/\s+/g, "-")
        .replace(/[^a-z0-9-]/g, "")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 80);
}
async function ensureUniqueSlug(base) {
    let s = slugBase(base) || `event-${(0, crypto_1.randomBytes)(4).toString("hex")}`;
    let n = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
        const hit = await prisma_1.default.event.findUnique({
            where: { slug: s },
            select: { id: true },
        });
        if (!hit)
            return s;
        n += 1;
        s = `${slugBase(base) || "event"}-${n}`;
    }
}
function parseBool(v, defaultTrue = true) {
    if (v === null || v === undefined || v === "")
        return defaultTrue;
    return String(v).toLowerCase() === "true";
}
/** Prefer Excel display text (`.w`) so `01-08-2026` stays DD-MM, not Excel's internal MM/DD Date. */
function cellImportValue(cell) {
    if (!cell)
        return "";
    const displayed = cell.w != null ? String(cell.w).trim() : "";
    if (displayed && !displayed.includes("#"))
        return displayed;
    if (cell.v == null || cell.v === "")
        return "";
    if (typeof cell.v === "number" && cell.t === "n" && cell.z) {
        try {
            const formatted = XLSX.SSF.format(cell.z, cell.v);
            if (formatted && !formatted.includes("#"))
                return String(formatted).trim();
        }
        catch {
            /* fall through to raw serial */
        }
    }
    return cell.v;
}
function normalizeImportHeader(header) {
    return header.replace(/^\uFEFF/, "").trim();
}
function parseWorkbookToRows(buffer, _fileName) {
    const workbook = XLSX.read(buffer, {
        type: "buffer",
        cellDates: false,
        cellNF: true,
    });
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    if (!sheet?.["!ref"])
        return [];
    const range = XLSX.utils.decode_range(sheet["!ref"]);
    const headers = [];
    for (let c = range.s.c; c <= range.e.c; c++) {
        const addr = XLSX.utils.encode_cell({ r: range.s.r, c });
        headers.push(normalizeImportHeader(String(cellImportValue(sheet[addr]) || "")));
    }
    const rows = [];
    for (let r = range.s.r + 1; r <= range.e.r; r++) {
        const row = {};
        let hasData = false;
        for (let c = range.s.c; c <= range.e.c; c++) {
            const header = headers[c - range.s.c];
            if (!header)
                continue;
            const addr = XLSX.utils.encode_cell({ r, c });
            const value = cellImportValue(sheet[addr]);
            if (value !== "" && value != null)
                hasData = true;
            row[header] = value;
        }
        if (hasData)
            rows.push(row);
    }
    return rows;
}
async function resolveOrganizerForImport(row) {
    const orgEmailRaw = String(row.organizerEmail ?? "").trim().toLowerCase();
    const orgName = String(row.organizerName ?? "").trim();
    const hasValidEmail = Boolean(orgEmailRaw && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(orgEmailRaw));
    if (!hasValidEmail && !orgName) {
        throw new Error("Provide organizerEmail or organizerName");
    }
    if (hasValidEmail) {
        const emailMatches = await prisma_1.default.user.findMany({
            where: {
                role: "ORGANIZER",
                email: { equals: orgEmailRaw, mode: "insensitive" },
            },
            select: { id: true, email: true },
            take: 2,
        });
        if (emailMatches.length > 1) {
            throw new Error(`ORGANIZER_MULTIPLE_MATCHES (needs review): multiple organizers match email "${orgEmailRaw}"`);
        }
        if (emailMatches.length === 1) {
            return { id: emailMatches[0].id, email: emailMatches[0].email ?? orgEmailRaw };
        }
    }
    if (orgName) {
        const nameMatches = await prisma_1.default.user.findMany({
            where: {
                role: "ORGANIZER",
                organizationName: { equals: orgName, mode: "insensitive" },
            },
            select: { id: true, email: true },
            take: 2,
        });
        if (nameMatches.length > 1) {
            throw new Error(`ORGANIZER_MULTIPLE_MATCHES (needs review): multiple organizers match organization name "${orgName}"`);
        }
        if (nameMatches.length === 1) {
            return { id: nameMatches[0].id, email: nameMatches[0].email ?? "" };
        }
    }
    throw new Error(`ORGANIZER_NOT_FOUND: no organizer matched${hasValidEmail ? ` email "${orgEmailRaw}"` : ""}${hasValidEmail && orgName ? " or" : ""}${orgName ? ` organization name "${orgName}"` : ""}`);
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function normalizeVenueField(value) {
    return String(value ?? "").trim().replace(/\s+/g, " ");
}
function firstListValue(value) {
    return parseArray(value)[0] ?? "";
}
async function resolveVenueFromRow(row, options = {}) {
    const allowUnmatchedVenue = options.allowUnmatchedVenue === true;
    const venueIdRaw = normalizeVenueField(row.venueId);
    const venueEmailRaw = normalizeVenueField(row.venueEmail).toLowerCase();
    const venueName = normalizeVenueField(row.venueName);
    const venueCity = normalizeVenueField(row.venueCity ?? row.city ?? row.cityName ?? firstListValue(row.cityNames));
    const venueAddress = normalizeVenueField(row.venueAddress ?? row.address);
    const venueCountry = normalizeVenueField(row.venueCountry ?? row.country ?? row.countryName ?? firstListValue(row.countryNames));
    if (!venueIdRaw && !venueEmailRaw && !venueName) {
        return null;
    }
    // 1. Existing venueId
    if (venueIdRaw && UUID_RE.test(venueIdRaw)) {
        const byId = await prisma_1.default.user.findFirst({
            where: { id: venueIdRaw, role: "VENUE_MANAGER" },
            select: { id: true },
        });
        if (byId?.id)
            return byId.id;
    }
    // 2. Exact normalized venue email
    if (venueEmailRaw) {
        const byEmail = await prisma_1.default.user.findMany({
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
            throw new Error(`VENUE_MULTIPLE_MATCHES (needs review): multiple venues match email "${venueEmailRaw}"`);
        }
        if (byEmail.length === 1)
            return byEmail[0].id;
    }
    // 3. Exact normalized venue name + city
    if (venueName && venueCity) {
        const byNameCity = await prisma_1.default.user.findMany({
            where: {
                role: "VENUE_MANAGER",
                venueName: { equals: venueName, mode: "insensitive" },
                venueCity: { equals: venueCity, mode: "insensitive" },
            },
            select: { id: true },
            take: 2,
        });
        if (byNameCity.length > 1) {
            throw new Error(`VENUE_MULTIPLE_MATCHES (needs review): multiple venues match name "${venueName}" and city "${venueCity}"`);
        }
        if (byNameCity.length === 1)
            return byNameCity[0].id;
    }
    // 4. Venue name + address + country
    if (venueName && venueAddress && venueCountry) {
        const byNameAddressCountry = await prisma_1.default.user.findMany({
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
            throw new Error(`VENUE_MULTIPLE_MATCHES (needs review): multiple venues match name "${venueName}", address "${venueAddress}", and country "${venueCountry}"`);
        }
        if (byNameAddressCountry.length === 1)
            return byNameAddressCountry[0].id;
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
    throw new Error(`VENUE_NOT_FOUND (needs review): no venue matched${details ? ` (${details})` : ""}`);
}
function buildSpeakerSessions(row, start) {
    const emails = parseArray(row.speakerEmails, "|");
    if (emails.length === 0)
        return [];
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
function buildExhibitorBooths(row) {
    const emails = parseArray(row.exhibitorEmails, "|");
    if (emails.length === 0)
        return [];
    const names = parseArray(row.exhibitorNames, "|");
    return emails.map((email, i) => ({
        exhibitorEmail: email,
        exhibitorName: names[i] || `Exhibitor ${i + 1}`,
        company: names[i] || `Company ${i + 1}`,
        totalCost: 0,
        currency: "USD",
    }));
}
async function rowToEventBody(row, organizerId, venueId, dateOrder) {
    const title = String(row.eventTitle ?? "").trim();
    if (!title)
        throw new Error("eventTitle is required");
    const timeZone = (0, event_import_parse_2.parseImportTimezone)(row.timezone);
    const startDate = (0, event_import_parse_2.parseImportedDateTime)(row.startDate, row.startTime, "10:00", timeZone, "startDate", dateOrder);
    const endDate = (0, event_import_parse_2.parseImportedDateTime)(row.endDate || row.startDate, row.endTime, "18:00", timeZone, "endDate", dateOrder);
    const dateError = (0, event_date_range_1.eventDateRangeError)(startDate, endDate);
    if (dateError)
        throw new Error(dateError);
    const registrationStart = row.registrationStart
        ? (0, event_import_parse_2.parseImportedDateTime)(row.registrationStart, row.startTime, "10:00", timeZone, "registrationStart", dateOrder)
        : startDate;
    const registrationEnd = row.registrationEnd
        ? (0, event_import_parse_2.parseImportedDateTime)(row.registrationEnd, row.endTime, "18:00", timeZone, "registrationEnd", dateOrder)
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
    let youtubeVideoUrl;
    if (videos.length > 0) {
        const yt = (0, youtube_url_1.normalizeYoutubeVideoUrlForStorage)(videos[0]);
        if (yt.ok && yt.value)
            youtubeVideoUrl = yt.value;
    }
    const slug = await ensureUniqueSlug(String(row.slug || row.eventSlug || row.eventTitle || "event"));
    const computedSubtitle = String(row.subTitle ?? row.eventSubTitle ?? row.shortDescription ?? title).trim();
    let metaDescription = row.metaDescription ? String(row.metaDescription) : "";
    const countries = parseArray(row.countryNames);
    const cities = parseArray(row.cityNames);
    if (countries.length)
        metaDescription = [metaDescription, `Countries: ${countries.join(", ")}`].filter(Boolean).join(" | ");
    if (cities.length)
        metaDescription = [metaDescription, `Cities: ${cities.join(", ")}`].filter(Boolean).join(" | ");
    const body = {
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
    if (youtubeVideoUrl)
        body.youtubeVideoUrl = youtubeVideoUrl;
    return body;
}
async function createImportJob(params) {
    const rows = parseWorkbookToRows(params.buffer, params.fileName);
    if (rows.length === 0) {
        throw new Error("No data rows found in file");
    }
    const job = await prisma_1.default.eventImportJob.create({
        data: {
            status: "PENDING",
            fileName: params.fileName,
            totalRows: rows.length,
            rowsPayload: rows,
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
async function runImportJob(jobId, options = {}) {
    const job = await prisma_1.default.eventImportJob.findUnique({ where: { id: jobId } });
    if (!job || !job.rowsPayload)
        return;
    await prisma_1.default.eventImportJob.update({
        where: { id: jobId },
        data: { status: "PROCESSING", processedRows: 0 },
    });
    const rows = job.rowsPayload.map((r) => (0, event_import_row_1.normalizeImportRow)(r));
    let dateOrder;
    try {
        dateOrder = (0, event_import_parse_1.inferImportDateOrder)(rows);
    }
    catch (error) {
        await prisma_1.default.eventImportJob.update({
            where: { id: jobId },
            data: { status: "FAILED", errorCount: rows.length, errors: [{ row: 1, message: error.message }] },
        });
        return;
    }
    const errors = [];
    const importedSummary = [];
    const adminId = job.createdByAdminId || "00000000-0000-0000-0000-000000000000";
    const adminType = job.createdByAdminRole === "SUB_ADMIN" ? "SUB_ADMIN" : "SUPER_ADMIN";
    const seenDuplicateKeys = new Set();
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const rowNum = i + 2;
        try {
            const dupFp = (0, event_import_dedupe_1.buildImportDuplicateFingerprint)(row, dateOrder);
            if (!dupFp.titleNorm) {
                throw new Error("eventTitle is required");
            }
            const dupKey = (0, event_import_dedupe_1.duplicateKeyFromFingerprint)(dupFp);
            if (seenDuplicateKeys.has(dupKey)) {
                throw new Error((0, event_import_dedupe_1.duplicateSkipMessage)(dupFp, "spreadsheet"));
            }
            if (await (0, event_import_dedupe_1.findExistingEventDuplicate)(dupFp)) {
                seenDuplicateKeys.add(dupKey);
                throw new Error((0, event_import_dedupe_1.duplicateSkipMessage)(dupFp, "database"));
            }
            const organizer = await resolveOrganizerForImport(row);
            const organizerWasNew = false;
            const venueId = await resolveVenueFromRow(row, {
                allowUnmatchedVenue: options.allowUnmatchedVenue === true,
            });
            const body = await rowToEventBody(row, organizer.id, venueId, dateOrder);
            body.organizerId = organizer.id;
            const result = await (0, events_writes_service_1.createEventAdmin)({
                body,
                adminId,
                adminType,
            });
            if ("error" in result) {
                throw new Error(result.error === "MISSING_FIELDS"
                    ? `Missing: ${result.missing?.join(", ")}`
                    : String(result.error));
            }
            const title = String(row.eventTitle ?? "").trim();
            importedSummary.push({
                title,
                organizerEmail: organizer.email,
                organizerWasNew: organizerWasNew,
            });
            seenDuplicateKeys.add(dupKey);
            await prisma_1.default.eventImportJob.update({
                where: { id: jobId },
                data: {
                    processedRows: i + 1,
                    successCount: importedSummary.length,
                    importedSummary: importedSummary,
                    errors: errors.length ? errors : undefined,
                },
            });
            if (i % 20 === 0)
                await sleep(BATCH_PAUSE_MS);
        }
        catch (e) {
            errors.push({ row: rowNum, message: e?.message || String(e) });
            await prisma_1.default.eventImportJob.update({
                where: { id: jobId },
                data: {
                    processedRows: i + 1,
                    errorCount: errors.length,
                    errors: errors,
                },
            });
        }
    }
    const duplicateCount = errors.filter((e) => String(e.message).includes("Duplicate (skipped)")).length;
    const realErrorCount = errors.length - duplicateCount;
    await prisma_1.default.eventImportJob.update({
        where: { id: jobId },
        data: {
            status: realErrorCount === 0 ? "COMPLETED" : importedSummary.length === 0 ? "FAILED" : "COMPLETED",
            processedRows: rows.length,
            successCount: importedSummary.length,
            errorCount: errors.length,
            errors: errors,
            importedSummary: importedSummary,
        },
    });
    if (job.createdByAdminId) {
        await prisma_1.default.adminLog.create({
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
async function sendThankYouEmails(importedSummary) {
    if (importedSummary.length === 0)
        return;
    const byEmail = new Map();
    for (const item of importedSummary) {
        const cur = byEmail.get(item.organizerEmail) || { titles: [], wasNew: false };
        cur.titles.push(item.title);
        if (item.organizerWasNew)
            cur.wasNew = true;
        byEmail.set(item.organizerEmail, cur);
    }
    const base = email_service_1.FRONTEND_BASE.replace(/\/$/, "");
    for (const [email, { titles, wasNew }] of byEmail) {
        const user = await prisma_1.default.user.findFirst({
            where: { email, role: "ORGANIZER" },
            select: { id: true, firstName: true },
        });
        const firstName = user?.firstName || "there";
        let setPasswordUrl;
        if (wasNew && user) {
            const resetToken = (0, crypto_1.randomBytes)(32).toString("hex");
            const resetTokenExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
            await prisma_1.default.user.update({
                where: { id: user.id },
                data: { resetToken, resetTokenExpiry },
            });
            const encodedEmail = encodeURIComponent(email);
            setPasswordUrl = `${base}/reset-password?token=${resetToken}&email=${encodedEmail}`;
        }
        try {
            await (0, email_service_1.sendEventImportThankYouEmail)({
                toEmail: email,
                firstName,
                eventTitles: titles,
                setPasswordUrl,
            });
        }
        catch (err) {
            // eslint-disable-next-line no-console
            console.error("[event-import] thank-you email failed", email, err);
        }
    }
}
async function getImportJob(jobId) {
    const job = await prisma_1.default.eventImportJob.findUnique({ where: { id: jobId } });
    return job;
}
