import prisma from "../../config/prisma";
import { eventDateRangeError } from "../../utils/event-date-range";
import {
  adminEventsListCacheKey,
  cached,
  CACHE_KEYS,
  CACHE_TTL,
  invalidateEventCaches,
  invalidateOrganizerCaches,
  invalidateVenueCaches,
} from "../../config/redis";
import { EventStatus } from "@prisma/client";
import { applyPostponedOnOrganizerDateChange } from "../events/event-schedule";
import { normalizeYoutubeVideoUrlForStorage } from "../../utils/youtube-url";
import { tierFromPlanSlug } from "../events/event-ranking";
import { refreshEventSearchStats } from "../events/event-ranking.service";
import { uploadImage } from "../../services/cloudinary.service";
import { randomBytes } from "crypto";
import { resolveFrontendBase, sendEventListingThankYouEmail } from "../../services/email.service";

const ADMIN_EVENT_ASSIGNMENTS = {
  organizer: {
    select: {
      id: true, firstName: true, lastName: true, email: true, phone: true,
      avatar: true, company: true, organizationName: true, businessEmail: true,
      businessPhone: true, businessAddress: true, headquarters: true, website: true,
      location: true, organizerCity: true, organizerState: true, organizerCountry: true,
    },
  },
  venue: {
    select: {
      id: true, firstName: true, lastName: true, email: true, phone: true,
      venueName: true, venueAddress: true, venueCity: true, venueState: true,
      venueCountry: true, venueZipCode: true, venueEmail: true, venuePhone: true,
      venueWebsite: true, maxCapacity: true,
    },
  },
} as const;

function toStatusLabel(status: EventStatus | string): string {
  switch (String(status)) {
    case "PUBLISHED":
      return "Approved";
    case "PENDING_APPROVAL":
      return "Pending Review";
    case "REJECTED":
      return "Rejected";
    case "CANCELLED":
      return "Flagged";
    case "DRAFT":
    default:
      return "Draft";
  }
}

export async function listAdminEvents() {
  const events = await prisma.event.findMany({
    orderBy: { createdAt: "desc" },
  });
  return events;
}

interface UpdateAdminEventParams {
  id: string;
  statusLabel?: string;
  featured?: boolean;
  vip?: boolean;
  isVerified?: boolean;
  adminEmail?: string | null;
}

export async function updateAdminEvent(params: UpdateAdminEventParams) {
  const { id, statusLabel, featured, vip, isVerified, adminEmail } = params;

  const data: any = {};

  if (typeof featured === "boolean") {
    data.isFeatured = featured;
  }

  if (typeof vip === "boolean") {
    data.isVIP = vip;
  }

  if (typeof isVerified === "boolean") {
    data.isVerified = isVerified;
    if (isVerified) {
      data.verifiedAt = new Date();
      data.verifiedBy = adminEmail ?? "Admin";
    } else {
      data.verifiedAt = null;
      data.verifiedBy = null;
      data.verifiedBadgeImage = null;
    }
  }

  if (statusLabel) {
    let mapped: EventStatus;
    switch (statusLabel) {
      case "Approved":
        mapped = EventStatus.PUBLISHED;
        break;
      case "Pending Review":
        mapped = EventStatus.PENDING_APPROVAL;
        break;
      case "Rejected":
        mapped = EventStatus.REJECTED;
        break;
      case "Draft":
        mapped = EventStatus.DRAFT;
        break;
      case "Flagged":
        mapped = EventStatus.CANCELLED;
        break;
      default:
        mapped = EventStatus.DRAFT;
        break;
    }
    data.status = mapped;
  }

  const event = await prisma.event.update({
    where: { id },
    data,
  });

  return event;
}

function adminEventDayBounds() {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const endOfToday = new Date();
  endOfToday.setHours(23, 59, 59, 999);
  return { startOfToday, endOfToday };
}

function mapAdminStatusFilter(status: string): EventStatus | undefined {
  const key = status.trim().toLowerCase();
  if (!key || key === "all") return undefined;
  switch (key) {
    case "approved":
    case "published":
      return EventStatus.PUBLISHED;
    case "pending":
    case "pendingreview":
    case "pending_review":
      return EventStatus.PENDING_APPROVAL;
    case "rejected":
      return EventStatus.REJECTED;
    case "draft":
      return EventStatus.DRAFT;
    case "flagged":
    case "cancelled":
      return EventStatus.CANCELLED;
    default: {
      const upper = status.trim().toUpperCase();
      if (Object.values(EventStatus).includes(upper as EventStatus)) {
        return upper as EventStatus;
      }
      return undefined;
    }
  }
}

