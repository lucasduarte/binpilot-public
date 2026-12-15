import Decimal from "decimal.js";
import { type AutoGridState } from "./auto-grid-policy";
import {
  createExitPosition,
  dollarPosition,
  positionBusyOperation,
  type ExitPositionDependencies,
  type ExitPositionResult,
} from "./engine-exit-position";
import {
  EXIT_SELL_IMPACT_BPS,
  EXIT_SELL_PREVIEW_IMPACT_BPS,
  EXIT_SELL_QUOTE_WORSE_PERCENT,
  EXIT_SELL_NOT_GRID,
  EXIT_SELL_NO_PREVIEW,
  EXIT_SELL_PREVIEW_MAX_AGE_MS,
  EXIT_SELL_WAIT_MS,
  exitSellDriftRefusal,
  exitSellPreviewOf,
  exitSellRuleRefusal,
  type ExitSellActor,
  type ExitSellPreview,
} from "./exit-and-sell-model";
import { withKeepDecision } from "./kept-tokens";
import type { ExitPreview, OperationInput, RangeFollowRule } from "./types";

/** "Fechar e vender" of an Auto Grid position (the model, the
 * preview lines and the limits are in exit-and-sell-model.ts, which the
 * panel's dialog imports too): the engine's side. */
export * from "./exit-and-sell-model";

type StoredPreview = {
  quote?: "USDC";
  wallet: string;
  position: string;
  pool: string;
  activeBin: number;
  binStep: number;
  tokenSold: boolean;
  tokenSolValue: string;
  symbolX: string;
  builtAt: number;
};
const runtime = globalThis as unknown as {
  exitSellPreviews?: Map<string, StoredPreview>;
};
/** The previews the owner was shown, by confirm token (memory only). */
const previews = (runtime.exitSellPreviews ||= new Map());
function remember(preview: ExitSellPreview, wallet: string) {
  previews.set(preview.token, {
    ...(preview.quote ? { quote: preview.quote } : {}),
    wallet,
    position: preview.position,
    pool: preview.pool,
    activeBin: preview.activeBin,
    binStep: preview.binStep,
    tokenSold: preview.tokenSold,
    tokenSolValue: preview.tokenSolValue,
    symbolX: preview.symbolX,
    builtAt: Date.parse(preview.builtAt),
  });
  while (previews.size > 100) previews.delete(previews.keys().next().value!);
}

export type ExitSellDependencies = Omit<ExitPositionDependencies, "vault"> & {
  /** The vault is unlocked for this wallet with this grant. */
  unlocked: (wallet: string, grant: string) => boolean;
  /** The position's live Auto Grid rule, if any. */
  rule: (
    wallet: string,
    position: string,
  ) => Promise<
    | (Pick<
        RangeFollowRule,
        "state" | "pendingOperation" | "mintX" | "solSide"
      > & {
        grid?: AutoGridState;
      })
    | null
  >;
  /** Another live Auto Grid of the wallet holds this mint. */
  othersHold: (
    wallet: string,
    position: string,
    mint: string,
  ) => Promise<boolean>;
  /** The owner's 🔒 Não vender list as it is now (mints). */
  keepMints: (wallet: string) => Promise<string[]>;
  /** The Zap Out's own preview (chain read and quotes). */
  previewExit: (input: OperationInput, wallet: string) => Promise<ExitPreview>;
};

export type ExitSellSettings = {
  slippageBps: number;
  priorityFeeLamports: number;
};

