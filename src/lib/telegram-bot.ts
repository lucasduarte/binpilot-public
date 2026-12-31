import { randomBytes } from "node:crypto";
import { withHistoryOrigin } from "./history-capture";
import { sortPositionsByOpening, stablePositionOrder } from "./position-order";
import type { AuditInput } from "./audit-model";
import { recordInbound } from "./telegram-log";
import type { CardAbout, OperationButtonFacts } from "./telegram-log";
import { logFailure, logSwallowed } from "./diagnostic-log";
import { performanceStats } from "./portfolio-performance";
import { dayAndMonth } from "./display-format";
import type { PnlCardRender, RangeCardRender } from "./pnl-card-image";
import {
  authorize,
  isForwarded,
  ownerMatchesPhone,
  pairingDecision,
  type TelegramMessage,
  type TelegramOwner,
  type TelegramUpdate,
} from "./telegram-auth";
import {
  BOT_COMMANDS,
  extractPoolAddress,
  isWriteCommand,
  parseCommand,
  type TelegramCommand,
} from "./telegram-commands";
import { gridFromLink, isUsdcLink, parseOpenLink } from "./telegram-open-link";
import type { RebalancePreview } from "./rebalance-now";
import type {
  ExitSellActor,
  ExitSellPreview,
  ExitSellSettings,
} from "./exit-and-sell";
import type { ExitPositionResult } from "./engine-exit-position";
import {
  errorText,
  closedDollars,
  escapeHtml,
  helpText,
  localDayKey,
  localHour,
  quote,
  REVIEW_TTL_SECONDS,
} from "./telegram-format";
import {
  dailySummaryScreen,
  isMenuRender,
  isMenuWrite,
  menuData,
  menuOnly,
  parseMenuData,
  poolsScreen,
  textScreen,
  type PickMode,
} from "./telegram-menu";
import { TPSL_FEE_OWNER_CHOICE } from "./telegram-prefs";
import { TPSL_FEE_LABEL, tpslFeeText } from "./telegram-menu";
import { migrateTpslExitFee } from "./telegram-store";
import type {
  AutoGridActivationChoice,
  AutoGridActivationExpected,
  AutoGridActivationPreview,
} from "./auto-grid-activation";
import type {
  AutoGridDualRule,
  DualShape,
  DualSide,
} from "./auto-grid-dual-policy";
import type { SplitLadderRule } from "./split-ladder-policy";
import type { NextFloorResult, NextFloorSeen } from "./engine-next-floor";
import type { LimitSaleDeps } from "./telegram-bot-menu-limit";
import type { SplitLadderResult } from "./engine-split-ladder";
import type { SplitLadderControlResult } from "./split-ladder-control";
import type { DualRebalancePreview } from "./auto-grid-dual-control";
import type { FeesInRangeEstimate } from "./fees-in-range";
import type { TpLadderInput } from "./tp-ladder";
import type {
  SweepUsage,
  SweepHolding,
  SweepQuoteResult,
} from "./wallet-sweep";
import {
  clearOwner,
  readBulk,
  readDaily,
  readFollowUps,
  readOffset,
  readOwner,
  readPositionOrder,
  readSweep,
  saveDaily,
  saveListing,
  saveOffset,
  saveOwner,
  savePositionOrder,
  telegramRef,
  type TelegramListing,
  type TelegramStore,
} from "./telegram-store";
import type { HeldOutcome } from "./opening-reanchor";
import type { OpeningSettings } from "./opening-checks";
import type { OpeningHoldService } from "./opening-hold";
import type {
  InlineButton,
  ReplyMarkup,
  SendOptions,
  SentMessage,
} from "./telegram-api";
import { filterWorld } from "./portfolio-world";
import { closedPositionsOf, closedSince } from "./telegram-opening-context";
import { linkTracker } from "./telegram-link";
import { fireReminders } from "./telegram-bot-menu-reminder";
import { usdcWorldState } from "./usdc-flag";
import type { ExitCostSummary } from "./realizable-pnl";
import type {
  EdgeFlip,
  ExitTriggerConfig,
  FollowLimits,
  FollowTrigger,
  JupiterOrigin,
  Operation,
  OperationInput,
  Pool,
  Position,
  FeesAboveRule,
  PositionExitRule,
  RangeFollowRule,
  Strategy,
  WalletClosedPosition,
  WatchedWallet,
} from "./types";
import type {
  Pending,
  Wizard,
  Prompt,
  TpState,
  AddState,
  Undo,
} from "./telegram-bot-types";
import {
  TELEGRAM_RATE_LIMIT,
  TELEGRAM_NAV_RATE_LIMIT,
  TELEGRAM_MAX_MESSAGE_AGE_MS,
  FOLLOW_UP_MAX_MS,
  EXPIRED,
  TOO_MANY,
  NO_WALLET,
  BULK_KEY,
  SWEEP_KEY,
  contactKeyboard,
} from "./telegram-bot-texts";
import {
  ladderParts,
  remainingExitReviewer,
  resultHead,
  bounded,
} from "./telegram-bot-lines";
import type { BotContext, BotState } from "./telegram-bot-context";
import { createBotScreen } from "./telegram-bot-screen";
import { createBotReads } from "./telegram-bot-reads";
import { createBotPrepare } from "./telegram-bot-prepare";
import { createBotWrite } from "./telegram-bot-write";
import { createBotWalletSweep } from "./telegram-bot-wallet-sweep";
import { createBotFollowUp } from "./telegram-bot-follow-up";
import { createBotApprove } from "./telegram-bot-approve";
import { createBotViews } from "./telegram-bot-views";
import { createBotOutside } from "./telegram-bot-outside";
import { createBotMenu } from "./telegram-bot-menu";
import { createBotMenuTap } from "./telegram-bot-menu-tap";
import { createBotReviews } from "./telegram-bot-reviews";
import { createBotWizard } from "./telegram-bot-wizard";
import { createBotCardTap } from "./telegram-bot-card-tap";
import { createBotRangePicture } from "./telegram-bot-range-picture";
import { createBotReopen } from "./telegram-bot-reopen";
export {
  TELEGRAM_DEFAULTS,
  TELEGRAM_RATE_LIMIT,
  TELEGRAM_NAV_RATE_LIMIT,
  TELEGRAM_MENU_TTL_MS,
  TELEGRAM_MAX_MESSAGE_AGE_MS,
  TELEGRAM_UNDO_MS,
  FOLLOW_UP_MAX_MS,
  FOLLOW_UP_BACKOFF_MS,
  PAUSED_BY_GLOBAL_PAUSE,
  FOLLOWER_REDOES_TOAST,
  FOLLOW_SAVED,
  FOLLOW_SAVED_MOVES,
  FOLLOW_STILL_ON,
  TELEGRAM_EXIT_COST_WAIT_MS,
} from "./telegram-bot-texts";
export {
  parseTpslFee,
  tpslFeeAppliedText,
  telegramExitConfig,
  realizableStart,
  ruleMoved,
  trailingStart,
  openingExitCostLines,
  remainingExitReviewer,
  remainingSaleLines,
  resumeStepLines,
} from "./telegram-bot-lines";

/** Telegram command bot (engine process only).
 *
 * Security model: commands are obeyed only from the paired owner (user id +
 * private chat id, paired by sharing their own contact matching the
 * configured phone). Anything that moves capital is two-step: a review card
 * with a random, single-use, 90 s nonce in the button; the click runs the
 * same vault flow as the panel. TP/SL changes and pausing an automation
 * apply directly (no capital moves) and can be undone for 60 s. The
 * getUpdates offset is persisted BEFORE an update is handled, so a restart
 * never replays a command. */

