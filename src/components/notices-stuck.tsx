"use client";
import { ageKind } from "@/lib/data-age";
import { DataAge } from "./data-age";
import { useNow } from "./use-now";
import { NOTICES_STALE_MS, type AlertsInbox } from "./use-alerts-inbox";

/** The bot's notices stopped coming: said above the list, once two reads in
 * a row were missed. */
export function NoticesStuck({ inbox }: { inbox: AlertsInbox }) {
  const now = useNow();
  return ageKind(inbox.noticesRead, now, NOTICES_STALE_MS) === "stuck" ? (
    <DataAge
      read={inbox.noticesRead}
      staleMs={NOTICES_STALE_MS}
      className="notices-stuck"
    />
  ) : null;
}