function applyAdminEventTabFilter(where: Record<string, unknown>, tab?: string) {
  const keys = [
    ...new Set(
      (tab || "all")
        .split(",")
        .map((key) => key.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  if (keys.length === 0 || (keys.length === 1 && (keys[0] === "all" || keys[0] === "send-email"))) return;

  const { startOfToday, endOfToday } = adminEventDayBounds();
  const filters: Record<string, unknown>[] = [];

  for (const key of keys) {
    switch (key) {
      case "featured":
        filters.push({ isFeatured: true });
        break;
      case "pending":
        filters.push({ status: EventStatus.PENDING_APPROVAL });
        break;
      case "approved":
        filters.push({ status: EventStatus.PUBLISHED });
        break;
      case "ended":
        filters.push({ endDate: { lt: startOfToday } });
        break;
      case "live":
        filters.push({ startDate: { lte: endOfToday }, endDate: { gte: startOfToday } });
        break;
      case "upcoming":
        filters.push({ startDate: { gt: endOfToday } });
        break;
      case "flagged":
        filters.push({ status: EventStatus.CANCELLED });
        break;
      case "vip":
        filters.push({ isVIP: true });
        break;
      case "verified":
        filters.push({ isVerified: true });
        break;
      default:
        break;
    }
  }

  if (filters.length > 0) where.AND = filters;
}

function applyAdminCountryFilter(where: Record<string, unknown>, country?: string) {
  const name = (country || "").trim();
  if (!name || name.toLowerCase() === "all") return;
  const countryClause = {
    OR: [
      { country: { equals: name, mode: "insensitive" } },
      { venue: { is: { venueCountry: { equals: name, mode: "insensitive" } } } },
    ],
  };
  if (Array.isArray(where.AND)) {
    (where.AND as Record<string, unknown>[]).push(countryClause);
  } else if (Object.keys(where).length > 0) {
    const existing = { ...where };
    where.AND = [existing, countryClause];
    for (const key of Object.keys(existing)) {
      delete where[key];
    }
  } else {
    Object.assign(where, countryClause);
  }
}

export interface AdminListEventsParams {
  page?: number;
  limit?: number;
  status?: string;
  search?: string;
  tab?: string;
  category?: string;
  country?: string;
}

export async function adminListEvents(params: AdminListEventsParams) {
  const key = await adminEventsListCacheKey(params as Record<string, unknown>);
  return cached(key, CACHE_TTL.ADMIN_EVENTS_LIST, () => adminListEventsFromDb(params));
}

async function adminListEventsFromDb(params: AdminListEventsParams) {
  const page = params.page && params.page > 0 ? params.page : 1;
  const limit = params.limit && params.limit > 0 ? params.limit : 15;
  const skip = (page - 1) * limit;

  const where: Record<string, unknown> = {};

  applyAdminEventTabFilter(where, params.tab);

  const mappedStatus = params.status ? mapAdminStatusFilter(params.status) : undefined;
  if (mappedStatus) {
    where.status = mappedStatus;
  }

  const category = (params.category || "").trim();
  if (category && category.toLowerCase() !== "all") {
    where.category = { has: category };
  }

  applyAdminCountryFilter(where, params.country);

  const search = (params.search || "").trim();
  if (search) {
    const searchClause = {
      OR: [
      { title: { contains: search, mode: "insensitive" } },
      { description: { contains: search, mode: "insensitive" } },
      { rejectionReason: { contains: search, mode: "insensitive" } },
      {
        organizer: {
          OR: [
            { firstName: { contains: search, mode: "insensitive" } },
            { lastName: { contains: search, mode: "insensitive" } },
            { email: { contains: search, mode: "insensitive" } },
          ],
        },
      },
      ],
    };
    if (Array.isArray(where.AND)) {
      (where.AND as Record<string, unknown>[]).push(searchClause);
    } else if (Object.keys(where).length > 0) {
      const existing = { ...where };
      where.AND = [existing, searchClause];
      for (const key of Object.keys(existing)) {
        delete where[key];
      }
    } else {
      Object.assign(where, searchClause);
    }
  }

  const [rawEvents, total] = await Promise.all([
    prisma.event.findMany({
      where,
      include: {
        organizer: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            company: true,
            phone: true,
          },
        },
        venue: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            venueName: true,
            venueAddress: true,
            venueCity: true,
            venueState: true,
            venueCountry: true,
          },
        },
        ticketTypes: {
          select: { id: true, name: true, price: true, quantity: true },
        },
        exhibitionSpaces: {
          select: { id: true, name: true, spaceType: true, basePrice: true, area: true },
        },
        _count: { select: { leads: true } },
      },
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    prisma.event.count({ where }),
  ]);

  const events = rawEvents.map((event: any) => ({
    id: event.id,
    title: event.title,
    organizerId: event.organizerId,
    venueId: event.venueId,
    description: event.description,
    shortDescription: event.shortDescription,
    subTitle: event.subTitle ?? null,
    edition: event.edition ?? null,
    startDate: event.startDate.toISOString(),
    endDate: event.endDate.toISOString(),
    registrationStart: event.registrationStart.toISOString(),
    registrationEnd: event.registrationEnd.toISOString(),
    timezone: event.timezone,
    venue:
      event.venue?.venueName ||
      (event.venue ? `${event.venue.firstName || ""} ${event.venue.lastName || ""}`.trim() || "Not specified" : "Not specified") ||
      "Not specified",
    city: event.venue?.venueCity ?? "Not specified",
    state: event.venue?.venueState ?? "",
    country: event.country || event.venue?.venueCountry || "",
    status: toStatusLabel(event.status),
    statusRaw: event.status,
    category: Array.isArray(event.category) ? event.category : [],
    isVirtual: event.isVirtual,
    virtualLink: event.virtualLink,
    maxAttendees: event.maxAttendees,
    currentAttendees: event.currentAttendees,
    currency: event.currency,
    images: event.images ?? [],
    videos: event.videos ?? [],
    documents: event.documents ?? [],
    brochure: event.brochure ?? null,
    layoutPlan: event.layoutPlan ?? null,
    slug: event.slug,
    tags: event.tags ?? [],
    eventType: event.eventType ?? [],
    youtubeVideoUrl: event.youtubeVideoUrl ?? null,
    bannerImage: event.bannerImage,
    vipImage: event.vipImage ?? null,
    thumbnailImage: event.thumbnailImage,
    organizer: event.organizer
      ? {
          id: event.organizer.id,
          name: `${event.organizer.firstName || ""} ${event.organizer.lastName || ""}`.trim(),
          email: event.organizer.email,
          company: event.organizer.company ?? "",
          phone: event.organizer.phone ?? "",
        }
      : null,
    ticketTypes: event.ticketTypes ?? [],
    exhibitionSpaces: event.exhibitionSpaces ?? [],
    leadsCount: event._count?.leads ?? 0,
    createdAt: event.createdAt.toISOString(),
    updatedAt: event.updatedAt.toISOString(),
    rejectionReason: event.rejectionReason ?? undefined,
    rejectedAt: event.rejectedAt?.toISOString(),
    rejectedBy: event.rejectedBy ?? undefined,
    isFeatured: event.isFeatured ?? false,
    isVIP: event.isVIP ?? false,
    featured: event.isFeatured ?? false,
    vip: event.isVIP ?? false,
    isPublic: event.isPublic ?? true,
    isVerified: event.isVerified ?? false,
    verifiedAt: event.verifiedAt ? event.verifiedAt.toISOString() : null,
    verifiedBy: event.verifiedBy ?? null,
    verifiedBadgeImage: event.verifiedBadgeImage ?? null,
  }));

  return {
    events,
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

export async function adminGetEventStats() {
  return cached(CACHE_KEYS.adminEventsStats(), CACHE_TTL.ADMIN_EVENTS_STATS, adminGetEventStatsFromDb);
}

async function adminGetEventStatsFromDb() {
  const { startOfToday, endOfToday } = adminEventDayBounds();
  const [total, approved, rejected, pending, featured, vip, live, upcoming, ended] = await Promise.all([
    prisma.event.count(),
    prisma.event.count({ where: { status: "PUBLISHED" } }),
    prisma.event.count({ where: { status: "REJECTED" } }),
    prisma.event.count({ where: { status: "PENDING_APPROVAL" } }),
    prisma.event.count({ where: { isFeatured: true } }),
    prisma.event.count({ where: { isVIP: true } }),
    prisma.event.count({
      where: { startDate: { lte: endOfToday }, endDate: { gte: startOfToday } },
    }),
    prisma.event.count({ where: { startDate: { gt: endOfToday } } }),
    prisma.event.count({ where: { endDate: { lt: startOfToday } } }),
  ]);
  return { total, approved, rejected, pending, featured, vip, live, upcoming, ended };
}

export async function adminGetEventById(id: string) {
  const event = await prisma.event.findUnique({
    where: { id },
    include: {
      ...ADMIN_EVENT_ASSIGNMENTS,
      ticketTypes: true,
      exhibitionSpaces: true,
    },
  });

  if (!event) return null;
  return {
    ...event,
    subTitle: event.subTitle ?? null,
    edition: event.edition ?? null,
  } as any;
}

export async function adminUpdateEvent(
  id: string,
  data: Record<string, unknown>
) {
  const existing = await prisma.event.findUnique({
    where: { id },
    select: {
      id: true,
      organizerId: true,
      venueId: true,
      startDate: true,
      endDate: true,
      previousStartDate: true,
      previousEndDate: true,
    },
  });

  if (!existing) {
    return { error: "NOT_FOUND" as const };
  }

  // Accept only explicit assignment IDs; never overwrite shared user profiles.
  const assignmentUpdates: Record<string, unknown> = {};
  let organizerChanged = false;
  const isUuid = (value: unknown): value is string =>
    typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

  if (data.organizerId !== undefined && data.organizerId !== existing.organizerId) {
    if (!isUuid(data.organizerId)) {
      return { error: "INVALID_ORGANIZER" as const, message: "Select a valid organizer" };
    }
    const organizer = await prisma.user.findFirst({
      where: { id: data.organizerId, role: "ORGANIZER" },
      select: { id: true },
    });
    if (!organizer) {
      return { error: "INVALID_ORGANIZER" as const, message: "The selected organizer was not found" };
    }
    const now = new Date();
    const subscription = await prisma.userPlanSubscription.findFirst({
      where: {
        userId: organizer.id, role: "ORGANIZER", status: "ACTIVE",
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: { startedAt: "desc" },
      select: { planSlug: true },
    });
    assignmentUpdates.organizerId = organizer.id;
    assignmentUpdates.organizerPlanTier = tierFromPlanSlug(subscription?.planSlug);
    assignmentUpdates.organizerPlanUpdatedAt = now;
    organizerChanged = true;
  }

  if (data.venueId !== undefined && data.venueId !== existing.venueId) {
    if (data.venueId === null || data.venueId === "") {
      Object.assign(assignmentUpdates, { venueId: null, city: null, state: null, country: null });
    } else {
      if (!isUuid(data.venueId)) {
        return { error: "INVALID_VENUE" as const, message: "Select a valid venue" };
      }
      const venue = await prisma.user.findFirst({
        where: { id: data.venueId, role: "VENUE_MANAGER" },
        select: { id: true, venueCity: true, venueState: true, venueCountry: true },
      });
      if (!venue) {
        return { error: "INVALID_VENUE" as const, message: "The selected venue was not found" };
      }
      Object.assign(assignmentUpdates, {
        venueId: venue.id, city: venue.venueCity, state: venue.venueState, country: venue.venueCountry,
      });
    }
  }

  let youtubeVideoUrlUpdate: string | null | undefined;
  if (data.youtubeVideoUrl !== undefined) {
    const normalized = normalizeYoutubeVideoUrlForStorage(data.youtubeVideoUrl);
    if (!normalized.ok) {
      return {
        error: "INVALID_YOUTUBE_URL" as const,
        message: normalized.message,
      };
    }
    youtubeVideoUrlUpdate = normalized.value;
  }

  // Scalar fields are allowlisted; validated assignments are handled separately above.
  const allowedFields = [
    "title",
    "description",
    "shortDescription",
    "subTitle",
    "slug",
    "edition",
    "status",
    "category",
    "tags",
    "eventType",
    "startDate",
    "endDate",
    "registrationStart",
    "registrationEnd",
    "timezone",
    "maxAttendees",
    "currentAttendees",
    "currency",
    "images",
    "videos",
    "documents",
    "brochure",
    "layoutPlan",
    "bannerImage",
    "vipImage",
    "thumbnailImage",
    "isFeatured",
    "isVIP",
    "isPublic",
    "requiresApproval",
    "allowWaitlist",
    "refundPolicy",
    "metaTitle",
    "metaDescription",
    "isVerified",
    "verifiedBadgeImage",
    "verifiedBy",
  ];

  const raw: Record<string, unknown> = {};
  for (const key of allowedFields) {
    if (data[key] !== undefined) {
      raw[key] = data[key];
    }
  }

  // Map frontend status labels to Prisma EventStatus enum (so "Approved" -> PUBLISHED, etc.)
  if (raw.status !== undefined && typeof raw.status === "string") {
    const statusMap: Record<string, EventStatus> = {
      Approved: EventStatus.PUBLISHED,
      "Pending Review": EventStatus.PENDING_APPROVAL,
      Draft: EventStatus.DRAFT,
      Rejected: EventStatus.REJECTED,
      Flagged: EventStatus.CANCELLED,
      PUBLISHED: EventStatus.PUBLISHED,
      PENDING_APPROVAL: EventStatus.PENDING_APPROVAL,
      DRAFT: EventStatus.DRAFT,
      REJECTED: EventStatus.REJECTED,
      CANCELLED: EventStatus.CANCELLED,
      COMPLETED: EventStatus.COMPLETED,
    };
    raw.status = statusMap[raw.status] ?? raw.status;
  }

  // Prisma expects category, tags, eventType as String[] — never pass string
  const toStrArray = (v: unknown): string[] => {
    if (Array.isArray(v)) {
      return v.filter((x) => typeof x === "string" && String(x).trim() && String(x).trim() !== "—").map((x) => String(x).trim());
    }
    if (typeof v === "string") {
      const s = v.trim();
      if (!s || s === "—" || s === "–" || s === "−") return [];
      return [s];
    }
    return [];
  };

  const updateData: Record<string, unknown> = { ...raw, ...assignmentUpdates };
  if (youtubeVideoUrlUpdate !== undefined) {
    updateData.youtubeVideoUrl = youtubeVideoUrlUpdate;
  }
  if (raw.category !== undefined) updateData.category = toStrArray(raw.category);
  if (raw.tags !== undefined) updateData.tags = toStrArray(raw.tags);
  if (raw.eventType !== undefined) updateData.eventType = toStrArray(raw.eventType);
  if (raw.images !== undefined) updateData.images = toStrArray(raw.images);
  if (raw.videos !== undefined) updateData.videos = toStrArray(raw.videos);
  if (raw.documents !== undefined) updateData.documents = toStrArray(raw.documents);
  if (raw.edition !== undefined && raw.edition !== null) {
    updateData.edition = String(raw.edition);
  }

  // Prisma Int fields — only set when valid so we don't overwrite with undefined
  if (raw.maxAttendees !== undefined && raw.maxAttendees !== null) {
    const n = Number(raw.maxAttendees);
    if (!Number.isNaN(n)) updateData.maxAttendees = n;
  }
  if (raw.currentAttendees !== undefined && raw.currentAttendees !== null) {
    const n = Number(raw.currentAttendees);
    if (!Number.isNaN(n)) updateData.currentAttendees = n;
  }

  // Prisma DateTime fields — ensure strings are converted to Date
  const dateFields = ["startDate", "endDate", "registrationStart", "registrationEnd", "verifiedAt"];
  for (const key of dateFields) {
    if (updateData[key] !== undefined && updateData[key] !== null) {
      const v = updateData[key];
      updateData[key] = v instanceof Date ? v : new Date(v as string);
    }
  }

  // When setting isVerified true, set verifiedAt/verifiedBy server-side if not provided
  if (updateData.isVerified === true) {
    if (updateData.verifiedAt === undefined) updateData.verifiedAt = new Date();
    const adminId = (data as any).verifiedBy;
    if (adminId) updateData.verifiedBy = adminId;
  }
  if (updateData.isVerified === false) {
    updateData.verifiedAt = null;
    updateData.verifiedBy = null;
    updateData.verifiedBadgeImage = null;
  }

  if (existing) {
    const dateError = eventDateRangeError(updateData.startDate ?? existing.startDate, updateData.endDate ?? existing.endDate);
    if (dateError) return { error: "INVALID_DATES" as const, message: dateError };
  }

  if (existing && (updateData.startDate != null || updateData.endDate != null)) {
    const newStart = (updateData.startDate as Date | undefined) ?? existing.startDate;
    const newEnd = (updateData.endDate as Date | undefined) ?? existing.endDate;
    Object.assign(updateData, applyPostponedOnOrganizerDateChange(existing, newStart, newEnd));
  }

  const ticketTypesPayload = Array.isArray((data as any).ticketTypes)
    ? ((data as any).ticketTypes as any[])
    : [];
  if (ticketTypesPayload.length > 0) {
    await prisma.ticketType.deleteMany({ where: { eventId: id } });
    const normalized = ticketTypesPayload.map((t, i) => ({
      name: String(t?.name ?? `Ticket ${i + 1}`),
      description: String(t?.description ?? ""),
      price: Number(t?.price ?? 0),
      quantity: Number(t?.quantity ?? 100),
      isActive: t?.isActive !== false,
    }));
    (updateData as any).ticketTypes = { create: normalized };
  }

  const event = await prisma.event.update({
    where: { id },
    data: updateData as any,
    include: ADMIN_EVENT_ASSIGNMENTS,
  });

  if (Object.prototype.hasOwnProperty.call(assignmentUpdates, "venueId")) {
    await invalidateVenueCaches();
  }
  if (organizerChanged) {
    await invalidateOrganizerCaches();
    await refreshEventSearchStats(id).catch((error) => console.error("Could not refresh reassigned event ranking:", error));
  }

  await invalidateEventCaches({ slug: event.slug, id: event.id });
  return { event };
}

/** Toggle verification; optional new badge file uploads to Cloudinary and sets `verifiedBadgeImage` (no default dummy asset). */
export async function adminVerifyEvent(
  eventId: string,
  params: { isVerified: boolean; badgeBuffer?: Buffer; verifiedBy: string }
) {
  const existing = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true, verifiedBadgeImage: true },
  });

  if (!existing) {
    return { error: "NOT_FOUND" as const };
  }

  if (!params.isVerified) {
    const event = await prisma.event.update({
      where: { id: eventId },
      data: {
        isVerified: false,
        verifiedAt: null,
        verifiedBy: null,
        verifiedBadgeImage: null,
      },
    });
    await invalidateEventCaches({ slug: event.slug, id: event.id });
    return { event };
  }

  let verifiedBadgeImage: string | null = existing.verifiedBadgeImage ?? null;
  if (params.badgeBuffer && params.badgeBuffer.length > 0) {
    const uploaded = await uploadImage(params.badgeBuffer, "event-badges");
    verifiedBadgeImage = uploaded.secure_url;
  }

  const event = await prisma.event.update({
    where: { id: eventId },
    data: {
      isVerified: true,
      verifiedAt: new Date(),
      verifiedBy: params.verifiedBy,
      verifiedBadgeImage,
    },
  });

  await invalidateEventCaches({ slug: event.slug, id: event.id });
  return { event };
}

export async function adminDeleteEvent(id: string) {
  const existing = await prisma.event.findUnique({
    where: { id },
    select: { id: true, slug: true, organizerId: true },
  });

  if (!existing) {
    return { error: "NOT_FOUND" as const };
  }

  await prisma.event.delete({
    where: { id },
  });

  await invalidateEventCaches({ slug: existing.slug, id: existing.id });
  await invalidateOrganizerCaches({ id: existing.organizerId });
  return { deleted: true as const };
}

export async function adminApproveEvent(eventId: string, adminId: string) {
  const existing = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true },
  });

  if (!existing) {
    return { error: "NOT_FOUND" as const };
  }

  const now = new Date();

  const event = await prisma.event.update({
    where: { id: eventId },
    data: {
      status: "PUBLISHED",
      isPublic: true,
      rejectionReason: null,
      rejectedAt: null,
      rejectedById: null,
      isVerified: true,
      verifiedAt: now,
      verifiedBy: adminId,
    },
  });

  await invalidateEventCaches({ slug: event.slug, id: event.id });
  return { event };
}

