"use client";
import { uiText } from "@/lib/i18n";
import { useEffect, useState } from "react";
import { Warning } from "@phosphor-icons/react";
import { api } from "@/lib/terminal-api";
import { isPoolNote } from "@/lib/pool-quality";
import { withoutEmoji } from "@/lib/panel-text";

/** Open/add review: the pool's informational warnings (not in the Meteora
 * index, blacklisted, suspect, low TVL). Never blocks sending. */
export function PoolWarnings({ address }: { address?: string }) {
  const [loaded, setLoaded] = useState<{ address: string; items: string[] }>();
  useEffect(() => {
    if (!address) return;
    const controller = new AbortController();
    api<{ warnings: string[] }>(
      `pool/${address}/warnings`,
      undefined,
      controller.signal,
    )
      .then(({ warnings }) => setLoaded({ address, items: warnings }))
      .catch(() => undefined);
    return () => controller.abort();
  }, [address]);
  const items = loaded && loaded.address === address ? loaded.items : [];
  return items.length ? <PoolWarningList items={items} /> : null;
}
/** Warnings in one amber notice; notes (the index could not be read, so
 * nothing was checked) muted, as an unknown check line is. */
export function PoolWarningList({ items }: { items: string[] }) {
  const text = withoutEmoji;
  const warnings = items.filter((item) => !isPoolNote(item));
  return (
    <>
      {warnings.length > 0 && (
        <div className="notice amber" role="note">
          <Warning size={20} aria-hidden="true" />
          <span>{uiText(warnings.map(text).join(" · "))}</span>
        </div>
      )}
      {items.filter(isPoolNote).map((note) => (
        <p key={note} className="muted" role="note">
          {uiText(text(note))}
        </p>
      ))}
    </>
  );
}
