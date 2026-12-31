"use client";
import type { CommandAnswer } from "../use-command";
import { countOf } from "@/lib/plural";
import type { AutoGridCommand } from "../auto-grid-control";
import { AutoGridActivation } from "../auto-grid-activation";
import {
  autoGridActivationBlocked,
  type AutoGridActivationDraft,
  type AutoGridActivationExpected,
  type AutoGridActivationPreview,
} from "@/lib/auto-grid-activation";
import type { RebalancePreview } from "@/lib/rebalance-now";
import type { ExitPositionResult } from "@/lib/engine-exit-position";
import type { ExitSellPreview } from "@/lib/exit-and-sell-model";
import { gridName } from "@/lib/auto-grid-policy";
import type { ExitTriggerCommand } from "../position-exit-control";
import { followCardSummary } from "@/lib/range-follow-trigger";
import { api, TerminalApiError } from "@/lib/terminal-api";
import { withRule } from "../services-snapshot";
import { FeesInRangeControl } from "../fees-in-range-control";
import { TpLadderControl } from "../tp-ladder-control";
import { EdgeFlipControl } from "../edge-flip-control";
import { tpLadderOn, type TpLadderInput } from "@/lib/tp-ladder";
import { edgeFlipOn } from "@/lib/edge-flip";
import { feesInRangeOn, type FeesInRangeEstimate } from "@/lib/fees-in-range";
import type { EdgeFlip, FeesAboveRule, ServicesSnapshot } from "@/lib/types";
import type {
  Position,
  Operation,
  Strategy,
  RangeFollowRule,
  FollowLimits,
  ExitTriggerConfig,
  PositionExitRule,
} from "@/lib/types";
import type { DualRuleView } from "@/lib/auto-grid-dual-control";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { Poll } from "../shared-poll";
import type { UsdcWorldLite } from "../usdc-ui";

/** A position's automations from the card and the drawer: TP/SL, Coletar
 * taxas na faixa, the follower, and the Auto Grid's commands, activation and
 * exit with the sale. */
