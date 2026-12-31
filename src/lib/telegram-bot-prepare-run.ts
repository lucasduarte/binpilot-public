import { openingTolerance } from "./opening-tolerance";
import type { WriteCommand } from "./telegram-commands";
import type { AutoGridSettings } from "./auto-grid-policy";
import {
  formatSolAmount,
  pnlBothText,
  rangeText,
  shortAddress,
  type Review,
} from "./telegram-format";
import type { Screen } from "./telegram-menu";
import type { TelegramPrefs } from "./telegram-prefs";
import type { TokenValue } from "./market-cap-scale";
import type { TelegramBulkMode } from "./telegram-store";
import { hookRiskSymbolsOf } from "./transfer-hook-allowlist";
import { worldOf } from "./portfolio-world";
import { usdText } from "./portfolio-usd-totals";
import type { Operation, Pool, Position } from "./types";
import type {
  PendingBase,
  SweepBurnOffer,
  SweepReviewed,
  Undo,
} from "./telegram-bot-types";
import { hookText } from "./telegram-bot-lines";
import type { BotContext } from "./telegram-bot-context";

/** The shared pieces of a command's review (telegram-bot-prepare.ts and
 * its telegram-bot-prepare-*.ts phases). */

/** A deposit's tolerance in this pool: the owner's slippage, raised to the
 * default bins when it gives fewer there (opening-tolerance.ts), unless
 * he switched that off in Ajustes. The review says what was used. */
export const depositTolerance = (
  prefs: TelegramPrefs,
  pool: Pick<Pool, "binStep">,
) =>
  openingTolerance(prefs.slippageBps, pool.binStep, {
    floor: prefs.depositMinBins,
  });
// ---- write commands: review ---------------------------------------------
/** Review facts of an existing position: short lines, one fact each. */
export const positionLines = (
  position: Position,
  marketCapUsd?: TokenValue,
) => [
  `📍 ${shortAddress(position.address)} · ${rangeText(position, marketCapUsd)}`,
  worldOf(position) === "USDC"
    ? `💰 ${usdText(position.valueUsd)} · 💸 ${usdText(position.feesUsd)} · 📈 ${pnlBothText(position)}`
    : `💰 ${formatSolAmount(position.valueSol)} · 💸 ${formatSolAmount(position.feesSol)} · 📈 ${pnlBothText(position)}`,
];
export const dollarCost = (position: Position) =>
  worldOf(position) === "USDC" ? { solUsd: position.costSolUsd } : undefined;
/** A deposit of a token on the transfer-hook allowlist is built here so the
 * review can show its warning (openingCheckLines): the owner's tap on
 * ✅ Executar is the acknowledgement, and the ⚡ Modo rápido never sends it
 * (attentionOf). Without it the planner refuses that token. Any other
 * token: nothing added. */
export const hookAck = (
  pool: Pick<Pool, "x" | "y">,
): { acceptHookRisk?: true } =>
  hookRiskSymbolsOf([pool.x, pool.y]).length ? { acceptHookRisk: true } : {};
export const hookLines = (op: Operation) => {
  const text = hookText(op);
  return text ? [text] : [];
};
export type PendingSpec = Pick<
  PendingBase,
  "label" | "position" | "emoji" | "pnl" | "keep" | "settle" | "picture"
> &
  (
    | {
        kind: "operation";
        opId: string;
        reviewHash: string;
        commit?: () => Promise<Operation>;
      }
    | { kind: "rule"; apply: (grant: string) => Promise<string | Screen> }
    | {
        kind: "bulk";
        mode: TelegramBulkMode;
        targets: {
          address: string;
          pool: string;
          pair: string;
          keep?: string[];
        }[];
      }
    | { kind: "sweep"; job: SweepReviewed; burn?: SweepBurnOffer }
  );
export type Prepared =
  /** `attention`: the plan of an opening or a deposit carries a warning
   * to read (a pool risk warning, openingNeedsReview): the ⚡ Modo rápido
   * stops at its review. */
  | { review: Review; pending: PendingSpec; attention?: true }
  | { info: string }
  /** A rule change applied directly, or a question before applying. */
  | { applied: Screen };

/** What one call of prepare (createBotPrepare, telegram-bot-prepare.ts)
 * hands its phases (telegram-bot-prepare-*.ts): the command's chat, wallet
 * and plan arguments, and the helpers of the closure they call. Built per
 * call. */
export type PrepareRun = {
  bot: BotContext;
  chatId: number;
  wallet: string;
  grant: string;
  id: string;
  prefs: TelegramPrefs;
  /** Frees the chat's open review right before a new one is planned. */
  release: () => Promise<void>;
  /** The automatic re-plan of a refused opening (planOpeningAgain). */
  replan: boolean;
  prepareGridOpening: (
    command: Extract<WriteCommand, { name: "abrir" }>,
    grid: AutoGridSettings,
    pool: Pool,
    warnings: string[],
    run: {
      wallet: string;
      grant: string;
      id: string;
      prefs: TelegramPrefs;
      replan: boolean;
    },
    release: () => Promise<void>,
    dollarAmount?: string,
  ) => Promise<Prepared>;
  prepareDollarAdd: (
    command: Extract<WriteCommand, { name: "adicionar" }>,
    position: Position,
    pair: string,
    wallet: string,
    grant: string,
    id: string,
    prefs: TelegramPrefs,
    release: () => Promise<void>,
  ) => Promise<Prepared>;
  registerUndo: (chatId: number, run: Undo["run"]) => string;
};

/** A command about one position: the run, the position it resolved to
 * (resolvePosition, after the dollar-world and busy checks) and its pair. */
export type PreparePosition = PrepareRun & { position: Position; pair: string };
