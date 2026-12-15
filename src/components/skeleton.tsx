import { uiText } from "@/lib/i18n";
export function Skeleton({
  label,
  count = 3,
  shape = "row",
}: {
  label: string;
  count?: number;
  shape?: "row" | "card" | "tile";
}) {
  return (
    <div className={`skeleton-list is-${shape}`} role="status">
      <span className="sr-only">{uiText(label)}</span>
      {Array.from({ length: count }, (_, index) => (
        <span key={index} className="skeleton" aria-hidden="true" />
      ))}
    </div>
  );
}
