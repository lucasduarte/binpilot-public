import type { NotificationEvent, NotificationType } from "./notify";
import { NOTIFY_QUIET, groupOfType } from "./telegram-prefs";

/** Which Telegram notices ring. A sound asks for the owner: it is for what
 * they may have to act on (a protection that fired, the price out of the
 * range, something that stopped). What the bot did by itself, or is about to
 * do again by itself, arrives without one (`disable_notification`).
 *
 * In this order:
 * - an error always rings;
 * - a TP/SL notice always rings (its group is only on or off);
 * - what its sender marked `quiet` never does (the bot goes on by itself),
 *   nor a word of the follower that is not a failure ("não há mais o que
 *   mover");
 * - the return to the range never does: it answers the exit;
 * - then the owner's choice for the group (Ajustes → Avisos);
 * - without one, the groups of NOTIFY_QUIET are silent for what informs, and
 *   their warnings ring; everything else rings. */
/** May the owner's ✖ on its group keep it from Telegram? Never an error; and
 * of the updates only "Bot atualizado": a version that did not start and was
 * taken back always arrives. */
export const noticeMutable = (
  event: Pick<NotificationEvent, "type" | "level">,
) =>
  event.level !== "error" &&
  (event.type !== "engine-updated" || (event.level ?? "info") === "info");

export function noticeRings(
  event: Pick<NotificationEvent, "type" | "level" | "quiet">,
  chosen: Readonly<Record<string, boolean>> = {},
) {
  if (event.level === "error" || ALWAYS_RINGS.has(event.type)) return true;
  if (
    event.quiet ||
    event.type === "range-enter" ||
    (event.type === "follow-failed" && event.level === "info")
  )
    return false;
  const group = groupOfType(event.type);
  if (!group) return true;
  return (
    chosen[group.key] ??
    (!NOTIFY_QUIET.has(group.key) || event.level === "warning")
  );
}
const ALWAYS_RINGS = new Set<NotificationType>([
  "exit-triggered",
  "exit-completed",
  "exit-failed",
]);
