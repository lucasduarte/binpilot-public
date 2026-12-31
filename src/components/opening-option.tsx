"use client";
import { uiText } from "@/lib/i18n";
import {
  Children,
  isValidElement,
  useId,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { Warning } from "@phosphor-icons/react";
import { decimalAmount } from "@/lib/decimal-input";
import { withoutEmoji } from "@/lib/panel-text";
import { formatNumber } from "@/lib/display-format";
import { toleranceLabel } from "@/lib/opening-tolerance";
import type { FollowLimits } from "@/lib/types";
import type { OpeningRange } from "./last-opening";

export const RANGE_TAB = "Faixa";
export const GRID_TAB = "Auto Grid";

type OptionProps = {
  title: string;
  /** What the option is set to, in the tab. */
  state: string;
  warnings?: readonly string[];
  children: ReactNode;
};

/** One option of the opening's second screen: a tab of `OpeningTabs`, which
 * reads its props, and the controls that open beside it. */
export function OpeningOption({ children }: OptionProps) {
  return <>{children}</>;
}

/** The options of the opening's second screen as side tabs, each saying how it
 * is set. The controls of them all stay mounted: a draft in one survives
 * opening another. What stops or cautions the owner (`warnings`) never waits
 * behind a tab: drawn under the tabs, and the open tab's controls say it
 * themselves. `active`, a title: gone (an option that does not apply now), the
 * first tab. */
export function OpeningTabs({
  active,
  onSelect,
  children,
}: {
  active: string;
  onSelect: (title: string) => void;
  children: ReactNode;
}) {
  const id = useId();
  const options = Children.toArray(children).filter(
    (child): child is ReactElement<OptionProps> => isValidElement(child),
  );
  const open = options.find((o) => o.props.title === active) ?? options[0];
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const index = options.indexOf(open);
    const last = options.length - 1;
    const target =
      event.key === "ArrowDown" || event.key === "ArrowRight"
        ? index === last
          ? 0
          : index + 1
        : event.key === "ArrowUp" || event.key === "ArrowLeft"
          ? index === 0
            ? last
            : index - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : undefined;
    if (target === undefined) return;
    event.preventDefault();
    onSelect(options[target].props.title);
    // Focus follows the arrow (the tab only becomes selected on this render).
    event.currentTarget.parentElement
      ?.querySelector<HTMLElement>(`[id="${id}-tab-${target}"]`)
      ?.focus();
  }
  return (
    <>
      <div className="opening-tabs">
        <div
          className="opening-tablist"
          role="tablist"
          aria-label={uiText("Opções da abertura")}
          aria-orientation="vertical"
        >
          {options.map((option, index) => (
            <button
              key={option.key}
              type="button"
              role="tab"
              id={`${id}-tab-${index}`}
              className="opening-tab"
              aria-selected={option === open}
              aria-controls={`${id}-panel-${index}`}
              tabIndex={option === open ? 0 : -1}
              onClick={() => onSelect(option.props.title)}
              onKeyDown={onKeyDown}
            >
              <strong>{uiText(option.props.title)}</strong>
              <span title={uiText(option.props.state)}>
                {uiText(option.props.state)}
              </span>
            </button>
          ))}
        </div>
        {options.map((option, index) => (
          <div
            key={option.key}
            role="tabpanel"
            id={`${id}-panel-${index}`}
            className="opening-tab-panel"
            aria-labelledby={`${id}-tab-${index}`}
            hidden={option !== open}
          >
            {uiText(option)}
          </div>
        ))}
      </div>
      {options
        .filter((option) => option !== open)
        .flatMap(({ props: { title, warnings = [] } }) =>
          warnings.map((warning) => (
            <p
              key={`${title}:${warning}`}
              className="opening-option-warning warn-note"
              role="note"
            >
              <Warning size={14} weight="fill" aria-hidden="true" />
              <span>{uiText(withoutEmoji(warning))}</span>
            </p>
          )),
        )}
    </>
  );
}

const shortPercent = (value: number) =>
  `${formatNumber(value, { maximumFractionDigits: 2 })}%`;

/** "−5% e +5% · 41 bins". */
export function openingRangeText(range: OpeningRange, bins?: number) {
  const width =
    range.rangeMode === "bid"
      ? `−${shortPercent(range.lower)} abaixo do preço`
      : range.rangeMode === "ask"
        ? `+${shortPercent(range.upper)} acima do preço`
        : `−${shortPercent(range.lower)} e +${shortPercent(range.upper)}${range.rangeMode === "room" ? " · um token só" : ""}`;
  return bins === undefined ? width : `${width} · ${bins} bins`;
}

/** The limits the plan will carry, read-only, by the send button: "Enviar
 * transação" sends with no review first, so this is the last time they are
 * seen before signing. The owner edits them in Configurações. */
export const openingSendText = (
  toleranceBps: number,
  binStep: number,
  priorityLamports: number,
) =>
  `Tolerância ${toleranceLabel(toleranceBps, binStep, (bps) => shortPercent(bps / 100))} · Taxa de prioridade até ${formatNumber(priorityLamports / 1e9, { maximumFractionDigits: 9 })} SOL`;

/** What keeps "Revisar" of a deposit (open, add) from going out,
 * judged BEFORE the wizard closes, so the range, the amounts and the TP/SL
 * typed stay on screen to be fixed: an amount that is not a number, no
 * amount at all, or the TP/SL the opening carries (`exitProblem`, the
 * draft's error with the limits it is sent with) being invalid. */
export function depositSendProblem(input: {
  wizard: string | null;
  amountX: string;
  amountY: string;
  exitProblem?: string;
}): string | undefined {
  if (input.wizard !== "open" && input.wizard !== "add") return undefined;
  let total: number;
  try {
    total =
      Number(decimalAmount(input.amountX)) +
      Number(decimalAmount(input.amountY));
  } catch (error) {
    return error instanceof Error ? error.message : "Revise os valores.";
  }
  if (!(total > 0)) return "Informe capital em pelo menos um token.";
  return input.exitProblem;
}

/** Why a new opening does not show the last range: this pool cannot take it
 * (`startingRange`). Empty when it does. */
export function startingRangeNotice(
  last: OpeningRange | undefined,
  start: OpeningRange,
) {
  return !last ||
    (last.rangeMode === start.rangeMode &&
      last.lower === start.lower &&
      last.upper === start.upper)
    ? ""
    : `A última faixa (${openingRangeText(last)}) não cabe nesta pool: voltou para o padrão.`;
}

/** Acompanhar on the opening: the rule it authorizes, in one line. */
export const openingFollowText = (limits: FollowLimits) =>
  `Ligado · move a faixa se o preço subir 5% · até ${limits.maxMoves} movimentos · ${String(limits.dailyBudgetSol)} SOL/dia`;