/** How an update ended, filled in by `processUpdate` for the trail. */
type InboundTrace = {
  outcome: "handled" | "ignored";
  reason?: string;
  authorized?: boolean;
};
export type TelegramBotSettings = {
  enabled: boolean;
  botToken: string;
  ownerPhone: string;
  notifyChatId: string;
};
export type BotApi = {
  getUpdates: (
    offset: number,
    timeoutSeconds: number,
    signal?: AbortSignal,
  ) => Promise<TelegramUpdate[]>;
  // The trailing `about` of each method says which operation or position
  // the message is about. Only the diagnostic recorder reads it
  // (telegram-log); it is never sent to Telegram.
  sendMessage: (
    chatId: number,
    text: string,
    replyMarkup?: ReplyMarkup,
    about?: CardAbout,
    options?: SendOptions,
  ) => Promise<SentMessage>;
  editMessageText: (
    chatId: number,
    messageId: number,
    text: string,
    replyMarkup?: { inline_keyboard: InlineButton[][] },
    about?: CardAbout,
  ) => Promise<unknown>;
  answerCallbackQuery: (
    id: string,
    text?: string,
    about?: CardAbout,
  ) => Promise<unknown>;
  sendPhoto: (
    chatId: number,
    photo: Uint8Array,
    caption: string,
    replyMarkup?: { inline_keyboard: InlineButton[][] },
    about?: CardAbout,
    options?: SendOptions,
  ) => Promise<SentMessage>;
  editMessageMedia: (
    chatId: number,
    messageId: number,
    photo: Uint8Array,
    caption: string,
    replyMarkup?: { inline_keyboard: InlineButton[][] },
    about?: CardAbout,
  ) => Promise<unknown>;
  deleteMessage: (
    chatId: number,
    messageId: number,
    about?: CardAbout,
  ) => Promise<unknown>;
  /** Absent (an older double): slow work shows no "digitando…". */
  sendChatAction?: (chatId: number, action: "typing") => Promise<unknown>;
  setMyCommands: (
    commands: { command: string; description: string }[],
  ) => Promise<unknown>;
  deleteWebhook: () => Promise<unknown>;
};
export type BotStatus = {
  version?: string;
  vault: { unlocked: boolean; source?: string | null; wallet?: string | null };
  transport: string;
  /** Jito tip level ("p75", "ultra"…), shown next to the transport. */
  tip?: string;
  /** Operations whose transactions are being sent/confirmed right now (the
   * engine's recovery jobs), not reviews or history. */
  activeOperations: number;
  /** The panel's global pause ("Pausar automações") for the bot's wallet. */
  automationPaused?: boolean;
  /** That pause holds the TP/SL too: the owner's. One tripped by itself
   * (loss, TVL drain) leaves the TP/SL armed and its rules writable.
   * Absent: as `automationPaused`. */
  exitsPaused?: boolean;
};
export type TelegramBotDependencies = {
  settings: () => TelegramBotSettings;
  setNotifyChatId: (chatId: string) => Promise<void>;
  api: (token: string) => BotApi;
  store: TelegramStore;
  now: () => number;
  /** A clock that never steps back, for the ⚡ settle wait
   * (FAST_SETTLE_MS); absent: performance.now(). A wall clock set back
   * would hold a screen for as long as the step. */
  monotonic?: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Failures by default; `info` marks a lifecycle line that is not an error
   * and `warn` something refused on purpose. */
  log: (message: string, level?: "info" | "warn") => void;
  /** Diagnostic trail: which buttons an operation card offered and why the
   * others were left out (telegram-log). */
  noteButtons?: (op: Operation, facts: OperationButtonFacts) => void;
  audit: (input: AuditInput) => Promise<void>;
  /** Engine vault grant; null = locked. */
  vault: () => { grant: string; wallet: string } | null;
  /** Wallet for read-only commands (works with the vault locked). */
  wallet: () => string | null;
  /** "📊 Desempenho": the message of the wallet's realized PnL of the last
   * 90 days (telegram-performance.ts). Absent: the command says so. */
  performance?: (wallet: string) => Promise<string>;
  /** The machine's part of the daily summary's health line: the version in
   * use and the newest copy of the records, where something keeps them. Absent:
   * the line says only what the bot knows by itself. */
  machineHealth?: () => Promise<{ version?: string; copyAt?: number | null }>;
  network: () => string;
  validate: (input: OperationInput) => OperationInput;
  plan: (
    input: OperationInput,
    wallet: string,
    grant: string,
    requestKey: string,
    /** `jupiterOrigin`: who a swap's quote is counted for (Jupiter quota);
     * `sweepId`: the wallet sweep this swap belongs to (its details);
     * `replan`: the automatic re-plan of a refused opening (its review
     * checks wait for nothing). */
    options?: {
      jupiterOrigin?: JupiterOrigin;
      sweepId?: string;
      replan?: boolean;
    },
  ) => Promise<Operation>;
  execute: (
    id: string,
    wallet: string,
    grant: string,
    reviewHash: string,
  ) => Promise<Operation>;
  getOperation: (id: string, wallet: string) => Promise<Operation | null>;
  /** `onlyIf` is checked on the exact record the cancel replaces (false:
   * left as it is), so a signature persisted meanwhile is never cancelled. */
  cancel: (
    id: string,
    wallet: string,
    options?: { onlyIf?: (op: Operation) => boolean },
  ) => Promise<unknown>;
  /** "✖ Cancelar" of an operation (position-command's cancelIdleOperation):
   * refused while any signature of it, or of a Zap Out's conversion swaps,
   * can still land; gives back the automation pauses its plan took. */
  cancelIdle: (id: string, wallet: string) => Promise<Operation>;
  /** The follower itself answers for this operation and redoes what the
   * price refused, within seconds (operation-recovery's
   * followerReportsPause): resolving it would only pause the follower.
   * Absent: nothing is held back. */
  followerRedoes?: (op: Operation) => Promise<boolean>;
  /** Removes the follower, the TP/SL and "taxas ao sair por cima" armed
   * with an opening whose position was never created (opening-discard.ts).
   * Each flag: nothing of that kind is left for it (false: a record that is
   * not this opening's own untouched one was kept). Absent: they are
   * switched off instead. */
  discardOpeningRules?: (
    id: string,
    wallet: string,
  ) => Promise<{ follow: boolean; tpsl: boolean; feesAbove?: boolean }>;
  /** How an opening that was planned again ended, through the notifier
   * (every channel, with new attempts), when no notice of it is held and
   * its card could not be delivered. */
  notifyOpeningOutcome?: (op: Operation, outcome: HeldOutcome) => void;
  /** The held notices of refused openings, on record (opening-hold.ts): a
   * follow-up resumed after a restart takes back the one of its opening,
   * each new attempt is added to it before it is sent, and the ones nobody
   * answers for (or past their deadline) are told from here. Absent:
   * nothing is on record, a hold lives and dies with the process. */
  openingHolds?: OpeningHoldService;
  /** Which automations asked for with an opening ended as partial are back
   * on over the position as it landed (operation-recovery). */
  endedOpeningAutomations?: (
    op: Operation,
  ) => Promise<{ follow: boolean; tpsl: boolean }>;
  /** An opening the price stopped half way that the engine ends by itself
   * in a moment (opening-aftermath.ts): its card asks for nothing. Absent:
   * nothing ends by itself in this process. */
  openingEndsItself?: (op: Operation) => boolean;
  /** That service has this opening in hand (it is ending it, or ended it
   * by itself) and tells the owner how the position stands: nobody else
   * says it a second time. */
  openingToldByItself?: (op: Operation) => Promise<boolean>;
  reviewHash: (op: Operation) => string;
  portfolio: (
    wallet: string,
  ) => Promise<{ positions: Position[]; sol?: number; updatedAt?: string }>;
  /** The saved wallets, some of them shown beside the owner's
   * (outside-wallet.ts), and one's positions, read now. Only
   * telegram-bot-outside.ts uses it. Absent: none is shown. */
  outside?: {
    saved: () => Promise<WatchedWallet[]>;
    read: (
      address: string,
    ) => Promise<{ positions: Position[]; sol: number; updatedAt: string }>;
  };
  /** SOL/USD (the panel's Jupiter price source); undefined = unavailable. */
  solPrice: () => Promise<number | undefined>;
  /** The wallet's operations (menu "Operações"). */
  operations: (wallet: string) => Promise<Operation[]>;
  /** One position's operations (indexed read; default: `operations`). */
  positionOperations?: (
    wallet: string,
    position: string,
  ) => Promise<Operation[]>;
  /** The scanner's pool index search (a pool address or a token mint). */
  searchPools: (query: string) => Promise<Pool[]>;
  /** Tokens' market caps (USD) in one bounded read; missing = unknown. */
  marketCaps: (mints: string[]) => Promise<Record<string, number>>;
  /** The same tokens' prices in US$ (the same read): the cards' "US$"
   * scale (Ajustes); absent = market cap only. */
  usdPrices?: (mints: string[]) => Promise<Record<string, number>>;
  /** Token tickers (the panel's token metadata) for mints whose pool data
   * only has a mint-prefix symbol; missing entries keep the short mint. */
  tokenSymbols: (mints: string[]) => Promise<Record<string, string>>;
  poolInfo: (address: string) => Promise<Pool>;
  /** Informational pool warnings (index, blacklist, suspect, low TVL) for
   * the pool pick and the open review; never a refusal. */
  poolWarnings?: (address: string) => Promise<string[]>;
  zapInInput: (
    pool: Pool,
    preset: {
      strategy: Strategy;
      widthPercent: number;
      followRange: boolean;
      abovePercent?: number;
    },
    amountSol: string,
    limits: Pick<OperationInput, "slippageBps" | "priorityFeeLamports">,
    options: { follow: boolean },
  ) => OperationInput;
  followers: {
    list: (wallet: string) => Promise<RangeFollowRule[]>;
    enable: (
      wallet: string,
      grant: string,
      pool: string,
      position: string,
      strategy: Strategy,
      priorityFeeLamports: number,
      limits?: FollowLimits,
      trigger?: FollowTrigger,
    ) => Promise<unknown>;
    /** Change the trigger of a rule that is on, without pausing it
     * (range-follow updateRangeFollowerTrigger); absent: not offered. */
    update?: (
      wallet: string,
      position: string,
      trigger: FollowTrigger,
    ) => Promise<unknown>;
    /** Resolves to the paused record (what "↩ Desfazer" restores). */
    pause: (
      wallet: string,
      position: string,
    ) => Promise<RangeFollowRule | null | void>;
    /** "↩ Desfazer" of a pause: that paused record back to watching (CAS),
     * no re-baseline. */
    restore?: (
      wallet: string,
      grant: string,
      paused: RangeFollowRule,
    ) => Promise<unknown>;
    /** "🔄 Rebalancear agora" of an Auto Grid: the preview (the
     * engine reads and simulates, nothing is stored or sent) and the
     * confirmed request (range-follow rebalanceNow). Absent: not offered. */
    rebalancePreview?: (
      wallet: string,
      position: string,
    ) => Promise<RebalancePreview>;
    rebalanceNow?: (
      wallet: string,
      grant: string,
      position: string,
      options: { actor: "manual_bot"; previewActive: number },
    ) => Promise<unknown>;
    /** "💱 Fechar e vender" of an Auto Grid position: the preview
     * (the engine reads and quotes; nothing is signed or sent) and the
     * confirm that carries the preview's token (exit-and-sell.ts). Absent:
     * not offered. */
    exitSell?: {
      preview: (
        wallet: string,
        grant: string,
        position: string,
        settings: ExitSellSettings,
      ) => Promise<ExitSellPreview>;
      run: (
        wallet: string,
        grant: string,
        position: string,
        options: {
          actor: Extract<ExitSellActor, "manual_bot">;
          token: string;
          settings: ExitSellSettings;
        },
      ) => Promise<ExitPositionResult>;
    };
    /** "🔁 Ativar Auto Grid" of a position that has none: the engine's
     * preview (a read only) and the activation (nothing is built, signed or
     * sent; range-follow enableAutoGrid). Absent: not offered. */
    gridActivation?: {
      preview: (
        wallet: string,
        position: string,
        options: {
          choice?: Partial<AutoGridActivationChoice>;
          grant?: string;
          priorityFeeLamports?: number;
        },
      ) => Promise<AutoGridActivationPreview>;
      enable: (
        wallet: string,
        grant: string,
        position: string,
        choice: AutoGridActivationChoice,
        priorityFeeLamports: number,
        expected?: AutoGridActivationExpected,
        options?: { symbol?: string },
      ) => Promise<unknown>;
    };
  };
  /** The Auto Grid dual (auto-grid-dual-*.ts): its stored rules (what the
   * cards draw: no chain read), its switches and "Rebalancear agora" with the
   * preview. `list` is empty while the strategy is off, and then the bot
   * behaves as if this were absent. Each call answers with the dual's own
   * refusals (their text is the toast). */
  duals?: {
    list: (wallet: string) => Promise<AutoGridDualRule[]>;
    direction: (
      wallet: string,
      position: string,
      side: DualSide,
      follow: boolean,
    ) => Promise<unknown>;
    pause: (wallet: string, position: string) => Promise<unknown>;
    resume: (wallet: string, position: string) => Promise<unknown>;
    /** The automatic rebalance ON or OFF (its trigger stays): no capital. */
    autoRebalance: (
      wallet: string,
      position: string,
      enabled: boolean,
    ) => Promise<unknown>;
    rebalancePreview: (
      wallet: string,
      position: string,
      shape?: DualShape,
    ) => Promise<DualRebalancePreview>;
    rebalance: (
      wallet: string,
      position: string,
      options: { previewActive: number; shape?: DualShape },
    ) => Promise<unknown>;
  };
  /** The ladders ("escada", split-ladder-*.ts): their stored rules, the
   * pool each one is in, opening a part (signs with the vault) and the
   * owner's switches. Absent: no ladder screen. */
  ladders?: {
    list: (wallet: string) => Promise<SplitLadderRule[]>;
    pool: (address: string) => Promise<{
      name: string;
      activeId: number;
      binStep: number;
      x: { decimals: number };
      y: { decimals: number };
    }>;
    openPart: (request: {
      ladderId: string;
      part: number;
    }) => Promise<SplitLadderResult>;
    pause: (wallet: string, id: string) => Promise<SplitLadderControlResult>;
    resume: (wallet: string, id: string) => Promise<SplitLadderControlResult>;
    end: (wallet: string, id: string) => Promise<SplitLadderControlResult>;
  };
  /** "📈 Venda na rede" (limit-sale-io.ts): the wallet's tokens, a
   * token's pool, the plans of a sale and of a redemption (signed only by
   * their review's "✅ Executar") and the wallet's orders. Absent: not
   * offered. */
  limitSale?: LimitSaleDeps;
  /** "🪜 Próximo andar" (engine-next-floor.ts): the floor under a
   * position and its opening (signs with the vault). Absent: not offered. */
  floors?: {
    preview: (request: {
      source: string;
      width?: number;
    }) => Promise<NextFloorResult>;
    open: (request: {
      source: string;
      width: number;
      seen: NextFloorSeen;
    }) => Promise<NextFloorResult>;
  };
  /** The wallet's opening checks (opening-checks-io.ts: the recent exit
   * window, the rent limit), shared with the panel; absent: not offered. */
  openingSettings?: {
    get: (wallet: string) => Promise<OpeningSettings>;
    save: (
      wallet: string,
      settings: OpeningSettings,
    ) => Promise<OpeningSettings>;
  };
  /** "💸 Taxas ao sair por cima" (fees-above.ts); absent: not offered. */
  feesAbove?: {
    list: (wallet: string) => Promise<FeesAboveRule[]>;
    set: (
      wallet: string,
      pool: string,
      position: string,
      enabled: boolean,
    ) => Promise<unknown>;
  };
  /** "💸 Coletar na faixa a partir de X" (fees-in-range.ts), read from the
   * rules of `feesAbove`; absent: not offered. `set` refuses an X below
   * the minimum for the position's cost (its message is the toast). */
  feesInRange?: {
    estimate: (
      wallet: string,
      position: Position,
    ) => Promise<FeesInRangeEstimate>;
    set: (
      wallet: string,
      position: Position,
      minSol: string | null,
      /** Undefined: as it is. */
      reinvest?: boolean,
    ) => Promise<unknown>;
  };
  /** "Troca de forma na borda" (edge-flip.ts): turn it on (or change it)
   * or off (null); absent: not offered. Its refusals are the reply. */
  edgeFlip?: {
    set: (
      wallet: string,
      position: Position,
      flip: Pick<EdgeFlip, "center" | "edge" | "edgeBins"> | null,
    ) => Promise<unknown>;
  };
  /** "TP em escada" (tp-ladder.ts): arm or clear (null) the steps of a
   * position; absent: not offered. Its refusals are the reply. */
  tpLadder?: {
    set: (
      wallet: string,
      position: Position,
      ladder: TpLadderInput | null,
    ) => Promise<unknown>;
  };
  exits: {
    list: (wallet: string) => Promise<PositionExitRule[]>;
    configure: (
      wallet: string,
      grant: string,
      pool: string,
      position: string,
      config: ExitTriggerConfig,
      /** `expected`: compare-and-swap on that configuration, refused for
       * a rule that is exiting; a fee-only change keeps the rest of the
       * rule (position-exit configure). */
      options?: { expected?: ExitTriggerConfig },
    ) => Promise<unknown>;
    /** `onlyIdle` ("↩ Desfazer"): refused, in the same compare-and-swap,
     * once the exit fired; a running exit is never stopped by it. */
    disable: (
      wallet: string,
      position: string,
      options?: { onlyIdle?: boolean },
    ) => Promise<unknown>;
    /** The panel's "Retomar" of a paused TP/SL. */
    resume?: (
      wallet: string,
      position: string,
      grant: string,
    ) => Promise<unknown>;
  };
  /** "🧹 Vender tudo para SOL" (wallet-sweep-io.ts); absent: unavailable. */
  sweep?: {
    /** Fungible balances of the wallet's associated token accounts (SPL
     * Token and Token-2022); `other`: balances in any other account. */
    tokens: (
      wallet: string,
    ) => Promise<{ holdings: SweepHolding[]; other: number }>;
    /** Mint → estimated SOL value (lamports) from the price source. */
    estimates: (holdings: SweepHolding[]) => Promise<Record<string, string>>;
    /** One quote of the whole balance to SOL; never throws. */
    quote: (
      mint: string,
      amountAtomic: string,
      slippageBps: number,
      priorityFeeLamports: number,
    ) => Promise<SweepQuoteResult>;
    /** The Jupiter quota now and protective exits selling now. */
    usage?: () => SweepUsage & { protectiveExits: number };
    /** The wallet's operations written since `sinceMs`: the re-check between
     * sales. Absent: every re-check reads the whole history. */
    changes?: (wallet: string, sinceMs: number) => Promise<Operation[]>;
    /** One sweep at a time in the engine, manual or automatic, one holder
     * at a time: the release of the hold, or undefined while another sweep
     * (automatic, or this manual one) has it. Absent: no automatic sweep in
     * this process. */
    hold?: () => (() => void) | undefined;
    /** Who holds the sweep now: tells a refused hold apart (this manual
     * sweep already running, or a pass of the automatic one). Absent: a
     * refused hold is the automatic sweep. */
    holder?: () => "manual" | "auto" | undefined;
    /** "🔥 Queimar poeira e recuperar o rent" (dust-burn-io.ts): plans ONE
     * burn operation for the marked dust, refusing what must not be burned
     * (`op` absent: everything was refused). Nothing is signed by it; the
     * operation runs through `execute` like any other. Absent: the review
     * does not offer to burn. */
    burn?: {
      /** Mint → estimated SOL value (lamports) from prices proven recent
       * only (wallet-sweep-io.ts, freshSweepEstimates). */
      estimates: (holdings: SweepHolding[]) => Promise<Record<string, string>>;
      plan: (request: {
        wallet: string;
        grant: string;
        items: {
          mint: string;
          program: "spl-token" | "token-2022";
          amountAtomic: string;
        }[];
        priorityFeeLamports: number;
        sweepId?: string;
      }) => Promise<{
        op?: Operation;
        refused: { mint: string; reason: string }[];
      }>;
    };
  };
  /** Same guard as the panel: mainnet + Jupiter key. */
  exitAvailable: () => boolean;
  /** The engine's protective priority (PROTECTIVE_PRIORITY_FEE_LAMPORTS)
   * is on: Ajustes says a protective exit pays at least its fee. Absent:
   * off. */
  protectivePriority?: () => boolean;
  /** Exit cost of a position now (one sale quote, when the TP/SL screen
   * opens); undefined = the quote did not arrive. Absent = not shown. */
  exitCost?: (
    position: Position,
    config: Pick<
      ExitTriggerConfig,
      "unit" | "slippageBps" | "priorityFeeLamports"
    >,
  ) => Promise<ExitCostSummary | undefined>;
  /** Longest the TP/SL screen waits for `exitCost` (default
   * TELEGRAM_EXIT_COST_WAIT_MS). */
  exitCostWaitMs?: number;
  jupiterLimit?: () => number;
  /** The window of that quota (absent: one minute). */
  jupiterWindowMs?: () => number;
  status: () => BotStatus | Promise<BotStatus>;
  /** The panel's global pause (automation-safety kill switch). */
  pauseAutomations?: (wallet: string) => Promise<unknown>;
  resumeAutomations?: (wallet: string) => Promise<unknown>;
  /** "🔁 Slippage 1%": a new review operation for a slippage failure
   * (slippage-retry.ts), never a signature. */
  retrySlippage?: (
    id: string,
    wallet: string,
    grant: string,
    expectedHash: string,
    bps: number,
  ) => Promise<Operation>;
  /** "💱 Revisar conversões": the panel's review of what a paused Zap Out
   * still has to sell, quoted now (exit-preview's remaining review). It
   * signs nothing. A manual Zap Out's `review` is not stored: the operation
   * stays as it was until `commit` (✅ Executar), which stores the review,
   * never a signature. A sale the TP/SL owns is only taken over with
   * `takeManualControl` (that TP/SL is then disabled) and is stored at
   * once: no `commit`. */
  reviewRemainingExit?: (
    id: string,
    wallet: string,
    grant: string,
    takeManualControl: boolean,
  ) => Promise<{ review: Operation; commit?: () => Promise<Operation> }>;
  /** Completed closes with their realized PnL (Meteora history), bounded;
   * failures keep the operations as they are. */
  closedPnl?: (wallet: string, operations: Operation[]) => Promise<Operation[]>;
  /** The wallet's closes of the last 90 days with their results (the read
   * of "📊 Desempenho", kept a few minutes): the token's "raio-x" of an
   * opening's review (telegram-opening-context.ts). Absent: not said. */
  closedHistory?: (
    wallet: string,
  ) => Promise<{ positions: WalletClosedPosition[]; partial?: boolean }>;
  /** The panel's PnL share card as a PNG (pnl-card-image); absent or
   * failing: "Card indisponível no momento.". */
  renderPnlCard?: PnlCardRender;
  /** The picture of a range as a PNG (pnl-card-image); absent: no picture
   * under a review, and "🖼 Faixa" says it is not available. */
  renderRangeCard?: RangeCardRender;
  /** Meme deck shuffles (tests: deterministic). */
  random?: () => number;
  nonce?: () => string;
  pollIntervalMs?: number;
  /** Fast polling window of a follow-up (and a bulk row's wait). */
  pollTimeoutMs?: number;
  /** A follow-up keeps polling (backing off) up to this long. */
  followUpMaxMs?: number;
  reviewTtlMs?: number;
  longPollSeconds?: number;
  idleMs?: number;
};