export function useAutomationCommands({
  account,
  dualRuleOf,
  exitRules,
  exitWalletRef,
  feesAboveRules,
  feesInRangeBusy,
  followBusy,
  followers,
  notify,
  priority,
  resume,
  servicesPoll,
  setError,
  setExitBusy,
  setFeesInRangeBusy,
  setFollowBusy,
  setWalletDialog,
  signingMode,
  usdcWorld,
}: {
  account: { address: string } | null;
  dualRuleOf: (position: string) => DualRuleView | undefined;
  exitRules: PositionExitRule[];
  exitWalletRef: RefObject<string | undefined>;
  feesAboveRules: FeesAboveRule[];
  feesInRangeBusy: string | null;
  followBusy: string | null;
  followers: RangeFollowRule[];
  notify: (text: string) => void;
  priority: number;
  resume: (op: Operation) => void;
  servicesPoll: Poll<ServicesSnapshot>;
  setError: Dispatch<SetStateAction<string>>;
  setExitBusy: Dispatch<SetStateAction<string | null>>;
  setFeesInRangeBusy: Dispatch<SetStateAction<string | null>>;
  setFollowBusy: Dispatch<SetStateAction<string | null>>;
  setWalletDialog: Dispatch<SetStateAction<boolean>>;
  signingMode: "vault" | "external";
  usdcWorld: UsdcWorldLite;
}) {
  /** A command that was not done: the page's banner keeps it until it is
   * closed, and the button that asked says it too (use-command.tsx). */
  const refused = (cause: unknown, fallback: string) => {
    const message = cause instanceof Error ? cause.message : fallback;
    setError(message);
    return message;
  };
  async function changePositionExit(
    position: { address: string; pool: { address: string } },
    command: ExitTriggerCommand,
    config?: ExitTriggerConfig,
  ): Promise<CommandAnswer> {
    const wallet = account?.address;
    if (!wallet) {
      setWalletDialog(true);
      return false;
    }
    setExitBusy(position.address);
    try {
      // Polling is held meanwhile: an older read cannot undo the change.
      return await servicesPoll.mutate(async () => {
        const rule = await api<PositionExitRule | null>("position-exit", {
          command,
          pool: position.pool.address,
          position: position.address,
          config,
        });
        if (exitWalletRef.current !== wallet) return false;
        if (rule) servicesPoll.update((data) => withRule(data, "exit", rule));
        notify(
          command === "save"
            ? "TP/SL configurado pelo PnL da posição."
            : command === "resume"
              ? "TP/SL retomado."
              : command === "disable"
                ? "TP/SL desativado."
                : "TP/SL pausado.",
        );
        return true;
      });
    } catch (error) {
      if (exitWalletRef.current !== wallet) return false;
      return refused(error, "Não foi possível atualizar o TP/SL.");
    } finally {
      if (exitWalletRef.current === wallet) setExitBusy(null);
    }
  }
  async function changeFeesInRange(
    position: Position,
    minSol: string | null,
    reinvest?: boolean,
  ): Promise<CommandAnswer> {
    const wallet = account?.address;
    if (!wallet) {
      setWalletDialog(true);
      return false;
    }
    setFeesInRangeBusy(position.address);
    try {
      await servicesPoll.mutate(async () => {
        const { rule } = await api<{ rule: FeesAboveRule | null }>(
          "fees-in-range",
          {
            pool: position.pool.address,
            position: position.address,
            minSol,
            ...(reinvest !== undefined ? { reinvest } : {}),
          },
        );
        if (exitWalletRef.current !== wallet) return;
        if (rule)
          servicesPoll.update(
            (data) =>
              data && {
                ...data,
                feesAbove: [
                  rule,
                  ...(data.feesAbove ?? []).filter((r) => r.id !== rule.id),
                ],
              },
          );
        notify(
          minSol
            ? `Coleta na faixa a partir de ${minSol} SOL${reinvest ? ", reinvestindo na posição" : ""}.`
            : "Coleta na faixa desligada.",
        );
      });
    } catch (error) {
      if (exitWalletRef.current !== wallet) return false;
      return refused(error, "Não foi possível mudar a coleta na faixa.");
    } finally {
      if (exitWalletRef.current === wallet) setFeesInRangeBusy(null);
    }
  }
  /** "TP em escada" (tp-ladder.ts): its own field of the same rule as
   * "coletar na faixa", so one change of either at a time per position. */
  async function changeEdgeFlip(
    position: Position,
    flip: Pick<EdgeFlip, "center" | "edge" | "edgeBins"> | null,
  ): Promise<CommandAnswer> {
    const wallet = account?.address;
    if (!wallet) {
      setWalletDialog(true);
      return false;
    }
    setFeesInRangeBusy(position.address);
    try {
      await servicesPoll.mutate(async () => {
        const { rule } = await api<{ rule: FeesAboveRule | null }>(
          "edge-flip",
          {
            pool: position.pool.address,
            position: position.address,
            flip,
          },
        );
        if (exitWalletRef.current !== wallet) return;
        if (rule)
          servicesPoll.update(
            (data) =>
              data && {
                ...data,
                feesAbove: [
                  rule,
                  ...(data.feesAbove ?? []).filter((r) => r.id !== rule.id),
                ],
              },
          );
        notify(
          flip ? "Troca de forma na borda salva." : "Troca de forma desligada.",
        );
      });
    } catch (error) {
      if (exitWalletRef.current !== wallet) return false;
      return refused(error, "Não foi possível mudar a troca de forma.");
    } finally {
      if (exitWalletRef.current === wallet) setFeesInRangeBusy(null);
    }
  }
  async function changeTpLadder(
    position: Position,
    ladder: TpLadderInput | null,
  ): Promise<CommandAnswer> {
    const wallet = account?.address;
    if (!wallet) {
      setWalletDialog(true);
      return false;
    }
    setFeesInRangeBusy(position.address);
    try {
      await servicesPoll.mutate(async () => {
        const { rule } = await api<{ rule: FeesAboveRule | null }>(
          "tp-ladder",
          {
            pool: position.pool.address,
            position: position.address,
            ladder,
          },
        );
        if (exitWalletRef.current !== wallet) return;
        if (rule)
          servicesPoll.update(
            (data) =>
              data && {
                ...data,
                feesAbove: [
                  rule,
                  ...(data.feesAbove ?? []).filter((r) => r.id !== rule.id),
                ],
              },
          );
        notify(ladder ? "TP em escada salvo." : "TP em escada desligado.");
      });
    } catch (error) {
      if (exitWalletRef.current !== wallet) return false;
      return refused(error, "Não foi possível mudar o TP em escada.");
    } finally {
      if (exitWalletRef.current === wallet) setFeesInRangeBusy(null);
    }
  }
  const feesInRangeRule = (p: Position) =>
    feesAboveRules.find((r) => r.position === p.address && !r.endedAt);
  const feesInRangeMinSol = (p: Position) => {
    const rule = feesInRangeRule(p);
    return rule && feesInRangeOn(rule) ? rule.inRange!.minSol : undefined;
  };
  /** The card's options of the position's fees rule: "coletar na faixa"
   * and the TP em escada. */
  const feesInRangeControl = (p: Position) => (
    <>
      <FeesInRangeControl
        position={p}
        rule={feesInRangeRule(p)}
        busy={feesInRangeBusy === p.address}
        disabled={!account || signingMode === "external"}
        onSave={(minSol, reinvest) => changeFeesInRange(p, minSol, reinvest)}
        loadEstimate={() =>
          api<FeesInRangeEstimate>(`fees-in-range?position=${p.address}`)
        }
      />
      <TpLadderControl
        position={p}
        rule={feesInRangeRule(p)}
        busy={feesInRangeBusy === p.address}
        disabled={!account || signingMode === "external"}
        onSave={(ladder) => changeTpLadder(p, ladder)}
      />
      <EdgeFlipControl
        position={p}
        rule={feesInRangeRule(p)}
        busy={feesInRangeBusy === p.address}
        disabled={!account || signingMode === "external"}
        onSave={(flip) => changeEdgeFlip(p, flip)}
      />
    </>
  );
  async function openExitOperation(id: string) {
    const wallet = account?.address;
    try {
      const op = await api<Operation>(`operation/${id}`);
      if (exitWalletRef.current === wallet) resume(op);
    } catch (error) {
      if (exitWalletRef.current === wallet)
        setError(
          error instanceof Error
            ? error.message
            : "Não foi possível carregar a saída.",
        );
    }
  }
  async function changeFollower(
    position: Position,
    command: "enable" | "pause",
    distribution: Strategy,
    limits?: FollowLimits,
  ): Promise<CommandAnswer> {
    if (!account) {
      setWalletDialog(true);
      return false;
    }
    const wallet = account.address;
    setFollowBusy(position.address);
    try {
      // Polling is held meanwhile: an older read cannot undo the toggle.
      const applied = await servicesPoll.mutate(async () => {
        const rule = await api<RangeFollowRule | null>("range-follow", {
          command,
          pool: position.pool.address,
          position: position.address,
          strategy: distribution,
          priorityFeeLamports: priority,
          limits,
        });
        if (exitWalletRef.current !== wallet) return false;
        if (rule) servicesPoll.update((data) => withRule(data, "follow", rule));
        // When its next move comes with the range where it is now (the
        // first one of a range far from the price is not the rule's usual
        // one), and where it leaves the range.
        return rule && command !== "pause"
          ? `Acompanhamento ativado. Próximo movimento: ${followCardSummary(rule, position.activeId, position.pool.binStep)}. Depois de mover, a faixa fica ${countOf(rule.gap, "bin", "bins")} abaixo do preço.`
          : true;
      });
      if (!applied) return false;
      notify(
        command === "pause"
          ? "Acompanhamento pausado. Uma transação já enviada ainda pode confirmar."
          : typeof applied === "string"
            ? applied
            : "Acompanhamento ativado.",
      );
    } catch (e) {
      return refused(e, "Não foi possível atualizar o acompanhamento.");
    } finally {
      setFollowBusy(null);
    }
  }
  /** "Rebalancear agora": the preview of an Auto Grid position
   * (the engine reads and simulates; nothing is stored or sent). */
  function previewAutoGridRebalance(position: Position) {
    if (!account) {
      setWalletDialog(true);
      return Promise.reject(new Error("Conecte a carteira."));
    }
    return api<RebalancePreview>("range-follow", {
      command: "grid-rebalance-preview",
      pool: position.pool.address,
      position: position.address,
    });
  }
  /** "Ativar Auto Grid" of a position without one: the engine's preview (a
   * read only, with the defaults of its range; nothing is stored or sent). */
  function previewAutoGridActivation(position: Position) {
    if (!account) {
      setWalletDialog(true);
      return Promise.reject(new Error("Conecte a carteira."));
    }
    return api<AutoGridActivationPreview>("range-follow", {
      command: "grid-enable-preview",
      pool: position.pool.address,
      position: position.address,
      priorityFeeLamports: priority,
    });
  }
  /** "Ativar" of that preview, on what it showed: the refusal's text (shown
   * in the dialog), or nothing once the Auto Grid is on. Nothing is sent by
   * it. */
  async function activateAutoGrid(
    position: Position,
    choice: AutoGridActivationDraft,
    expected: AutoGridActivationExpected,
  ): Promise<string | undefined> {
    if (!account) {
      setWalletDialog(true);
      return "Conecte a carteira. Nada foi ativado.";
    }
    const wallet = account.address;
    setFollowBusy(position.address);
    try {
      const applied = await servicesPoll.mutate(async () => {
        const rule = await api<RangeFollowRule>("range-follow", {
          command: "grid-enable",
          pool: position.pool.address,
          position: position.address,
          activation: choice,
          expected,
          symbol: position.pool.x.symbol,
          priorityFeeLamports: priority,
        });
        if (exitWalletRef.current !== wallet) return false;
        servicesPoll.update((data) => withRule(data, "follow", rule));
        return true;
      });
      if (!applied)
        return "A carteira mudou durante o pedido. Confira a posição antes de pedir de novo.";
      notify(
        `Auto Grid ativado em ${position.pool.name}. Nada foi enviado: o primeiro movimento é dele.`,
      );
      return undefined;
    } catch (e) {
      return e instanceof Error
        ? e.message
        : "Não foi possível ativar o Auto Grid.";
    } finally {
      setFollowBusy(null);
    }
  }
  /** "Ativar Auto Grid" where a position's automations are (card, drawer):
   * the vault's only, with the reason when the position cannot be one. */
  const autoGridActivationFor = (p: Position) =>
    signingMode === "vault" ? (
      <AutoGridActivation
        position={p}
        blocked={autoGridActivationBlocked({
          position: p,
          grid: followers.some(
            (r) => r.position === p.address && !!r.grid && !r.endedAt,
          ),
          dual: !!dualRuleOf(p.address),
          exit: exitRules.some(
            (r) =>
              r.position === p.address &&
              !r.endedAt &&
              r.state !== "disabled" &&
              r.state !== "completed",
          ),
          feesAbove: feesAboveRules.some(
            (r) => r.position === p.address && !r.endedAt && r.enabled,
          ),
          feesInRange: !!feesInRangeMinSol(p),
          tpLadder: feesAboveRules.some(
            (r) => r.position === p.address && tpLadderOn(r),
          ),
          edgeFlip: feesAboveRules.some(
            (r) => r.position === p.address && edgeFlipOn(r),
          ),
          usdc: usdcWorld,
        })}
        busy={followBusy === p.address}
        onPreview={() => previewAutoGridActivation(p)}
        onActivate={(choice, expected) => activateAutoGrid(p, choice, expected)}
      />
    ) : undefined;
  /** "Fechar e vender": the preview of the explicit exit of an Auto Grid
   * position with the sale (the engine reads and quotes; nothing is
   * stored or sent). */
  function previewAutoGridExit(position: Position) {
    if (!account) {
      setWalletDialog(true);
      return Promise.reject(new Error("Conecte a carteira."));
    }
    return api<ExitSellPreview>("range-follow", {
      command: "grid-exit-preview",
      pool: position.pool.address,
      position: position.address,
    });
  }
  /** "Fechar e vender" confirmed on the preview whose token it carries: ends
   * the rule, closes the pool and sells the token (owner's session). Answers
   * the text the dialog shows when nothing was done; a Zap Out that failed
   * after the rule ended is also told on the page (the card is gone with its
   * rule), and nothing is reopened. */
  async function exitAutoGridAndSell(
    position: Position,
    previewToken: string,
  ): Promise<string | undefined> {
    if (!account) {
      setWalletDialog(true);
      return "Conecte a carteira. Nada foi feito.";
    }
    const wallet = account.address;
    setFollowBusy(position.address);
    try {
      const result = await api<ExitPositionResult>("range-follow", {
        command: "grid-exit",
        pool: position.pool.address,
        position: position.address,
        previewToken,
      });
      if (exitWalletRef.current !== wallet) {
        // The request went out and its answer is not shown here: said on the
        // page, since the dialog may be gone with the card.
        const unknown = `A carteira mudou durante o fechamento de ${position.pool.x.symbol}. O Auto Grid PODE ter sido encerrado e a posição pode ter ficado aberta sem regra: confira a posição e as operações antes de pedir de novo. Nada é reaberto sozinho.`;
        setError(unknown);
        return unknown;
      }
      void servicesPoll.refresh?.();
      if (result.ok || result.pending) {
        notify(result.message);
        return undefined;
      }
      // The rule is gone and the position stays open without it: said on
      // the page too, since the dialog goes with the card.
      if (result.ruleEnded) setError(result.message);
      return result.message;
    } catch (e) {
      // The server answers a refusal as an HTTP error, with the rule
      // untouched. Anything else (network, timeout, a cut answer) leaves it
      // unknown whether the rule ended: said on the page, which outlives the
      // dialog.
      if (e instanceof TerminalApiError)
        return e.message || "Não foi possível fechar a posição.";
      const unknown = `Não deu para confirmar o fechamento de ${position.pool.x.symbol} (${e instanceof Error ? e.message : "falha de conexão"}). O Auto Grid PODE ter sido encerrado e a posição pode estar aberta sem regra: confira a posição e as operações antes de tentar de novo. Nada é reaberto sozinho.`;
      setError(unknown);
      void servicesPoll.refresh?.();
      return unknown;
    } finally {
      setFollowBusy(null);
    }
  }
  /** An Auto Grid's own commands (pause, resume, settings, end, rebalance
   * now). A confirmed rebalance that the engine refuses answers with the
   * refusal's text, which its dialog shows. */
  async function changeAutoGrid(
    position: Position,
    request: AutoGridCommand,
  ): Promise<string | false | undefined> {
    if (!account) {
      setWalletDialog(true);
      // A dialog that waits for the answer must not read this as sent.
      return request.command === "grid-rebalance-now"
        ? "Conecte a carteira. Nada foi enviado."
        : false;
    }
    const wallet = account.address;
    const grid = followers.find((r) => r.position === position.address)?.grid;
    const name = gridName(grid);
    setFollowBusy(position.address);
    try {
      const applied = await servicesPoll.mutate(async () => {
        const result = await api<
          | RangeFollowRule
          | { released?: boolean }
          | { operation: string; rule: RangeFollowRule | null }
          | null
        >("range-follow", {
          ...request,
          pool: position.pool.address,
          position: position.address,
        });
        if (exitWalletRef.current !== wallet) return false;
        const changed =
          result && "rule" in result
            ? result.rule
            : result && "id" in result
              ? (result as RangeFollowRule)
              : null;
        if (changed)
          servicesPoll.update((data) => withRule(data, "follow", changed));
        return result ?? true;
      });
      if (!applied)
        return request.command === "grid-rebalance-now"
          ? "A carteira mudou durante o pedido. Confira a posição antes de pedir de novo."
          : false;
      notify(
        request.command === "pause"
          ? `${name} pausado. Uma transação já enviada ainda pode confirmar.`
          : request.command === "grid-resume"
            ? `${name} retomado.`
            : request.command === "grid-settings"
              ? `${name} ajustado.`
              : request.command === "grid-rebalance-now"
                ? `${name}: rebalanceamento enviado a pedido seu. Falta a confirmação na rede; o card mostra "Rebalanceando" até lá.`
                : `${name} desligado.${
                    typeof applied === "object" &&
                    applied &&
                    "released" in applied &&
                    applied.released
                      ? ` ${position.pool.x.symbol} saiu da lista “Não vender”.`
                      : ""
                  } Sair desta posição continua sendo sacar.`,
      );
      if (request.command === "grid-end") void servicesPoll.refresh?.();
    } catch (e) {
      const message =
        e instanceof Error
          ? e.message
          : `Não foi possível atualizar o ${name}.`;
      // Its dialog says it; the other commands' button and the banner do.
      if (request.command !== "grid-rebalance-now") setError(message);
      return message;
    } finally {
      setFollowBusy(null);
    }
  }
  return {
    autoGridActivationFor,
    changeAutoGrid,
    changeFollower,
    changePositionExit,
    exitAutoGridAndSell,
    feesInRangeControl,
    feesInRangeMinSol,
    feesInRangeRule,
    openExitOperation,
    previewAutoGridExit,
    previewAutoGridRebalance,
  };
}
