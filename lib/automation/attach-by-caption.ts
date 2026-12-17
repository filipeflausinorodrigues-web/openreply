import { prisma } from "@/lib/db/client";
import {
  createInstagramContext,
  hasInstagramCredentials,
  getUserMedia,
  type InstagramMedia,
} from "@/lib/instagram/provider";

/**
 * Campaigns created ahead of their post and switched on once it is published.
 *
 * A paused campaign whose name ends with ATTACH_MARKER waits for its post. The
 * post is recognised by the caption's call to action ("Comenta <KEYWORD>") and,
 * when the name says so, by format: " · Reels · " wants a reel and
 * " · carrossel · " a carousel. Only media published after the campaign was
 * created count. Once found, the campaign is bound to that post and activated,
 * and the marker in its name is replaced so it is never picked up again.
 *
 * Runs in the worker's poll loop, before the comment reconciler, so comments
 * left before the campaign was switched on are answered in the same sweep.
 */
export const ATTACH_MARKER = "(prender ao post antes de ligar)";

export type PostFormat = "reels" | "carrossel" | "any";

export type AttachByCaptionResult = {
  checked: number;
  bound: number;
  failedAccounts: number;
};

export function formatFromName(name: string): PostFormat {
  if (name.includes(" · Reels · ")) return "reels";
  if (name.includes(" · carrossel · ")) return "carrossel";
  return "any";
}

export function formatMatches(media: InstagramMedia, format: PostFormat): boolean {
  if (format === "reels") return media.media_product_type === "REELS";
  if (format === "carrossel") return media.media_type === "CAROUSEL_ALBUM";
  return true;
}

function stripAccents(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when the caption asks people to comment this keyword. */
export function captionAsksFor(caption: string | undefined, keyword: string): boolean {
  const word = stripAccents(keyword.trim());
  if (!caption || !word) return false;
  const callToAction = new RegExp(
    `coment\\p{L}*\\s+["“”']?${escapeRegex(word)}(?![\\p{L}\\p{N}])`,
    "iu"
  );
  return callToAction.test(stripAccents(caption));
}

function boundLabel(now: Date): string {
  return now.toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export async function attachCampaignsByCaption(
  now: Date = new Date()
): Promise<AttachByCaptionResult> {
  const pending = await prisma.automation.findMany({
    where: { isActive: false, name: { endsWith: ATTACH_MARKER } },
    include: { instagramAccount: true },
    orderBy: { createdAt: "asc" },
  });
  if (pending.length === 0) return { checked: 0, bound: 0, failedAccounts: 0 };

  const byAccount = new Map<string, typeof pending>();
  for (const automation of pending) {
    const list = byAccount.get(automation.instagramAccountId) ?? [];
    list.push(automation);
    byAccount.set(automation.instagramAccountId, list);
  }

  // A post already bound to another campaign is never taken a second time.
  const taken = new Set(
    (
      await prisma.automation.findMany({
        where: { postId: { not: null } },
        select: { postId: true },
      })
    )
      .map((row) => row.postId)
      .filter((id): id is string => Boolean(id))
  );

  let bound = 0;
  let failedAccounts = 0;

  for (const automations of byAccount.values()) {
    const account = automations[0].instagramAccount;
    if (!account || !hasInstagramCredentials(account)) continue;

    let media: InstagramMedia[];
    try {
      const context = await createInstagramContext(account);
      media = (await getUserMedia({ context, limit: 25 })).sort(
        (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
      );
    } catch (error) {
      failedAccounts += 1;
      console.error("[attach-by-caption] media fetch failed", account.id, error);
      continue;
    }

    for (const automation of automations) {
      const format = formatFromName(automation.name);
      const post = media.find(
        (item) =>
          new Date(item.timestamp) > automation.createdAt &&
          !taken.has(item.id) &&
          formatMatches(item, format) &&
          automation.keywords.some((keyword) => captionAsksFor(item.caption, keyword))
      );
      if (!post) continue;

      const result = await prisma.automation.updateMany({
        where: { id: automation.id, isActive: false },
        data: {
          postId: post.id,
          postUrl: post.permalink ?? null,
          matchAnyPost: false,
          pendingNextReel: false,
          isActive: true,
          name: automation.name.replace(
            ATTACH_MARKER,
            `(ligada pelo servidor em ${boundLabel(now)})`
          ),
        },
      });
      if (result.count === 0) continue;

      taken.add(post.id);
      bound += 1;
      console.log(
        `[attach-by-caption] ${automation.keywords.join(",")} (${format}) bound to ${post.permalink ?? post.id}`
      );
    }
  }

  return { checked: pending.length, bound, failedAccounts };
}
