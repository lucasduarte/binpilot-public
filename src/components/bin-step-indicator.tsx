import { uiText } from "@/lib/i18n";
export function BinStepIndicator({
  value,
  scale = 100,
}: {
  value: number;
  scale?: number;
}) {
  const maximum = Math.max(100, scale, value);
  const width =
    Number.isFinite(value) && value > 0
      ? Math.min(100, (value / maximum) * 100)
      : 0;
  return (
    <span
      className="bin-step-indicator"
      aria-label={uiText(`Bin step ${value}`)}
      title={uiText(`Bin step ${value} · escala visual de 0 a ${maximum}`)}
    >
      <span className="bin-step-value">{value}</span>
      <span className="bin-step-track" aria-hidden="true">
        <span style={{ width: `${width}%` }} />
      </span>
    </span>
  );
}
