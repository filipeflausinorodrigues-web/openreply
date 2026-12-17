/**
 * Campaigns created before their post: bound and switched on once a post whose
 * caption asks for the campaign keyword is published.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, readMedia } = vi.hoisted(() => ({
  mockPrisma: {
    automation: { findMany: vi.fn(), updateMany: vi.fn() },
  },
  readMedia: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/instagram/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instagram/provider")>()),
  createInstagramContext: async () => ({ provider: "META", accessToken: "local-test" }),
  getUserMedia: readMedia,
}));

import {
  ATTACH_MARKER,
  attachCampaignsByCaption,
  captionAsksFor,
  formatFromName,
} from "../lib/automation/attach-by-caption";

const account = { id: "acc_1", provider: "META", accessToken: "enc", zernioAccountId: null };
const created = new Date("2026-12-16T23:00:00-03:00");

function campaign(id: string, keyword: string, format: "Reels" | "carrossel") {
  return {
    id,
    name: `${keyword} · ${format} · material ${ATTACH_MARKER}`,
    keywords: [keyword],
    createdAt: created,
    instagramAccountId: "acc_1",
    instagramAccount: account,
  };
}

function media(id: string, caption: string, kind: "reel" | "carousel", when: string) {
  return {
    id,
    caption,
    media_type: kind === "reel" ? "VIDEO" : "CAROUSEL_ALBUM",
    media_product_type: kind === "reel" ? "REELS" : "FEED",
    permalink: `https://www.instagram.com/p/${id}/`,
    timestamp: when,
  };
}

describe("captionAsksFor", () => {
  it("finds the keyword in the call to action, ignoring case and accents", () => {
    expect(captionAsksFor("…\nComenta MENISCO que eu te mando", "MENISCO")).toBe(true);
    expect(captionAsksFor('comente "nórdico" aqui', "NORDICO")).toBe(true);
  });

  it("needs the whole word right after the call to action", () => {
    expect(captionAsksFor("Comenta MENISCOS", "MENISCO")).toBe(false);
    expect(captionAsksFor("o menisco do joelho. Comenta PEACE", "MENISCO")).toBe(false);
    expect(captionAsksFor(undefined, "PEACE")).toBe(false);
  });
});

describe("formatFromName", () => {
  it("reads the post format from the campaign name", () => {
    expect(formatFromName(`PEACE · Reels · x ${ATTACH_MARKER}`)).toBe("reels");
    expect(formatFromName(`PEACE · carrossel · x ${ATTACH_MARKER}`)).toBe("carrossel");
    expect(formatFromName(`PEACE · x ${ATTACH_MARKER}`)).toBe("any");
  });
});

describe("attachCampaignsByCaption", () => {
  const now = new Date("2026-12-17T11:10:00-03:00");

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.automation.updateMany.mockResolvedValue({ count: 1 });
  });

  function pendingAndTaken(pending: unknown[], taken: string[] = []) {
    mockPrisma.automation.findMany
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(taken.map((postId) => ({ postId })));
  }

  it("binds and switches on the campaign of the matching format only", async () => {
    pendingAndTaken([
      campaign("menisco_reels", "MENISCO", "Reels"),
      campaign("menisco_carrossel", "MENISCO", "carrossel"),
    ]);
    readMedia.mockResolvedValue([
      media("c1", "Comenta MENISCO que eu te mando", "carousel", "2026-12-17T14:03:00+0000"),
    ]);

    const result = await attachCampaignsByCaption(now);

    expect(result).toEqual({ checked: 2, bound: 1, failedAccounts: 0 });
    expect(mockPrisma.automation.updateMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.automation.updateMany).toHaveBeenCalledWith({
      where: { id: "menisco_carrossel", isActive: false },
      data: expect.objectContaining({
        postId: "c1",
        postUrl: "https://www.instagram.com/p/c1/",
        matchAnyPost: false,
        pendingNextReel: false,
        isActive: true,
        name: "MENISCO · carrossel · material (ligada pelo servidor em 17/12, 11:10)",
      }),
    });
  });

  it("ignores posts published before the campaign was created", async () => {
    pendingAndTaken([campaign("peace_reels", "PEACE", "Reels")]);
    readMedia.mockResolvedValue([
      media("old", "Comenta PEACE", "reel", "2026-12-10T12:00:00+0000"),
    ]);

    const result = await attachCampaignsByCaption(now);

    expect(result.bound).toBe(0);
    expect(mockPrisma.automation.updateMany).not.toHaveBeenCalled();
  });

  it("never takes a post already bound to another campaign", async () => {
    pendingAndTaken([campaign("peace_reels", "PEACE", "Reels")], ["r1"]);
    readMedia.mockResolvedValue([
      media("r1", "Comenta PEACE", "reel", "2026-12-18T00:07:00+0000"),
    ]);

    await attachCampaignsByCaption(now);

    expect(mockPrisma.automation.updateMany).not.toHaveBeenCalled();
  });

  it("does not count a campaign someone else already switched on", async () => {
    pendingAndTaken([campaign("peace_reels", "PEACE", "Reels")]);
    readMedia.mockResolvedValue([
      media("r1", "Comenta PEACE", "reel", "2026-12-18T00:07:00+0000"),
    ]);
    mockPrisma.automation.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await attachCampaignsByCaption(now);

    expect(result.bound).toBe(0);
  });

  it("does nothing, and reads no media, when no campaign is waiting", async () => {
    mockPrisma.automation.findMany.mockResolvedValueOnce([]);

    const result = await attachCampaignsByCaption(now);

    expect(result).toEqual({ checked: 0, bound: 0, failedAccounts: 0 });
    expect(readMedia).not.toHaveBeenCalled();
  });

  it("reports an account whose media cannot be read and keeps going", async () => {
    pendingAndTaken([campaign("peace_reels", "PEACE", "Reels")]);
    readMedia.mockRejectedValue(new Error("Meta 190"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await attachCampaignsByCaption(now);

    expect(result).toEqual({ checked: 1, bound: 0, failedAccounts: 1 });
    quiet.mockRestore();
  });
});
