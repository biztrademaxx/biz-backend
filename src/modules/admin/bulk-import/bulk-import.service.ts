import type { AdminType, Prisma } from "@prisma/client";
import prisma from "../../../config/prisma";
import { parseWorkbookToRows } from "../event-import/event-import.service";
import { createVenue, normalizeVenueName, updateVenue } from "../venues/venues.service";

type ImportError = { row: number; message: string };
type ImportResult = {
  processed: number;
  successCount: number;
  createdCount: number;
  updatedCount: number;
  errorCount: number;
  errors: ImportError[];
};

function normKey(v: unknown): string {
  return str(v).toLowerCase().replace(/\s+/g, " ").trim();
}

function buildOrganizerNameKey(input: {
  organizationName?: unknown;
  firstName?: unknown;
  lastName?: unknown;
}): string {
  const org = normKey(input.organizationName);
  if (org) return `org:${org}`;
  const full = [normKey(input.firstName), normKey(input.lastName)].filter(Boolean).join(" ").trim();
  if (full) return `person:${full}`;
  return "";
}

function str(v: unknown): string {
  return String(v ?? "").trim();
}

function splitList(v: unknown): string[] {
  const raw = str(v);
  if (!raw) return [];
  return raw
    .split(/[,|]/g)
    .map((x) => x.trim())
    .filter(Boolean);
}

function asBool(v: unknown, defaultValue = true): boolean {
  const raw = str(v).toLowerCase();
  if (!raw) return defaultValue;
  if (["true", "1", "yes", "y"].includes(raw)) return true;
  if (["false", "0", "no", "n"].includes(raw)) return false;
  return defaultValue;
}

/** First non-empty match by exact key, then case-insensitive key match (Excel headers vary). */
function pickCell(row: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(row, key)) {
      const v = str(row[key]);
      if (v) return v;
    }
  }
  const norm = (s: string) => s.replace(/^\uFEFF/, "").toLowerCase().replace(/\s+/g, " ").trim();
  const rowNorm = new Map<string, unknown>();
  for (const k of Object.keys(row)) {
    rowNorm.set(norm(k), row[k]);
  }
  for (const key of keys) {
    const v = str(rowNorm.get(norm(key)));
    if (v) return v;
  }
  return "";
}

type OrganizerImportPayload = {
  email: string;
  firstName: string;
  lastName: string;
  phone: string | null;
  website: string | null;
  company: string | null;
  organizationName: string | null;
  description: string | null;
  headquarters: string | null;
  organizerCity: string | null;
  organizerState: string | null;
  organizerCountry: string | null;
  location: string | null;
  founded: string | null;
  teamSize: string | null;
  specialties: string[];
  businessEmail: string | null;
  businessPhone: string | null;
  businessAddress: string | null;
  taxId: string | null;
  isActive: boolean;
  isVerified: boolean;
};

type ExistingOrganizerRow = {
  id: string;
  email: string | null;
  organizationName: string | null;
  firstName: string;
  lastName: string;
  organizerCity: string | null;
  organizerState: string | null;
  organizerCountry: string | null;
  headquarters: string | null;
  phone: string | null;
  website: string | null;
  company: string | null;
  location: string | null;
};

/** On re-import: only overwrite fields when the spreadsheet cell had a value. */
function buildOrganizerUpdateData(
  existing: ExistingOrganizerRow,
  payload: OrganizerImportPayload,
): Prisma.UserUpdateInput {
  const city = payload.organizerCity ?? existing.organizerCity;
  const state = payload.organizerState ?? existing.organizerState;
  const country = payload.organizerCountry ?? existing.organizerCountry;
  const locationLine = [city, state, country].filter(Boolean).join(", ");

  return {
    firstName: payload.firstName || existing.firstName,
    lastName: payload.lastName || existing.lastName,
    phone: payload.phone ?? existing.phone,
    website: payload.website ?? existing.website,
    company: payload.company ?? existing.company,
    organizationName: payload.organizationName ?? existing.organizationName,
    headquarters: payload.headquarters ?? existing.headquarters,
    organizerCity: city,
    organizerState: state,
    organizerCountry: country,
    location: locationLine || null,
  };
}