/** Numbering for /pools and "n" references: opening order, oldest first.
 * The bot keeps each position's place between reads on top of this
 * (`numbered`): with nothing numbered yet the two are the same. */
export const sortPositions = (positions: Position[]) =>
  sortPositionsByOpening(positions);

export function createTelegramBot(d: TelegramBotDependencies) {
  const nonce = d.nonce ?? (() => randomBytes(16).toString("base64url"));
  const reviewTtlMs = d.reviewTtlMs ?? REVIEW_TTL_SECONDS * 1000;
  const pollIntervalMs = d.pollIntervalMs ?? 1500;
  const pollTimeoutMs = d.pollTimeoutMs ?? 180_000;
  const followUpMaxMs = d.followUpMaxMs ?? FOLLOW_UP_MAX_MS;
  /** Open reviews by nonce: at most one per chat (a new one replaces it). */
  const pending = new Map<string, Pending>();
  /** Executions in flight, by position (or "op:<id>", "bulk"). Each one only
   * blocks its own position. */
  const running = new Map<string, { label: string; startedAt: number }>();
  /** Operations a follow-up is polling right now (no double resume). */
  const followed = new Set<string>();
  /** Attempts of openings a follow-up of this process answers for (each
   * with the attempts before it), until it told the owner: their held
   * notices on record are not the sweep's to tell (opening-hold.ts). */
  const answering = new Map<string, number>();
  const undos = new Map<string, Undo>();
  /** The last list each chat was shown (what a typed "n" refers to); also
   * persisted, so a restart never renumbers under the owner's eyes. */
  const listings = new Map<number, TelegramListing>();
  /** Addresses in the order the bot numbered them, by wallet (`numbered`). */
  const numberings = new Map<string, string[]>();
  const unsavedNumberings = new Set<string>();
  let numbering: Promise<unknown> = Promise.resolve();
  const rate = new Map<number, number[]>();
  const rateWarned = new Map<number, number>();
  const unauthorizedSeen = new Map<number | "unknown", number>();
  const pairingFailures = new Map<number, number[]>();
  const pairingPrompts = new Map<number, number>();
  const tasks = new Set<Promise<void>>();
  const wizards = new Map<number, Wizard>();
  const prompts = new Map<number, Prompt>();
  const tpStates = new Map<number, TpState>();
  const addStates = new Map<number, AddState>();
  const navRate = new Map<number, number[]>();
  let currentToken = "";
  let api: BotApi | undefined;
  let initialized = false;
  /** Persisted follow-ups are resumed once per process. */
  let resumed = false;
  /** Owner messages dropped as stale in the current batch. */
  let stale = { count: 0, oldestMs: 0 };
  /** When the last getUpdates answered (this process). */
  let polledAt: number | undefined;
  /** The current batch came after a gap in polling longer than
   * TELEGRAM_MAX_MESSAGE_AGE_MS (`gapMs`; absent: the first batch of this
   * process): a tap carries no date, so one in it may be hours old. Its ⚡
   * taps are reviewed instead of sent (`reviewed`: how many). */
  let late: { gapMs?: number; reviewed: number } | undefined;
  let dailyAttemptAt = 0;
  /** The bot's link to Telegram (its long poll), for the daily summary's
   * health line: `run` tells it each failed and each answered poll. */
  const link = linkTracker(() => d.now());
  /** Set by run(): follow-ups stop polling (not the operation) on shutdown. */
  let stopSignal: AbortSignal | undefined;

  function noteUnauthorized(userId: number | undefined, kind: string) {
    const key = userId ?? "unknown";
    const now = d.now();
    const last = unauthorizedSeen.get(key);
    if (last !== undefined && now - last < 60_000) return;
    unauthorizedSeen.set(key, now);
    while (unauthorizedSeen.size > 200)
      unauthorizedSeen.delete(unauthorizedSeen.keys().next().value!);
    d.log(
      `[telegram] ${kind} não autorizada ignorada (id ${userId ?? "desconhecido"}).`,
      "warn",
    );
    void audit(
      "Telegram: acesso não autorizado",
      { userId: userId ?? null },
      "warning",
    );
  }
  function rateLimited(
    chatId: number,
    bucket = rate,
    limit = TELEGRAM_RATE_LIMIT,
  ) {
    const now = d.now();
    const recent = (bucket.get(chatId) || []).filter(
      (t) => now - t < limit.windowMs,
    );
    if (recent.length >= limit.max) {
      bucket.set(chatId, recent);
      return true;
    }
    recent.push(now);
    bucket.set(chatId, recent);
    return false;
  }

  /** Ids behind the command refs this process drew (chat:ref → id): a tap
   * on one resolves without reading the wallet's whole history. */
  const drawnRefs = new Map<string, string>();

  /** When the positions a screen shows were read. */
  const readTimes = new WeakMap<Position, number>();
  const readAtOf = (position: Position) => readTimes.get(position);
  function markRead(positions: Position[], updatedAt: string | undefined) {
    const at = updatedAt ? Date.parse(updatedAt) : NaN;
    if (Number.isFinite(at))
      for (const position of positions) readTimes.set(position, at);
    return Number.isFinite(at) ? at : undefined;
  }
  async function readPositions(wallet: string) {
    const { positions, updatedAt } = await d.portfolio(wallet);
    markRead(positions, updatedAt);
    await withSymbols(positions.map((p) => p.pool));
    return numbered(wallet, positions);
  }
  /** The positions in the order the bot numbers them: by opening, and a
   * position already numbered keeps its place (stablePositionOrder), so
   * the list, the pickers and "/fechar n" agree between reads and after a
   * restart. One at a time: concurrent reads must not number the same new
   * position twice. The saved order failing never fails the read. */
  function numbered(wallet: string, positions: Position[]) {
    const run = numbering.then(async () => {
      let known = numberings.get(wallet);
      if (!known) {
        try {
          known = await readPositionOrder(wallet, d.store);
        } catch (error) {
          logSwallowed("telegram-bot:numbered#1", error);
          // Not remembered: the next read asks the store again.
          return sortPositions(positions);
        }
        numberings.set(wallet, known);
      }
      const order = stablePositionOrder(known, positions);
      if (!order.changed && !unsavedNumberings.has(wallet))
        return order.positions;
      numberings.set(wallet, order.known);
      unsavedNumberings.add(wallet);
      try {
        await savePositionOrder(wallet, order.known, d.store);
        unsavedNumberings.delete(wallet);
      } catch (error) {
        logSwallowed("telegram-bot:numbered#2", error);
        // Kept in memory; the next read saves it again.
      }
      return order.positions;
    });
    numbering = run.catch(() => undefined);
    return run;
  }

  /** What the home and the pickers list: the loose positions (a ladder's
   * parts have one card, the ladder's), numbered for the typed "n" and saved
   * as the list this chat was shown. */
  async function readBook(chatId: number, wallet: string) {
    const [snapshot, rules, secret, running] = await Promise.all([
      d.portfolio(wallet),
      rulesFor(wallet),
      refSecret(),
      runningLadders(wallet),
    ]);
    const readAt = markRead(snapshot.positions, snapshot.updatedAt);
    await withSymbols(snapshot.positions.map((p) => p.pool));
    const every = await numbered(wallet, snapshot.positions);
    const parts = ladderParts(running);
    const positions = every.filter((p) => !parts.has(p.address));
    const listing = {
      addresses: positions.map((p) => p.address),
      at: d.now(),
      sol: filterWorld(positions, "SOL").length,
    };
    listings.set(chatId, listing);
    await saveListing(chatId, wallet, listing, d.store).catch((error) =>
      d.log(`[telegram] Lista não salva: ${errorText(error)}`),
    );
    return {
      every,
      positions,
      rules,
      refs: positions.map((p) => telegramRef(secret, chatId, p.address)),
      running,
      balanceSol: snapshot.sol,
      ...(readAt !== undefined ? { readAt } : {}),
    };
  }
  /** The pickers of a TP/SL and of a follower. */
  async function listView(chatId: number, mode: PickMode, page: number) {
    const wallet = d.wallet();
    if (!wallet) return textScreen(NO_WALLET);
    const book = await readBook(chatId, wallet);
    return poolsScreen({
      positions: book.positions,
      rules: book.rules,
      refs: book.refs,
      page,
      mode,
      ...(usdcWorldState().sell ? { dollarSell: true } : {}),
    });
  }
  function resetMenu() {
    wizards.clear();
    prompts.clear();
    tpStates.clear();
    addStates.clear();
    undos.clear();
  }

  // ---- dispatch --------------------------------------------------------------
  let currentOwner: TelegramOwner | null = null;
  /** `messageId`: the owner's message (deleted only as a typed answer). */
  async function openFromLink(chatId: number, payload: string) {
    const parsed = parseOpenLink(payload);
    if (!parsed.ok) {
      void audit("Telegram: link de abertura recusado");
      return send(chatId, `❌ ${escapeHtml(parsed.error)}`);
    }
    const link = parsed.link;
    const usdc = isUsdcLink(link);
    void audit(
      `Telegram: link de abertura (${link.legacyAcumula ? "Auto Grid, link antigo de Acumula" : "Auto Grid"}${usdc ? " em dólar" : ""})`,
      { pool: link.pool },
    );
    return writeCommand(chatId, {
      name: "abrir",
      pool: link.pool,
      amountSol: usdc ? "0" : link.amountSol,
      ...(usdc ? { amountUsd: link.amountUsd } : {}),
      widthPercent: link.widthPercent,
      strategy: "bidask",
      follow: true,
      grid: gridFromLink(link),
      ...(link.notRecommended ? { notRecommended: true as const } : {}),
      ...(link.legacyAcumula ? { legacyAcumula: true as const } : {}),
    });
  }
  async function dispatch(chatId: number, text: string, messageId?: number) {
    let prompt = prompts.get(chatId);
    const slash = text.trim().startsWith("/");
    const pastedAddress = slash ? undefined : extractPoolAddress(text.trim());
    // A pasted CA or pool link always starts a new wizard, unless it answers
    // the open wizard's own CA question: a number question (✏️ Outro,
    // ✏️ Digitar) never swallows it (its stale question goes).
    if (
      prompt &&
      pastedAddress &&
      !(prompt.kind === "source" && activeWizard(chatId, prompt.wizard))
    ) {
      dropPrompt(chatId);
      prompt = undefined;
    }
    if (prompt && !slash) return promptAnswer(chatId, prompt, text, messageId);
    if (pastedAddress) return pasted(chatId, pastedAddress);
    // A command ends an open question (the wizard's chips stay valid).
    if (prompt) dropPrompt(chatId);
    const parsed = parseCommand(text);
    if (!parsed)
      return send(chatId, "Envie /menu ou /ajuda para ver os comandos.");
    if (!parsed.ok) return send(chatId, escapeHtml(parsed.error));
    const command: TelegramCommand = parsed.command;
    if (isWriteCommand(command))
      return writeCommand(
        chatId,
        // A typed opening has no toggle of its own: it is a new opening of
        // the bot and takes the Ajustes setting, shown on its review.
        command.name === "abrir" &&
          command.feesAbove === undefined &&
          d.feesAbove &&
          currentOwner &&
          (await prefsOf()).feesAbove
          ? { ...command, feesAbove: true }
          : command,
      );
    if (command.name === "start" && command.payload !== undefined)
      return openFromLink(chatId, command.payload);
    void audit(`Telegram: /${command.name}`);
    try {
      if (
        command.name === "start" ||
        command.name === "menu" ||
        command.name === "pools"
      )
        return await show(chatId, undefined, await homeView(chatId, 0));
      if (command.name === "ajuda") return await send(chatId, helpText());
      if (command.name === "status")
        return await send(chatId, await statusText(chatId, currentOwner!));
      if (command.name === "desempenho") {
        // Tens of seconds with many pools: off the update loop, as the
        // button's tap is, so a "🛑 Pausar" sent meanwhile does not wait.
        track(sendPerformance(chatId));
        return;
      }
      if (command.name === "ajustes")
        return await show(
          chatId,
          undefined,
          prefsView(
            await prefsOf(),
            undefined,
            await keepShown(),
            await volumeShown(),
            await openingShown(),
          ),
        );
      if (command.name === "panico") {
        const wallet = d.wallet();
        if (!wallet) return await send(chatId, NO_WALLET);
        if (!d.pauseAutomations)
          return await send(chatId, "Indisponível neste engine.");
        await d.pauseAutomations(wallet);
        void audit("Telegram: /panico", {}, "warning", wallet);
        return await show(chatId, undefined, {
          text: [
            "<b>🛑 Automações pausadas</b>",
            quote([
              "TP/SL e acompanhamentos não assinam nada até você retomar.",
              "Quer encerrar as posições também?",
            ]),
          ].join("\n"),
          keyboard: [
            [
              {
                text: "⚡ Zap Out todas",
                callback_data: menuData.bulk("zapout"),
                style: "danger",
              },
              {
                text: "⏹ Encerrar todas",
                callback_data: menuData.bulk("close"),
                style: "danger",
              },
            ],
            [{ text: "📊 Início", callback_data: menuData.home() }],
          ],
        });
      }
      if (command.name === "cancelar") {
        const wizard = endWizard(chatId) || (!!prompt && "wizard" in prompt);
        const entry = pendingOf(chatId);
        if (!entry)
          return await send(
            chatId,
            [...running.values()].length
              ? "A execução já começou e não pode ser cancelada aqui."
              : wizard || prompt
                ? "Cancelado."
                : "Nada pendente.",
          );
        await discard(
          entry,
          textScreen(
            `${resultHead(entry)}\n✖ Cancelado.`,
            entry.menu ? menuOnly() : [],
          ),
        );
        return await send(chatId, "Revisão descartada.");
      }
    } catch (error) {
      await send(chatId, `❌ ${failure(error)}`);
    }
  }
  async function pairing(
    message: TelegramMessage,
    settings: TelegramBotSettings,
  ) {
    if (message.chat?.type !== "private" || !message.from) return;
    if (!message.contact) {
      // Any private message (not only /start) gets the pairing button, at
      // most once a minute per user.
      const now = d.now();
      const last = pairingPrompts.get(message.from.id);
      if (last !== undefined && now - last < 60_000) return;
      pairingPrompts.set(message.from.id, now);
      while (pairingPrompts.size > 200)
        pairingPrompts.delete(pairingPrompts.keys().next().value!);
      return send(
        message.chat.id,
        "Para parear, toque em <b>Compartilhar meu número</b>.",
        contactKeyboard,
      );
    }
    const now = d.now();
    const failures = (pairingFailures.get(message.from.id) || []).filter(
      (t) => now - t < 3_600_000,
    );
    if (failures.length >= 5) return;
    const decision = pairingDecision(message, settings.ownerPhone, now);
    if (!decision.ok) {
      failures.push(now);
      pairingFailures.set(message.from.id, failures);
      noteUnauthorized(message.from.id, `Pareamento (${decision.reason})`);
      return send(message.chat.id, "Número não autorizado.", {
        remove_keyboard: true,
      });
    }
    await saveOwner(decision.owner, d.store);
    currentOwner = decision.owner;
    pairingFailures.delete(message.from.id);
    if (!settings.notifyChatId)
      await d
        .setNotifyChatId(String(decision.owner.chatId))
        .catch((error) =>
          d.log(`[telegram] Chat de alertas não salvo: ${errorText(error)}`),
        );
    await audit("Telegram: pareado", {
      userId: decision.owner.userId,
      ...(decision.owner.username ? { username: decision.owner.username } : {}),
    });
    // Without the owner's Telegram id: the engine log is exported.
    d.log("[telegram] Pareado com o dono.", "info");
    return send(message.chat.id, "✅ Pareado. Envie /menu.", {
      remove_keyboard: true,
    });
  }

  /** Handle one update (offset already persisted by the caller). */
  async function handleUpdate(
    update: TelegramUpdate,
    settings: TelegramBotSettings,
  ) {
    // Every update leaves one line in the Telegram trail: what it was and how
    // it ended (never what the owner typed).
    const trace: InboundTrace = { outcome: "handled" };
    const startedAt = Date.now();
    try {
      await processUpdate(update, settings, trace);
      recordInbound(update, {
        ...trace,
        ms: Date.now() - startedAt,
      });
    } catch (error) {
      recordInbound(update, {
        outcome: "failed",
        authorized: trace.authorized,
        error,
        ms: Date.now() - startedAt,
      });
      throw error;
    }
  }
  async function processUpdate(
    update: TelegramUpdate,
    settings: TelegramBotSettings,
    trace: InboundTrace,
  ) {
    const message = update.message;
    if (
      message &&
      d.now() - message.date * 1000 > TELEGRAM_MAX_MESSAGE_AGE_MS
    ) {
      // Counted for the one-time notice (the owner's own messages only).
      if (currentOwner && authorize(update, currentOwner).ok) {
        stale.count++;
        stale.oldestMs = Math.max(
          stale.oldestMs,
          d.now() - message.date * 1000,
        );
      }
      trace.outcome = "ignored";
      trace.reason = "stale";
      return;
    }
    if (!currentOwner) {
      trace.reason = "pairing";
      if (message) await pairing(message, settings);
      else trace.outcome = "ignored";
      return;
    }
    const auth = authorize(update, currentOwner);
    trace.authorized = auth.ok;
    if (!auth.ok) {
      trace.outcome = "ignored";
      trace.reason = "unauthorized";
      noteUnauthorized(
        auth.userId,
        update.callback_query ? "Ação" : "Mensagem",
      );
      return;
    }
    const chatId = currentOwner.chatId;
    if (update.callback_query) {
      const data = update.callback_query.data || "";
      let action = parseMenuData(data);
      // ⚡ Modo rápido in a late batch (the engine down, getUpdates failing,
      // the first batch after a start): Telegram may have held this tap for
      // hours, so it gets the review a plain tap gets, never a send on the
      // tap. The opening wizard's amount chips send by its own mark.
      if (late && action) {
        const wizard = "wizard" in action ? wizards.get(chatId) : undefined;
        const wizardFast =
          !!wizard?.fast &&
          "wizard" in action &&
          wizard.id === action.wizard &&
          (action.type === "amount" ||
            action.type === "amountMax" ||
            action.type === "repeat" ||
            action.type === "useDefault");
        if (action.fast || wizardFast) {
          late.reviewed++;
          trace.reason = "late-fast-tap-reviewed";
          action = { ...action, fast: undefined };
          if (wizardFast) wizard!.fast = false;
        }
      }
      // Browsing the menu has its own, higher budget; anything that plans or
      // confirms a write counts like a command.
      const limited =
        // Marking dust in a sweep review is browsing too: it executes
        // nothing (the confirmation is the "x" button).
        (action && !isMenuWrite(action) && !isMenuRender(action)) ||
        /^b:/.test(data)
          ? rateLimited(chatId, navRate, TELEGRAM_NAV_RATE_LIMIT)
          : rateLimited(chatId);
      if (limited) {
        trace.outcome = "ignored";
        trace.reason = "rate-limited";
        await answer(update.callback_query.id, TOO_MANY);
        return;
      }
      return data.startsWith("m:")
        ? typing(chatId, menuCallback(update.callback_query, action))
        : typing(chatId, callback(update.callback_query));
    }
    if (!message) {
      trace.outcome = "ignored";
      trace.reason = "unsupported-update";
      return;
    }
    // Someone else's words (or an old message) relayed by the owner: never
    // a command or an answer.
    if (isForwarded(message)) {
      d.log("[telegram] Mensagem encaminhada ignorada.", "info");
      trace.outcome = "ignored";
      trace.reason = "forwarded";
      return;
    }
    if (message.contact) {
      trace.reason = "already-paired";
      return send(chatId, "Já pareado. Envie /menu.", {
        remove_keyboard: true,
      });
    }
    if (rateLimited(chatId)) {
      trace.outcome = "ignored";
      trace.reason = "rate-limited";
      const warned = rateWarned.get(chatId) ?? 0;
      if (d.now() - warned > TELEGRAM_RATE_LIMIT.windowMs) {
        rateWarned.set(chatId, d.now());
        await send(chatId, TOO_MANY);
      }
      return;
    }
    // Only text answers a question (and so may be deleted): a photo, a
    // sticker or a file sent meanwhile stays.
    await typing(
      chatId,
      dispatch(
        chatId,
        message.text || "",
        typeof message.text === "string" ? message.message_id : undefined,
      ),
    );
  }

  // ---- background: resumed follow-ups, daily summary ---------------------------
  async function resumeFollowUps() {
    if (resumed || !currentOwner) return;
    resumed = true;
    for (const record of await readFollowUps(d.store))
      if (record.chatId === currentOwner.chatId && !followed.has(record.opId))
        track(followUp(record));
    // A bulk run cut by a restart: its row in flight is finished and
    // reported, the rest waits for "🔁 Tentar falhas".
    const bulk = await readBulk(d.store);
    if (bulk?.chatId === currentOwner.chatId && !running.has(BULK_KEY))
      track(runBulk(bulk, true));
    // A sweep cut by a restart: the sale in flight is reported, the rest is
    // never sold without a new review.
    const sweepJob = await readSweep(d.store);
    if (sweepJob && !running.has(SWEEP_KEY)) {
      // Saved under another pairing: it would wait forever, its sale in
      // flight never reported nor marked on a paused Zap Out. The report
      // goes to the current owner, in a new message.
      if (sweepJob.chatId !== currentOwner.chatId) {
        sweepJob.chatId = currentOwner.chatId;
        delete sweepJob.messageId;
        await audit(
          `Telegram: ${sweepJob.label} · retomada em outro pareamento`,
          { rows: sweepJob.rows.length },
          "warning",
          sweepJob.wallet,
        );
      }
      track(runWalletSweep(sweepJob, true));
    }
  }
  /** "⏰ Lembrar" (telegram-reminders.ts): the reminders whose time has come,
   * each in its own message. At most one try in 30 s while a read fails. */
  let remindersAttemptAt = 0;
  async function reminders() {
    const owner = currentOwner;
    const wallet = d.wallet();
    if (!owner || !wallet) return;
    const now = d.now();
    if (now - remindersAttemptAt < 30_000) return;
    remindersAttemptAt = now;
    const said = await fireReminders({
      wallet,
      now,
      store: d.store,
      positions: () => readPositions(wallet),
      refOf: (address) => bot.positionRef(owner.chatId, address),
      send: (screen) => show(owner.chatId, undefined, screen),
    });
    if (said) d.log(`[telegram] ${said} lembrete(s) enviado(s).`, "info");
  }
  /** "🗓 Resumo diário" once a day, at the owner's hour (São Paulo). */
  async function dailySummary() {
    if (!currentOwner) return;
    const now = d.now();
    if (now - dailyAttemptAt < 10 * 60_000) return;
    const prefs = await prefsOf();
    if (prefs.dailyHour === undefined || localHour(now) < prefs.dailyHour)
      return;
    const day = localDayKey(now);
    const state = await readDaily(d.store);
    if (state.day === day) return;
    const wallet = d.wallet();
    if (!wallet) return;
    // At most one attempt per 10 min while reads fail.
    dailyAttemptAt = now;
    const [snapshot, operations] = await Promise.all([
      d.portfolio(wallet),
      d.operations(wallet),
    ]);
    const positions = snapshot.positions;
    await withSymbols(positions.map((p) => p.pool));
    const since = now - 24 * 3_600_000;
    const recent = (op: Operation) => Date.parse(op.createdAt) >= since;
    const closes = closedSince(operations, since);
    const enriched = closes.length
      ? ((await d
          .closedPnl?.(wallet, closes)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:dailySummary", error),
              undefined
            ),
          )) ?? closes)
      : closes;
    const closed = closedPositionsOf(enriched);
    // Each world has its own figures (the SOL ones never read a dollar close).
    const stats = performanceStats(closed, "sol");
    const statsUsd = performanceStats(closed, "usd", "USDC");
    // The SOL closes in dollars too (closedDollars), said only when every
    // close counted above has them: one without a SOL result is left out, so
    // equal counts are the same closes.
    const inDollars = performanceStats(
      closed.map((c) => ({
        ...c,
        pnl: {
          ...c.pnl,
          usd:
            typeof c.pnl.sol === "number" && Number.isFinite(c.pnl.sol)
              ? closedDollars(c.pnl)[0]
              : undefined,
        },
      })),
      "usd",
    );
    // Fees earned since the previous summary, per world: SOL for a SOL
    // position, US$ for a dollar one (an address belongs to one world for
    // good, so the one saved map holds each in its own unit). A position of
    // the other world, or one whose figure is unknown, never makes the other
    // world's total unknown.
    const fees: Record<string, number> = {};
    const fresh = state.at !== undefined && now - state.at <= 36 * 3_600_000;
    const earned = (world: "SOL" | "USDC") => {
      let total: number | undefined = fresh ? 0 : undefined;
      for (const p of filterWorld(positions, world)) {
        const current = world === "USDC" ? p.feesUsd : p.feesSol;
        if (typeof current !== "number" || !Number.isFinite(current)) {
          total = undefined;
          continue;
        }
        fees[p.address] = current;
        const before = state.fees?.[p.address];
        if (total !== undefined)
          total +=
            before === undefined ? current : Math.max(0, current - before);
      }
      return total;
    };
    const fees24h = earned("SOL");
    const fees24hUsd = earned("USDC");
    const hasDollar = filterWorld(positions, "USDC").length > 0;
    const screen = dailySummaryScreen({
      day: dayAndMonth(day),
      positions: sortPositions(positions),
      balanceSol: snapshot.sol,
      realized: {
        sol: stats.net,
        ...(inDollars.closes === stats.closes ? { usd: inDollars.net } : {}),
        count: stats.closes,
        pending: stats.pending,
      },
      fees24h,
      // The dollar block exists only with a dollar-world position.
      ...(hasDollar
        ? {
            realizedUsd: {
              usd: statsUsd.net,
              count: statsUsd.closes,
              pending: statsUsd.pending,
            },
            fees24hUsd,
          }
        : {}),
      exits: operations.filter(
        (op) =>
          op.input.action === "close" &&
          !!op.input.exitRuleId &&
          ["completed", "partial"].includes(op.status) &&
          recent(op),
      ).length,
      // The bot's own state: what it knows by itself (how long it has run,
      // how its link to Telegram held) and what the machine's files say.
      health: {
        ...((await d
          .machineHealth?.()
          .catch(
            (error) => (
              logSwallowed("telegram-bot:dailySummary#2", error),
              undefined
            ),
          )) ?? {}),
        ...link.read(),
      },
      now,
    });
    // Nothing to act on: without sound, unless the owner asked for one.
    await show(currentOwner.chatId, undefined, screen, undefined, {
      silent: !prefs.dailySound,
    });
    await saveDaily({ day, fees, at: now }, d.store);
    link.summarized();
    await audit("Telegram: resumo diário enviado", {}, "info", wallet);
  }

  async function dropPairing(reason: string) {
    await clearOwner(d.store);
    currentOwner = null;
    listings.clear();
    resetMenu();
    for (const entry of [...pending.values()])
      await discard(entry, textScreen(EXPIRED, []));
    await audit("Telegram: pareamento removido", { reason });
  }
  let lastBatch = -1;
  /** migrateTpslExitFee ran in this process. */
  let tpslFeeMigrated = false;
  /** One cycle: settings, pairing validity, expiries, one getUpdates batch. */
  async function cycle(signal?: AbortSignal) {
    const settings = d.settings();
    if (!settings.enabled || !settings.botToken) {
      if (!settings.enabled && (await readOwner(d.store))) {
        await clearOwner(d.store);
        currentOwner = null;
        listings.clear();
        resetMenu();
        await audit("Telegram: pareamento removido", {
          reason: "comandos desativados",
        });
      }
      // Reviews left open are released (their operations cancelled).
      for (const entry of [...pending.values()]) {
        pending.delete(entry.nonce);
        bot.dropPicture(entry);
        if (entry.kind === "operation" && !entry.keep)
          await d
            .cancel(entry.opId, entry.wallet)
            .catch(
              (error) => (logSwallowed("telegram-bot:cycle", error), undefined),
            );
      }
      resetMenu();
      // With the bot off the notifier still reaches the other channels.
      await sweepHoldsQuiet();
      return false;
    }
    if (settings.botToken !== currentToken) {
      // Another bot: the open question is a message of the old one, never
      // deleted through this one.
      if (settings.botToken.split(":")[0] !== currentToken.split(":")[0])
        prompts.clear();
      currentToken = settings.botToken;
      api = d.api(currentToken);
      initialized = false;
    }
    // Before any call to Telegram: an outage there holds no notice back.
    await sweepHoldsQuiet();
    if (!initialized) {
      await api!.deleteWebhook();
      await api!
        .setMyCommands(BOT_COMMANDS)
        .catch((error) =>
          d.log(
            `[telegram] setMyCommands falhou: ${errorText(error, [currentToken])}`,
          ),
        );
      initialized = true;
      const owner = await readOwner(d.store);
      d.log(
        owner
          ? "[telegram] Comandos ativos (pareado com o dono)."
          : "[telegram] Comandos ativos. Aguardando /start no chat privado com o bot.",
        "info",
      );
    }
    currentOwner = await readOwner(d.store);
    if (currentOwner && !ownerMatchesPhone(currentOwner, settings.ownerPhone))
      await dropPairing("telefone alterado");
    if (!tpslFeeMigrated) {
      // Until decided; the store's own mark makes it once ever.
      tpslFeeMigrated = true;
      await migrateTpslExitFee(d.store).then(
        (result) => {
          // Not decided this time (another engine on it, or a claim left
          // by a failure that is not stale yet): asked again next cycle.
          if (result === "pending") tpslFeeMigrated = false;
          if (result === "set")
            d.log(
              `[telegram] ${TPSL_FEE_LABEL}: ajustada para ${tpslFeeText(TPSL_FEE_OWNER_CHOICE)} (escolha do dono; nunca tinha sido definida).`,
              "info",
            );
        },
        (error) => {
          tpslFeeMigrated = false;
          d.log(
            `[telegram] Ajuste da taxa do TP/SL falhou: ${errorText(error, [currentToken])}`,
          );
        },
      );
    }
    await sweep();
    await closeHealedAttention().catch((error) =>
      d.log(
        `[telegram] Avisos de atenção não conferidos: ${errorText(error, [currentToken])}`,
      ),
    );
    await resumeFollowUps().catch((error) =>
      d.log(`[telegram] Retomada falhou: ${errorText(error, [currentToken])}`),
    );
    await dailySummary().catch((error) =>
      d.log(
        `[telegram] Resumo diário falhou: ${errorText(error, [currentToken])}`,
      ),
    );
    await reminders().catch((error) =>
      d.log(
        `[telegram] Lembrete não enviado: ${errorText(error, [currentToken])}`,
      ),
    );
    const botId = currentToken.split(":")[0];
    const saved = await readOffset(d.store);
    const offset = saved?.botId === botId ? saved.offset : 0;
    lastBatch = -1;
    const updates = await api!.getUpdates(
      offset,
      d.longPollSeconds ?? 25,
      signal,
    );
    // Every update of this batch was made after the previous answer: a gap
    // longer than a message may be old makes the batch late (its ⚡ taps
    // are reviewed, processUpdate).
    const answeredAt = d.now();
    late =
      polledAt === undefined ||
      answeredAt - polledAt > TELEGRAM_MAX_MESSAGE_AGE_MS
        ? {
            ...(polledAt !== undefined ? { gapMs: answeredAt - polledAt } : {}),
            reviewed: 0,
          }
        : undefined;
    polledAt = answeredAt;
    stale = { count: 0, oldestMs: 0 };
    for (const update of [...updates].sort(
      (a, b) => a.update_id - b.update_id,
    )) {
      if (signal?.aborted) break;
      if (!Number.isSafeInteger(update.update_id) || update.update_id < offset)
        continue;
      // Persist first: a crash while handling never replays this update.
      await saveOffset({ botId, offset: update.update_id + 1 }, d.store);
      try {
        // Operation history: what this update writes was asked in the bot.
        await withHistoryOrigin("manual_bot", () =>
          handleUpdate(update, settings),
        );
      } catch (error) {
        d.log(
          `[telegram] Falha ao tratar atualização: ${errorText(error, [currentToken])}`,
        );
      }
    }
    if (stale.count && currentOwner) {
      const minutes = Math.max(1, Math.floor(stale.oldestMs / 60_000));
      await send(
        currentOwner.chatId,
        `⏱ Ignorei ${stale.count} ${stale.count === 1 ? "mensagem" : "mensagens"} de há ${minutes} min (engine offline). Envie de novo.`,
      ).catch(() => undefined);
    }
    const reviewed = late?.reviewed ?? 0;
    if (reviewed && currentOwner) {
      const one = reviewed === 1;
      const gap = late!.gapMs;
      await send(
        currentOwner.chatId,
        `⏱ ${one ? "Um toque" : `${reviewed} toques`} ⚡ Modo rápido ${one ? "chegou" : "chegaram"} ${
          gap === undefined
            ? `logo depois que o bot iniciou e ${one ? "pode ser antigo" : "podem ser antigos"}`
            : `depois de ${Math.max(1, Math.floor(gap / 60_000))} min sem o bot receber mensagens`
        }. Por segurança, não ${one ? "foi enviado" : "foram enviados"} direto: confira a revisão e toque ✅ Executar se ainda quiser.`,
      ).catch(() => undefined);
    }
    late = undefined;
    lastBatch = updates.length;
    return true;
  }
  async function run(signal: AbortSignal, gate: () => boolean = () => true) {
    stopSignal = signal;
    let failures = 0;
    while (!signal.aborted) {
      try {
        if (!gate()) {
          await d.sleep(d.idleMs ?? 5000, signal);
          continue;
        }
        const started = d.now();
        if (!(await cycle(signal))) await d.sleep(d.idleMs ?? 5000, signal);
        // An empty answer that came back early (no real long poll): pace it.
        else if (lastBatch === 0 && d.now() - started < 1000)
          await d.sleep(1000, signal);
        failures = 0;
        link.answered();
      } catch (error) {
        if (signal.aborted) break;
        failures++;
        link.failed();
        const code = (error as { code?: number }).code;
        const retryAfter = (error as { retryAfter?: number }).retryAfter;
        const delay =
          code === 409
            ? 30_000
            : code === 401 || code === 404
              ? 60_000
              : retryAfter
                ? retryAfter * 1000
                : Math.min(60_000, 1000 * 2 ** Math.min(failures, 6));
        if (code === 401 || code === 404) initialized = false;
        logFailure("telegram-poll-failed", "telegram:run", error, {
          errorCode: code,
          failures,
          retryInMs: delay,
        });
        d.log(
          `[telegram] ${code === 409 ? "Outro processo consome este bot (409)." : errorText(error, [currentToken])} Nova tentativa em ${Math.round(delay / 1000)} s.`,
        );
        await d.sleep(delay, signal).catch(() => undefined);
      }
    }
  }
  // ---- the modules ------------------------------------------------------------
  /** The state above and the helpers of every module (telegram-bot-*.ts),
   * which reach each other through `bot`. Every module is created here,
   * before any update is handled. */
  const bot = {
    d,
    nonce,
    reviewTtlMs,
    pollIntervalMs,
    pollTimeoutMs,
    followUpMaxMs,
    pending,
    running,
    followed,
    answering,
    undos,
    listings,
    tasks,
    wizards,
    prompts,
    tpStates,
    addStates,
    get currentToken() {
      return currentToken;
    },
    get api() {
      return api;
    },
    get resumed() {
      return resumed;
    },
    get stopSignal() {
      return stopSignal;
    },
    drawnRefs,
    readAtOf,
    readPositions,
    readBook,
    listView,
    get currentOwner() {
      return currentOwner;
    },
  } satisfies BotState as BotContext;
  Object.assign(
    bot,
    createBotScreen(bot),
    createBotReads(bot),
    createBotPrepare(bot),
    createBotWrite(bot),
    createBotWalletSweep(bot),
    createBotFollowUp(bot),
    createBotApprove(bot),
    createBotViews(bot),
    createBotOutside(bot),
    createBotMenu(bot),
    createBotMenuTap(bot),
    createBotReviews(bot),
    createBotWizard(bot),
    createBotCardTap(bot),
    createBotRangePicture(bot),
    createBotReopen(bot),
  );
  const {
    track,
    typing,
    audit,
    send,
    show,
    dropPrompt,
    answer,
    failure,
    refSecret,
    prefsOf,
    prefsView,
    keepShown,
    volumeShown,
    openingShown,
    withSymbols,
    pendingOf,
    rulesFor,
    runningLadders,
    statusText,
    writeCommand,
    runWalletSweep,
    discard,
    sweep,
    followUp,
    closeHealedAttention,
    sweepHoldsQuiet,
    runBulk,
    callback,
    activeWizard,
    endWizard,
    homeView,
    sendPerformance,
    menuCallback,
    pasted,
    promptAnswer,
  } = bot;
  return {
    cycle,
    run,
    handleUpdate,
    /** Resolves when background executions finished (tests, shutdown). */
    idle: async () => {
      while (tasks.size) await Promise.allSettled([...tasks]);
    },
    pendingCount: () => pending.size,
  };
}

