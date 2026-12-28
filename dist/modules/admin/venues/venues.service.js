"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.normalizeVenueName = normalizeVenueName;
exports.assertVenueNameIsUnique = assertVenueNameIsUnique;
exports.listVenues = listVenues;
exports.getVenueById = getVenueById;
exports.createVenue = createVenue;
exports.updateVenue = updateVenue;
exports.bulkApproveVenues = bulkApproveVenues;
exports.deleteVenue = deleteVenue;
exports.bulkDeleteVenuesWithoutEvents = bulkDeleteVenuesWithoutEvents;
exports.sendVenueAccountEmail = sendVenueAccountEmail;
const prisma_1 = __importDefault(require("../../../config/prisma"));
const redis_1 = require("../../../config/redis");
const admin_response_1 = require("../../../lib/admin-response");
const crypto_1 = require("crypto");
const email_service_1 = require("../../../services/email.service");
const ROLE = "VENUE_MANAGER";
/** Case-insensitive, collapsed whitespace — used for duplicate venue name checks. */
function normalizeVenueName(value) {
    return String(value ?? "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");
}
async function findVenueByNormalizedName(norm, excludeUserId) {
    if (!norm)
        return null;
    const venues = await prisma_1.default.user.findMany({
        where: {
            role: ROLE,
            venueName: { not: null },
            ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
        },
        select: { id: true, venueName: true },
    });
    return venues.find((u) => normalizeVenueName(u.venueName) === norm) ?? null;
}
async function assertVenueNameIsUnique(venueName, excludeUserId) {
    const trimmed = String(venueName ?? "").trim();
    const norm = normalizeVenueName(trimmed);
    if (!norm)
        throw new Error("venueName is required");
    const existing = await findVenueByNormalizedName(norm, excludeUserId);
    if (existing) {
        throw new Error(`A venue named "${trimmed}" already exists`);
    }
}
const venueEventListSelect = {
    id: true,
    title: true,
    description: true,
    startDate: true,
    endDate: true,
    status: true,
    category: true,
    eventType: true,
    isVirtual: true,
    venueId: true,
};
function mapVenueEventsForAdmin(rows, fallbackVenueId) {
    return rows.map((e) => ({
        id: e.id,
        title: e.title,
        description: e.description,
        startDate: e.startDate.toISOString(),
        endDate: e.endDate.toISOString(),
        status: String(e.status),
        category: e.category ?? [],
        eventType: e.eventType ?? [],
        isVirtual: e.isVirtual,
        venueId: e.venueId ?? fallbackVenueId,
    }));
}
function spaceCapacityFromRow(row) {
    const r = row;
    for (const key of ["capacity", "maxCapacity", "seatingCapacity", "maxAttendees"]) {
        if (!(key in r))
            continue;
        const n = Number(r[key]);
        if (!Number.isNaN(n) && n > 0)
            return n;
    }
    return 0;
}
/** When maxCapacity / totalHalls are unset (or 0), derive from meetingSpaces JSON — mirrors public /venue UI. */
function inferFromMeetingSpaces(meetingSpaces) {
    if (!Array.isArray(meetingSpaces) || meetingSpaces.length === 0) {
        return { capacity: 0, halls: 0 };
    }
    let capacity = 0;
    for (const row of meetingSpaces) {
        if (row && typeof row === "object")
            capacity += spaceCapacityFromRow(row);
    }
    return { capacity, halls: meetingSpaces.length };
}
/** DB may store 0 while meetingSpaces holds real totals; public venue page treats 0 as missing. */
function resolveCapacityAndHalls(maxCapacity, totalHalls, meetingSpaces) {
    const inferred = inferFromMeetingSpaces(meetingSpaces);
    let cap = maxCapacity ?? 0;
    let halls = totalHalls ?? 0;
    if (!cap && inferred.capacity > 0)
        cap = inferred.capacity;
    if (!halls && inferred.halls > 0)
        halls = inferred.halls;
    return { maxCapacity: cap, totalHalls: halls };
}
async function syncLocationMasterFromVenue(input) {
    const countryName = String(input.venueCountry ?? "").trim();
    const stateName = String(input.venueState ?? "").trim();
    const cityName = String(input.venueCity ?? "").trim();
    if (!countryName)
        return;
    const normalizedCode = countryName.replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase() || "UNK";
    const country = await prisma_1.default.country.upsert({
        where: { name: countryName },
        update: {},
        create: {
            name: countryName,
            code: normalizedCode,
            timezone: "UTC",
            currency: "USD",
            isActive: true,
            isPermitted: false,
        },
    });
    if (stateName) {
        await prisma_1.default.state.upsert({
            where: { name_countryId: { name: stateName, countryId: country.id } },
            update: {},
            create: {
                name: stateName,
                countryId: country.id,
                isActive: true,
                isPermitted: false,
            },
        });
    }
    if (!cityName || !stateName)
        return;
    const city = await prisma_1.default.city.findFirst({
        where: {
            countryId: country.id,
            name: { equals: cityName, mode: "insensitive" },
        },
    });
    if (!city) {
        await prisma_1.default.city.create({
            data: {
                name: cityName,
                state: stateName,
                countryId: country.id,
                timezone: country.timezone || "UTC",
                isActive: true,
                isPermitted: false,
            },
        });
    }
}
async function listVenues(query) {
    const { page, limit, search, skip, sort, order } = (0, admin_response_1.parseListQuery)(query);
    const where = { role: ROLE };
    if (search) {
        where.OR = [
            { firstName: { contains: search, mode: "insensitive" } },
            { lastName: { contains: search, mode: "insensitive" } },
            { email: { contains: search, mode: "insensitive" } },
            { venueName: { contains: search, mode: "insensitive" } },
            { venueCity: { contains: search, mode: "insensitive" } },
        ];
    }
    const [items, total] = await Promise.all([
        prisma_1.default.user.findMany({
            where,
            skip,
            take: limit,
            orderBy: { [sort]: order },
            select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                avatar: true,
                phone: true,
                venueName: true,
                venueCity: true,
                venueState: true,
                venueCountry: true,
                venueAddress: true,
                venueWebsite: true,
                maxCapacity: true,
                totalHalls: true,
                averageRating: true,
                totalReviews: true,
                meetingSpaces: true,
                isVerified: true,
                totalEvents: true,
                isActive: true,
                createdAt: true,
                updatedAt: true,
                _count: { select: { venueEvents: true } },
                venueEvents: {
                    orderBy: { startDate: "desc" },
                    take: 8,
                    select: venueEventListSelect,
                },
            },
        }),
        prisma_1.default.user.count({ where }),
    ]);
    const data = items.map((u) => {
        const { maxCapacity, totalHalls } = resolveCapacityAndHalls(u.maxCapacity, u.totalHalls, u.meetingSpaces);
        return {
            id: u.id,
            name: u.venueName || `${u.firstName || ""} ${u.lastName || ""}`.trim(),
            firstName: u.firstName,
            lastName: u.lastName,
            email: u.email,
            logo: u.avatar ?? "",
            phone: u.phone,
            venueName: u.venueName,
            venueCity: u.venueCity,
            venueState: u.venueState,
            venueCountry: u.venueCountry,
            venueAddress: u.venueAddress,
            website: u.venueWebsite,
            maxCapacity,
            totalHalls,
            averageRating: u.averageRating ?? 0,
            totalReviews: u.totalReviews ?? 0,
            meetingSpaces: u.meetingSpaces,
            isVerified: u.isVerified,
            totalEvents: (u._count?.venueEvents ?? 0) || u.totalEvents || 0,
            isActive: u.isActive,
            createdAt: u.createdAt.toISOString(),
            updatedAt: u.updatedAt.toISOString(),
            events: mapVenueEventsForAdmin(u.venueEvents ?? [], u.id),
        };
    });
    return { data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}