export async function adminBulkApproveEvents(eventIds: string[], adminId: string) {
  const ids = [...new Set(eventIds.map((id) => String(id).trim()).filter(Boolean))];
  const results: { eventId: string; ok: boolean; error?: string }[] = [];
  for (const eventId of ids) {
    const result = await adminApproveEvent(eventId, adminId);
    if ("error" in result && result.error === "NOT_FOUND") {
      results.push({ eventId, ok: false, error: "NOT_FOUND" });
    } else {
      results.push({ eventId, ok: true });
    }
  }
  return { results, approved: results.filter((r) => r.ok).length };
}

export async function adminBulkRejectEvents(
  eventIds: string[],
  adminId: string,
  reason?: string
) {
  const ids = [...new Set(eventIds.map((id) => String(id).trim()).filter(Boolean))];
  const results: { eventId: string; ok: boolean; error?: string }[] = [];
  for (const eventId of ids) {
    const result = await adminRejectEvent(eventId, adminId, reason);
    if ("error" in result && result.error === "NOT_FOUND") {
      results.push({ eventId, ok: false, error: "NOT_FOUND" });
    } else {
      results.push({ eventId, ok: true });
    }
  }
  return { results, rejected: results.filter((r) => r.ok).length };
}

export async function adminRejectEvent(
  eventId: string,
  adminId: string,
  reason?: string
) {
  const existing = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true },
  });

  if (!existing) {
    return { error: "NOT_FOUND" as const };
  }

  const now = new Date();

  const event = await prisma.event.update({
    where: { id: eventId },
    data: {
      status: "REJECTED",
      isPublic: false,
      rejectionReason: reason ?? "Rejected by admin",
      rejectedAt: now,
      rejectedById: adminId,
      isVerified: false,
      verifiedAt: null,
      verifiedBy: null,
    },
  });

  await invalidateEventCaches({ slug: event.slug, id: event.id });
  return { event };
}