export function createExitSell(d: ExitSellDependencies) {
  /** The Zap Out's own quote of the position at this instant, with the list
   * the Zap Out will carry once the rule ended: this token leaves it (the
   * release, or `sellMint` when another grid keeps it listed: the Zap Out
   * sells only what this position's withdrawal received). Quoted with the
   * widest impact limit: it refuses only when there is no route at all (the
   * sale itself widens its tolerance step by step). */
  async function quote(
    wallet: string,
    pool: string,
    position: string,
    mintX: string,
    settings: ExitSellSettings,
  ) {
    const keep = (await d.keepMints(wallet)).filter((mint) => mint !== mintX);
    return d.previewExit(
      withKeepDecision(
        {
          action: "close",
          pool,
          position,
          zapOut: true,
          zapMaxPriceImpactBps: EXIT_SELL_PREVIEW_IMPACT_BPS,
          slippageBps: settings.slippageBps,
          priorityFeeLamports: settings.priorityFeeLamports,
        } as OperationInput,
        keep,
      ),
      wallet,
    );
  }
  const sequence = (wallet: string, grant: string) =>
    createExitPosition({
      ...d,
      vault: () => (d.unlocked(wallet, grant) ? { wallet, grant } : null),
    });

  /** The engine's preview: refuses like the request itself would, reads the
   * position and quotes the sale at the price now. Nothing is stored on
   * chain, signed or sent; only the confirm token is remembered. */
  async function preview(
    wallet: string,
    grant: string,
    position: string,
    settings: ExitSellSettings,
  ): Promise<ExitSellPreview> {
    if (d.stopping?.()) throw new Error("O engine está encerrando.");
    if (!d.available())
      throw new Error("Saída indisponível: exige mainnet e a chave Jupiter.");
    if (!d.unlocked(wallet, grant))
      throw new Error("Cofre travado: destrave antes de fechar.");
    if (await d.paused(wallet))
      throw new Error(
        "Pausa global/kill switch ligado: nada é fechado enquanto estiver ativo.",
      );
    if (d.protectiveExits() > 0)
      throw new Error(
        "Há uma saída de proteção vendendo agora. Tente de novo quando ela terminar.",
      );
    const rule = await d.rule(wallet, position);
    const ruleRefusal = exitSellRuleRefusal(rule);
    if (ruleRefusal || !rule?.grid)
      throw new Error(ruleRefusal ?? EXIT_SELL_NOT_GRID);
    const found = await d.position(wallet, position);
    if (!found) throw new Error("Posição não encontrada na carteira.");
    const operations = await d.operations(wallet);
    // A dollar position sells INTO USDC, with the `sell` switch on: said
    // before anything is quoted.
    if (dollarPosition(found, operations, position)) {
      const off = d.dollarSaleRefusal?.();
      if (off) throw new Error(off);
    }
    const busy = positionBusyOperation(operations, position);
    if (busy)
      throw new Error(
        `Há uma operação desta posição em andamento (${busy.id}): nada foi feito.`,
      );
    const mintX = rule.mintX ?? found.mintX;
    if (!mintX) throw new Error("Token da posição não identificado.");
    const lockedByOther = await d.othersHold(wallet, position, mintX);
    const exit = await quote(wallet, found.pool, position, mintX, settings);
    const symbolX = found.symbolX ?? mintX.slice(0, 4);
    const row = exit.tokens.find((token) => token.mint === mintX);
    if (row?.status === "blocked")
      throw new Error(
        `Sem rota ou preço para vender o ${symbolX} agora (${row.reason ?? "sem cotação"}). Nada foi encerrado.`,
      );
    const made = exitSellPreviewOf({
      token: d.id(),
      grid: rule.grid,
      ...(rule.solSide ? { solSide: rule.solSide } : {}),
      mintX,
      symbolX,
      found,
      position,
      exit,
      lockedByOther,
      slippageBps: settings.slippageBps,
    });
    remember(made, wallet);
    return made;
  }

  /** The confirm: the preview's token, then the sequence (rule ends, Zap Out
   * planned with a fresh quote and executed). Refusals leave everything as
   * it was; after the rule ended nothing is reopened. */
  async function run(
    wallet: string,
    grant: string,
    position: string,
    options: {
      actor: ExitSellActor;
      token: string;
      settings: ExitSellSettings;
    },
  ): Promise<ExitPositionResult> {
    return sequence(wallet, grant).exit(
      {
        position,
        release: true,
        maxImpactBps: EXIT_SELL_IMPACT_BPS,
      },
      {
        actor: options.actor,
        settings: options.settings,
        waitMs: EXIT_SELL_WAIT_MS,
        confirm: async (found) => {
          // Single use: taken out before anything else is checked.
          const shown = previews.get(options.token);
          previews.delete(options.token);
          if (
            !shown ||
            shown.wallet !== wallet ||
            shown.position !== position ||
            !Number.isFinite(shown.builtAt) ||
            Date.now() - shown.builtAt > EXIT_SELL_PREVIEW_MAX_AGE_MS ||
            shown.builtAt - Date.now() > 5_000
          )
            return EXIT_SELL_NO_PREVIEW;
          if (found.pool !== shown.pool)
            return "A pool da posição mudou desde a prévia. Nada foi feito; abra a prévia de novo.";
          if (
            found.activeId === undefined ||
            found.binStep === undefined ||
            found.binStep !== shown.binStep
          )
            return "Não foi possível ler o preço da posição agora. Nada foi feito; abra a prévia de novo.";
          const drift = exitSellDriftRefusal(
            shown.activeBin,
            found.activeId,
            found.binStep,
          );
          if (drift) return drift;
          const rule = await d.rule(wallet, position);
          const ruleRefusal = exitSellRuleRefusal(rule);
          if (ruleRefusal) return ruleRefusal;
          const mint = rule!.mintX ?? found.mintX;
          if (!mint)
            return "Token da posição não identificado. Nada foi feito.";
          // A fresh quote BEFORE the rule ends (the plan after it quotes
          // again, but by then the rule is gone): no route or price, or a
          // value fallen too far below what the owner was shown, refuses
          // with the rule untouched.
          if (shown.tokenSold) {
            let row;
            try {
              row = (
                await quote(
                  wallet,
                  found.pool,
                  position,
                  mint,
                  options.settings,
                )
              ).tokens.find((token) => token.mint === mint);
            } catch (error) {
              return `Não foi possível cotar a venda do ${shown.symbolX} agora (${(error instanceof Error ? error.message : String(error)).split("\n")[0]}). Nada foi feito; a regra continua ativa.`;
            }
            if (!row || row.status !== "ready")
              return `Sem rota ou preço para vender o ${shown.symbolX} agora (${row?.reason ?? "sem cotação"}). Nada foi feito; a regra continua ativa.`;
            const was = new Decimal(shown.tokenSolValue);
            const now = new Decimal(row.expectedOutputSol || "0");
            if (now.lt(was.mul(1 - EXIT_SELL_QUOTE_WORSE_PERCENT / 100))) {
              const unit = shown.quote === "USDC" ? "USDC" : "SOL";
              return `A cotação do ${shown.symbolX} piorou desde a prévia: ≈ ${was.toDecimalPlaces(5).toFixed()} ${unit} antes, ≈ ${now.toDecimalPlaces(5).toFixed()} ${unit} agora (limite de queda ${EXIT_SELL_QUOTE_WORSE_PERCENT}%). Nada foi feito; a regra continua ativa. Abra a prévia de novo.`;
            }
          }
          return undefined;
        },
      },
    );
  }
  return { preview, run };
}
export type ExitSell = ReturnType<typeof createExitSell>;