async function getVenueById(id) {
    const user = await prisma_1.default.user.findFirst({
        where: { id, role: ROLE },
        select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            avatar: true,
            phone: true,
            venueName: true,
            venueCity: true,
            venueState: true,
            venueCountry: true,
            venueAddress: true,
            venueWebsite: true,
            venueEmail: true,
            venuePhone: true,
            venueZipCode: true,
            venueDescription: true,
            maxCapacity: true,
            totalHalls: true,
            averageRating: true,
            totalReviews: true,
            meetingSpaces: true,
            amenities: true,
            venueImages: true,
            isVerified: true,
            totalEvents: true,
            isActive: true,
            createdAt: true,
            updatedAt: true,
            _count: { select: { venueEvents: true } },
            venueEvents: {
                orderBy: { startDate: "desc" },
                take: 100,
                select: venueEventListSelect,
            },
        },
    });
    if (!user)
        return null;
    const { maxCapacity, totalHalls } = resolveCapacityAndHalls(user.maxCapacity, user.totalHalls, user.meetingSpaces);
    const venueEventsList = user.venueEvents ?? [];
    return {
        id: user.id,
        name: user.venueName || `${user.firstName || ""} ${user.lastName || ""}`.trim(),
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        logo: user.avatar ?? "",
        phone: user.phone,
        venueName: user.venueName,
        venueCity: user.venueCity,
        venueState: user.venueState,
        venueCountry: user.venueCountry,
        venueAddress: user.venueAddress,
        venueEmail: user.venueEmail,
        venuePhone: user.venuePhone,
        venueZipCode: user.venueZipCode,
        website: user.venueWebsite,
        description: user.venueDescription,
        maxCapacity,
        totalHalls,
        averageRating: user.averageRating ?? 0,
        totalReviews: user.totalReviews ?? 0,
        meetingSpaces: user.meetingSpaces,
        amenities: user.amenities ?? [],
        venueImages: user.venueImages ?? [],
        isVerified: user.isVerified,
        totalEvents: (user._count?.venueEvents ?? 0) || user.totalEvents || 0,
        isActive: user.isActive,
        createdAt: user.createdAt.toISOString(),
        updatedAt: user.updatedAt.toISOString(),
        events: mapVenueEventsForAdmin(venueEventsList, user.id),
    };
}
async function createVenue(body) {
    const email = String(body.email ?? "").trim().toLowerCase();
    if (!email)
        throw new Error("Email is required");
    const venueNameRaw = String(body.venueName ?? "").trim();
    if (!venueNameRaw)
        throw new Error("venueName is required");
    await assertVenueNameIsUnique(venueNameRaw);
    // Prevent duplicate email across any role to avoid unique constraint error
    const existing = await prisma_1.default.user.findFirst({ where: { email } });
    if (existing)
        throw new Error("Venue with this email already exists");
    const logo = body.logo != null
        ? String(body.logo).trim()
        : body.avatar != null
            ? String(body.avatar).trim()
            : body.venueImage != null
                ? String(body.venueImage).trim()
                : "";
    const venueImages = Array.isArray(body.venueImages)
        ? body.venueImages
            .map((v) => String(v ?? "").trim())
            .filter(Boolean)
        : [];
    if (logo && !venueImages.includes(logo)) {
        venueImages.unshift(logo);
    }
    const user = await prisma_1.default.user.create({
        data: {
            email,
            role: ROLE,
            firstName: String(body.firstName ?? body.venueName ?? "").trim() || "Venue",
            lastName: String(body.lastName ?? "").trim() || "",
            phone: body.phone != null ? String(body.phone) : null,
            venueName: venueNameRaw,
            venueCity: body.venueCity != null ? String(body.venueCity) : null,
            venueState: body.venueState != null ? String(body.venueState) : null,
            venueCountry: body.venueCountry != null ? String(body.venueCountry) : null,
            venueAddress: body.venueAddress != null ? String(body.venueAddress) : null,
            maxCapacity: body.maxCapacity != null ? Number(body.maxCapacity) : null,
            /** Off /venues until admin sets isVerified; account stays active for login. */
            isActive: body.isActive !== false,
            isVerified: body.isVerified === true,
            avatar: logo || null,
            venueImages,
        },
    });
    await syncLocationMasterFromVenue({
        venueCountry: body.venueCountry,
        venueState: body.venueState,
        venueCity: body.venueCity,
    });
    await (0, redis_1.invalidateVenueCaches)();
    return getVenueById(user.id);
}
async function updateVenue(id, body) {
    const existing = await prisma_1.default.user.findFirst({ where: { id, role: ROLE } });
    if (!existing)
        return null;
    if (body.venueName !== undefined) {
        const venueNameRaw = String(body.venueName).trim();
        if (!venueNameRaw)
            throw new Error("venueName cannot be empty");
        await assertVenueNameIsUnique(venueNameRaw, id);
    }
    const allowed = [
        "firstName", "lastName", "phone", "venueName", "venueCity", "venueState",
        "venueCountry", "venueAddress", "maxCapacity", "totalHalls", "isActive", "isVerified",
        "venueWebsite", "venueDescription", "amenities", "meetingSpaces",
    ];
    const data = {};
    for (const k of allowed) {
        if (body[k] !== undefined)
            data[k] = body[k];
    }
    if (body.website !== undefined)
        data.venueWebsite = body.website === "" ? null : String(body.website);
    if (body.description !== undefined) {
        data.venueDescription = body.description === "" ? null : String(body.description);
    }
    if (body.email !== undefined)
        data.email = String(body.email).trim().toLowerCase();
    const logoRaw = body.avatar != null
        ? String(body.avatar).trim()
        : body.logo != null
            ? String(body.logo).trim()
            : undefined;
    if (logoRaw !== undefined) {
        data.avatar = logoRaw || null;
    }
    if (body.venueImages !== undefined) {
        const imgs = Array.isArray(body.venueImages)
            ? body.venueImages.map((v) => String(v ?? "").trim()).filter(Boolean)
            : [];
        const avatar = Object.prototype.hasOwnProperty.call(data, "avatar")
            ? data.avatar
            : existing.avatar;
        if (avatar && !imgs.includes(avatar)) {
            imgs.unshift(avatar);
        }
        data.venueImages = imgs;
    }
    await prisma_1.default.user.update({ where: { id }, data: data });
    await syncLocationMasterFromVenue({
        venueCountry: data.venueCountry,
        venueState: data.venueState,
        venueCity: data.venueCity,
    });
    await (0, redis_1.invalidateVenueCaches)();
    return getVenueById(id);
}
async function bulkApproveVenues(ids) {
    const unique = [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))];
    if (unique.length === 0) {
        throw new Error("ids is required");
    }
    const result = await prisma_1.default.user.updateMany({
        where: { role: ROLE, id: { in: unique } },
        data: { isVerified: true, isActive: true },
    });
    await (0, redis_1.invalidateVenueCaches)();
    return { approvedCount: result.count };
}
async function deleteVenue(id) {
    const existing = await prisma_1.default.user.findFirst({ where: { id, role: ROLE } });
    if (!existing)
        return null;
    await prisma_1.default.user.delete({ where: { id } });
    await (0, redis_1.invalidateVenueCaches)();
    return { deleted: true };
}
async function bulkDeleteVenuesWithoutEvents(ids) {
    const unique = [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))];
    if (unique.length === 0) {
        throw new Error("ids is required");
    }
    const matched = await prisma_1.default.user.findMany({
        where: { role: ROLE, id: { in: unique } },
        select: {
            id: true,
            venueName: true,
            firstName: true,
            lastName: true,
            _count: { select: { venueEvents: true } },
        },
    });
    const deletableIds = [];
    const skippedVenues = [];
    for (const v of matched) {
        const eventCount = v._count?.venueEvents ?? 0;
        if (eventCount > 0) {
            skippedVenues.push({
                id: v.id,
                venueName: v.venueName || `${v.firstName || ""} ${v.lastName || ""}`.trim() || "Unnamed Venue",
                eventCount,
            });
        }
        else {
            deletableIds.push(v.id);
        }
    }
    let deletedCount = 0;
    if (deletableIds.length > 0) {
        const result = await prisma_1.default.user.deleteMany({
            where: {
                role: ROLE,
                id: { in: deletableIds },
                venueEvents: { none: {} },
            },
        });
        deletedCount = result.count;
        if (deletedCount > 0) {
            await (0, redis_1.invalidateVenueCaches)();
        }
    }
    return {
        deletedCount,
        skippedCount: skippedVenues.length,
        deletedIds: deletableIds,
        skippedVenues,
    };
}
async function sendVenueAccountEmail(input) {
    const venueId = String(input.venueId ?? "").trim();
    const venueEmail = String(input.venueEmail ?? "").trim().toLowerCase();
    if (!venueId && !venueEmail) {
        throw new Error("venueId or venueEmail is required");
    }
    const venue = await prisma_1.default.user.findFirst({
        where: {
            role: ROLE,
            ...(venueId ? { id: venueId } : {}),
            ...(venueEmail ? { email: venueEmail } : {}),
        },
        select: { id: true, email: true, firstName: true, venueName: true },
    });
    if (!venue?.email)
        throw new Error("Venue manager not found");
    const resetToken = (0, crypto_1.randomBytes)(32).toString("hex");
    const resetTokenExpiry = new Date(Date.now() + 15 * 60 * 1000);
    await prisma_1.default.user.update({
        where: { id: venue.id },
        data: { resetToken, resetTokenExpiry },
    });
    const base = (0, email_service_1.resolveFrontendBase)().replace(/\/$/, "");
    const resetPasswordUrl = `${base}/reset-password?token=${resetToken}&email=${encodeURIComponent(venue.email)}`;
    await (0, email_service_1.sendUserAccountAccessEmail)({
        toEmail: venue.email,
        firstName: venue.firstName || venue.venueName || "there",
        roleLabel: "Venue Manager",
        resetPasswordUrl,
    });
}
