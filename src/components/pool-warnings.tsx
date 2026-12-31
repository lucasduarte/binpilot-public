"use client";
import { uiText } from "@/lib/i18n";
import { Warning } from "@phosphor-icons/react";
import { ReadFailedLine } from "./read-failed-line";
import { useLateRead } from "./use-late-read";
import { isPoolNote } from "@/lib/pool-quality";
import { withoutEmoji } from "@/lib/panel-text";

/** Open/add review: the pool's informational warnings (not in the Meteora
 * index, blacklisted, suspect, low TVL). Never blocks sending. */
export function PoolWarnings({ address }: { address?: string }) {
  const read = useLateRead<{ warnings: string[] }>(
    address && `pool/${address}/warnings`,
  );
  if (read.failed)
    return (
      <ReadFailedLine onRetry={read.retry}>
        {uiText("Não deu para ler os avisos desta pool.")}
      </ReadFailedLine>
    );
  const items = read.data?.warnings ?? [];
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