function toOrganizerCreateData(payload: OrganizerImportPayload): Prisma.UserCreateInput {
  return {
    email: payload.email,
    role: "ORGANIZER",
    firstName: payload.firstName,
    lastName: payload.lastName,
    phone: payload.phone,
    website: payload.website,
    company: payload.company,
    organizationName: payload.organizationName,
    description: payload.description,
    headquarters: payload.headquarters,
    organizerCity: payload.organizerCity,
    organizerState: payload.organizerState,
    organizerCountry: payload.organizerCountry,
    location: payload.location,
    founded: payload.founded,
    teamSize: payload.teamSize,
    specialties: payload.specialties,
    businessEmail: payload.businessEmail,
    businessPhone: payload.businessPhone,
    businessAddress: payload.businessAddress,
    taxId: payload.taxId,
    isActive: payload.isActive,
    isVerified: payload.isVerified,
  };
}

export async function importOrganizersFromFile(params: {
  buffer: Buffer;
  adminId?: string;
  adminType?: "SUPER_ADMIN" | "SUB_ADMIN";
}): Promise<ImportResult> {
  const rows = parseWorkbookToRows(params.buffer, "organizers-import");
  const errors: ImportError[] = [];
  let createdCount = 0;
  let updatedCount = 0;
  const prepared: Array<OrganizerImportPayload & { __nameKey: string }> = [];
  const seenEmails = new Set<string>();
  const seenNameKeys = new Set<string>();
  const rowByEmail = new Map<string, number>();
  const rowByNameKey = new Map<string, number>();

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const rowNo = index + 2;
    try {
      const email = pickCell(row, "email", "Email").toLowerCase();
      if (!email) throw new Error("email is required");
      if (seenEmails.has(email)) {
        errors.push({ row: rowNo, message: `Duplicate email in file: ${email}` });
        continue;
      }
      seenEmails.add(email);
      rowByEmail.set(email, rowNo);

      const organizationName = pickCell(
        row,
        "Organization Name",
        "organization name",
        "organizationName",
        "Organization",
        "company",
        "Company",
      );
      const country = pickCell(
        row,
        "country",
        "Country",
        "organizer country",
        "organizerCountry",
        "Organizer Country",
      );
      const state = pickCell(
        row,
        "state",
        "State",
        "organizer state",
        "organizerState",
        "Organizer State",
        "province",
        "Province",
      );
      const city = pickCell(row, "city", "City", "organizer city", "organizerCity", "Organizer City");
      const headquarters = pickCell(
        row,
        "company headquarters address",
        "Company Headquarters Address",
        "headquarters",
        "Headquarters",
      );
      const website = pickCell(row, "website", "Website");
      const phone = pickCell(row, "phone number", "Phone Number", "phone", "Phone");
      const firstName = pickCell(row, "firstName", "First Name") || "Organizer";
      const lastName = pickCell(row, "lastName", "Last Name") || "";
      const nameKey = buildOrganizerNameKey({ organizationName, firstName, lastName });
      if (!nameKey) throw new Error("organizer name is required (Organization Name or First/Last Name)");
      if (seenNameKeys.has(nameKey)) {
        errors.push({ row: rowNo, message: `Duplicate organizer name in file: ${organizationName || `${firstName} ${lastName}`.trim()}` });
        continue;
      }
      seenNameKeys.add(nameKey);
      rowByNameKey.set(nameKey, rowNo);
      const locationLine = [city, state, country].filter(Boolean).join(", ");
      const item: OrganizerImportPayload & { __nameKey: string } = {
        email,
        firstName,
        lastName,
        phone: phone || null,
        website: website || null,
        company: organizationName || null,
        organizationName: organizationName || null,
        __nameKey: nameKey,
        description: str(row.description) || null,
        headquarters: headquarters || null,
        organizerCity: city ? city : null,
        organizerState: state ? state : null,
        organizerCountry: country ? country : null,
        location: locationLine || null,
        founded: str(row.founded) || null,
        teamSize: str(row.teamSize) || null,
        specialties: splitList(row.specialties),
        businessEmail: str(row.businessEmail) || null,
        businessPhone: str(row.businessPhone) || null,
        businessAddress: str(row.businessAddress) || null,
        taxId: str(row.taxId) || null,
        isActive: asBool(row.isActive, true),
        isVerified: asBool(row.isVerified, false),
      };
      prepared.push(item);
    } catch (e: any) {
      errors.push({ row: rowNo, message: e?.message || "Failed to import organizer" });
    }
  }

  if (prepared.length > 0) {
    const candidateEmails = prepared.map((item) => String(item.email));
    const candidateOrgNames = prepared
      .map((item) => str(item.organizationName))
      .filter(Boolean);
    const candidateFirstNames = prepared.map((item) => str(item.firstName)).filter(Boolean);
    const candidateLastNames = prepared.map((item) => str(item.lastName)).filter(Boolean);
    const existingUsers = await prisma.user.findMany({
      where: {
        role: "ORGANIZER",
        OR: [
          { email: { in: candidateEmails } },
          { organizationName: { in: candidateOrgNames } },
          { AND: [{ firstName: { in: candidateFirstNames } }, { lastName: { in: candidateLastNames } }] },
        ],
      },
      select: {
        id: true,
        email: true,
        organizationName: true,
        firstName: true,
        lastName: true,
        organizerCity: true,
        organizerState: true,
        organizerCountry: true,
        headquarters: true,
        phone: true,
        website: true,
        company: true,
        location: true,
      },
    });

    const existingByEmail = new Map<string, ExistingOrganizerRow>();
    for (const u of existingUsers) {
      const em = String(u.email ?? "").toLowerCase();
      if (em) existingByEmail.set(em, u as ExistingOrganizerRow);
    }

    const existingNameToEmail = new Map<string, string>();
    for (const u of existingUsers) {
      const nk = buildOrganizerNameKey({
        organizationName: u.organizationName,
        firstName: u.firstName,
        lastName: u.lastName,
      });
      const em = String(u.email ?? "").toLowerCase();
      if (nk && em) existingNameToEmail.set(nk, em);
    }

    const toCreate: OrganizerImportPayload[] = [];

    for (const item of prepared) {
      const email = item.email.toLowerCase();
      const nameKey = item.__nameKey;
      const rowNo = rowByEmail.get(email) ?? 0;
      const existingByMail = existingByEmail.get(email);

      if (existingByMail) {
        try {
          const { __nameKey: _nk, ...payload } = item;
          await prisma.user.update({
            where: { id: existingByMail.id },
            data: buildOrganizerUpdateData(existingByMail, payload),
          });
          updatedCount += 1;
        } catch (e: any) {
          errors.push({
            row: rowNo,
            message: e?.message || "Failed to update existing organizer",
          });
        }
        continue;
      }

      const conflictingEmail = nameKey ? existingNameToEmail.get(nameKey) : undefined;
      if (nameKey && conflictingEmail && conflictingEmail !== email) {
        errors.push({
          row: rowByNameKey.get(nameKey) ?? rowNo,
          message: `Organizer name already used by another account (${conflictingEmail})`,
        });
        continue;
      }

      const { __nameKey: _nk, ...payload } = item;
      toCreate.push(payload);
    }

    for (const payload of toCreate) {
      const email = payload.email.toLowerCase();
      const rowNo = rowByEmail.get(email) ?? 0;
      try {
        await prisma.user.create({ data: toOrganizerCreateData(payload) });
        createdCount += 1;
      } catch (e: any) {
        errors.push({
          row: rowNo,
          message: e?.message || "Failed to create organizer",
        });
      }
    }
  }

  const successCount = createdCount + updatedCount;

  if (params.adminId) {
    const adminType: AdminType = params.adminType ?? "SUPER_ADMIN";
    const importDetails = {
      processed: rows.length,
      successCount,
      createdCount,
      updatedCount,
      errorCount: errors.length,
    } as Prisma.InputJsonValue;

    await prisma.adminLog.create({
      data: {
        adminId: params.adminId,
        adminType,
        action: "ADMIN_ORGANIZER_BULK_IMPORTED",
        resource: "ORGANIZER",
        details: importDetails,
      },
    });
    if (updatedCount > 0) {
      await prisma.adminLog.create({
        data: {
          adminId: params.adminId,
          adminType,
          action: "ADMIN_ORGANIZER_BULK_UPDATED",
          resource: "ORGANIZER",
          details: {
            processed: rows.length,
            updatedCount,
            createdCount,
            errorCount: errors.length,
          } as Prisma.InputJsonValue,
        },
      });
    }
  }

  return {
    processed: rows.length,
    successCount,
    createdCount,
    updatedCount,
    errorCount: errors.length,
    errors,
  };
}

