/** The bot's link to Telegram (its long poll) as the daily summary's health
 * line tells it (telegram-menu-open.ts botHealthLine): since when the bot
 * runs, and how many times the link dropped since the previous summary and
 * for how long in all. One drop runs from the first failed poll to the next
 * answer. In memory: a restart starts the count again, and the line says
 * for how long the bot has been up. */
export function linkTracker(now: () => number) {
  const startedAt = now();
  let drops = 0;
  let downMs = 0;
  let downSince: number | undefined;
  return {
    /** A poll failed. */
    failed() {
      if (downSince !== undefined) return;
      downSince = now();
      drops++;
    },
    /** A poll was answered. */
    answered() {
      if (downSince === undefined) return;
      downMs += Math.max(0, now() - downSince);
      downSince = undefined;
    },
    /** What the summary says: a drop still open counts up to now. */
    read() {
      const at = now();
      return {
        uptimeMs: Math.max(0, at - startedAt),
        drops: {
          count: drops,
          ms:
            downMs +
            (downSince !== undefined ? Math.max(0, at - downSince) : 0),
        },
      };
    },
    /** A summary was sent: the count starts again. Telegram took the
     * summary, so a drop open until then is over and was already told; if
     * the poll still fails, its next failure opens the next summary's first
     * drop. */
    summarized() {
      drops = 0;
      downMs = 0;
      downSince = undefined;
    },
  };
}
