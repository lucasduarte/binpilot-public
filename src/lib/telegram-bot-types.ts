import type { FollowTriggerSettings } from "./range-follow-trigger";
import type { WriteCommand } from "./telegram-commands";
import type { PositionRules, Review } from "./telegram-format";
import type {
  FollowField,
  MenuTap,
  OpenSelection,
  PositionsAround,
  Screen,
  TokenCard,
  TpSlSelection,
  WizardStep,
} from "./telegram-menu";
import type { TelegramPrefs } from "./telegram-prefs";
import type { TrailingChoice } from "./telegram-trailing";
import type { SweepBurnChoice } from "./telegram-sweep";
import type { TelegramBulkMode, TelegramSweepJob } from "./telegram-store";
import type { InlineButton } from "./telegram-api";
import type { ExitCostSummary } from "./realizable-pnl";
import type { SplitLadderRule } from "./split-ladder-policy";
import type {
  Operation,
  Pool,
  Position,
  PositionExitRule,
  Strategy,
} from "./types";
import type { BotContext } from "./telegram-bot-context";
import type { Reopening } from "./telegram-bot-reopen";
import type { RangePicture } from "./range-picture";

/** The Telegram bot's own types (reviews, wizards, prompts, the menu's
 * per-chat states) and its error classes, shared by telegram-bot.ts and the
 * telegram-bot-*.ts modules it is split into. */

/** The sales stop here; nothing of the row in hand was sent. */
export class SweepHalt extends Error {}
/** What a "🔁 Tentar de novo" / "Revisar de novo" re-plans (persisted). */
export type StoredCommand =
  | WriteCommand
  /** `positions`: only these ("🔁 Tentar falhas"). */
  | { name: "bulk"; mode: TelegramBulkMode; positions?: string[] }
  | { name: "sweep" }
  | { name: "resume" }
  | { name: "resumeRules" };
export type PendingBase = {
  nonce: string;
  chatId: number;
  messageId: number;
  expiresAt: number;
  wallet: string;
  label: string;
  position?: string;
  /** Opened from the menu: final states get a way back to it. */
  menu?: boolean;
  /** Title emoji of the review, kept on the result. */
  emoji?: string;
  /** Persisted command id (the operation id, or the nonce). */
  commandId: string;
  /** Ref of the position and of the command (expired card buttons). */
  ref?: string;
  redo?: string;
  /** Open wizard the review came from ("⬅ Voltar"). */
  wizard?: string;
  /** PnL shown at the review: the result's estimate when the realized one
   * is not indexed yet. */
  pnl?: string;
  /** "▶️ Retomar" of an existing operation: discarding the review never
   * cancels that operation. */
  keep?: true;
  /** Drawn by the tap that opened it with nothing in between (no plan to
   * prepare: a "▶️ Retomar"), so its "✅ Executar" may sit where that button
   * was: it waits for the screen to settle (FAST_SETTLE_MS). */
  settle?: true;
  /** The range of the opening under review, sent under it as a photo
   * (telegram-bot-range-picture.ts), and that photo's message. */
  picture?: RangePicture;
  pictureId?: number;
};
export type Pending =
  | (PendingBase & {
      kind: "operation";
      opId: string;
      reviewHash: string;
      /** A review not stored yet: stored on ✅ Executar, before it runs. */
      commit?: () => Promise<Operation>;
    })
  | (PendingBase & {
      kind: "rule";
      apply: (grant: string) => Promise<string | Screen>;
    })
  | (PendingBase & {
      kind: "bulk";
      mode: TelegramBulkMode;
      targets: {
        address: string;
        pool: string;
        pair: string;
        /** The marked mints of its pool the review said it keeps. */
        keep?: string[];
      }[];
    })
  | (PendingBase & {
      kind: "sweep";
      job: SweepReviewed;
      /** Dust the review offers to burn (dust-burn.ts), none marked until
       * the owner marks it; absent: nothing to offer. */
      burn?: SweepBurnOffer;
    });
/** The dust list of a sweep review and where its card is: the review, the
 * list (marking) or the final confirmation of what will be burned. */
export type SweepBurnOffer = {
  choices: SweepBurnChoice[];
  later: number;
  stage: "review" | "list" | "confirm";
  /** The review's own card, to come back to. */
  review: Review;
  /** Estimated total of what the same sweep sells (lamports). */
  sellingLamports: string;
  /** Last moment the review may still be confirmed. */
  deadline: number;
};
/** What a sweep review approved: the rows to sell and the limits shown. */
export type SweepReviewed = Pick<
  TelegramSweepJob,
  | "slippageBps"
  | "priorityFeeLamports"
  | "maxPriceImpactBps"
  | "rows"
  | "ignored"
>;
/** Open wizard (per chat). The resolved token and its candidate pools stay
 * here; buttons only carry the wizard id and an index. */
export type Wizard = {
  id: string;
  step: "source" | "pools" | WizardStep | "review";
  token?: TokenCard;
  candidates?: Pool[];
  /** Warnings of each candidate (same order). */
  candidateWarnings?: string[][];
  pool?: Pool;
  /** Warnings of the chosen pool, shown at the preset step. */
  poolWarnings?: string[];
  /** Widest width the chosen pool allows. */
  maxWidth?: number;
  balanceSol?: number;
  /** The "Máx X" chip drawn on the amount step. */
  maxSol?: string;
  /** ⚡ Modo rápido as its screen last said: only then does a tap send
   * the opening without the review (and only if still on at that tap). */
  fast?: boolean;
  /** Came from "🔁 Abrir de novo" (telegram-bot-reopen.ts): the range, the
   * shape, the follower, the TP/SL and the room above were taken from a
   * closed position and never shown on a screen of this wizard. Its opening
   * always goes through the review, whatever the ⚡ Modo rápido says. */
  reopened?: true;
  /** The message the wizard is drawn in (typed answers render there). */
  messageId?: number;
  selection: OpenSelection;
  expiresAt: number;
};
/** The next plain text from the owner answers this (ForceReply). Kept in
 * memory only: after a restart no message is ever deleted for it. */
