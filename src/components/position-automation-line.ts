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
import { ageSpan, clockText } from "@/lib/data-age";
import { episodeProgress } from "@/lib/block-episode";
import {
  monitorText,
  rulesNote,
  rulesUnread,
  type RulesRead,
} from "@/lib/rules-read";

/** "Auto Grid rebalanceando em blocos, 2 de 5", "Acompanhar movendo a
 * faixa": what a rule that is moving now does; undefined when it is not. */
export function movingText(rule: RangeFollowRule): string | undefined {
  if (rule.endedAt || rule.state !== "moving") return undefined;
  if (!rule.grid) return "Acompanhar movendo a faixa";
  const blocks = rule.grid.episode && episodeProgress(rule.grid.episode);
  return `${gridName(rule.grid)} rebalanceando${blocks?.total ? ` em blocos, ${blocks.done} de ${blocks.total}` : " agora"}`;
}

/** Why a rule that is on may take longer than its owner expects: its check
 * is late or failing, or the next try of a failed move has its time. */
export function waitText(
  rule: Pick<RangeFollowRule, "monitor" | "retryAfter"> | PositionExitRule,
  now: number,
): string {
  if (rule.monitor) return monitorText(rule.monitor);
  const at =
    "retryAfter" in rule && rule.retryAfter
      ? Date.parse(rule.retryAfter)
      : undefined;
  return at !== undefined && now && at - now > 30_000
    ? `nova tentativa às ${clockText(at, now)}`
    : "";
}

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
  read,
  now = 0,
  movingSince,
}: {
  /** What the screen knows of the rules (rules-read.ts): not read is said,
   * never taken for "nothing on". Absent: read. */
  read?: RulesRead;
  now?: number;
  /** When the move under way was sent (ms). */
  movingSince?: number;
  /** The position is a dollar one (TOKEN-USDC): a TP/SL armed in SOL before
   * the dollar world is on but protects nothing (usdc-exit-rules.ts). */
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
        | "pendingKind"
      >
    >;
  /** "Coletar taxas na faixa" on, from this amount. */
  feesInRangeMinSol?: string;
  /** The TP em escada and the troca de forma na borda of the position. They
   * sell part of a gain or reshape: neither protects. */
  feesRule?: Partial<
    Pick<FeesAboveRule, "ladder" | "edgeFlip" | "endedAt" | "state">
  >;
}): {
  text: string;
  unprotected: boolean;
  attention: boolean;
  /** A wait or a read that failed: the line is amber (nothing to do yet). */
  warn: boolean;
  /** The rule moves the position now. */
  moving: boolean;
} {
  if (rulesUnread(read))
    return {
      text:
        read!.kind === "reading"
          ? "Automações: lendo…"
          : "Automações: não consegui ler",
      unprotected: false,
      attention: false,
      warn: read!.kind === "failed",
      moving: false,
    };
  const parts: string[] = [];
  let running = false;
  let attention = false;
  let warn = read?.kind === "stale" || read?.kind === "partial";
  let moving = false;
  const since =
    movingSince !== undefined && now - movingSince >= 60_000
      ? ` há ${ageSpan(now - movingSince)}`
      : "";
  const waits = (rule: Parameters<typeof waitText>[0]) => {
    const text = waitText(rule, now);
    if (text) warn = true;
    return text ? ` (${text})` : "";
  };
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
    else if (isExitActive(exitRule))
      parts.push(`TP/SL ativo${waits(exitRule)}`);
    if (isExitActive(exitRule) && !stopped && !inert) running = true;
    if (stopped || inert || exitRule.state === "exiting") attention = true;
  }
  const follow = gridRule ?? followRule;
  if (follow && !follow.endedAt) {
    const name = gridRule ? gridName(gridRule.grid) : "Acompanhar";
    const active = isFollowActive(follow);
    const move = movingText(follow);
    if (move) {
      parts.push(`${move}${since}`);
      moving = true;
    } else if (active) parts.push(`${name} ativo${waits(follow)}`);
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
    if (dualRule.state === "moving") {
      parts.push(
        `Auto Grid dual ${dualRule.pendingKind === "rebalance" ? "rebalanceando" : "movendo a faixa"}${since || " agora"}`,
      );
      moving = true;
    } else parts.push("Auto Grid dual ativo");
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
  if (feesRule && edgeFlipOn(feesRule)) {
    const changing = feesRule.state === "reshaping";
    parts.push(
      changing
        ? `Trocando a forma na borda${since}`
        : "Troca de forma na borda ligada",
    );
    if (changing) moving = true;
  }
  const said =
    parts.length || read?.kind === "partial" ? parts : ["nada ligado"];
  return {
    text: `Automações: ${[...said, ...rulesNote(read, now)].join(" · ")}`,
    unprotected: !running && read?.kind !== "partial",
    attention,
    warn,
    moving,
  };
}