export async function adminListVenues() {
  const venues = await prisma.user.findMany({
    where: { role: "VENUE_MANAGER" },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      venueName: true,
      venueCity: true,
      venueState: true,
      venueCountry: true,
      venueAddress: true,
      maxCapacity: true,
      totalHalls: true,
      averageRating: true,
      totalReviews: true,
      activeBookings: true,
      isActive: true,
      createdAt: true,
    },
    orderBy: { createdAt: "desc" },
  });

  return venues;
}

export async function adminListVisitors() {
  const registrations = await prisma.eventRegistration.findMany({
    where: {
      status: "CONFIRMED",
    },
    include: {
      user: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          avatar: true,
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
    orderBy: { registeredAt: "desc" },
    take: 200,
  });

  return registrations;
}

export type EventOverviewRange = "1m" | "3m" | "1y";

export function parseEventOverviewRange(raw: unknown): EventOverviewRange {
  const v = String(raw ?? "1m").toLowerCase().trim();
  if (v === "3m" || v === "3months" || v === "3-months") return "3m";
  if (v === "1y" || v === "1year" || v === "12m" || v === "1-year") return "1y";
  return "1m";
}

function eventOverviewRangeDays(range: EventOverviewRange): number {
  switch (range) {
    case "3m":
      return 90;
    case "1y":
      return 365;
    default:
      return 30;
  }
}

function startOfWeekMonday(d: Date): Date {
  const day = d.getDay();
  const diff = (day + 6) % 7;
  const out = new Date(d);
  out.setDate(out.getDate() - diff);
  out.setHours(0, 0, 0, 0);
  return out;
}

function eventTrendBucketKey(d: Date, range: EventOverviewRange): string {
  if (range === "1y") {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  }
  if (range === "3m") {
    return startOfWeekMonday(d).toISOString().slice(0, 10);
  }
  return d.toISOString().slice(0, 10);
}

type EventTrendRow = {
  key: string;
  label: string;
  eventsCreated: number;
  publishedEvents: number;
  registrations: number;
};

function buildEventOverviewTrend(
  events: { createdAt: Date; status: EventStatus }[],
  regs: { registeredAt: Date }[],
  range: EventOverviewRange,
): EventTrendRow[] {
  const now = new Date();
  const buckets: EventTrendRow[] = [];
  const bucketMap = new Map<string, EventTrendRow>();

  if (range === "1y") {
    for (let m = 11; m >= 0; m--) {
      const d = new Date(now.getFullYear(), now.getMonth() - m, 1);
      const key = eventTrendBucketKey(d, range);
      const row: EventTrendRow = {
        key,
        label: d.toLocaleString("en-GB", { month: "short", year: "2-digit" }),
        eventsCreated: 0,
        publishedEvents: 0,
        registrations: 0,
      };
      buckets.push(row);
      bucketMap.set(key, row);
    }
  } else if (range === "3m") {
    const endWeek = startOfWeekMonday(now);
    for (let w = 12; w >= 0; w--) {
      const d = new Date(endWeek);
      d.setDate(d.getDate() - w * 7);
      const key = eventTrendBucketKey(d, range);
      const row: EventTrendRow = {
        key,
        label: `${d.getDate()} ${d.toLocaleString("en-GB", { month: "short" })}`,
        eventsCreated: 0,
        publishedEvents: 0,
        registrations: 0,
      };
      buckets.push(row);
      bucketMap.set(key, row);
    }
  } else {
    for (let i = 29; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      d.setHours(0, 0, 0, 0);
      const key = eventTrendBucketKey(d, range);
      const row: EventTrendRow = {
        key,
        label: `${d.getDate()} ${d.toLocaleString("en-GB", { month: "short" })}`,
        eventsCreated: 0,
        publishedEvents: 0,
        registrations: 0,
      };
      buckets.push(row);
      bucketMap.set(key, row);
    }
  }

  for (const e of events) {
    const k = eventTrendBucketKey(e.createdAt, range);
    const row = bucketMap.get(k);
    if (row) {
      row.eventsCreated += 1;
      if (e.status === "PUBLISHED") row.publishedEvents += 1;
    }
  }
  for (const r of regs) {
    const k = eventTrendBucketKey(r.registeredAt, range);
    const row = bucketMap.get(k);
    if (row) row.registrations += 1;
  }
  return buckets;
}

export async function adminGetEventOverviewTrend(range: EventOverviewRange = "1m") {
  return cached(CACHE_KEYS.adminEventOverview(range), CACHE_TTL.ADMIN_EVENT_OVERVIEW, () =>
    adminGetEventOverviewTrendFromDb(range),
  );
}

async function adminGetEventOverviewTrendFromDb(range: EventOverviewRange = "1m") {
  const start = new Date();
  start.setDate(start.getDate() - eventOverviewRangeDays(range));
  start.setHours(0, 0, 0, 0);

  const [eventsForTrend, regsForTrend] = await Promise.all([
    prisma.event.findMany({
      where: { createdAt: { gte: start } },
      select: { createdAt: true, status: true },
    }),
    prisma.eventRegistration.findMany({
      where: { registeredAt: { gte: start }, status: "CONFIRMED" },
      select: { registeredAt: true },
    }),
  ]);

  return {
    range,
    trend: buildEventOverviewTrend(eventsForTrend, regsForTrend, range),
    periodStart: start.toISOString(),
    periodEnd: new Date().toISOString(),
  };
}

const EVENT_STATUS_DONUT_COLORS: Record<string, string> = {
  PUBLISHED: "#22c55e",
  PENDING_APPROVAL: "#f97316",
  DRAFT: "#94a3b8",
  REJECTED: "#ef4444",
  CANCELLED: "#64748b",
  COMPLETED: "#3b82f6",
}

export async function adminGetDashboardSummary(eventRange: EventOverviewRange = "1m") {
  return cached(CACHE_KEYS.adminDashboard(eventRange), CACHE_TTL.ADMIN_DASHBOARD, () =>
    adminGetDashboardSummaryFromDb(eventRange),
  );
}

async function adminGetDashboardSummaryFromDb(eventRange: EventOverviewRange = "1m") {
  const rangeStart = new Date()
  rangeStart.setDate(rangeStart.getDate() - eventOverviewRangeDays(eventRange))
  rangeStart.setHours(0, 0, 0, 0)

  const eventCardSelect = {
    id: true,
    title: true,
    status: true,
    startDate: true,
    endDate: true,
    createdAt: true,
    slug: true,
    city: true,
    country: true,
    isVirtual: true,
    bannerImage: true,
    thumbnailImage: true,
    images: true,
    currentAttendees: true,
    maxAttendees: true,
  } as const

  const [
    totalEvents,
    publishedEvents,
    organizers,
    exhibitors,
    venues,
    attendees,
    recentEvents,
    recentRegistrations,
    eventsForTrend,
    regsForTrend,
    statusBreakdown,
    topEventsByAttendees,
    revenueSum,
    upcomingEvents,
  ] = await Promise.all([
    prisma.event.count(),
    prisma.event.count({ where: { status: "PUBLISHED" } }),
    prisma.user.count({ where: { role: "ORGANIZER" } }),
    prisma.user.count({ where: { role: "EXHIBITOR" } }),
    prisma.user.count({ where: { role: "VENUE_MANAGER" } }),
    prisma.user.count({ where: { role: "ATTENDEE" } }),
    prisma.event.findMany({
      orderBy: { createdAt: "desc" },
      take: 5,
      select: eventCardSelect,
    }),
    prisma.eventRegistration.findMany({
      where: { status: "CONFIRMED" },
      orderBy: { registeredAt: "desc" },
      take: 5,
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
        event: {
          select: eventCardSelect,
        },
      },
    }),
    prisma.event.findMany({
      where: { createdAt: { gte: rangeStart } },
      select: { createdAt: true, status: true },
    }),
    prisma.eventRegistration.findMany({
      where: { registeredAt: { gte: rangeStart }, status: "CONFIRMED" },
      select: { registeredAt: true },
    }),
    prisma.event.groupBy({
      by: ["status"],
      _count: { id: true },
    }),
    prisma.event.findMany({
      orderBy: { currentAttendees: "desc" },
      take: 5,
      select: {
        id: true,
        title: true,
        currentAttendees: true,
        maxAttendees: true,
      },
    }),
    prisma.eventRegistration.aggregate({
      where: { status: "CONFIRMED" },
      _sum: { totalAmount: true },
    }),
    prisma.event.findMany({
      where: {
        startDate: { gte: new Date() },
        endDate: { gte: prisma.event.fields.startDate },
        status: { in: ["PUBLISHED", "PENDING_APPROVAL"] },
      },
      orderBy: { startDate: "asc" },
      take: 8,
      select: eventCardSelect,
    }),
  ])

  const trend = buildEventOverviewTrend(eventsForTrend, regsForTrend, eventRange)

  const registrationsByStatus = statusBreakdown
    .filter((row) => (row._count.id ?? 0) > 0)
    .map((row) => ({
      name: toStatusLabel(row.status),
      status: row.status,
      value: row._count.id,
      color: EVENT_STATUS_DONUT_COLORS[row.status] ?? "#94a3b8",
    }))

  const topEvents = topEventsByAttendees.map((e) => ({
    id: e.id,
    title: e.title,
    registrations: e.currentAttendees,
    maxAttendees: e.maxAttendees,
  }))

  const revenueTotal = revenueSum._sum.totalAmount ?? 0

  return {
    totals: {
      totalEvents,
      publishedEvents,
      organizers,
      exhibitors,
      venues,
      attendees,
    },
    recentEvents,
    recentRegistrations,
    upcomingEvents,
    dashboardCharts: {
      trend,
      eventRange,
    },
    registrationsByStatus,
    topEvents,
    revenue: {
      total: revenueTotal,
      currency: "USD",
    },
  }
}

