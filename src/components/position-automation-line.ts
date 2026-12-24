import type { AutoGridDualRule } from "@/lib/auto-grid-dual-policy";
import { dualNeedsAttention } from "@/lib/auto-grid-dual-view";
import { gridName } from "@/lib/auto-grid-policy";
import { isExitActive, isFollowActive } from "@/lib/rule-state";
import { edgeFlipOn } from "@/lib/edge-flip";
import { feesInRangeOn } from "@/lib/fees-in-range";
import { tpLadderOn } from "@/lib/tp-ladder";
import type {
  FeesAboveRule,
  PositionExitRule,
  RangeFollowRule,
} from "@/lib/types";
import { legacyDollarExit } from "@/lib/usdc-exit-rules";

/** The one line of "Automações" that stays on the card with the block closed:
 * what runs on this position, or that nothing does (the owner must see that
 * nothing protects it). Only what the card offers is passed here.
 * `unprotected`: no TP/SL, Acompanhar or Auto Grid (dual too) is running now.
 * Collecting fees runs, but protects nothing.
 * `attention`: a rule stopped or waits for the owner, and what it has to say
 * is inside the block, so the card opens it. */
export function automationLine({
  exitRule,
  followRule,
  gridRule,
  dualRule,
  feesInRangeMinSol,
  feesRule,
  dollar = false,
}: {
  dollar?: boolean;
  exitRule?: PositionExitRule;
  followRule?: RangeFollowRule;
  gridRule?: RangeFollowRule;
  dualRule?: Pick<AutoGridDualRule, "state"> &
    Partial<
      Pick<
        AutoGridDualRule,
        | "failures"
        | "refusedSends"
        | "tooLargeRefusals"
        | "halfRebalance"
        | "lastAuto"
        | "referenceBin"
      >
    >;
  /** "Coletar taxas na faixa" on, from this amount. */
  feesInRangeMinSol?: string;
  /** The TP em escada and the troca de forma na borda of the position. They
   * sell part of a gain or reshape: neither protects. */
  feesRule?: Partial<Pick<FeesAboveRule, "ladder" | "edgeFlip" | "endedAt">>;
}) {
  const parts: string[] = [];
  let running = false;
  let attention = false;
  if (exitRule && !exitRule.endedAt) {
    const stopped =
      exitRule.pendingOperation ||
      exitRule.runtimeWaiting ||
      exitRule.state === "paused";
    // On, but it never fires and its exit is refused: said, and it counts as
    // nothing protecting the position.
    const inert =
      dollar && isExitActive(exitRule) && legacyDollarExit(exitRule);
    if (exitRule.pendingOperation) parts.push("TP/SL com saída pendente");
    else if (exitRule.runtimeWaiting) parts.push("TP/SL aguardando cofre");
    else if (exitRule.state === "paused") parts.push("TP/SL pausado");
    else if (inert) parts.push("TP/SL não protege (armado em SOL)");
    else if (exitRule.state === "exiting") parts.push("TP/SL executando saída");
    else if (isExitActive(exitRule)) parts.push("TP/SL ativo");
    if (isExitActive(exitRule) && !stopped && !inert) running = true;
    if (stopped || inert || exitRule.state === "exiting") attention = true;
  }
  const follow = gridRule ?? followRule;
  if (follow && !follow.endedAt) {
    const name = gridRule ? gridName(gridRule.grid) : "Acompanhar";
    const active = isFollowActive(follow);
    if (active) parts.push(`${name} ativo`);
    else if (follow.state === "paused") parts.push(`${name} pausado`);
    else if (follow.state === "entered") parts.push(`${name} concluído`);
    if (active) running = true;
    if (follow.state === "paused" || (active && follow.deferredReason))
      attention = true;
  }
  if (dualRule?.state === "paused") {
    parts.push("Auto Grid dual pausado");
    attention = true;
  } else if (dualRule && dualRule.state !== "ended") {
    parts.push("Auto Grid dual ativo");
    running = true;
    // Failing, refused, half done or put off: what it says is inside.
    if (dualNeedsAttention(dualRule)) attention = true;
  }
  if (feesInRangeMinSol) {
    parts.push(`Coletar taxas a partir de ${feesInRangeMinSol} SOL`);
  }
  if (feesRule && tpLadderOn(feesRule)) {
    // Stopped until the owner arms it again: what it has to say is inside.
    const stopped = !!feesRule.ladder?.review;
    parts.push(`TP em escada ${stopped ? "parado" : "ligado"}`);
    if (stopped) attention = true;
  }
  if (feesRule && edgeFlipOn(feesRule))
    parts.push("Troca de forma na borda ligada");
  return {
    text: `Automações: ${parts.join(" · ") || "nada ligado"}`,
    unprotected: !running,
    attention,
  };
}

