"use client";
import { uiText, uiLocale } from "@/lib/i18n";
import { api } from "@/lib/terminal-api";
import {
  adviceFor,
  adviceLine,
  type TriggerAdviceView,
} from "@/lib/trigger-advice-view";
import { createPoll, usePoll, type Poll } from "./shared-poll";

/** The trigger advisor's suggestions (trigger-advice.ts), read every 5 min
 * while a control box shows them: one GET for every card (a shared poll).
 * The advisor itself runs in the engine every 12 h. */
let shared: Poll<TriggerAdviceView> | undefined;
const advicePoll = () =>
  (shared ??= createPoll<TriggerAdviceView>(
    (signal) => api<TriggerAdviceView>("trigger-advice", undefined, signal),
    5 * 60_000,
  ));

const stamp = (iso: string) => {
  const date = new Date(iso);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString(uiLocale(), {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
};

export function TriggerAdviceLine({
  position,
  currentTrigger,
  currentSettings,
}: {
  position: string;
  currentTrigger: number | undefined;
  /** gridAdviceSettings / dualAdviceSettings of the rule now. */
  currentSettings: string;
}) {
  const state = usePoll(advicePoll());
  const advice = adviceFor(
    state.data,
    position,
    currentTrigger,
    currentSettings,
  );
  if (!advice) return null;
  return (
    <small
      className="follow-limits-summary"
      role="note"
      data-testid="trigger-advice"
      title={uiText(
        "Simulação simplificada nas velas de 15 min das últimas ~3 semanas, em janelas de 7 dias. Nada é alterado sozinho.",
      )}
    >
      {uiText(adviceLine(advice))}
      {advice.computedAt
        ? uiText(` · calculado em ${stamp(advice.computedAt)}`)
        : ""}
    </small>
  );
}
