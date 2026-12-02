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
exports.listEvents = listEvents;
exports.getFeaturedEvents = getFeaturedEvents;
exports.getEventByIdentifier = getEventByIdentifier;
exports.getCategoryStats = getCategoryStats;
exports.getEventStats = getEventStats;
exports.searchEntities = searchEntities;
exports.listRecentEvents = listRecentEvents;
exports.listVipEvents = listVipEvents;
exports.listEventLeads = listEventLeads;
exports.listEventAttendees = listEventAttendees;
exports.isAttendeeLeadType = isAttendeeLeadType;
exports.listInterestedEventsForUser = listInterestedEventsForUser;
exports.createEventLead = createEventLead;
exports.listEventExhibitors = listEventExhibitors;
exports.listEventStallBookRequests = listEventStallBookRequests;
exports.listEventSpeakers = listEventSpeakers;
exports.listSpeakerSessions = listSpeakerSessions;
exports.getEventBrochureAndDocuments = getEventBrochureAndDocuments;
exports.updateEventLayoutPlan = updateEventLayoutPlan;
exports.updateEventFields = updateEventFields;
exports.listEventSpaceCosts = listEventSpaceCosts;
exports.listExhibitionSpaces = listExhibitionSpaces;
exports.createExhibitionSpace = createExhibitionSpace;
exports.updateExhibitionSpace = updateExhibitionSpace;
exports.addExhibitorToEvent = addExhibitorToEvent;
exports.removeExhibitorFromEvent = removeExhibitorFromEvent;
exports.saveEvent = saveEvent;
exports.unsaveEvent = unsaveEvent;
exports.isEventSaved = isEventSaved;
exports.getEventPromotions = getEventPromotions;
exports.createPromotion = createPromotion;
exports.updateEventByOrganizer = updateEventByOrganizer;
exports.deleteEventByOrganizer = deleteEventByOrganizer;
const prisma_1 = __importDefault(require("../../config/prisma"));
const event_date_range_1 = require("../../utils/event-date-range");
const redis_1 = require("../../config/redis");
const event_schedule_1 = require("./event-schedule");
const public_profile_1 = require("../../utils/public-profile");
const profile_slug_1 = require("../../utils/profile-slug");
const profile_location_1 = require("../../utils/profile-location");
const event_fts_1 = require("./event-fts");
const event_ranking_1 = require("./event-ranking");
const search_analytics_service_1 = require("./search-analytics.service");
const statusMap = {
    PUBLISHED: "Approved",
    PENDING_APPROVAL: "Pending Review",
    DRAFT: "Draft",
    CANCELLED: "Flagged",
    REJECTED: "Rejected",
    COMPLETED: "Approved",
};
function trimOrganizerEventText(v) {
    if (v == null)
        return null;
    const s = String(v).trim();
    return s.length > 0 ? s : null;
}
const LIST_EVENTS_MAX_LIMIT = 500;
function parseCategoryFilter(category) {
    if (!category?.trim())
        return [];
    return category
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
}
function exploreTypeVariants(typeRaw) {
    const t = typeRaw.trim();
    if (!t)
        return [];
    const upper = t.toUpperCase();
    const variants = new Set([t, upper, t.toLowerCase()]);
    if (upper === "CONFERENCE" || t.toLowerCase() === "conference") {
        variants.add("Conference");
        variants.add("CONFERENCE");
    }
    else if (upper === "EXHIBITION" || t.toLowerCase() === "exhibition") {
        variants.add("Exhibition");
        variants.add("EXHIBITION");
    }
    else if (upper === "SEMINAR" || t.toLowerCase() === "seminar") {
        variants.add("Seminar");
        variants.add("SEMINAR");
    }
    else if (upper === "WORKSHOP" ||
        t.toLowerCase() === "workshop" ||
        t.toLowerCase() === "workshops") {
        variants.add("Workshop");
        variants.add("Workshops");
        variants.add("WORKSHOP");
    }
    return Array.from(variants);
}
function endOfUtcDay(isoDate) {
    const d = new Date(isoDate);
    if (Number.isNaN(d.getTime()))
        return d;
    d.setUTCHours(23, 59, 59, 999);
    return d;
}
async function listEvents(params) {
    const key = await (0, redis_1.eventsListCacheKey)({
        ...params,
        rankingVersion: event_ranking_1.RANKING_VERSION,
    });
    const result = await (0, redis_1.cached)(key, redis_1.CACHE_TTL.EVENTS_LIST, () => listEventsFromDb(params));
    const q = params.search?.trim() ?? "";
    if (q.length >= 2) {
        (0, search_analytics_service_1.recordSearchQuerySafe)({
            query: q,
            resultCount: result.pagination?.total ?? result.events.length,
            source: "events_list",
        });
    }
    return result;
}
async function listEventsFromDb(params) {
    const perfEnabled = process.env.EVENTS_LIST_PERF !== "0";
    const t0 = perfEnabled ? Date.now() : 0;
    let tAfterFilters = 0;
    let tFtsMs = 0;
    let tFindManyMs = 0;
    let tCountMs = 0;
    let tTransformMs = 0;
    const page = params.page && params.page > 0 ? params.page : 1;
    const rawLimit = params.limit && params.limit > 0 ? params.limit : 12;
    const limit = Math.min(rawLimit, LIST_EVENTS_MAX_LIMIT);
    const skip = (page - 1) * limit;
    const andParts = [(0, public_profile_1.publicPublishedEventWhere)()];
    const categories = parseCategoryFilter(params.category);
    if (categories.length === 1) {
        andParts.push({ category: { has: categories[0] } });
    }
    else if (categories.length > 1) {
        andParts.push({ category: { hasSome: categories } });
    }
    const search = params.search?.trim() ?? "";
    let ftsRelevance = null;
    if (search) {
        const tFts0 = perfEnabled ? Date.now() : 0;
        ftsRelevance = await (0, event_fts_1.fetchEventFtsRelevanceMap)(search, 2000);
        if (perfEnabled)
            tFtsMs = Date.now() - tFts0;
        if (ftsRelevance.size > 0) {
            andParts.push({ id: { in: Array.from(ftsRelevance.keys()) } });
        }
        else {
            // Fallback when FTS has no hits (or column not migrated yet)
            andParts.push({
                OR: [
                    { title: { contains: search, mode: "insensitive" } },
                    { description: { contains: search, mode: "insensitive" } },
                    { shortDescription: { contains: search, mode: "insensitive" } },
                    { tags: { has: search } },
                ],
            });
            ftsRelevance = null;
        }
    }
    if (params.location) {
        const location = params.location.trim();
        if (location) {
            andParts.push({
                OR: [
                    {
                        venue: {
                            OR: [
                                { venueCity: { contains: location, mode: "insensitive" } },
                                { venueState: { contains: location, mode: "insensitive" } },
                                { venueCountry: { contains: location, mode: "insensitive" } },
                            ],
                        },
                    },
                    { city: { contains: location, mode: "insensitive" } },
                ],
            });
        }
    }
    if (params.country) {
        const country = params.country.trim();
        if (country) {
            andParts.push({
                OR: [
                    { country: { contains: country, mode: "insensitive" } },
                    { venue: { venueCountry: { contains: country, mode: "insensitive" } } },
                ],
            });
        }
    }
    if (params.type) {
        const variants = exploreTypeVariants(params.type);
        if (variants.length > 0) {
            andParts.push({ eventType: { hasSome: variants } });
        }
    }
    if (params.startDate) {
        andParts.push({ startDate: { gte: new Date(params.startDate) } });
    }
    if (params.startDateTo) {
        andParts.push({ startDate: { lte: endOfUtcDay(params.startDateTo) } });
    }
    if (params.endDate) {
        andParts.push({ endDate: { lte: new Date(params.endDate) } });
    }
    // Calendar overlap window (preferred for /event from/to URL params)
    if (params.from) {
        andParts.push({ endDate: { gte: new Date(params.from) } });
    }
    if (params.to) {
        andParts.push({ startDate: { lte: endOfUtcDay(params.to) } });
    }
    if (params.featured) {
        andParts.push({ isFeatured: true });
    }
    if (params.verified) {
        andParts.push({ isVerified: true });
    }
    if (params.vip) {
        andParts.push({ isVIP: true });
    }
    if (params.planTier) {
        const tiers = params.planTier
            .split(",")
            .map((t) => t.trim().toLowerCase())
            .filter((t) => t === "free" || t === "silver" || t === "gold" || t === "platinum");
        if (tiers.length === 1) {
            andParts.push({ organizerPlanTier: tiers[0] });
        }
        else if (tiers.length > 1) {
            andParts.push({ organizerPlanTier: { in: tiers } });
        }
    }
    if (params.excludePast) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        andParts.push({ endDate: { gte: today } });
    }
    if (params.minRating != null && Number.isFinite(params.minRating) && params.minRating > 0) {
        andParts.push({ averageRating: { gte: params.minRating } });
    }
    const price = params.price?.trim().toLowerCase() ?? "";
    if (price === "free") {
        andParts.push({
            OR: [
                { ticketTypes: { none: { isActive: true } } },
                { ticketTypes: { some: { isActive: true, price: 0 } } },
            ],
        });
    }
    else if (price === "under-1000") {
        andParts.push({
            ticketTypes: { some: { isActive: true, price: { lt: 1000 } } },
        });
    }
    else if (price === "1000-5000") {
        andParts.push({
            AND: [
                { ticketTypes: { some: { isActive: true, price: { gte: 1000, lte: 5000 } } } },
                { ticketTypes: { none: { isActive: true, price: { lt: 1000 } } } },
            ],
        });
    }
    else if (price === "above-5000") {
        andParts.push({
            AND: [
                { ticketTypes: { some: { isActive: true, price: { gt: 5000 } } } },
                { ticketTypes: { none: { isActive: true, price: { lte: 5000 } } } },
            ],
        });
    }
    const where = { AND: andParts };
    if (perfEnabled)
        tAfterFilters = Date.now() - t0;
    const listInclude = {
        organizer: {
            select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                avatar: true,
            },
        },
        venue: {
            select: {
                id: true,
                venueName: true,
                venueCity: true,
                venueState: true,
                venueCountry: true,
                venueAddress: true,
            },
        },
        ticketTypes: {
            where: { isActive: true },
            select: {
                id: true,
                name: true,
                price: true,
                quantity: true,
            },
            orderBy: { price: "asc" },
            take: 1,
        },
        // attendees + totalReviews use denormalized Event columns (same as organizer/venue cards).
        // Only followersCount still needs a live relation count.
        _count: {
            select: {
                savedEvents: true,
            },
        },
        savedEvents: {
            orderBy: { savedAt: "desc" },
            take: 3,
            select: {
                user: {
                    select: {
                        id: true,
                        firstName: true,
                        lastName: true,
                        avatar: true,
                    },
                },
            },
        },
        leads: params.userId
            ? {
                where: {
                    userId: params.userId,
                },
                select: {
                    type: true,
                },
            }
            : false,
    };
    // Ranked listing: hard tier order (platinum → gold → silver → free), then nearest start, then score.
    // Search path adds live FTS relevance into finalScore; browse uses precomputed rankScore only.
    if (params.sort === "ranked") {
        const tSlim0 = perfEnabled ? Date.now() : 0;
        const slimRows = await prisma_1.default.event.findMany({
            where,
            select: {
                id: true,
                startDate: true,
                organizerPlanTier: true,
                searchStats: true,
            },
        });
        const tSlimMs = perfEnabled ? Date.now() - tSlim0 : 0;
        const ranked = (0, event_fts_1.sortRankedCandidates)(slimRows.map((row) => {
            const relevanceScore = ftsRelevance && ftsRelevance.size > 0 ? ftsRelevance.get(row.id) ?? 0 : 0;
            const stats = row.searchStats;
            const baseRankScore = typeof stats?.rankScore === "number" ? stats.rankScore : 0;
            return {
                id: row.id,
                startDate: row.startDate,
                planTierRank: (0, event_fts_1.planTierSortRank)(row.organizerPlanTier),
                baseRankScore,
                relevanceScore,
                finalScore: (0, event_fts_1.finalScoreWithRelevance)(baseRankScore, relevanceScore),
            };
        }));
        const total = ranked.length;
        const pageIds = ranked.slice(skip, skip + limit).map((r) => r.id);
        const scoreById = new Map(ranked.map((r) => [r.id, r]));
        const tHydrate0 = perfEnabled ? Date.now() : 0;
        const events = pageIds.length === 0
            ? []
            : await prisma_1.default.event.findMany({
                where: { id: { in: pageIds } },
                omit: { description: true },
                include: listInclude,
            });
        if (perfEnabled)
            tFindManyMs = Date.now() - tHydrate0;
        const byId = new Map(events.map((e) => [e.id, e]));
        const ordered = pageIds.map((id) => byId.get(id)).filter(Boolean);
        const tTx0 = perfEnabled ? Date.now() : 0;
        const transformedEvents = ordered.map((event) => {
            const scored = scoreById.get(event.id);
            return {
                ...transformListEvent(event),
                ranking: scored
                    ? {
                        version: event_ranking_1.RANKING_VERSION,
                        score: scored.finalScore,
                        relevance: scored.relevanceScore,
                        base: scored.baseRankScore,
                        planTierRank: scored.planTierRank,
                    }
                    : undefined,
            };
        });
        if (perfEnabled)
            tTransformMs = Date.now() - tTx0;
        if (perfEnabled) {
            // eslint-disable-next-line no-console
            console.info(`[events.list] sort=ranked page=${page} limit=${limit} filters=${tAfterFilters}ms fts=${tFtsMs}ms slim=${tSlimMs}ms hydrate=${tFindManyMs}ms transform=${tTransformMs}ms total=${Date.now() - t0}ms rows=${transformedEvents.length}/${total}`);
        }
        return {
            events: transformedEvents,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit) || 1,
                hasNextPage: page * limit < total,
                hasPreviousPage: page > 1,
            },
        };
    }
    let orderBy = {};
    switch (params.sort) {
        case "oldest":
            orderBy = { createdAt: "asc" };
            break;
        case "soonest":
            orderBy = { startDate: "asc" };
            break;
        case "popular":
            orderBy = { currentAttendees: "desc" };
            break;
        case "featured":
            orderBy = [{ isFeatured: "desc" }, { createdAt: "desc" }];
            break;
        case "verified":
            orderBy = [{ isVerified: "desc" }, { createdAt: "desc" }];
            break;
        case "newest":
        default:
            orderBy = { createdAt: "desc" };
    }
    /**
     * Two-phase list (measured faster than single findMany+include on Neon):
     * 1) page ids + count in parallel (heavy WHERE, no relation fan-out)
     * 2) hydrate only those ids with includes (_count / tickets / preview)
     */
    let tPhase1Ms = 0;
    let tHydrateMs = 0;
    const tPhase1Start = perfEnabled ? Date.now() : 0;
    const pageIdPromise = (async () => {
        const t = perfEnabled ? Date.now() : 0;
        const rows = await prisma_1.default.event.findMany({
            where,
            select: { id: true },
            orderBy,
            skip,
            take: limit,
        });
        if (perfEnabled)
            tFindManyMs = Date.now() - t;
        return rows;
    })();
    const countPromise = (async () => {
        const t = perfEnabled ? Date.now() : 0;
        const n = await prisma_1.default.event.count({ where });
        if (perfEnabled)
            tCountMs = Date.now() - t;
        return n;
    })();
    const [pageIdRows, total] = await Promise.all([pageIdPromise, countPromise]);
    if (perfEnabled)
        tPhase1Ms = Date.now() - tPhase1Start;
    const pageIds = pageIdRows.map((r) => r.id);
    const tHydrate0 = perfEnabled ? Date.now() : 0;
    const eventsUnordered = pageIds.length === 0
        ? []
        : await prisma_1.default.event.findMany({
            where: { id: { in: pageIds } },
            omit: { description: true },
            include: listInclude,
        });
    if (perfEnabled)
        tHydrateMs = Date.now() - tHydrate0;
    const byId = new Map(eventsUnordered.map((e) => [e.id, e]));
    const events = pageIds.map((id) => byId.get(id)).filter(Boolean);
    const tTx0 = perfEnabled ? Date.now() : 0;
    const transformedEvents = events.map((event) => transformListEvent(event));
    if (perfEnabled)
        tTransformMs = Date.now() - tTx0;
    if (perfEnabled) {
        // eslint-disable-next-line no-console
        console.info(`[events.list] sort=${params.sort ?? "newest"} page=${page} limit=${limit} filters=${tAfterFilters}ms fts=${tFtsMs}ms ids=${tFindManyMs}ms count=${tCountMs}ms phase1=${tPhase1Ms}ms hydrate=${tHydrateMs}ms transform=${tTransformMs}ms total=${Date.now() - t0}ms rows=${transformedEvents.length}/${total}`);
    }
    return {
        events: transformedEvents,
        pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
            hasNextPage: page * limit < total,
            hasPreviousPage: page > 1,
        },
    };
}
function transformListEvent(event) {
    const cheapestTicket = event.ticketTypes[0]?.price || 0;
    const leadType = event.leads?.[0]?.type ?? null;
    const isVisited = leadType === "attendee";
    const isExhibiting = leadType === "exhibitor";
    return {
        id: event.id,
        title: event.title,
        leadType,
        isVisited,
        isExhibiting,
        /** Full body omitted at DB layer for listing — cards use short text only. */
        description: event.shortDescription ?? "",
        shortDescription: event.shortDescription,
        subTitle: event.subTitle ?? null,
        edition: event.edition,
        slug: event.slug,
        startDate: event.startDate.toISOString(),
        endDate: event.endDate.toISOString(),
        timezone: event.timezone,
        location: event.venue?.venueName || "Virtual Event",
        city: event.venue?.venueCity || "",
        state: event.venue?.venueState || "",
        country: event.venue?.venueCountry || "",
        address: event.venue?.venueAddress || "",
        venue: event.venue
            ? {
                venueName: event.venue.venueName,
                venueCity: event.venue.venueCity,
                venueState: event.venue.venueState,
                venueCountry: event.venue.venueCountry,
                venueAddress: event.venue.venueAddress,
            }
            : null,
        isVirtual: event.isVirtual,
        virtualLink: event.virtualLink,
        status: statusMap[event.status] || "Pending Review",
        category: event.category || [],
        tags: event.tags || [],
        eventType: event.eventType || [],
        isFeatured: event.isFeatured,
        isVIP: event.isVIP,
        isVerified: event.isVerified || false,
        verifiedAt: event.verifiedAt?.toISOString() ?? null,
        verifiedBy: event.verifiedBy || "",
        verifiedBadgeImage: event.verifiedBadgeImage ?? null,
        attendees: event.currentAttendees ?? event._count?.registrations ?? 0,
        totalReviews: event.totalReviews ?? event._count?.reviews ?? 0,
        followersCount: event._count?.savedEvents ?? 0,
        followerPreview: Array.isArray(event.savedEvents)
            ? event.savedEvents.map((se) => ({
                id: se.user.id,
                firstName: se.user.firstName,
                lastName: se.user.lastName,
                avatar: se.user.avatar ?? null,
            }))
            : [],
        averageRating: Number(event.averageRating ?? 0),
        cheapestTicket,
        currency: event.currency,
        images: event.images,
        videos: event.videos ?? [],
        bannerImage: event.bannerImage,
        vipImage: event.vipImage ?? null,
        thumbnailImage: event.thumbnailImage,
        youtubeVideoUrl: event.youtubeVideoUrl ?? null,
        organizerPlanTier: event.organizerPlanTier ?? "free",
        organizer: {
            id: event.organizer.id,
            name: `${event.organizer.firstName} ${event.organizer.lastName}`.trim(),
            email: event.organizer.email,
            avatar: event.organizer.avatar,
        },
        createdAt: event.createdAt.toISOString(),
        updatedAt: event.updatedAt.toISOString(),
    };
}
// Featured events — same venue/location shape as listEvents so home cards get city/country.
async function getFeaturedEvents() {
    return (0, redis_1.cached)(redis_1.CACHE_KEYS.eventsFeatured(), redis_1.CACHE_TTL.EVENTS_FEATURED, getFeaturedEventsFromDb);
}
async function getFeaturedEventsFromDb() {
    const events = await prisma_1.default.event.findMany({
        where: {
            AND: [{ isFeatured: true }, (0, public_profile_1.publicPublishedEventWhere)()],
        },
        include: {
            venue: {
                select: {
                    venueName: true,
                    venueCity: true,
                    venueState: true,
                    venueCountry: true,
                    venueAddress: true,
                },
            },
        },
        orderBy: { startDate: "asc" },
    });
    return events.map((event) => ({
        id: event.id,
        title: event.title,
        slug: event.slug,
        startDate: event.startDate.toISOString(),
        endDate: event.endDate.toISOString(),
        bannerImage: event.bannerImage,
        images: event.images,
        edition: event.edition,
        tags: event.tags,
        eventType: event.eventType,
        categories: event.category,
        averageRating: event.averageRating,
        totalReviews: event.totalReviews,
        venue: event.venue
            ? {
                venueName: event.venue.venueName,
                venueAddress: event.venue.venueAddress,
                venueCity: event.venue.venueCity,
                venueCountry: event.venue.venueCountry,
            }
            : null,
        isVirtual: event.isVirtual,
    }));
}
// Event detail helpers (PostgreSQL: id is uuid; lookup by id or slug/title)
function isEventIdUuid(s) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.trim());
}
function generateSlug(title) {
    return title
        .toLowerCase()
        .trim()
        .replace(/\s+/g, "-")
        .replace(/[^\w\-]+/g, "")
        .replace(/\-\-+/g, "-")
        .replace(/^-+/, "")
        .replace(/-+$/, "");
}
async function getEventByIdentifier(id, viewerUserId) {
    if (!id?.trim()) {
        throw new Error("Invalid event identifier");
    }
    if (viewerUserId) {
        return getEventByIdentifierFromDb(id, viewerUserId);
    }
    const key = redis_1.CACHE_KEYS.eventDetail(id);
    return (0, redis_1.cached)(key, redis_1.CACHE_TTL.EVENT_DETAIL, () => getEventByIdentifierFromDb(id, null));
}
async function getEventByIdentifierFromDb(id, viewerUserId) {
    const trimmed = id.trim();
    const include = {
        organizer: {
            select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                avatar: true,
                organizationName: true,
                company: true,
                headquarters: true,
                location: true,
                organizerCountry: true,
                organizerState: true,
                organizerCity: true,
                description: true,
                phone: true,
                totalEvents: true,
                averageRating: true,
                totalReviews: true,
                createdAt: true,
                isActive: true,
                isVerified: true,
                profileVisibility: true,
            },
        },
        venue: true,
        leads: true,
        ticketTypes: {
            where: { isActive: true },
            orderBy: { price: "asc" },
        },
        speakerSessions: {
            include: {
                speaker: {
                    select: {
                        id: true,
                        firstName: true,
                        lastName: true,
                        avatar: true,
                        bio: true,
                        company: true,
                        jobTitle: true,
                        isActive: true,
                        profileVisibility: true,
                    },
                },
            },
            orderBy: { startTime: "asc" },
        },
        exhibitionSpaces: { where: { isAvailable: true } },
        _count: { select: { registrations: true, reviews: true } },
    };
    let event = null;
    if (isEventIdUuid(trimmed)) {
        event = await prisma_1.default.event.findUnique({
            where: { id: trimmed },
            include,
        });
    }
    if (!event) {
        event = await prisma_1.default.event.findUnique({
            where: { slug: trimmed },
            include,
        });
    }
    const slugOrTitle = trimmed.replace(/-/g, " ").trim();
    if (!event) {
        event = await prisma_1.default.event.findFirst({
            where: {
                OR: [
                    { slug: { contains: slugOrTitle, mode: "insensitive" } },
                    { title: { equals: slugOrTitle, mode: "insensitive" } },
                    { title: { contains: slugOrTitle, mode: "insensitive" } },
                ],
            },
            include,
        });
    }
    if (!event) {
        return null;
    }
    if (!(0, public_profile_1.canBypassEventPrivacy)(viewerUserId ?? undefined, {
        organizerId: event.organizerId,
        venueId: event.venueId,
    }) &&
        !(0, public_profile_1.isEventPubliclyVisible)({
            organizerId: event.organizerId,
            venueId: event.venueId,
            organizer: event.organizer,
            venue: event.venue,
        })) {
        return null;
    }
    const availableTickets = event.ticketTypes?.reduce((total, ticket) => total + (ticket.quantity - ticket.sold), 0) ?? 0;
    const slug = event.slug || generateSlug(event.title);
    // Map venue to frontend shape: keep address/geo fields for public event pages + dashboard extras.
    // (Previously we only sent `company`/`bio`/joined `location`, so `venueAddress` was missing and UIs showed "Location TBA".)
    const venue = event.venue
        ? {
            id: event.venue.id,
            venueName: event.venue.venueName,
            venueAddress: event.venue.venueAddress,
            venueCity: event.venue.venueCity,
            venueState: event.venue.venueState,
            venueCountry: event.venue.venueCountry,
            venueZipCode: event.venue.venueZipCode,
            venuePhone: event.venue.venuePhone,
            venueEmail: event.venue.venueEmail,
            venueWebsite: event.venue.venueWebsite,
            venueDescription: event.venue.venueDescription,
            organizationName: event.venue.organizationName,
            latitude: event.venue.latitude,
            longitude: event.venue.longitude,
            amenities: event.venue.amenities ?? [],
            venueImages: event.venue.venueImages ?? [],
            company: event.venue.company ?? event.venue.organizationName ?? event.venue.venueName ?? "",
            bio: event.venue.bio ?? event.venue.venueDescription ?? "",
            location: ([event.venue.venueAddress, event.venue.venueCity, event.venue.venueState, event.venue.venueCountry]
                .filter(Boolean)
                .join(", ") ||
                event.venue.location) ??
                "",
            website: event.venue.venueWebsite ?? event.venue.website ?? "",
        }
        : null;
    // Match GET /organizers/:id — User.totalEvents/activeEvents are often stale; counts must come from Event rows.
    let organizerEventCounts = null;
    if (event.organizerId && event.organizer) {
        const [allEv, publishedEv] = await Promise.all([
            prisma_1.default.event.aggregate({
                where: { organizerId: event.organizerId },
                _count: { id: true },
            }),
            prisma_1.default.event.aggregate({
                where: { organizerId: event.organizerId, status: "PUBLISHED" },
                _count: { id: true },
            }),
        ]);
        organizerEventCounts = {
            totalEvents: allEv._count.id,
            activeEvents: publishedEv._count.id,
        };
    }
    const organizerPublic = event.organizer
        ? {
            ...event.organizer,
            publicSlug: (0, profile_slug_1.getPublicProfileSlug)({
                role: "ORGANIZER",
                firstName: event.organizer.firstName,
                lastName: event.organizer.lastName,
                organizationName: event.organizer.organizationName,
                company: event.organizer.company,
            }, "ORGANIZER"),
            ...(organizerEventCounts && {
                totalEvents: organizerEventCounts.totalEvents,
                activeEvents: organizerEventCounts.activeEvents,
            }),
        }
        : null;
    const data = {
        ...event,
        title: event.title || "Untitled Event",
        description: event.description || event.shortDescription || "",
        subTitle: event.subTitle ?? null,
        edition: event.edition || null,
        availableTickets,
        isAvailable: availableTickets > 0 && new Date() < event.registrationEnd,
        registrationCount: event._count?.registrations ?? 0,
        reviewCount: event._count?.reviews ?? 0,
        layoutPlan: event.layoutPlan,
        slug,
        venue,
        ...(organizerPublic ? { organizer: organizerPublic } : {}),
        metadata: {
            title: event.title,
            description: event.description || event.shortDescription,
            image: event.bannerImage || event.images?.[0] || null,
            tags: event.tags || [],
            category: event.category || "General",
        },
    };
    const bypassAgenda = (0, public_profile_1.canBypassEventPrivacy)(viewerUserId ?? undefined, {
        organizerId: event.organizerId,
        venueId: event.venueId,
    });
    if (!bypassAgenda && Array.isArray(data.speakerSessions)) {
        data.speakerSessions = data.speakerSessions.filter((row) => {
            const sp = row?.speaker;
            return sp && sp.isActive !== false && sp.profileVisibility !== "private";
        });
    }
    return data;
}
// Events stats (categories only, matching ?stats=true behavior)
const ALL_CATEGORIES = [
    "Education & Training",
    "Medical & Pharma",
    "IT & Technology",
    "Banking & Finance",
    "Business Services",
    "Industrial Engineering",
    "Building & Construction",
    "Power & Energy",
    "Entertainment & Media",
    "Wellness, Health & Fitness",
    "Science & Research",
    "Environment & Waste",
    "Agriculture & Forestry",
    "Food & Beverages",
    "Logistics & Transportation",
    "Electric & Electronics",
    "Arts & Crafts",
    "Auto & Automotive",
    "Home & Office",
    "Security & Defense",
    "Fashion & Beauty",
    "Travel & Tourism",
    "Telecommunication",
    "Apparel & Clothing",
    "Animals & Pets",
    "Baby, Kids & Maternity",
    "Hospitality",
    "Packing & Packaging",
    "Miscellaneous",
];
async function getCategoryStats() {
    const categoryCounts = await Promise.all(ALL_CATEGORIES.map(async (category) => {
        const count = await prisma_1.default.event.count({
            where: {
                AND: [(0, public_profile_1.publicPublishedEventWhere)(), { category: { has: category } }],
            },
        });
        return { category, count };
    }));
    const filteredCounts = categoryCounts.filter((item) => item.count > 0);
    return {
        categories: filteredCounts,
        totalCategories: filteredCounts.length,
    };
}
async function getEventStats(options) {
    const includeCategories = options.includeCategories ?? true;
    const includeCities = options.includeCities ?? false;
    const includeCountries = options.includeCountries ?? false;
    const includeKey = [
        includeCategories ? "categories" : null,
        includeCities ? "cities" : null,
        includeCountries ? "countries" : null,
    ]
        .filter(Boolean)
        .join(",");
    const key = await (0, redis_1.eventsStatsCacheKey)(includeKey || "none");
    return (0, redis_1.cached)(key, redis_1.CACHE_TTL.EVENTS_STATS, () => getEventStatsFromDb({ includeCategories, includeCities, includeCountries }));
}
async function getEventStatsFromDb(options) {
    const { includeCategories, includeCities, includeCountries } = options;
    const result = {
        success: true,
    };
    if (includeCategories) {
        const { categories, totalCategories } = await getCategoryStats();
        result.categories = categories.sort((a, b) => b.count - a.count);
        result.totalCategories = totalCategories;
    }
    if (includeCities) {
        const cityRows = await prisma_1.default.city.findMany({
            where: { isActive: true },
            orderBy: { name: "asc" },
            select: { name: true },
        });
        const cityCounts = await Promise.all(cityRows.map(async (cityRow) => {
            const city = cityRow.name;
            const count = await prisma_1.default.event.count({
                where: {
                    AND: [
                        (0, public_profile_1.publicPublishedEventWhere)(),
                        {
                            venue: {
                                is: {
                                    AND: [
                                        (0, public_profile_1.activePublicProfileUserWhere)(),
                                        { venueCity: { contains: city, mode: "insensitive" } },
                                    ],
                                },
                            },
                        },
                    ],
                },
            });
            return { city, count };
        }));
        const filteredCities = cityCounts.filter((item) => item.count > 0).sort((a, b) => b.count - a.count);
        result.cities = filteredCities;
        result.totalCities = filteredCities.length;
    }
    if (includeCountries) {
        const countryRows = await prisma_1.default.country.findMany({
            where: { isActive: true },
            orderBy: { name: "asc" },
            select: { name: true, code: true },
        });
        const countryCounts = await Promise.all(countryRows.map(async (countryRow) => {
            const country = countryRow.name;
            const count = await prisma_1.default.event.count({
                where: {
                    status: "PUBLISHED",
                    isPublic: true,
                    venue: {
                        OR: [
                            {
                                venueCountry: {
                                    contains: countryRow.name,
                                    mode: "insensitive",
                                },
                            },
                            {
                                venueCountry: {
                                    contains: countryRow.code,
                                    mode: "insensitive",
                                },
                            },
                        ],
                    },
                },
            });
            return { country, count };
        }));
        const filteredCountries = countryCounts.filter((item) => item.count > 0).sort((a, b) => b.count - a.count);
        result.countries = filteredCountries;
        result.totalCountries = filteredCountries.length;
    }
    return result;
}
// Search service – mirrors app/api/search/route.ts
async function searchEntities(query, limit = 5) {
    const trimmed = query.trim();
    if (!trimmed || trimmed.length < 2) {
        return {
            events: [],
            venues: [],
            speakers: [],
            allResults: [],
        };
    }
    const key = await (0, redis_1.searchCacheKey)(trimmed, limit);
    const result = await (0, redis_1.cached)(key, redis_1.CACHE_TTL.SEARCH, () => searchEntitiesFromDb(trimmed, limit));
    (0, search_analytics_service_1.recordSearchQuerySafe)({
        query: trimmed,
        resultCount: result.events?.length ?? 0,
        source: "navbar",
    });
    return result;
}
async function searchEntitiesFromDb(trimmed, limit) {
    const ftsEventsPromise = (0, event_fts_1.searchPublishedEventsByFts)(trimmed, limit);
    const [ftsEvents, venues, speakers] = await Promise.all([
        ftsEventsPromise,
        prisma_1.default.user.findMany({
            where: {
                role: "VENUE_MANAGER",
                venueName: { contains: trimmed, mode: "insensitive" },
                isVerified: true,
                NOT: { profileVisibility: "private" },
            },
            select: {
                id: true,
                venueName: true,
                venueCity: true,
                venueCountry: true,
            },
            take: limit,
        }),
        prisma_1.default.user.findMany({
            where: {
                role: "SPEAKER",
                OR: [
                    { firstName: { contains: trimmed, mode: "insensitive" } },
                    { lastName: { contains: trimmed, mode: "insensitive" } },
                ],
                ...(0, public_profile_1.activePublicProfileUserWhere)(),
            },
            select: {
                id: true,
                firstName: true,
                lastName: true,
            },
            take: limit,
        }),
    ]);
    let eventResults;
    if (ftsEvents && ftsEvents.length > 0) {
        eventResults = ftsEvents.map((event) => ({
            id: event.id,
            title: event.title,
            slug: event.slug,
            startDate: event.startDate,
            isVIP: event.isVIP,
            isFeatured: event.isFeatured,
            venue: event.venueCity || event.venueCountry
                ? { venueCity: event.venueCity, venueCountry: event.venueCountry }
                : null,
            type: "event",
        }));
    }
    else if (ftsEvents === null) {
        // FTS unavailable — ILIKE title fallback
        const events = await prisma_1.default.event.findMany({
            where: {
                AND: [
                    (0, public_profile_1.publicPublishedEventWhere)(),
                    { title: { contains: trimmed, mode: "insensitive" } },
                ],
            },
            select: {
                id: true,
                title: true,
                slug: true,
                startDate: true,
                isVIP: true,
                isFeatured: true,
                venue: {
                    select: {
                        venueCity: true,
                        venueCountry: true,
                    },
                },
            },
            orderBy: { startDate: "asc" },
            take: limit,
        });
        eventResults = events.map((event) => ({
            id: event.id,
            title: event.title,
            slug: event.slug,
            startDate: event.startDate,
            isVIP: event.isVIP,
            isFeatured: event.isFeatured,
            venue: event.venue,
            type: "event",
        }));
    }
    else {
        eventResults = [];
    }
    const venueResults = venues.map((venue) => ({
        id: venue.id,
        venueName: venue.venueName,
        location: [venue.venueCity, venue.venueCountry].filter(Boolean).join(", "),
        type: "venue",
    }));
    const speakerResults = speakers.map((speaker) => ({
        id: speaker.id,
        displayName: `${speaker.firstName} ${speaker.lastName}`,
        type: "speaker",
    }));
    const allResults = [
        ...eventResults.map((e) => ({ ...e, resultType: "event" })),
        ...venueResults.map((v) => ({ ...v, resultType: "venue" })),
        ...speakerResults.map((s) => ({ ...s, resultType: "speaker" })),
    ];
    return {
        events: eventResults,
        venues: venueResults,
        speakers: speakerResults,
        allResults,
    };
}
// Simple helpers for additional event endpoints
async function listRecentEvents(limit = 10) {
    const result = await listEvents({
        page: 1,
        limit,
        sort: "newest",
    });
    return result.events;
}
async function listVipEvents(limit = 10) {
    return (0, redis_1.cached)(redis_1.CACHE_KEYS.eventsVip(), redis_1.CACHE_TTL.EVENTS_VIP, async () => {
        const result = await listEventsFromDb({
            page: 1,
            limit,
            sort: "newest",
            vip: true,
        });
        return result.events;
    });
}
// ----- Event sub-resources (leads, exhibitors, speakers, brochure, layout, space-costs) -----
async function listEventLeads(eventId) {
    const leads = await prisma_1.default.eventLead.findMany({
        where: { eventId },
        include: {
            user: {
                select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    email: true,
                    phone: true,
                    company: true,
                    jobTitle: true,
                    avatar: true,
                },
            },
            event: {
                select: {
                    id: true,
                    title: true,
                    startDate: true,
                    images: true,
                },
            },
        },
        orderBy: { createdAt: "desc" },
    });
    return leads;
}
/** List only attendee-type leads for an event (for Attendees Management dashboard). */
async function listEventAttendees(eventId) {
    const leads = await prisma_1.default.eventLead.findMany({
        where: { eventId, type: "attendee", userId: { not: null } },
        include: {
            user: {
                select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    email: true,
                    phone: true,
                    company: true,
                    jobTitle: true,
                    avatar: true,
                    role: true,
                    profileCity: true,
                    profileState: true,
                    profileCountry: true,
                    organizerCity: true,
                    organizerState: true,
                    organizerCountry: true,
                    location: true,
                    headquarters: true,
                },
            },
            event: {
                select: {
                    id: true,
                    title: true,
                    startDate: true,
                    images: true,
                },
            },
        },
        orderBy: { createdAt: "desc" },
    });
    return leads.map((lead) => ({
        id: lead.id,
        status: lead.status ?? "NEW",
        notes: lead.notes ?? undefined,
        createdAt: lead.createdAt.toISOString(),
        user: lead.user
            ? (() => {
                const loc = (0, profile_location_1.resolveUserCityCountry)(lead.user);
                return {
                    id: lead.user.id,
                    firstName: lead.user.firstName,
                    lastName: lead.user.lastName,
                    email: lead.user.email,
                    phone: lead.user.phone ?? undefined,
                    company: lead.user.company ?? undefined,
                    jobTitle: lead.user.jobTitle ?? undefined,
                    avatar: lead.user.avatar ?? undefined,
                    profileCity: lead.user.profileCity ?? undefined,
                    profileCountry: lead.user.profileCountry ?? undefined,
                    city: loc.city || undefined,
                    country: loc.country || undefined,
                    locationDisplay: loc.display || undefined,
                };
            })()
            : null,
        event: lead.event
            ? {
                id: lead.event.id,
                title: lead.event.title,
                startDate: lead.event.startDate instanceof Date ? lead.event.startDate.toISOString() : lead.event.startDate,
                images: lead.event.images ?? [],
            }
            : null,
    }));
}
const ATTENDEE_LEAD_TYPES = new Set(["attendee", "visitor", "visit", "guest"]);
function isAttendeeLeadType(type) {
    return ATTENDEE_LEAD_TYPES.has(String(type || "").toLowerCase().trim());
}
const interestedEventInclude = {
    ticketTypes: true,
    venue: true,
    organizer: true,
};
/** Saved events + visit (attendee) leads for visitor dashboard “interested events”. */
async function listInterestedEventsForUser(userId) {
    const [saved, visitLeads] = await Promise.all([
        prisma_1.default.savedEvent.findMany({
            where: { userId },
            include: { event: { include: interestedEventInclude } },
            orderBy: { savedAt: "desc" },
        }),
        prisma_1.default.eventLead.findMany({
            where: {
                userId,
                eventId: { not: null },
                type: { in: ["attendee", "visitor", "visit", "guest", "ATTENDEE", "VISITOR"] },
            },
            include: { event: { include: interestedEventInclude } },
            orderBy: { createdAt: "desc" },
        }),
    ]);
    const byEventId = new Map();
    for (const row of saved) {
        if (!row.event)
            continue;
        byEventId.set(row.event.id, { event: row.event, sortAt: row.savedAt });
    }
    for (const lead of visitLeads) {
        if (!lead.event?.id)
            continue;
        if (!byEventId.has(lead.event.id)) {
            byEventId.set(lead.event.id, {
                event: lead.event,
                sortAt: lead.createdAt,
                leadMeta: { leadId: lead.id, leadType: "visitor" },
            });
        }
    }
    return Array.from(byEventId.values())
        .sort((a, b) => b.sortAt.getTime() - a.sortAt.getTime())
        .map(({ event, leadMeta }) => ({ event, leadMeta }));
}
// Create or reuse an event lead (user interest in event)
async function createEventLead(args) {
    const { eventId, userId, type } = args;
    const normalizedType = isAttendeeLeadType(type) ? "attendee" : String(type || "").trim();
    const event = await prisma_1.default.event.findUnique({
        where: { id: eventId },
        select: { id: true },
    });
    if (!event) {
        return { error: "EVENT_NOT_FOUND" };
    }
    const user = await prisma_1.default.user.findUnique({
        where: { id: userId },
        select: { id: true },
    });
    if (!user) {
        return { error: "USER_NOT_FOUND" };
    }
    const existing = await prisma_1.default.eventLead.findFirst({
        where: {
            eventId,
            userId,
            ...(isAttendeeLeadType(normalizedType)
                ? { type: { in: ["attendee", "visitor", "visit", "guest", "ATTENDEE", "VISITOR"] } }
                : { type: normalizedType }),
        },
    });
    if (existing) {
        if (isAttendeeLeadType(normalizedType)) {
            await saveEvent(userId, eventId);
        }
        return {
            success: true,
            alreadyExists: true,
            lead: existing,
            message: "Interest already recorded",
        };
    }
    const lead = await prisma_1.default.eventLead.create({
        data: {
            eventId,
            userId,
            type: normalizedType,
            status: "NEW",
        },
    });
    if (isAttendeeLeadType(normalizedType)) {
        await saveEvent(userId, eventId);
    }
    const { leadTypeToConversionKind, recordPromotionConversion } = await Promise.resolve().then(() => __importStar(require("./promotion-metrics.service")));
    const conversionKind = leadTypeToConversionKind(normalizedType);
    if (conversionKind) {
        await recordPromotionConversion(eventId, conversionKind).catch(() => { });
    }
    return {
        success: true,
        lead,
        message: "Interest recorded successfully",
    };
}
async function listEventExhibitors(eventId) {
    const booths = await prisma_1.default.exhibitorBooth.findMany({
        where: { eventId },
        include: {
            exhibitor: {
                select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    email: true,
                    phone: true,
                    avatar: true,
                    company: true,
                    organizationName: true,
                    jobTitle: true,
                    role: true,
                    profileCity: true,
                    profileState: true,
                    profileCountry: true,
                    organizerCity: true,
                    organizerState: true,
                    organizerCountry: true,
                    location: true,
                    headquarters: true,
                },
            },
            space: {
                select: {
                    id: true,
                    name: true,
                    spaceType: true,
                    area: true,
                    basePrice: true,
                    pricePerSqm: true,
                    currency: true,
                    isAvailable: true,
                },
            },
            event: {
                select: {
                    id: true,
                    title: true,
                    startDate: true,
                    endDate: true,
                },
            },
        },
        orderBy: { createdAt: "desc" },
    });
    const exhibitorIds = Array.from(new Set(booths
        .map((b) => b.exhibitor?.id)
        .filter((id) => Boolean(id))));
    const follows = exhibitorIds.length
        ? await prisma_1.default.follow.findMany({
            where: { followingId: { in: exhibitorIds } },
            select: {
                followingId: true,
                createdAt: true,
                follower: {
                    select: {
                        id: true,
                        avatar: true,
                        firstName: true,
                        lastName: true,
                    },
                },
            },
            orderBy: { createdAt: "desc" },
        })
        : [];
    const followerMap = new Map();
    for (const row of follows) {
        const bucket = followerMap.get(row.followingId) ?? { count: 0, preview: [] };
        bucket.count += 1;
        if (bucket.preview.length < 3) {
            bucket.preview.push({
                id: row.follower.id,
                avatar: row.follower.avatar ?? null,
                firstName: row.follower.firstName,
                lastName: row.follower.lastName,
            });
        }
        followerMap.set(row.followingId, bucket);
    }
    return booths.map((booth) => {
        const exhibitorId = booth.exhibitor?.id ?? booth.exhibitorId;
        const f = followerMap.get(exhibitorId) ?? { count: 0, preview: [] };
        const loc = booth.exhibitor ? (0, profile_location_1.resolveUserCityCountry)(booth.exhibitor) : { city: "", country: "", display: "" };
        const exhibitor = booth.exhibitor
            ? {
                ...booth.exhibitor,
                publicSlug: (0, profile_slug_1.getPublicProfileSlug)({
                    role: "EXHIBITOR",
                    firstName: booth.exhibitor.firstName,
                    lastName: booth.exhibitor.lastName,
                    organizationName: booth.exhibitor.organizationName,
                    company: booth.exhibitor.company,
                }, "EXHIBITOR"),
                city: loc.city || undefined,
                country: loc.country || undefined,
                locationDisplay: loc.display || undefined,
            }
            : booth.exhibitor;
        return {
            ...booth,
            exhibitor,
            followersCount: f.count,
            followerPreview: f.preview,
        };
    });
}
const STALL_REQUEST_TYPES = [
    "exhibitor",
    "stall_book_request",
    "stall-book-request",
    "stallbookrequest",
    "STALL_BOOK_REQUEST",
    "STALL-BOOK-REQUEST",
    "STALLBOOKREQUEST",
];
/**
 * Leads originating from "Exhibit" / "Send Stall Book Request" actions.
 * Kept separate from confirmed event exhibitors (ExhibitorBooth rows).
 */
