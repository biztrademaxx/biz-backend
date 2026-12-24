import {
  buildImportDuplicateFingerprint,
  duplicateKeyFromFingerprint,
  eventMatchesFingerprint,
  normalizeImportLabel,
  venuesAreDistinctEdition,
} from "../../src/modules/admin/event-import/event-import-dedupe";

describe("event-import dedupe", () => {
  it("normalizes labels for comparison", () => {
    expect(normalizeImportLabel("  Tech   Expo  ")).toBe("tech expo");
    expect(normalizeImportLabel("Bangalore Expo")).toBe("bangalore expo");
    expect(normalizeImportLabel("Tech-Expo!")).toBe("tech expo");
  });

  it("treats same eventTitle + organizerName as one duplicate key", () => {
    const row = {
      eventTitle: "Tech Expo",
      organizerName: "Acme Events",
      startDate: "2025-05-01",
      startTime: "10:00",
      venueName: "Bangalore Expo",
    };
    const fp1 = buildImportDuplicateFingerprint(row);
    const fp2 = buildImportDuplicateFingerprint({
      ...row,
      eventTitle: "  tech expo  ",
      organizerName: "  ACME EVENTS ",
      startDate: "2026-06-01",
      venueName: "Mumbai Expo",
    });
    expect(duplicateKeyFromFingerprint(fp1)).toBe(duplicateKeyFromFingerprint(fp2));
  });

  it("allows same eventTitle with different organizerName", () => {
    const orgA = duplicateKeyFromFingerprint(
      buildImportDuplicateFingerprint({
        eventTitle: "Tech Expo",
        organizerName: "Acme Events",
        startDate: "2025-05-01",
      }),
    );
    const orgB = duplicateKeyFromFingerprint(
      buildImportDuplicateFingerprint({
        eventTitle: "Tech Expo",
        organizerName: "Beta Events",
        startDate: "2025-05-01",
      }),
    );
    expect(orgA).not.toBe(orgB);
  });

  it("allows different eventTitle with same organizerName", () => {
    const eventA = duplicateKeyFromFingerprint(
      buildImportDuplicateFingerprint({
        eventTitle: "Tech Expo",
        organizerName: "Acme Events",
        startDate: "2025-05-01",
      }),
    );
    const eventB = duplicateKeyFromFingerprint(
      buildImportDuplicateFingerprint({
        eventTitle: "Auto Expo",
        organizerName: "Acme Events",
        startDate: "2025-05-01",
      }),
    );
    expect(eventA).not.toBe(eventB);
  });

  it("matches existing database event when both title and organizer name match", () => {
    const fp = buildImportDuplicateFingerprint({
      eventTitle: "Tech Expo",
      organizerName: "Acme Events",
      startDate: "2025-05-01",
    });
    expect(
      eventMatchesFingerprint(
        {
          title: "  tech expo ",
          startDate: new Date("2026-01-15T04:30:00.000Z"),
          organizer: { organizationName: "ACME EVENTS" },
        },
        fp,
      ),
    ).toBe(true);
    expect(
      eventMatchesFingerprint(
        {
          title: "Tech Expo",
          startDate: new Date("2025-05-01T04:30:00.000Z"),
          organizer: { company: "Acme Events" },
        },
        fp,
      ),
    ).toBe(true);
    expect(
      eventMatchesFingerprint(
        {
          title: "Tech Expo",
          startDate: new Date("2025-05-01T04:30:00.000Z"),
          organizer: { firstName: "Acme", lastName: "Events" },
        },
        fp,
      ),
    ).toBe(true);
  });

  it("does not match when organizer name differs", () => {
    const fp = buildImportDuplicateFingerprint({
      eventTitle: "Tech Expo",
      organizerName: "Acme Events",
      startDate: "2025-05-01",
    });
    expect(
      eventMatchesFingerprint(
        {
          title: "Tech Expo",
          startDate: new Date("2025-05-01T04:30:00.000Z"),
          organizer: { organizationName: "Beta Events" },
        },
        fp,
      ),
    ).toBe(false);
  });

  it("does not match when event title differs", () => {
    const fp = buildImportDuplicateFingerprint({
      eventTitle: "Tech Expo",
      organizerName: "Acme Events",
      startDate: "2025-05-01",
    });
    expect(
      eventMatchesFingerprint(
        {
          title: "Auto Expo",
          startDate: new Date("2025-05-01T04:30:00.000Z"),
          organizer: { organizationName: "Acme Events" },
        },
        fp,
      ),
    ).toBe(false);
  });

  it("keeps the spreadsheet calendar day for IST (not UTC)", () => {
    const fp = buildImportDuplicateFingerprint({
      eventTitle: "Tech Expo",
      organizerName: "Acme Events",
      startDate: "01-08-2026",
      startTime: "00:30",
      timezone: "Asia/Kolkata",
      venueName: "",
    });
    expect(fp.calendarDay).toBe("2026-08-01");
  });

  it("keeps venuesAreDistinctEdition helper behavior", () => {
    expect(venuesAreDistinctEdition("bangalore expo", "mumbai expo")).toBe(true);
    expect(venuesAreDistinctEdition("bangalore expo", "")).toBe(false);
    expect(venuesAreDistinctEdition("", "")).toBe(false);
  });
});

it("uses the same file-wide date order for deduplication and event creation", () => {
  const fingerprint = buildImportDuplicateFingerprint({ eventTitle: "ARCHIBUILD EXPO", startDate: "06/11/2026" }, "MDY");
  expect(fingerprint.calendarDay).toBe("2026-06-11");
  expect(fingerprint.startDate.toISOString()).toBe("2026-06-11T04:30:00.000Z");
});