export async function adminListEventCategories(): Promise<{ id: string; name: string; eventCount: number; isActive: boolean }[]> {
  const events = await prisma.event.findMany({
    select: { category: true },
  });
  const countByCategory: Record<string, number> = {};
  for (const e of events) {
    const cats = Array.isArray(e.category) ? e.category : [];
    for (const c of cats) {
      const name = String(c || "").trim();
      if (!name) continue;
      countByCategory[name] = (countByCategory[name] ?? 0) + 1;
    }
  }
  return Object.entries(countByCategory).map(([name]) => ({
    id: name,
    name,
    eventCount: countByCategory[name],
    isActive: true,
  }));
}

type EventMailListRow = {
  source: "SUB_ADMIN" | "BULK_UPLOAD";
  eventTitle: string;
  organizerEmail: string;
  organizerName: string;
  createdAt: string;
  emailVerified: boolean;
};

function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export async function adminGetEventMailCandidates(): Promise<EventMailListRow[]> {
  const [subAdminLogs, importJobs] = await Promise.all([
    prisma.adminLog.findMany({
      where: {
        action: "EVENT_CREATED",
        adminType: "SUB_ADMIN",
      },
      orderBy: { createdAt: "desc" },
      select: {
        createdAt: true,
        details: true,
      },
      take: 300,
    }),
    prisma.eventImportJob.findMany({
      where: { status: "COMPLETED" },
      orderBy: { createdAt: "desc" },
      select: {
        createdAt: true,
        importedSummary: true,
      },
      take: 120,
    }),
  ]);

  const organizerIds = new Set<string>();
  for (const row of subAdminLogs) {
    const d = asObject(row.details);
    const organizerId = asString(d.organizerId);
    if (organizerId) organizerIds.add(organizerId);
  }

  const users = organizerIds.size
    ? await prisma.user.findMany({
        where: { id: { in: Array.from(organizerIds) } },
        select: { id: true, email: true, firstName: true, lastName: true },
      })
    : [];
  const userMap = new Map(users.map((u) => [u.id, u]));

  const out: EventMailListRow[] = [];

  for (const row of subAdminLogs) {
    const d = asObject(row.details);
    const title = asString(d.title);
    const organizerId = asString(d.organizerId);
    const organizer = organizerId ? userMap.get(organizerId) : null;
    const email = organizer?.email || "";
    if (!title || !email) continue;
    out.push({
      source: "SUB_ADMIN",
      eventTitle: title,
      organizerEmail: email,
      organizerName: [organizer?.firstName, organizer?.lastName].filter(Boolean).join(" ").trim() || "Organizer",
      createdAt: row.createdAt.toISOString(),
      emailVerified: false,
    });
  }

  for (const job of importJobs) {
    const items = Array.isArray(job.importedSummary) ? (job.importedSummary as unknown[]) : [];
    for (const item of items) {
      const row = asObject(item);
      const title = asString(row.title);
      const email = asString(row.organizerEmail).toLowerCase();
      if (!title || !email) continue;
      out.push({
        source: "BULK_UPLOAD",
        eventTitle: title,
        organizerEmail: email,
        organizerName: "Organizer",
        createdAt: job.createdAt.toISOString(),
        emailVerified: false,
      });
    }
  }

  const uniqueEmails = [
    ...new Set(out.map((row) => row.organizerEmail.trim().toLowerCase()).filter(Boolean)),
  ];
  const organizerUsers = uniqueEmails.length
    ? await prisma.user.findMany({
        where: { email: { in: uniqueEmails }, role: "ORGANIZER" },
        select: {
          email: true,
          emailVerified: true,
          firstName: true,
          lastName: true,
        },
      })
    : [];
  const organizerByEmail = new Map(
    organizerUsers
      .filter((u): u is typeof u & { email: string } => typeof u.email === "string" && u.email.trim() !== "")
      .map((u) => [u.email.trim().toLowerCase(), u]),
  );

  const enriched = out.map((row) => {
    const emailKey = row.organizerEmail.trim().toLowerCase();
    const user = organizerByEmail.get(emailKey);
    const nameFromUser = user
      ? [user.firstName, user.lastName].filter(Boolean).join(" ").trim()
      : "";
    return {
      ...row,
      emailVerified: user?.emailVerified ?? false,
      organizerName:
        row.organizerName && row.organizerName !== "Organizer"
          ? row.organizerName
          : nameFromUser || row.organizerName,
    };
  });

  return enriched.slice(0, 500);
}

export async function adminSendEventListingEmail(params: { organizerEmail: string; eventTitles: string[] }) {
  const organizerEmail = params.organizerEmail.trim().toLowerCase();
  const eventTitles = params.eventTitles.map((t) => t.trim()).filter(Boolean);
  if (!organizerEmail || eventTitles.length === 0) {
    throw new Error("organizerEmail and eventTitles are required");
  }

  const organizer = await prisma.user.findFirst({
    where: { email: organizerEmail, role: "ORGANIZER" },
    select: { id: true, firstName: true },
  });
  if (!organizer) {
    throw new Error("Organizer not found");
  }

  const resetToken = randomBytes(32).toString("hex");
  const resetTokenExpiry = new Date(Date.now() + 15 * 60 * 1000);

  await prisma.user.update({
    where: { id: organizer.id },
    data: { resetToken, resetTokenExpiry },
  });

  const base = resolveFrontendBase().replace(/\/$/, "");
  const resetPasswordUrl = `${base}/reset-password?token=${resetToken}&email=${encodeURIComponent(organizerEmail)}`;

  await sendEventListingThankYouEmail({
    toEmail: organizerEmail,
    firstName: organizer.firstName || "there",
    eventTitles,
    resetPasswordUrl,
  });
}