export type Prompt = (
  | { kind: "source" | "width" | "amount"; wizard: string }
  /** `card`: the screen it was asked from (the answer renders there). */
  | { kind: "tpsl"; address: string; expiresAt: number; card?: number }
  /** "✏️ Digitar trailing" of the TP/SL screen: its three numbers, typed. */
  | { kind: "trail"; address: string; expiresAt: number; card?: number }
  /** "✏️ Em US$/SOL" of "💵 Entrada": the amount, typed, saved as the
   * position's Entrada (position-entry.ts). */
  | {
      kind: "entry";
      address: string;
      ref: string;
      currency: "usd" | "sol";
      expiresAt: number;
      card?: number;
    }
  /** "✏️ Outro" of "➕ Adicionar": the SOL amount, typed. */
  | { kind: "add"; address: string; expiresAt: number; card?: number }
  /** "✏️ Digitar taxa" of ⚙️ Ajustes → TP/SL: the exits' priority fee in
   * SOL. The answer saves the setting and redraws that screen. */
  | { kind: "tpslFee"; expiresAt: number; card?: number }
  /** "✏️" of the follower's screen: one value of `draft`, typed. The answer
   * only redraws that screen: it is saved by the card's own button. */
  | {
      kind: "follow";
      address: string;
      ref: string;
      field: FollowField;
      draft: FollowTriggerSettings;
      expiresAt: number;
      card?: number;
    }
) & {
  /** The question the bot sent. Only it and the owner's answers to it are
   * ever deleted: once answered, only the card stays in the chat. */
  question?: number;
};
export type MenuTarget = {
  /** undefined: render in a new message. */
  messageId?: number;
  back: InlineButton[][];
  /** The tap to repeat after a failure ("🔁 Tentar de novo"). */
  retry?: string;
  /** The tap's button was drawn while ⚡ Modo rápido was on, on a screen
   * that said so (`menuData.fast`): it may skip the review if the switch is
   * still on. Absent (a typed command, any other screen): the review. */
  fast?: boolean;
};
export type Located = {
  wallet: string;
  position: Position;
  index?: number;
  /** The positions beside it in the home's order; absent when it is the only
   * one there (or a ladder's part, which the home shows as its ladder). */
  around?: PositionsAround;
};
/** What the home and the pickers list (telegram-bot.ts readBook). */
export type PositionBook = {
  /** Every open position, the ladders' parts included. */
  every: Position[];
  /** The loose ones, in the numbered order, and their refs. */
  positions: Position[];
  refs: string[];
  rules: PositionRules;
  running: SplitLadderRule[];
  balanceSol?: number;
  /** When the positions were read (ms). */
  readAt?: number;
};
/** TP/SL screen state: chip taps render from here (no reads per tap). */
export type TpState = {
  address: string;
  ref: string;
  index?: number;
  position: Position;
  rule?: PositionExitRule;
  selection: TpSlSelection;
  /** The numbers a trailing switched on here starts from: the ones it had
   * when it was switched off on this screen, else the Ajustes ones. */
  trailingMemo: TrailingChoice;
  /** "✏️ Mais opções" was tapped on this screen. */
  more?: boolean;
  exitCost?: ExitCostSummary | null;
  /** The priority fee each exit of the saved rule pays (lamports). */
  priorityFeeLamports?: number;
  /** Salvar was tapped on a stop loss at or under the exit cost: the next
   * tap on it is the owner's confirmation. Any other choice clears it. */
  confirmBelowCost?: boolean;
  /** The one message known to show this state (drawTp): a tap on any
   * other card is refused, so "✅ Salvar" never writes what its card does
   * not show. NO_TPSL_CARD: no card is known to show it (a draw whose
   * outcome is unknown, and no new card went out); every tap is refused
   * until the TP/SL is opened again. */
  card?: number;
  /** When its PnL and exit cost were read: the chips redraw it as it was. */
  readAt: number;
  expiresAt: number;
};
/** "➕ Adicionar" screen state: the distribution chosen so far (the amount
 * tap opens the review). */
export type AddState = {
  address: string;
  ref: string;
  strategy: Strategy;
  /** The "Máx X" chip drawn. */
  maxSol?: string;
  /** The dollar world: the "Máx US$ X" chip drawn (the amounts are US$). */
  maxUsd?: string;
  /** The position belongs to the dollar world: amounts are US$. */
  dollar?: true;
  expiresAt: number;
};
export type Undo = {
  chatId: number;
  expiresAt: number;
  /** Resolves to a toast when the undo was refused. */
  run: (grant: string, messageId: number) => Promise<string | void>;
};
export class UserError extends Error {}
/** The position is being executed: shown as is (not as a failure). */
export class BusyError extends UserError {}
export type MenuContext = {
  located?: Located;
  tp?: TpState;
  add?: AddState;
  amountSol?: string;
  /** The dollar world's chip amount (US$). */
  amountUsd?: string;
  command?: Awaited<ReturnType<BotContext["locateCommand"]>>;
  undo?: Undo;
  prefs?: TelegramPrefs;
  reopening?: Reopening;
};
export type CardTap = Extract<
  MenuTap,
  { type: "card" | "cardMeme" | "cardUnit" | "cardHide" | "rangePicture" }
>;
