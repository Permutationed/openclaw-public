import { describe, test, expect } from "vitest";
import {
  granolaTranscriptToSourceItem,
  extractPeopleFromGranolaItem,
} from "../sources/granola";
import type { GranolaTranscript } from "@/lib/granola/local-db";

const transcript: GranolaTranscript = {
  id: "doc-1",
  title: "FinalDose × Astraea sync",
  startedAt: "2026-04-24T15:00:00.000Z",
  participants: [
    "Maya Chen <maya@finaldose.com>",
    "Raj Patel",
    "Owner",
  ],
  // BUG_AUDIT #102 — participantsDetailed preserves structured {name,email}
  // pairs so the people extractor can use real emails instead of falling
  // back to name-only inference.
  participantsDetailed: [
    { name: "Maya Chen", email: "maya@finaldose.com" },
    { name: "Raj Patel" },
    { name: "Owner" },
  ],
  text: "We discussed the pilot scope...",
  attendeeNotes: "Maya owns the SDTM decision.",
};

describe("granolaTranscriptToSourceItem", () => {
  test("maps a transcript to SourceItem with participants parsed", () => {
    const item = granolaTranscriptToSourceItem(transcript);
    expect(item.sourceKind).toBe("granola");
    expect(item.sourceRef).toBe("doc-1");
    expect(item.text).toContain("FinalDose × Astraea");
    expect(item.text).toContain("pilot scope");
    expect(item.participants).toEqual(
      expect.arrayContaining([
        { name: "Maya Chen", email: "maya@finaldose.com" },
        { name: "Raj Patel", email: undefined },
        { name: "Owner", email: undefined },
      ]),
    );
  });
});

describe("extractPeopleFromGranolaItem", () => {
  test("returns one ExtractedPerson per participant with an email", () => {
    const item = granolaTranscriptToSourceItem(transcript);
    const people = extractPeopleFromGranolaItem(item);
    // Maya has an email → emitted with companyDomain
    const maya = people.find((p) => p.name === "Maya Chen");
    expect(maya).toBeDefined();
    expect(maya?.email).toBe("maya@finaldose.com");
    expect(maya?.companyDomain).toBe("finaldose.com");
    // Raj/Josh have no email → skipped (no domain to anchor company)
    expect(people.find((p) => p.name === "Raj Patel")).toBeUndefined();
  });

  test("filters out the user's own email (owner@astraea.example)", () => {
    const t: GranolaTranscript = {
      ...transcript,
      participants: [
        "Maya Chen <maya@finaldose.com>",
        "Owner <owner@astraea.example>",
      ],
    };
    const item = granolaTranscriptToSourceItem(t);
    const people = extractPeopleFromGranolaItem(item, {
      ownEmails: ["owner@astraea.example"],
    });
    expect(people.map((p) => p.email)).toEqual(["maya@finaldose.com"]);
  });
});