export type AutomationBadge = {
  key: string;
  label: string;
  title: string;
  /** on: running; attention: stopped or waiting for the owner; quiet:
   * nothing protects the position. */
  tone: "on" | "attention" | "quiet";
};

/** The Tabela's seals: which automations a row
 * has, without opening its card. One each, in the card's order; a rule that
 * stopped or waits for the owner in amber; "Sem proteção" when no TP/SL,
 * Acompanhar or Auto Grid runs (collecting fees protects nothing), as the
 * card's line says. Switched off or finished rules are left out. */
export function automationBadges({
  exitRule,
  followRule,
  dualRule,
  feesRule,
  dollar = false,
}: {
  exitRule?: PositionExitRule;
  /** The follower or the Auto Grid of the position (a grid is a follower
   * with `grid`). */
  followRule?: RangeFollowRule;
  dualRule?: Parameters<typeof automationLine>[0]["dualRule"];
  feesRule?: Pick<FeesAboveRule, "inRange" | "ladder" | "edgeFlip" | "endedAt">;
  dollar?: boolean;
}): AutomationBadge[] {
  const badges: AutomationBadge[] = [];
  const line = automationLine({
    exitRule,
    followRule: followRule?.grid ? undefined : followRule,
    gridRule: followRule?.grid ? followRule : undefined,
    dualRule,
    dollar,
  });
  const exitLine = automationLine({ exitRule, dollar });
  if (
    exitRule &&
    !exitRule.endedAt &&
    exitLine.text !== "Automações: nada ligado"
  )
    badges.push({
      key: "exit",
      label: "TP/SL",
      title: exitLine.text.replace("Automações: ", ""),
      tone: exitLine.attention || exitLine.unprotected ? "attention" : "on",
    });
  if (followRule && !followRule.endedAt && followRule.state !== "entered") {
    const name = followRule.grid ? gridName(followRule.grid) : "Acompanhar";
    const active = isFollowActive(followRule);
    badges.push({
      key: "follow",
      label: name,
      title: `${name} ${active ? "ativo" : "pausado"}${followRule.message ? ` · ${followRule.message}` : ""}`,
      tone: active && !followRule.deferredReason ? "on" : "attention",
    });
  }
  if (dualRule && dualRule.state !== "ended")
    badges.push({
      key: "dual",
      label: "Auto Grid dual",
      title: `Auto Grid dual ${dualRule.state === "paused" ? "pausado" : "ativo"}`,
      tone:
        dualRule.state === "paused" || dualNeedsAttention(dualRule)
          ? "attention"
          : "on",
    });
  if (feesRule && !feesRule.endedAt) {
    if (feesInRangeOn(feesRule))
      badges.push({
        key: "fees",
        label: feesRule.inRange?.reinvest ? "Reinveste" : "Coleta",
        title: `Coletar taxas na faixa a partir de ${feesRule.inRange!.minSol} SOL${feesRule.inRange?.reinvest ? ", reinvestindo na posição" : ""}`,
        tone: "on",
      });
    if (tpLadderOn(feesRule))
      badges.push({
        key: "ladder",
        label: "TP escada",
        title: feesRule.ladder?.review
          ? `TP em escada parado · ${feesRule.ladder.review}`
          : "TP em escada ligado",
        tone: feesRule.ladder?.review ? "attention" : "on",
      });
    if (edgeFlipOn(feesRule))
      badges.push({
        key: "edge",
        label: "Troca na borda",
        title: "Troca de forma na borda ligada",
        tone: "on",
      });
  }
  if (line.unprotected)
    badges.push({
      key: "none",
      label: "Sem proteção",
      title: "Nenhum TP/SL, Acompanhar ou Auto Grid rodando nesta posição",
      tone: "quiet",
    });
  return badges;
}