async function listEventStallBookRequests(eventId) {
    return prisma_1.default.eventLead.findMany({
        where: {
            eventId,
            type: { in: [...STALL_REQUEST_TYPES] },
        },
        include: {
            user: {
                select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    email: true,
                    phone: true,
                    company: true,
                    jobTitle: true,
                    avatar: true,
                    role: true,
                    profileCity: true,
                    profileState: true,
                    profileCountry: true,
                    organizerCity: true,
                    organizerState: true,
                    organizerCountry: true,
                    location: true,
                    headquarters: true,
                },
            },
            event: {
                select: {
                    id: true,
                    title: true,
                    startDate: true,
                },
            },
        },
        orderBy: { createdAt: "desc" },
    });
}
async function listEventSpeakers(eventId) {
    const sessions = await prisma_1.default.speakerSession.findMany({
        where: { eventId },
        include: {
            speaker: {
                select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    avatar: true,
                    bio: true,
                    company: true,
                    jobTitle: true,
                },
            },
        },
        orderBy: { startTime: "asc" },
    });
    return sessions;
}
// Speaker sessions listing used by /api/events/speakers
async function listSpeakerSessions(params) {
    const where = {};
    if (params.eventId) {
        where.eventId = params.eventId;
    }
    if (params.speakerId) {
        where.speakerId = params.speakerId;
    }
    const sessions = await prisma_1.default.speakerSession.findMany({
        where,
        include: {
            event: {
                select: {
                    id: true,
                    title: true,
                    startDate: true,
                    endDate: true,
                    timezone: true,
                    country: true,
                },
            },
            speaker: {
                select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    email: true,
                    avatar: true,
                    company: true,
                    jobTitle: true,
                },
            },
        },
        orderBy: { startTime: "asc" },
    });
    return sessions;
}
async function getEventBrochureAndDocuments(eventId) {
    const event = await prisma_1.default.event.findUnique({
        where: { id: eventId },
        select: {
            id: true,
            title: true,
            brochure: true,
            documents: true,
        },
    });
    return event;
}
async function updateEventLayoutPlan(eventId, layoutPlan) {
    const existing = await prisma_1.default.event.findUnique({
        where: { id: eventId },
        select: { id: true },
    });
    if (!existing) {
        return null;
    }
    const updated = await prisma_1.default.event.update({
        where: { id: eventId },
        data: {
            layoutPlan,
        },
        select: {
            id: true,
            layoutPlan: true,
        },
    });
    return updated;
}
/** Partial update for event content and media. Used by event-dashboard and Next.js proxy. */
async function updateEventFields(eventId, body) {
    const existing = await prisma_1.default.event.findUnique({
        where: { id: eventId },
        select: { id: true },
    });
    if (!existing) {
        return null;
    }
    const data = {};
    if (typeof body.description === "string")
        data.description = body.description;
    if (Array.isArray(body.tags))
        data.tags = body.tags;
    if (Array.isArray(body.images))
        data.images = body.images;
    if (body.bannerImage !== undefined)
        data.bannerImage = body.bannerImage?.trim() || null;
    if (body.brochure !== undefined)
        data.brochure = body.brochure;
    if (body.layoutPlan !== undefined)
        data.layoutPlan = body.layoutPlan;
    if (Object.keys(data).length === 0) {
        return prisma_1.default.event.findUnique({
            where: { id: eventId },
            select: { id: true, description: true, tags: true, images: true, bannerImage: true, brochure: true, layoutPlan: true },
        });
    }
    const updated = await prisma_1.default.event.update({
        where: { id: eventId },
        data,
        select: {
            id: true,
            slug: true,
            description: true,
            tags: true,
            images: true,
            bannerImage: true,
            brochure: true,
            layoutPlan: true,
        },
    });
    await (0, redis_1.invalidateEventCaches)({ slug: updated.slug, id: updated.id });
    return updated;
}
async function listEventSpaceCosts(eventId) {
    const spaces = await prisma_1.default.exhibitionSpace.findMany({
        where: {
            eventId,
            isAvailable: true,
        },
        select: {
            id: true,
            name: true,
            spaceType: true,
            description: true,
            area: true,
            basePrice: true,
            minArea: true,
            pricePerSqm: true,
            currency: true,
            additionalPowerRate: true,
            compressedAirRate: true,
            unit: true,
            pricePerUnit: true,
            isFixed: true,
            maxBooths: true,
        },
        orderBy: { basePrice: "asc" },
    });
    return spaces;
}
/** List exhibition spaces for an event (for Add Exhibitor dropdown and Event Info Space Cost tab). */
async function listExhibitionSpaces(eventId) {
    const spaces = await prisma_1.default.exhibitionSpace.findMany({
        where: { eventId },
        orderBy: { name: "asc" },
    });
    return spaces.map((s) => ({
        id: s.id,
        eventId: s.eventId,
        name: s.name,
        spaceType: s.spaceType,
        description: s.description,
        dimensions: s.dimensions,
        area: s.area,
        location: s.location,
        basePrice: s.basePrice,
        pricePerSqm: s.pricePerSqm,
        minArea: s.minArea,
        additionalPowerRate: s.additionalPowerRate,
        compressedAirRate: s.compressedAirRate,
        unit: s.unit,
        pricePerUnit: s.pricePerUnit,
        currency: s.currency,
        isAvailable: s.isAvailable && (s.bookedBooths ?? 0) < (s.maxBooths ?? 999),
        maxBooths: s.maxBooths,
        bookedBooths: s.bookedBooths ?? 0,
    }));
}
const EXHIBITION_SPACE_TYPES = [
    "SHELL_SPACE",
    "RAW_SPACE",
    "TWO_SIDE_OPEN",
    "THREE_SIDE_OPEN",
    "FOUR_SIDE_OPEN",
    "MEZZANINE",
    "ADDITIONAL_POWER",
    "COMPRESSED_AIR",
    "CUSTOM",
];
/** Create an exhibition space for an event. */
async function createExhibitionSpace(eventId, body) {
    const event = await prisma_1.default.event.findUnique({
        where: { id: eventId },
        select: { id: true, currency: true },
    });
    if (!event)
        return { error: "NOT_FOUND" };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name)
        return { error: "NAME_REQUIRED" };
    const spaceType = EXHIBITION_SPACE_TYPES.includes(body.spaceType)
        ? body.spaceType
        : "RAW_SPACE";
    const pricePerSqm = body.pricePerSqm != null ? Number(body.pricePerSqm) : null;
    const minArea = body.minArea != null ? Number(body.minArea) : null;
    const computedBase = pricePerSqm != null && minArea != null ? Number(pricePerSqm) * Number(minArea) : 0;
    const basePrice = body.basePrice != null && Number(body.basePrice) > 0 ? Number(body.basePrice) : computedBase;
    const currency = typeof body.currency === "string" && body.currency.trim()
        ? body.currency.trim()
        : event.currency || "USD";
    const space = await prisma_1.default.exhibitionSpace.create({
        data: {
            eventId,
            name,
            spaceType,
            description: body.description?.trim() || name,
            dimensions: body.dimensions?.trim() || null,
            area: Number(body.area) || minArea || 100,
            basePrice,
            minArea: body.minArea != null ? Number(body.minArea) : null,
            unit: body.unit || "sqm",
            pricePerSqm: body.pricePerSqm != null ? Number(body.pricePerSqm) : null,
            maxBooths: body.maxBooths != null ? Number(body.maxBooths) : null,
            currency,
        },
    });
    return {
        id: space.id,
        eventId: space.eventId,
        name: space.name,
        spaceType: space.spaceType,
        description: space.description,
        dimensions: space.dimensions,
        area: space.area,
        location: space.location,
        basePrice: space.basePrice,
        pricePerSqm: space.pricePerSqm,
        minArea: space.minArea,
        unit: space.unit,
        pricePerUnit: space.pricePerUnit,
        isAvailable: space.isAvailable,
        maxBooths: space.maxBooths,
        bookedBooths: space.bookedBooths ?? 0,
        currency: space.currency,
    };
}
/** Update an exhibition space (pricing, hall name, description). */
async function updateExhibitionSpace(eventId, spaceId, body) {
    const space = await prisma_1.default.exhibitionSpace.findFirst({
        where: { id: spaceId, eventId },
    });
    if (!space)
        return null;
    const data = {};
    if (body.name !== undefined) {
        const n = String(body.name).trim();
        if (n)
            data.name = n;
    }
    if (body.description !== undefined)
        data.description = String(body.description).trim();
    if (body.currency !== undefined && String(body.currency).trim()) {
        data.currency = String(body.currency).trim();
    }
    if (body.pricePerSqm !== undefined)
        data.pricePerSqm = Number(body.pricePerSqm);
    if (body.minArea !== undefined)
        data.minArea = Number(body.minArea);
    if (body.pricePerUnit !== undefined)
        data.pricePerUnit = Number(body.pricePerUnit);
    const nextPps = body.pricePerSqm !== undefined ? Number(body.pricePerSqm) : (space.pricePerSqm ?? 0);
    const nextMin = body.minArea !== undefined ? Number(body.minArea) : (space.minArea ?? 0);
    if (body.pricePerSqm !== undefined || body.minArea !== undefined) {
        data.basePrice = Number(nextPps) * Number(nextMin);
    }
    if (body.basePrice !== undefined && data.basePrice === undefined) {
        data.basePrice = Number(body.basePrice);
    }
    if (Object.keys(data).length === 0)
        return space;
    const updated = await prisma_1.default.exhibitionSpace.update({
        where: { id: spaceId },
        data,
    });
    return updated;
}
/** Add exhibitor to event (create ExhibitorBooth). */
async function addExhibitorToEvent(eventId, body) {
    const event = await prisma_1.default.event.findUnique({ where: { id: eventId }, select: { id: true } });
    if (!event)
        return { error: "EVENT_NOT_FOUND" };
    const exhibitor = await prisma_1.default.user.findUnique({
        where: { id: body.exhibitorId },
        select: { id: true },
    });
    if (!exhibitor)
        return { error: "EXHIBITOR_NOT_FOUND" };
    const space = await prisma_1.default.exhibitionSpace.findFirst({
        where: { id: body.spaceId, eventId },
        select: { id: true },
    });
    if (!space)
        return { error: "SPACE_NOT_FOUND" };
    const existing = await prisma_1.default.exhibitorBooth.findUnique({
        where: { eventId_exhibitorId: { eventId, exhibitorId: body.exhibitorId } },
    });
    if (existing)
        return { error: "ALREADY_REGISTERED" };
    const booth = await prisma_1.default.exhibitorBooth.create({
        data: {
            eventId,
            exhibitorId: body.exhibitorId,
            spaceId: body.spaceId,
            boothNumber: body.boothNumber?.trim() || "TBD",
            companyName: body.companyName?.trim() || "",
            description: body.description?.trim() || null,
            additionalPower: Number(body.additionalPower) || 0,
            compressedAir: Number(body.compressedAir) || 0,
            setupRequirements: body.setupRequirements != null && body.setupRequirements !== "" ? body.setupRequirements : undefined,
            specialRequests: body.specialRequests?.trim() || null,
            totalCost: Number(body.totalCost) ?? 0,
        },
        include: {
            exhibitor: { select: { id: true, firstName: true, lastName: true, email: true, company: true } },
            space: { select: { id: true, name: true, spaceType: true, basePrice: true } },
        },
    });
    const { recordPromotionConversion } = await Promise.resolve().then(() => __importStar(require("./promotion-metrics.service")));
    await recordPromotionConversion(eventId, "EXHIBITOR").catch(() => { });
    return { booth };
}
/** Remove exhibitor from event (delete ExhibitorBooth by exhibitorId). */
async function removeExhibitorFromEvent(eventId, exhibitorId) {
    const deleted = await prisma_1.default.exhibitorBooth.deleteMany({
        where: { eventId, exhibitorId },
    });
    return deleted.count > 0;
}
// ----- Write operations: save, promotions, create, update, delete -----
async function saveEvent(userId, eventId) {
    const event = await prisma_1.default.event.findUnique({ where: { id: eventId } });
    if (!event)
        return { error: "NOT_FOUND" };
    const existing = await prisma_1.default.savedEvent.findUnique({
        where: { userId_eventId: { userId, eventId } },
    });
    if (existing)
        return { alreadySaved: true, savedEvent: existing };
    const savedEvent = await prisma_1.default.savedEvent.create({
        data: { userId, eventId },
        include: { event: true },
    });
    const { refreshEventSearchStats } = await Promise.resolve().then(() => __importStar(require("./event-ranking.service")));
    await refreshEventSearchStats(eventId).catch(() => undefined);
    return { savedEvent };
}
async function unsaveEvent(userId, eventId) {
    await prisma_1.default.savedEvent.deleteMany({
        where: { userId, eventId },
    });
    const { refreshEventSearchStats } = await Promise.resolve().then(() => __importStar(require("./event-ranking.service")));
    await refreshEventSearchStats(eventId).catch(() => undefined);
    return { removed: true };
}
async function isEventSaved(userId, eventId) {
    const saved = await prisma_1.default.savedEvent.findUnique({
        where: { userId_eventId: { userId, eventId } },
    });
    return !!saved;
}
async function getEventPromotions(eventId, viewerUserId, viewerRole, viewerDomain) {
    const event = await prisma_1.default.event.findUnique({
        where: { id: eventId },
        select: {
            id: true,
            title: true,
            startDate: true,
            status: true,
            category: true,
            organizerId: true,
            listingClicks: true,
        },
    });
    if (!event)
        return null;
    const { canViewPromotionMetrics, sanitizePromotionForViewer, isAdminViewer, } = await Promise.resolve().then(() => __importStar(require("./promotion-metrics.service")));
    const canViewMetrics = await canViewPromotionMetrics(eventId, viewerUserId, viewerRole, viewerDomain);
    const isAdmin = isAdminViewer(viewerDomain, viewerRole);
    const promotions = await prisma_1.default.promotion.findMany({
        where: { eventId },
        orderBy: { createdAt: "desc" },
    });
    return {
        event: {
            id: event.id,
            title: event.title,
            startDate: event.startDate,
            status: event.status,
            category: event.category,
            organizerId: event.organizerId,
            date: event.startDate.toISOString().split("T")[0],
        },
        promotions: promotions.map((p) => sanitizePromotionForViewer(p, canViewMetrics, isAdmin, event.listingClicks)),
    };
}
async function createPromotion(eventId, userId, body) {
    const paymentTransactionId = body.paymentTransactionId?.trim();
    if (!paymentTransactionId) {
        return { error: "PAYMENT_REQUIRED" };
    }
    const event = await prisma_1.default.event.findUnique({
        where: { id: eventId },
        select: { id: true, organizerId: true },
    });
    if (!event)
        return { error: "NOT_FOUND" };
    const { loadPaidPromotionPayment, linkPaymentToPromotion } = await Promise.resolve().then(() => __importStar(require("../payments/payments.service")));
    const payment = await loadPaidPromotionPayment(paymentTransactionId, userId, {
        channel: "EVENT",
        eventId,
    });
    if ("error" in payment) {
        return { error: "PAYMENT_INVALID", message: payment.error, status: payment.status };
    }
    const startDate = new Date();
    const endDate = new Date();
    endDate.setDate(endDate.getDate() + payment.durationDays);
    const promotion = await prisma_1.default.promotion.create({
        data: {
            eventId,
            organizerId: event.organizerId,
            packageType: payment.packageType,
            targetCategories: payment.targetCategories,
            amount: payment.amountInr,
            duration: payment.durationDays,
            startDate,
            endDate,
            status: "ACTIVE",
        },
        include: {
            event: {
                select: { id: true, title: true, startDate: true, status: true },
            },
        },
    });
    await linkPaymentToPromotion(payment.id, promotion.id);
    return { promotion };
}
// ----- Organizer event update / delete -----
async function updateEventByOrganizer(organizerId, eventId, body) {
    const existingEvent = await prisma_1.default.event.findFirst({
        where: { id: eventId, organizerId },
        include: { ticketTypes: true, exhibitionSpaces: true },
    });
    if (!existingEvent)
        return { error: "NOT_FOUND" };
    const nextShortDescription = "shortDescription" in body
        ? trimOrganizerEventText(body.shortDescription)
        : existingEvent.shortDescription;
    const nextSubTitle = "subTitle" in body ? trimOrganizerEventText(body.subTitle) : existingEvent.subTitle;
    const nextStart = body.startDate ? new Date(body.startDate) : existingEvent.startDate;
    const nextEnd = body.endDate ? new Date(body.endDate) : existingEvent.endDate;
    const dateError = (0, event_date_range_1.eventDateRangeError)(nextStart, nextEnd);
    if (dateError)
        return { error: "INVALID_DATES", message: dateError };
    const postponePatch = (0, event_schedule_1.applyPostponedOnOrganizerDateChange)(existingEvent, nextStart, nextEnd);
    const eventUpdateData = {
        title: body.title,
        description: body.description,
        shortDescription: nextShortDescription,
        subTitle: nextSubTitle,
        edition: body.edition != null && String(body.edition).trim() !== ""
            ? String(body.edition).trim()
            : existingEvent.edition,
        slug: body.slug ??
            body.title?.toString().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, ""),
        status: body.status?.toUpperCase() ?? existingEvent.status,
        category: body.category || body.eventType || existingEvent.category,
        tags: body.tags || body.categories || existingEvent.tags,
        startDate: nextStart,
        endDate: nextEnd,
        ...postponePatch,
        registrationStart: body.registrationStart
            ? new Date(body.registrationStart)
            : existingEvent.registrationStart,
        registrationEnd: body.registrationEnd
            ? new Date(body.registrationEnd)
            : existingEvent.registrationEnd,
        timezone: body.timezone ?? existingEvent.timezone,
        isVirtual: body.isVirtual ?? existingEvent.isVirtual,
        virtualLink: body.virtualLink || null,
        venueId: body.venue && typeof body.venue === "string" ? body.venue : existingEvent.venueId,
        maxAttendees: body.maxAttendees ?? body.capacity ?? existingEvent.maxAttendees,
        currency: body.currency ?? existingEvent.currency,
        bannerImage: body.bannerImage || body.images?.[0]?.url || null,
        thumbnailImage: body.thumbnailImage || null,
        isPublic: body.isPublic !== false,
        requiresApproval: !!body.requiresApproval,
        allowWaitlist: !!body.allowWaitlist,
        refundPolicy: body.refundPolicy || null,
        metaTitle: body.metaTitle || null,
        metaDescription: body.metaDescription || null,
        isFeatured: !!(body.featured ?? body.isFeatured),
        isVIP: !!(body.vip ?? body.isVIP),
    };
    const ticketTypesToCreate = [];
    if (Array.isArray(body.ticketTypes) && body.ticketTypes.length > 0) {
        for (const t of body.ticketTypes) {
            const price = Number(t?.price ?? 0);
            const quantity = Number(t?.quantity ?? body.maxAttendees ?? body.capacity ?? 100);
            ticketTypesToCreate.push({
                name: String(t?.name ?? "General Admission"),
                description: String(t?.description ?? ""),
                price: Number.isFinite(price) ? price : 0,
                quantity: Number.isFinite(quantity) ? quantity : 100,
                isActive: t?.isActive !== false,
            });
        }
    }
    else if (body.generalPrice || body.pricing?.general) {
        ticketTypesToCreate.push({
            name: "General Admission",
            description: "General admission ticket",
            price: Number(body.generalPrice ?? body.pricing?.general ?? 0),
            quantity: Number(body.maxAttendees ?? body.capacity ?? 100),
            isActive: true,
        });
    }
    if (!Array.isArray(body.ticketTypes) && body.vipPrice) {
        ticketTypesToCreate.push({
            name: "VIP",
            description: "VIP ticket with premium access",
            price: Number(body.vipPrice),
            quantity: Math.floor((Number(body.maxAttendees ?? body.capacity ?? 100)) * 0.1),
            isActive: true,
        });
    }
    if (!Array.isArray(body.ticketTypes) && body.premiumPrice) {
        ticketTypesToCreate.push({
            name: "Premium",
            description: "Premium ticket with enhanced experience",
            price: Number(body.premiumPrice),
            quantity: Math.floor((Number(body.maxAttendees ?? body.capacity ?? 100)) * 0.2),
            isActive: true,
        });
    }
    if (ticketTypesToCreate.length > 0) {
        await prisma_1.default.ticketType.deleteMany({ where: { eventId } });
        eventUpdateData.ticketTypes = { create: ticketTypesToCreate };
    }
    if (Array.isArray(body.exhibitionSpaces) && body.exhibitionSpaces.length > 0) {
        await prisma_1.default.exhibitionSpace.deleteMany({ where: { eventId } });
        eventUpdateData.exhibitionSpaces = {
            create: body.exhibitionSpaces.map((space) => ({
                spaceType: space.spaceType || "CUSTOM",
                name: space.name,
                description: space.description ?? "",
                basePrice: space.basePrice ?? 0,
                pricePerSqm: space.pricePerSqm ?? 0,
                minArea: space.minArea ?? 0,
                isFixed: space.isFixed ?? false,
                additionalPowerRate: space.additionalPowerRate ?? 0,
                compressedAirRate: space.compressedAirRate ?? 0,
                unit: space.unit ?? null,
                area: space.area ?? 0,
                isAvailable: space.isAvailable !== false,
                maxBooths: space.maxBooths ?? null,
            })),
        };
    }
    const updatedEvent = await prisma_1.default.event.update({
        where: { id: eventId },
        data: eventUpdateData,
        include: {
            exhibitionSpaces: true,
            ticketTypes: true,
            venue: {
                select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    venueCity: true,
                    venueState: true,
                    venueCountry: true,
                },
            },
        },
    });
    await (0, redis_1.invalidateEventCaches)({ slug: updatedEvent.slug, id: updatedEvent.id });
    return {
        event: {
            ...updatedEvent,
            subTitle: updatedEvent.subTitle ?? null,
            edition: updatedEvent.edition || null,
        },
    };
}
async function deleteEventByOrganizer(organizerId, eventId) {
    const existingEvent = await prisma_1.default.event.findFirst({
        where: { id: eventId, organizerId },
    });
    if (!existingEvent)
        return { error: "NOT_FOUND" };
    await prisma_1.default.ticketType.deleteMany({ where: { eventId } });
    await prisma_1.default.exhibitionSpace.deleteMany({ where: { eventId } });
    await prisma_1.default.event.delete({ where: { id: eventId } });
    await prisma_1.default.user.update({
        where: { id: organizerId },
        data: { totalEvents: { decrement: 1 } },
    });
    await (0, redis_1.invalidateEventCaches)({ slug: existingEvent.slug, id: existingEvent.id });
    await (0, redis_1.invalidateOrganizerCaches)({ id: organizerId });
    return { deleted: true };
}