function parseOptionalBool(v: unknown): boolean | undefined {
  const raw = str(v).toLowerCase();
  if (!raw) return undefined;
  if (["true", "1", "yes", "y"].includes(raw)) return true;
  if (["false", "0", "no", "n"].includes(raw)) return false;
  return undefined;
}

function parseOptionalCapacity(v: unknown): number | undefined {
  const raw = str(v);
  if (!raw) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid maxCapacity "${raw}"`);
  }
  return Math.floor(num);
}

type ExistingVenueRow = {
  id: string;
  email: string | null;
  venueName: string | null;
  venueImages: string[];
  avatar: string | null;
};

type VenueImportFields = {
  firstName?: string;
  lastName?: string;
  phone?: string;
  avatar?: string;
  venueImages: string[];
  venueName: string;
  venueCity?: string;
  venueState?: string;
  venueCountry?: string;
  venueAddress?: string;
  maxCapacity?: number;
  isActive?: boolean;
};

/** Only include permitted fields that had non-empty spreadsheet values. */
export function buildVenueUpdatePayload(
  existing: Pick<ExistingVenueRow, "venueImages" | "avatar">,
  fields: VenueImportFields,
): Record<string, unknown> {
  const update: Record<string, unknown> = {};
  if (fields.firstName) update.firstName = fields.firstName;
  if (fields.lastName) update.lastName = fields.lastName;
  if (fields.phone) update.phone = fields.phone;
  if (fields.venueName) update.venueName = fields.venueName;
  if (fields.venueCity) update.venueCity = fields.venueCity;
  if (fields.venueState) update.venueState = fields.venueState;
  if (fields.venueCountry) update.venueCountry = fields.venueCountry;
  if (fields.venueAddress) update.venueAddress = fields.venueAddress;
  if (fields.maxCapacity !== undefined) update.maxCapacity = fields.maxCapacity;
  if (fields.isActive !== undefined) update.isActive = fields.isActive;
  if (fields.avatar) update.avatar = fields.avatar;
  if (fields.venueImages.length > 0) {
    const existingImages = Array.isArray(existing.venueImages) ? existing.venueImages.filter(Boolean) : [];
    const merged = [...existingImages];
    for (const img of fields.venueImages) {
      if (!merged.includes(img)) merged.push(img);
    }
    update.venueImages = merged;
  }
  return update;
}

export async function importVenuesFromFile(params: {
  buffer: Buffer;
  adminId?: string;
  adminType?: "SUPER_ADMIN" | "SUB_ADMIN";
}): Promise<ImportResult> {
  const rows = parseWorkbookToRows(params.buffer, "venues-import");
  const errors: ImportError[] = [];
  let createdCount = 0;
  let updatedCount = 0;
  const seenEmails = new Set<string>();
  const seenVenueNames = new Set<string>();

  const existingVenues = await prisma.user.findMany({
    where: { role: "VENUE_MANAGER" },
    select: {
      id: true,
      email: true,
      venueName: true,
      venueImages: true,
      avatar: true,
    },
  });

  const existingByEmail = new Map<string, ExistingVenueRow>();
  const existingByName = new Map<string, ExistingVenueRow[]>();
  const addVenueToNameMap = (venue: ExistingVenueRow) => {
    const key = normalizeVenueName(venue.venueName);
    if (!key) return;
    const list = existingByName.get(key) ?? [];
    list.push(venue);
    existingByName.set(key, list);
  };
  const removeVenueFromNameMap = (venue: ExistingVenueRow) => {
    const key = normalizeVenueName(venue.venueName);
    if (!key) return;
    const list = existingByName.get(key);
    if (!list) return;
    const filtered = list.filter((v) => v.id !== venue.id);
    if (filtered.length > 0) existingByName.set(key, filtered);
    else existingByName.delete(key);
  };

  for (const v of existingVenues) {
    const em = str(v.email).toLowerCase();
    if (em) existingByEmail.set(em, v);
    addVenueToNameMap(v);
  }

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const rowNo = index + 2;
    try {
      const email = pickCell(row, "email", "Email").toLowerCase();
      const venueName = pickCell(row, "venueName", "Venue Name", "name");
      if (!email) throw new Error("email is required");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error(`Invalid email "${email}"`);
      }
      if (!venueName) throw new Error("venueName is required");

      if (seenEmails.has(email)) {
        throw new Error(`Duplicate email in file: "${email}"`);
      }
      seenEmails.add(email);

      const venueNorm = normalizeVenueName(venueName);
      if (seenVenueNames.has(venueNorm)) {
        throw new Error(`Duplicate venue name in file: "${venueName}"`);
      }
      seenVenueNames.add(venueNorm);

      const logo = str(row.venueImage || row.logo || row.avatar);
      const fields: VenueImportFields = {
        firstName: str(row.firstName || row.contactPerson) || undefined,
        lastName: str(row.lastName) || undefined,
        phone: str(row.phone || row.mobile) || undefined,
        avatar: logo || undefined,
        venueImages: [logo, ...splitList(row.venueImages)].filter(Boolean),
        venueName,
        venueCity: str(row.venueCity || row.city) || undefined,
        venueState: str(row.venueState || row.state) || undefined,
        venueCountry: str(row.venueCountry || row.country) || undefined,
        venueAddress: str(row.venueAddress || row.address) || undefined,
        maxCapacity: parseOptionalCapacity(row.maxCapacity),
        isActive: parseOptionalBool(row.isActive),
      };

      const matchedByEmail = existingByEmail.get(email);
      const nameMatches = existingByName.get(venueNorm) ?? [];

      // 1. Existing email: update permitted non-empty venue fields (never overwrite with blanks)
      if (matchedByEmail) {
        const conflictingByName = nameMatches.filter((v) => v.id !== matchedByEmail.id);
        if (conflictingByName.length > 0) {
          const conflictDesc = conflictingByName
            .map((v) => v.email || v.id)
            .join(", ");
          throw new Error(
            `VENUE_NAME_CONFLICT (needs review): venue name "${venueName}" already belongs to another venue (${conflictDesc})`,
          );
        }

        const updatePayload = buildVenueUpdatePayload(matchedByEmail, fields);
        if (Object.keys(updatePayload).length > 0) {
          await updateVenue(matchedByEmail.id, updatePayload);
          if (fields.venueName && normalizeVenueName(matchedByEmail.venueName) !== venueNorm) {
            removeVenueFromNameMap(matchedByEmail);
            matchedByEmail.venueName = fields.venueName;
            addVenueToNameMap(matchedByEmail);
          }
          if (fields.avatar) matchedByEmail.avatar = fields.avatar;
          if (Array.isArray(updatePayload.venueImages)) {
            matchedByEmail.venueImages = updatePayload.venueImages as string[];
          }
        }
        updatedCount += 1;

        if (params.adminId) {
          await prisma.adminLog.create({
            data: {
              adminId: params.adminId,
              adminType: params.adminType ?? "SUPER_ADMIN",
              action: "ADMIN_VENUE_BULK_UPDATED",
              resource: "VENUE",
              resourceId: matchedByEmail.id,
              details: { email, venueName, updatedFields: Object.keys(updatePayload) },
            },
          });
        }
        continue;
      }

      // 2. Existing venue name (different/no email match): flag for review before updating
      if (nameMatches.length > 0) {
        const matchDesc = nameMatches.map((v) => v.email || v.id).join(", ");
        throw new Error(
          `VENUE_NAME_EXISTS (needs review): venue "${venueName}" already exists (${matchDesc}). Review before updating.`,
        );
      }

      // Check email collision with non-venue account before creating
      const otherRoleUser = await prisma.user.findFirst({
        where: { email: { equals: email, mode: "insensitive" } },
        select: { id: true, role: true },
      });
      if (otherRoleUser) {
        throw new Error(
          `VENUE_EMAIL_CONFLICT (needs review): email "${email}" already belongs to an account with role ${otherRoleUser.role}`,
        );
      }

      // 3. New venue: create only after validation
      const created = await createVenue({
        email,
        firstName: fields.firstName || venueName || "Venue",
        lastName: fields.lastName || "",
        phone: fields.phone,
        avatar: fields.avatar,
        venueImages: fields.venueImages,
        venueName: fields.venueName,
        venueCity: fields.venueCity,
        venueState: fields.venueState,
        venueCountry: fields.venueCountry,
        venueAddress: fields.venueAddress,
        maxCapacity: fields.maxCapacity,
        isActive: fields.isActive ?? true,
      });
      createdCount += 1;

      if (created?.id) {
        const createdRow: ExistingVenueRow = {
          id: created.id,
          email,
          venueName: fields.venueName,
          venueImages: fields.venueImages,
          avatar: fields.avatar ?? null,
        };
        existingByEmail.set(email, createdRow);
        addVenueToNameMap(createdRow);
      }

      if (params.adminId && created?.id) {
        await prisma.adminLog.create({
          data: {
            adminId: params.adminId,
            adminType: params.adminType ?? "SUPER_ADMIN",
            action: "ADMIN_VENUE_BULK_IMPORTED",
            resource: "VENUE",
            resourceId: created.id,
            details: { email, venueName },
          },
        });
      }
    } catch (e: any) {
      errors.push({ row: rowNo, message: e?.message || "Failed to import venue" });
    }
  }

  return {
    processed: rows.length,
    successCount: createdCount + updatedCount,
    createdCount,
    updatedCount,
    errorCount: errors.length,
    errors,
  };
}