// ---- engine wiring ----------------------------------------------------------
const runtime = globalThis as unknown as {
  binpilotTelegramBot?: {
    controller: AbortController;
    done: Promise<void>;
  };
};
function abortableSleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
export async function defaultTelegramDependencies(
  version?: string,
): Promise<TelegramBotDependencies> {
  const [
    config,
    api,
    store,
    wallet,
    commands,
    execution,
    recovery,
    meteora,
    zap,
    follow,
    exit,
    validation,
    prices,
    tokens,
    images,
    safety,
    warnings,
    slippage,
    pnl,
    positionCommand,
    marketCaps,
    card,
    telegramLog,
    exitCost,
    budget,
    sweepIo,
    feesAbove,
    aftermath,
    dustBurn,
    openingChecks,
    entries,
  ] = await Promise.all([
    import("./runtime-config"),
    import("./telegram-api"),
    import("./store"),
    import("./server-wallet"),
    import("./vault-commands"),
    import("./server-execution"),
    import("./operation-recovery"),
    import("./meteora"),
    import("./zap-in"),
    import("./range-follow"),
    import("./position-exit"),
    import("./validation"),
    import("./jupiter-prices"),
    import("./tokens"),
    import("./token-images"),
    import("./automation-safety"),
    import("./pool-warnings"),
    import("./slippage-retry"),
    import("./position-pnl"),
    import("./position-command"),
    import("./market-cap-lookup"),
    import("./pnl-card-image"),
    import("./telegram-log"),
    import("./exit-cost"),
    import("./jupiter-budget"),
    import("./wallet-sweep-io"),
    import("./fees-above-engine"),
    import("./opening-aftermath"),
    import("./dust-burn-io"),
    import("./opening-checks-io"),
    import("./position-entry-store"),
  ]);
  const { defaultTelegramStore } = await import("./telegram-store");
  /** The dual's control (the route `/engine/control/auto-grid-dual` runs the
   * same one), loaded on first use. */
  const dualControl = async () =>
    (await import("./auto-grid-dual-engine")).engineDualControl();
  const protective = await import("./protective-priority");
  // One canvas and one queue for both kinds of image.
  const pictures = card.createCardRenderers();
  const openingToldByItself = async (op: Operation) =>
    aftermath.openingEndsItself(op) ||
    (aftermath.aftermathRunning() &&
      (
        await store.get<{ by?: string }>(
          aftermath.AFTERMATH_STATE_KIND,
          op.id,
          op.wallet,
        )
      )?.by === "auto");
  return {
    settings: config.telegramCommandSettings,
    setNotifyChatId: async (chatId) => {
      await config.saveIntegrationSettings({ telegramChatId: chatId });
    },
    // Every message sent or edited goes to the Telegram trail (text and
    // button labels; never the token, the chat id or callback data).
    api: (token) =>
      telegramLog.recordedTelegramApi(api.createTelegramApi(token)),
    noteButtons: (op, facts) => telegramLog.noteOperationButtons(op, facts),
    store: defaultTelegramStore,
    now: Date.now,
    sleep: abortableSleep,
    log: (message, level) =>
      level === "info"
        ? console.log(message)
        : level === "warn"
          ? console.warn(message)
          : console.error(message),
    audit: (input) => store.appendSystemEvent(input),
    vault: () => {
      const engine = wallet.engineVaultGrant();
      return engine ? { grant: engine.grant, wallet: engine.wallet } : null;
    },
    wallet: () =>
      wallet.engineVaultGrant()?.wallet ?? wallet.vaultStatus().address,
    closedHistory: async (owner) => {
      const { walletPerformance } = await import("./wallet-performance");
      const read = await walletPerformance(owner);
      return { positions: read.positions, partial: read.partial };
    },
    performance: async (owner) => {
      const [{ walletPerformance }, { performanceMessage }, openings] =
        await Promise.all([
          import("./wallet-performance"),
          import("./telegram-performance"),
          import("./performance-openings"),
        ]);
      const read = await walletPerformance(owner);
      // The shape of each position, from the terminal's own operations.
      const operations = await store
        .list<Operation>("operation", owner)
        .catch(() => [] as Operation[]);
      return performanceMessage(read.positions, {
        ...(read.readAt !== undefined ? { readAt: read.readAt } : {}),
        partial: read.partial,
        openings: openings.positionOpenings(operations),
      });
    },
    network: () => meteora.network,
    validate: (input) =>
      validation.operationSchema.parse(input) as OperationInput,
    plan: commands.planVaultOperation,
    execute: commands.executeVaultOperation,
    getOperation: (id, owner) => store.get<Operation>("operation", id, owner),
    cancel: recovery.cancelOperation,
    notifyOpeningOutcome: (op, outcome) =>
      recovery.notifyAttention(op, "", undefined, outcome),
    openingHolds: (await import("./opening-hold")).openingHoldService({
      now: Date.now,
      getOperation: (id, owner) => store.get<Operation>("operation", id, owner),
      notifyAttention: recovery.notifyAttention,
      deliver: (await import("./notify")).notifyDelivered,
      toldByItself: openingToldByItself,
      log: (text) => console.info(text),
    }),
    discardOpeningRules: async (id, owner) =>
      (await import("./opening-discard")).discardOpeningRules(id, owner),
    cancelIdle: (id, owner) => positionCommand.cancelIdleOperation(id, owner),
    followerRedoes: recovery.followerReportsPause,
    endedOpeningAutomations: recovery.endedOpeningAutomations,
    openingEndsItself: aftermath.openingEndsItself,
    openingToldByItself,
    reviewHash: execution.reviewHash,
    // The owner's "Entrada" (position-entry.ts) laid over every screen of
    // the bot, display only: the engine's automations read their own. The
    // unit each position counts in (position-unit.ts) as well: the
    // break-even is the one the panel says.
    portfolio: async (owner) =>
      (await import("./position-unit-store")).withPositionUnits(
        owner,
        await entries.withPositionEntries(
          owner,
          await meteora.portfolio(owner, true, { maxAgeMs: 10_000 }),
          store,
        ),
        store,
      ),
    outside: {
      saved: async () => (await import("./watched-wallets")).watchedWallets(),
      read: async (address) =>
        (await import("./watched-wallets")).readOutsideWallet(address),
    },
    // Same source and guard as the panel: Jupiter's SOL price, 9 decimals.
    solPrice: async () => {
      const price = (await prices.jupiterPrices([tokens.SOL])).prices[
        tokens.SOL
      ];
      return price?.decimals === 9 ? price.usd : undefined;
    },
    operations: (owner) => store.list<Operation>("operation", owner),
    positionOperations: (owner, position) =>
      store.operationsForPositions(owner, [position]),
    // Same index read as the scanner's search box (by TVL, not blacklisted).
    searchPools: async (query) =>
      (await meteora.pools(query, "tvl:desc", 1, { pageSize: 50 })).pools,
    // The panel's ticker source; bounded so a slow provider never holds a
    // reply (the short mint stays).
    tokenSymbols: (mints) =>
      bounded(
        images
          .tokenMetadata(mints)
          .then((rows) =>
            Object.fromEntries(
              rows
                .filter((row) => row.symbol)
                .map((row) => [row.mint, row.symbol!]),
            ),
          ),
        2500,
        {} as Record<string, string>,
      ),
    // The screens' market caps (shared 20 s cache, one read per screen);
    // bounded: a slow provider shows prices, never holds a reply.
    marketCaps: async (mints) =>
      Object.fromEntries(await marketCaps.quickMarketCaps(mints, 2500)),
    usdPrices: async (mints) =>
      Object.fromEntries(
        await marketCaps.quickMarketCaps(mints, 2500, undefined, "usdPrice"),
      ),
    poolInfo: (address) => meteora.poolInfo(address),
    poolWarnings: (address) => warnings.poolWarnings(address),
    zapInInput: zap.zapInInput,
    followers: {
      list: follow.listRangeFollowers,
      enable: (owner, grant, pool, position, strategy, fee, limits, trigger) =>
        follow.enableRangeFollower(
          owner,
          grant,
          pool,
          position,
          strategy,
          fee,
          limits,
          trigger,
        ),
      update: follow.updateRangeFollowerTrigger,
      pause: (owner, position) => follow.pauseRangeFollower(owner, position),
      restore: follow.restorePausedRangeFollower,
      rebalancePreview: follow.previewRebalanceNow,
      rebalanceNow: follow.rebalanceNow,
      gridActivation: {
        preview: follow.previewAutoGridActivation,
        enable: follow.enableAutoGrid,
      },
      exitSell: {
        preview: async (wallet, grant, position, settings) =>
          (await import("./server-services"))
            .ownerExitSell()
            .preview(wallet, grant, position, settings),
        run: async (wallet, grant, position, options) =>
          (await import("./server-services"))
            .ownerExitSell()
            .run(wallet, grant, position, options),
      },
    },
    // The Auto Grid dual: nothing of it is loaded while its switch is off
    // (`list` answers [] before importing anything else).
    duals: {
      list: async (owner) => {
        if (!(await import("./auto-grid-dual-flag")).autoGridDualEnabled())
          return [];
        const rules = await (
          await import("./auto-grid-dual-store")
        ).listDualRules(owner);
        return rules.filter(
          (rule) => !rule.endedAt && rule.network === meteora.network,
        );
      },
      direction: async (owner, position, side, follow) =>
        (await dualControl()).setDirection(owner, position, side, follow),
      pause: async (owner, position) =>
        (await dualControl()).pause(owner, position),
      resume: async (owner, position) =>
        (await dualControl()).resume(owner, position),
      autoRebalance: async (owner, position, enabled) =>
        (await dualControl()).setAutoRebalance(owner, position, { enabled }),
      rebalancePreview: async (owner, position, shape) =>
        (await dualControl()).previewRebalance(owner, position, shape),
      rebalance: async (owner, position, options) =>
        (await dualControl()).rebalance(owner, position, options),
    },
    ladders: {
      list: async (owner) =>
        (
          await (await import("./split-ladder-store")).listSplitLadders(owner)
        ).filter((rule) => rule.network === meteora.network),
      pool: async (address) => {
        const pool = await meteora.poolInfo(address);
        return {
          name: pool.name,
          activeId: Number(pool.activeId),
          binStep: pool.binStep,
          x: { decimals: pool.x.decimals },
          y: { decimals: pool.y.decimals },
        };
      },
      openPart: async (request) =>
        (await import("./split-ladder-engine"))
          .engineSplitLadder()
          .openPart(request),
      pause: async (owner, id) =>
        (await import("./split-ladder-engine"))
          .engineSplitLadderControl()
          .pause(owner, id),
      resume: async (owner, id) =>
        (await import("./split-ladder-engine"))
          .engineSplitLadderControl()
          .resume(owner, id),
      end: async (owner, id) =>
        (await import("./split-ladder-engine"))
          .engineSplitLadderControl()
          .end(owner, id),
    },
    limitSale: {
      tokens: async (owner) => {
        const io = await import("./limit-sale-io");
        const holdings = await io.limitSaleTokens(owner, (w) =>
          sweepIo.readWalletTokens(w),
        );
        const [meta, estimates] = await Promise.all([
          bounded(
            images.tokenMetadata(holdings.map((h) => h.mint)).catch(() => []),
            2500,
            [],
          ),
          sweepIo
            .sweepEstimates(holdings)
            .catch(() => ({}) as Record<string, string>),
        ]);
        const symbols = new Map(
          meta
            .filter((row) => row.symbol)
            .map((row) => [row.mint, row.symbol!] as const),
        );
        return (
          holdings
            .map((h) => ({
              mint: h.mint,
              symbol: symbols.get(h.mint) ?? `${h.mint.slice(0, 4)}…`,
              amount: Number(h.amountAtomic) / 10 ** h.decimals,
              ...(estimates[h.mint] !== undefined
                ? { valueSol: Number(estimates[h.mint]) / 1e9 }
                : {}),
            }))
            // Dust (under 0.001 SOL, when priced) is not worth an order.
            .filter(
              (row) => row.valueSol === undefined || row.valueSol >= 0.001,
            )
        );
      },
      choice: async (owner, mint) =>
        (await import("./limit-sale-io")).limitSaleChoice(owner, mint),
      plan: async (request) =>
        (await import("./limit-sale-io")).planLimitSale(request),
      orders: async (owner) =>
        (await import("./limit-sale-io")).readLimitOrders(owner),
      redeem: async (request) =>
        (await import("./limit-sale-io")).planLimitRedeem(request),
    },
    floors: {
      preview: async (request) =>
        (await import("./next-floor-engine"))
          .engineNextFloor()
          .preview(request),
      open: async (request) =>
        (await import("./next-floor-engine")).engineNextFloor().open(request),
    },
    openingSettings: {
      get: openingChecks.readOpeningSettings,
      save: openingChecks.saveOpeningSettings,
    },
    feesAbove: {
      list: feesAbove.listFeesAbove,
      set: feesAbove.setFeesAbove,
    },
    feesInRange: {
      estimate: (owner, position) =>
        feesAbove.feesInRangeCostEstimate(owner, position),
      set: (owner, position, minSol, reinvest) =>
        feesAbove.setFeesInRange(
          owner,
          position.pool.address,
          position.address,
          minSol,
          position,
          undefined,
          reinvest,
        ),
    },
    edgeFlip: {
      set: (owner, position, flip) =>
        feesAbove.setEdgeFlip(
          owner,
          position.pool.address,
          position.address,
          flip,
          position,
        ),
    },
    tpLadder: {
      set: (owner, position, ladder) =>
        feesAbove.setTpLadder(
          owner,
          position.pool.address,
          position.address,
          ladder,
          position,
        ),
    },
    exits: {
      list: exit.listPositionExits,
      // A ladder's part takes no TP/SL (split-ladder-*.ts): refused here
      // for every way in (the typed commands, the card's Salvar, an old
      // card), like the panel's handler.
      configure: async (wallet, grant, pool, position, ...rest) => {
        await (
          await import("./split-ladder-store")
        ).assertNotSplitLadderPart(wallet, position);
        return exit.configurePositionExit(
          wallet,
          grant,
          pool,
          position,
          ...rest,
        );
      },
      disable: exit.disablePositionExit,
      resume: exit.resumePositionExit,
    },
    sweep: {
      tokens: (owner) => sweepIo.readWalletTokens(owner),
      estimates: (holdings) => sweepIo.sweepEstimates(holdings),
      quote: (mint, amountAtomic, slippageBps, priorityFeeLamports) =>
        sweepIo.sweepQuote(
          mint,
          amountAtomic,
          slippageBps,
          priorityFeeLamports,
        ),
      usage: sweepIo.sweepUsage,
      changes: (owner, sinceMs) =>
        sweepIo.sweepOperationChanges(owner, sinceMs),
      hold: () => sweepIo.holdSweep("manual"),
      holder: sweepIo.sweepHolder,
      burn: {
        estimates: (holdings) => sweepIo.freshSweepEstimates(holdings),
        plan: (request) => dustBurn.planDustBurn(request),
      },
    },
    exitAvailable: () =>
      meteora.network === "mainnet-beta" &&
      config.integrationSettingsStatus().jupiterConfigured,
    protectivePriority: () =>
      protective.protectivePrioritySetting(
        config.serverEnv().MAX_PRIORITY_FEE_LAMPORTS,
      ) !== undefined,
    jupiterLimit: () => budget.jupiterUsage().limit,
    jupiterWindowMs: () => budget.jupiterUsage().windowMs,
    // The vault's "🔒 Não vender" list: a marked token is not quoted.
    exitCost: (position, limits) =>
      exitCost.reviewExitCost(
        position,
        limits,
        {},
        wallet.engineVaultGrant()?.wallet,
      ),
    status: async () => {
      const engine = wallet.engineVaultGrant();
      const jobs = (
        globalThis as unknown as { binpilotRecoveryJobs?: Map<string, unknown> }
      ).binpilotRecoveryJobs;
      // The pause is per wallet: the same one the read commands use.
      const owner = engine?.wallet ?? wallet.vaultStatus().address;
      return {
        version,
        vault: {
          unlocked: !!engine,
          source: engine?.source ?? null,
          wallet: engine?.wallet ?? null,
        },
        transport: config.runtimeSettings().transactionTransport,
        tip: config.deliveryTuning().jitoTipPercentile,
        activeOperations: jobs?.size ?? 0,
        automationPaused: owner ? await safety.automationPaused(owner) : false,
        exitsPaused: owner ? await safety.exitAutomationPaused(owner) : false,
      };
    },
    pauseAutomations: (owner) =>
      safety.activateKillSwitch(owner, "Pausa acionada pelo Telegram."),
    resumeAutomations: async (owner) =>
      (await import("./automation-resume")).resumeAutomations(
        owner,
        "telegram-owner",
      ),
    retrySlippage: async (id, owner, grant, hash, bps) => {
      // Same guard as the panel's route: the unlocked vault.
      wallet.assertVaultUnlocked(grant, owner);
      return (
        await slippage.retryWithSlippage(id, owner, hash, bps, {
          vaultPlan: true,
        })
      ).operation;
    },
    reviewRemainingExit: remainingExitReviewer({
      assertVaultUnlocked: wallet.assertVaultUnlocked,
      getOperation: (id, owner) => store.get<Operation>("operation", id, owner),
      pauseExit: exit.pausePositionExit,
      stopRecovery: recovery.stopRecoveryByOwner,
      quote: async (id, owner, limits) =>
        (await import("./exit-preview")).prepareRemainingExitPreview(
          id,
          owner,
          limits,
        ),
      plan: async (id, owner) =>
        (await import("./exit-preview")).reviewZapOutAtCurrentPrice(id, owner),
    }),
    closedPnl: async (owner, operations) =>
      entries.withOperationEntries(
        owner,
        await bounded(
          pnl.enrichClosedOperations(owner, operations),
          5000,
          operations,
        ),
        store,
      ),
    // @napi-rs/canvas is imported on the first card only.
    renderPnlCard: pictures.pnl,
    renderRangeCard: pictures.range,
  };
}
/** Start the long-poll loop (engine only). Idempotent. It reads the settings
 * every cycle, so enabling the commands in the panel needs no restart. */
export function startTelegramBot(
  options: {
    gate?: () => boolean;
    version?: string;
    dependencies?: TelegramBotDependencies;
  } = {},
) {
  if (runtime.binpilotTelegramBot) return;
  const controller = new AbortController();
  const done = (async () => {
    const bot = createTelegramBot(
      options.dependencies ??
        (await defaultTelegramDependencies(options.version)),
    );
    await bot.run(controller.signal, options.gate);
    await bot.idle();
  })().catch((error) =>
    console.error(`[telegram] Bot encerrado: ${errorText(error)}`),
  );
  runtime.binpilotTelegramBot = { controller, done };
}
export const telegramBotRunning = () => !!runtime.binpilotTelegramBot;
/** Abort the long poll and wait (bounded) for in-flight executions. */
export async function stopTelegramBot(timeoutMs = 10_000) {
  const current = runtime.binpilotTelegramBot;
  if (!current) return;
  runtime.binpilotTelegramBot = undefined;
  current.controller.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    current.done,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}