export type AutomationBadge = {
  key: string;
  label: string;
  title: string;
  /** on: running; busy: moving the position now; attention: stopped,
   * waiting for the owner or not read; quiet: nothing protects it. */
  tone: "on" | "busy" | "attention" | "quiet";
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
  read,
  now = 0,
}: {
  read?: RulesRead;
  now?: number;
  exitRule?: PositionExitRule;
  /** The follower or the Auto Grid of the position (a grid is a follower
   * with `grid`). */
  followRule?: RangeFollowRule;
  dualRule?: Parameters<typeof automationLine>[0]["dualRule"];
  feesRule?: Pick<
    FeesAboveRule,
    "inRange" | "ladder" | "edgeFlip" | "endedAt"
  > &
    Partial<Pick<FeesAboveRule, "state">>;
  dollar?: boolean;
}): AutomationBadge[] {
  if (rulesUnread(read))
    return [
      read!.kind === "reading"
        ? {
            key: "read",
            label: "Lendo…",
            title: "Lendo as automações desta posição",
            tone: "quiet",
          }
        : {
            key: "read",
            label: "Não lido",
            title: "Não consegui ler as automações: pode haver uma ligada",
            tone: "attention",
          },
    ];
  const badges: AutomationBadge[] = [];
  const line = automationLine({
    exitRule,
    followRule: followRule?.grid ? undefined : followRule,
    gridRule: followRule?.grid ? followRule : undefined,
    dualRule,
    dollar,
  });
  const exitLine = automationLine({ exitRule, dollar, now });
  if (
    exitRule &&
    !exitRule.endedAt &&
    exitLine.text !== "Automações: nada ligado"
  )
    badges.push({
      key: "exit",
      label: "TP/SL",
      title: exitLine.text.replace("Automações: ", ""),
      tone:
        exitLine.attention || exitLine.unprotected || exitLine.warn
          ? "attention"
          : "on",
    });
  if (followRule && !followRule.endedAt && followRule.state !== "entered") {
    const name = followRule.grid ? gridName(followRule.grid) : "Acompanhar";
    const active = isFollowActive(followRule);
    const move = movingText(followRule);
    const wait = active && !move ? waitText(followRule, now) : "";
    badges.push({
      key: "follow",
      label: move ? (followRule.grid ? "Rebalanceando" : "Movendo") : name,
      title: `${move ?? `${name} ${active ? "ativo" : "pausado"}`}${wait ? ` · ${wait}` : ""}${followRule.message ? ` · ${followRule.message}` : ""}`,
      tone:
        active && !followRule.deferredReason && !wait
          ? move
            ? "busy"
            : "on"
          : "attention",
    });
  }
  if (dualRule && dualRule.state !== "ended") {
    const move =
      dualRule.state !== "moving"
        ? undefined
        : dualRule.pendingKind === "rebalance"
          ? "Rebalanceando"
          : "Movendo";
    badges.push({
      key: "dual",
      label: move ?? "Auto Grid dual",
      title: `Auto Grid dual ${dualRule.state === "paused" ? "pausado" : (move?.toLowerCase() ?? "ativo")}`,
      tone:
        dualRule.state === "paused" || dualNeedsAttention(dualRule)
          ? "attention"
          : move
            ? "busy"
            : "on",
    });
  }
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
    if (edgeFlipOn(feesRule)) {
      const changing = feesRule.state === "reshaping";
      badges.push({
        key: "edge",
        label: changing ? "Trocando a forma" : "Troca na borda",
        title: changing
          ? "Trocando a forma da posição na borda da faixa"
          : "Troca de forma na borda ligada",
        tone: changing ? "busy" : "on",
      });
    }
  }
  if (read?.kind === "partial")
    badges.push({
      key: "dual-unread",
      label: "Dual não lido",
      title: "Não consegui ler o Auto Grid dual: pode haver um ligado",
      tone: "attention",
    });
  if (read?.kind === "stale")
    badges.push({
      key: "stale",
      label: `De ${clockText(read.at, now || read.at)}`,
      title: `Automações ${rulesNote(read, now).join("")}`,
      tone: "attention",
    });
  if (line.unprotected && read?.kind !== "partial")
    badges.push({
      key: "none",
      label: "Sem proteção",
      title: "Nenhum TP/SL, Acompanhar ou Auto Grid rodando nesta posição",
      tone: "quiet",
    });
  return badges;
}
