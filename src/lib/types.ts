import type { AutoGridSettings, AutoGridState } from "./auto-grid-policy";
import type { DualOperationInput } from "./auto-grid-dual-policy";
import type { ReshapeEpisode } from "./reshape-episode-view";
import type { BlockTarget } from "./reshape-blocks";
import type { LimitOrderIntent } from "./limit-sale";
import type { Quote } from "./quote";
export interface RpcCounters {
  requests: number;
  rateLimits: number;
  queueMs: number;
  requestMs: number;
}
export interface RpcMeasurement extends RpcCounters {
  combinedReads?: number;
  methods?: Record<string, RpcCounters>;
}

export type Strategy = "spot" | "curve" | "bidask" | "bidask-spot";
export interface ServerVaultStatus {
  configured: boolean;
  address: string | null;
  /** This browser's session can operate with the engine's vault grant. */
  unlocked: boolean;
  mode?: "external" | "vault" | "local" | null;
  /** Password confirmed recently in this browser (sensitive actions). */
  elevatedUntil?: string | null;
  /** The engine process's own vault state (independent of this browser). */
  engine?: {
    unlocked: boolean;
    source: "auto" | "password" | null;
    wallet: string | null;
  };
  autoUnlock?: {
    available: boolean;
    /** What protects the saved key on this system (the panel's warning). */
    keystore?: "dpapi-currentuser" | "linux-user-keyfile";
    enabled: boolean;
    invalid?: boolean;
    /** On, but it will not open the vault at the next start: why (Linux). */
    broken?: string;
    /** It works, and the owner should still fix this (Linux). */
    warnings?: string[];
    /** Linux: it was on until an emergency lock / a new wallet key. */
    off?: "emergency" | "import";
    /** Turned off explicitly by the user (never re-enabled silently). */
    declined?: boolean;
    /** Emergency lock: stays locked, across restarts, until a password unlock. */
    lockedByUser?: boolean;
    lastError?: string;
  };
  trustedDevice?: boolean;
  localSessionAvailable?: boolean;
  /** Returned by unlock/import: what happened to "open by itself". */
  autoUnlockSetup?:
    | "already"
    | "enabled"
    | "declined"
    | "unavailable"
    | "failed"
    | "broken"
    | "off-after-emergency"
    | "off-after-import";
}
/** GET /api/terminal/engine (online) — see src/lib/engine-state.ts. */
export type EngineStatus = import("./engine-state").EngineStatusView;
export interface IntegrationSettings {
  twitterConfigured?: boolean;
  trackerConfigured?: boolean;
  transactionTransport?: "rpc" | "jito" | "jupiter" | "sender";
  jitoTipLamports?: number;
  jitoRegion?: "mainnet" | "ny" | "amsterdam" | "frankfurt" | "tokyo";
  /** Dynamic Jito tip percentile ("fixed" = jitoTipLamports only). */
  jitoTipPercentile?: "fixed" | "p50" | "p75" | "p95" | "p99" | "ultra";
  jitoTipMaxLamports?: number;
  /** Opt-in early renewal after a proven Jito "Failed" bundle. */
  jitoEarlyRenewal?: boolean;
  /** Single Jito transactions also broadcast through the RPC. */
  jitoRpcFanout?: boolean;
  senderSwqosOnly?: boolean;
  senderTipLamports?: number;
  /** Jupiter RPC sends have no tip. Historical plans retain their own. */
  jupiterTipLamports?: number;
  /** Hostnames only; backup RPC URLs (with keys) never leave the server. */
  backupRpcHosts?: string[];
  /** Sale route of the atomic Zap Out (default "jupiter"). */
  zapOutSaleRoute?: "jupiter" | "meteora" | "best";
  /** What the configuration file turned on (read at the start of the engine):
   * shown in the panel, never changed there. */
  executionFlags?: {
    v1: boolean;
    adaptiveTip: boolean;
    reshapeRetry: boolean;
  };
  bundleSimulationConfigured?: boolean;
  bundleSimulationHost?: string;
  rpcConfigured: boolean;
  jupiterConfigured: boolean;
  rpcHost: string;
  rpcSource: "application" | "environment" | "default";
  jupiterSource: "application" | "environment" | "default";
  /** Outbound notification channels: only "configured" flags leave the server. */
  telegramConfigured?: boolean;
  discordConfigured?: boolean;
  webhookConfigured?: boolean;
  webhookSecretConfigured?: boolean;
  /** Telegram command bot: flags and hints only (never the phone or ids). */
  telegramCommands?: {
    enabled: boolean;
    botConfigured: boolean;
    phoneConfigured: boolean;
    phoneHint?: string;
    paired: boolean;
    pairedUsername?: string;
    pairedAt?: string;
  };
}
export type Action =
  | "open"
  | "add"
  | "remove"
  | "claim"
  | "close"
  | "create-pool"
  | "reposition"
  | "reshape"
  | "swap"
  /** Burn dust and close its token accounts (dust-burn.ts): planned only by
   * the manual wallet sweep, never by the generic planner. */
  | "burn"
  /** "📈 Venda na rede": a DLMM limit order placed or redeemed
   * (limit-sale.ts): planned only by its own planner (limit-sale-io.ts). */
  | "limit-order";
export type StepStatus =
  | "ready"
  | "signed"
  | "submitted"
  | "confirmed"
  | "failed"
  | "expired"
  | "unknown";
export interface TokenTransferTax {
  status: "none" | "configured" | "unknown";
  basisPoints?: number;
  maximumFeeRaw?: string;
  epoch?: string;
  mutable?: boolean;
  next?: { basisPoints: number; maximumFeeRaw: string; epoch: string };
}
/** Token-2022 mint extensions that make a token dangerous to hold, decoded
 * from the mint account (token-extensions.ts). Absent fields: not set. */
export interface TokenExtensions {
  program: "spl-token" | "token-2022";
  /** Can move or burn the tokens of any holder, the LP's wallet included. */
  permanentDelegate?: string;
  /** Program run on every transfer: it can refuse a sale. */
  transferHookProgram?: string;
  /** No hook now, but its authority can set one. */
  transferHookMutable?: boolean;
  /** New token accounts start frozen (DefaultAccountState). */
  defaultFrozen?: boolean;
  /** The token cannot be transferred at all. */
  nonTransferable?: boolean;
  /** Can pause every transfer, mint and burn of the token, the pool's
   * reserve and the LP's wallet included (PausableConfig). */
  pauseAuthority?: string;
  /** Paused now: no transfer goes through (PausableConfig). */
  paused?: boolean;
}
export interface Token {
  mint: string;
  symbol: string;
  decimals: number;
  usd?: number;
  transferTax?: TokenTransferTax;
  /** Meteora data API token fields (scanner reads; absent = unknown). */
  verified?: boolean;
  holders?: number;
  freezeAuthorityDisabled?: boolean;
  /** From the mint account (pool client, scanner batch read); absent =
   * not verified, never "none". */
  mintRisk?: TokenExtensions;
  /** The mint account was read but its extensions could not be decoded (a
   * malformed Token-2022 TLV, an owner that is not a token program):
   * unknown, never "none" (poolInfo). */
  mintRiskUnknown?: true;
  /** The mint and freeze authorities of the mint account the pool client
   * read (poolInfo): true = live. On chain, so they win over the Jupiter
   * audit; absent = not read, never "revoked". */
  authorities?: { mint: boolean; freeze: boolean };
}
export type VolumeWindow = "30m" | "1h" | "2h" | "4h" | "24h";
/** Every indexed window: 12h is kept, not selectable. */
export type PoolWindow = VolumeWindow | "12h";
export interface Pool {
  address: string;
  name: string;
  x: Token;
  y: Token;
  binStep: number;
  price: number;
  fee: number;
  /** Variable fee currently charged on top of the base fee, in percent
   * (rises with volatility). */
  dynamicFee?: number;
  /** How the pool charges the swaps (pool-fee-mode.ts): 1 always in token Y,
   * 0 in the token that comes in. Absent: not read. */
  collectFeeMode?: 0 | 1;
  /** Pool creation time (ISO), from the Meteora data API. */
  createdAt?: string;
  tvl: number;
  volume24h: number;
  volume1h: number;
  volumeByWindow?: Partial<Record<PoolWindow, number>>;
  fees24h: number;
  feesByWindow?: Partial<Record<PoolWindow, number>>;
  activeId?: number;
  updatedAt: string;
  blacklisted?: boolean;
  unindexed?: true;
  /** Highest TVL this server observed for the pool in the recent window
   * (scanner reads only; no extra request). Present only when it exceeds the
   * current TVL. */
  tvlPeak?: { usd: number; at: string };
}
export interface Position {
  address: string;
  pool: Pool;
  minBin: number;
  maxBin: number;
  activeId: number;
  amountX: string;
  amountY: string;
  feeX: string;
  feeY: string;
  feeOwner?: string;
  feesOwnedByWallet?: boolean;
  snapshotSlot?: number;
  accounting?: PositionAccounting;
  valueUsd?: number;
  feesUsd?: number;
  valueSol?: number;
  feesSol?: number;
  /** Dollar world (TOKEN-USDC pool), RUNTIME ONLY: set by the position
   * reading (position-pnl.ts) and never stored. Present only for USDC and
   * absent for SOL, so every SOL object and JSON stays byte-identical. With
   * it the base is US$: every `*Sol` field of the position and of its
   * `pnl`/`accounting`/HODL is undefined, `pnl.usd` is the real-dollar PnL
   * (equal to `pnl.usdHistorical`) and `valueUsd`/`feesUsd` are the pair
   * priced in dollars (USDC by its own Jupiter price, never assumed 1.0).
   * "SOL" is said only by a `countedPosition` (position-unit.ts), never by
   * a read. */
  quote?: Quote;
  /** The owner's "Conta em SOL | USD" (position-unit.ts), DISPLAY ONLY: set
   * on the panel's read of his own positions, never on the engine's or the
   * bot's. Absent: no choice, the position counts in its pool's unit. */
  unit?: "sol" | "usd";
  /** A position of a saved wallet shown beside the owner's (outside-
   * wallet.ts): whose it is. DISPLAY ONLY and set after the read: whatever
   * draws a position with it gives it the outside colour and no action. */
  outside?: { wallet: string; label: string };
  /** Dollar world only: the verified Jupiter price of USDC when it is more
   * than 0.5% away from $1. The values stay priced at that real price;
   * this is the warning that "a dollar" is not exactly one. */
  quoteDepeg?: { price: number };
  /** Dollar world only: the verified Jupiter price of SOL (US$ per SOL), only
   * to convert network costs (fees, rent, tips, always SOL) into dollars. A
   * cost-only price: when it is missing or stale this stays absent and only
   * the cost line is "indisponível"; the value and the PnL do not depend on
   * it. */
  costSolUsd?: number;
  rewards?: { mint: string; amount: string; decimals: number }[];
  valuation?: { source: "jupiter"; updatedAt: string; message?: string };
  pnl?: {
    /** The SOL PnL times the SOL price now, its percent the SOL percent (the
     * historical one below when there is no SOL result). Never shown as the
     * result in dollars: a screen reads resultPnl (position-unit.ts). */
    usd?: number;
    sol?: number;
    usdPercent?: number;
    solPercent?: number;
    /** Real dollars: value now in USD + fees + historical USD withdrawals and
     * claims − historical USD deposits, over those deposits. What a TP/SL rule
     * in USD measures and what every screen shows in dollars (resultPnl). */
    usdHistorical?: number;
    usdHistoricalPercent?: number;
    depositsUsd?: number;
    depositsSol?: number;
    status: "ready" | "partial" | "unavailable";
    reason?: string;
  };
  inRange: boolean;
  imported: boolean;
  bins?: {
    id: number;
    liquidity: string;
    sharePercent: number;
    amountX?: string;
    amountY?: string;
  }[];
  openedAt?: string;
  /** Fee APR and PnL split (fees vs price/IL), derived from the same history. */
  performance?: PositionPerformance;
  /** Time-in-range from samples recorded on existing position reads. */
  rangePresence?: RangePresenceSummary;
  strategy?: Strategy;
  reshapeMode?: "full" | "blocks" | "sides";
  historyCheckpoint?: {
    signature: string;
    slot: number;
    snapshotSlot: number;
  };
  /** The owner's "Entrada" (position-entry.ts), DISPLAY ONLY: set on the
   * panel's and the bot's reads of the owner's own positions, never on the
   * engine's. With it applied, `pnl` is "Meu capital − Entrada" and the PnL
   * as calculated stays in `entry.calculated` (what TP/SL reads). Absent:
   * no entry, the object is as it always was. */
  entry?: EntryView<NonNullable<Position["pnl"]>>;
}
/** The owner's "Entrada" of a position as a read shows it
 * (position-entry.ts). */
export type EntryCurrency = "usd" | "sol";
export interface EntryView<P> {
  /** What the owner typed, in `currency`. */
  amount: number;
  currency: EntryCurrency;
  /** applied: the PnL is "Meu capital − Entrada". no-price: the entry's
   * currency is not the PnL's and there was no SOL price to convert with;
   * no-base: the PnL has no base (unavailable). Not applied: the PnL is the
   * calculated one, unchanged. */
  status: "applied" | "no-price" | "no-base";
  /** "colocado (calculado)": the base the bot worked out, in `currency`. */
  placed?: number;
  /** US$ per SOL used to convert between the entry and the PnL (only when
   * their currencies differ). */
  solUsd?: number;
  /** The PnL before the entry (the one TP/SL and the alerts judge by). */
  calculated?: P;
}
export interface OperationInput {
  quote?: "USDC";
  /** Dollar world only, written by the engine's explicit emergency command
   * (`exit-position --to usdc`, engine-exit-position.ts) and never by a
   * client (the public schema drops it): this full close with a sale INTO
   * USDC passes the dollar-world guard even while the `sell` switch is off
   * (a position that exists must always be able to leave and be sold). */
  usdcEmergency?: true;
  exitTrigger?: ExitTriggerConfig;
  /** Internal link; public operation schemas never accept this field. */
  exitRuleId?: string;
  reshapeMode?: "full" | "blocks" | "sides";
  openingMode?: "sequential" | "parallel";
  followLimits?: FollowLimits;
  /** Opening only, with `followRange`: when the armed follower moves and the
   * distance it keeps to the price (range-follow-trigger.ts). Absent: 5%,
   * no time trigger, the distance the opening's range has to the price. */
  followTrigger?: FollowTrigger;
  zapOut?: boolean;
  /** Opening or add only: the owner read the warning of a token on the
   * transfer-hook allowlist (its issuer could switch on a hook that blocks
   * transfers; transfer-hook-allowlist.ts). The planner refuses the deposit
   * of such a token without it. Never set by an automation. */
  acceptHookRisk?: true;
  /** Mints this exit (Zap Out, TP/SL, "Coletar + vender") withdraws and does
   * NOT sell: the owner's "🔒 Não vender" list as it was when the plan was
   * built or the trigger fired (kept-tokens.ts). Written by the server only
   * (public operation schemas never accept it), part of the reviewed intent,
   * and never read again from the list. Absent: every token is sold. */
  keepMints?: string[];
  zapMaxPriceImpactBps?: number;
  zapMinOutputSol?: string;
  followRange?: boolean;
  followAnchorBin?: number;
  followRuleId?: string;
  /** Auto Grid rebalance only (with `followRuleId`): the owner asked for it
   * ("Rebalancear agora") and the trigger need not ask. Written by the
   * follower's job for that one request, never by a public schema, never on
   * a rule. */
  rebalanceNow?: true;
  /** With `rebalanceNow`: the active bin of the preview the owner confirmed.
   * The build (and its rebuild before signing) refuses a price that moved
   * past the drift limit from it. */
  rebalanceNowAt?: number;
  /** Auto Grid rebalance only (with `followRuleId`): the follower's own
   * redistribution when the price left the range BELOW its floor (same
   * range, no swap, only the token spread again). Written by the follower
   * for that one attempt, never by a public schema, never on a rule. */
  belowFloorExit?: true;
  /** Auto Grid rebalance only (with `followRuleId`): the follower finishes a
   * rebalance cut in two sides that left one side undone
   * (`RangeFollowRule.halfRebalance`), and the price trigger need not ask.
   * The build (and its rebuild before signing) checks that it is still due
   * (gridHalfRedoDue). Written by the follower for that one attempt, never
   * by a public schema, never on a rule. */
  finishHalf?: true;
  /** Auto Grid rebalance only (with `followRuleId`): one block of a wide
   * grid's rebalance in blocks (auto-grid-blocks.ts), by its episode and the
   * index of its step on the rule. Everything else (the window, the plan,
   * what it may take from the wallet) is read from the rule's episode, never
   * from here. Written by the follower's job only, never by a public schema,
   * never on a rule. */
  gridBlock?: { episode: string; step: number };
  /** One block of the owner's "Redistribuir por blocos" with one profile
   * (reshape-episode.ts): the plan operation that carries the episode, the
   * episode and the index of its step. Everything else (the window, the
   * plan, what it may take from the wallet) is read from that operation,
   * never from here. Written by the episode's job only, never by a public
   * schema. */
  reshapeBlock?: {
    operation: string;
    episode: string;
    step: number;
    /** A block of the Auto Grid dual's own rebalance in blocks (its plan
     * operation carries `autoGridDual`): the dual's rule. The dual's guards
     * let it through only while that plan is the rule's own episode
     * (auto-grid-dual-guard.ts assertDualBlockLink). */
    dualRule?: string;
  };
  manualReposition?: boolean;
  /** Auto Grid dual (auto-grid-dual-*.ts), written by the server only: the
   * opening of a position with two sides (token X above the price, token Y
   * below it), or the dual rule's own move or rebalance. A strategy of its
   * own; nothing of the Auto Grid reads it. */
  autoGridDual?: DualOperationInput;
  /** Opening only: one part of a ladder (split-ladder-policy.ts). Its range
   * is the part's own, kept as given, SOL only below the price, and its
   * deposit is the ladder's one profile (`target`) over that range. */
  splitLadderPart?: {
    ladderId: string;
    part: number;
    target: BlockTarget;
    /** "x" in a SOL-TOKEN pool (split-ladder-model.ts solSide). */
    solSide?: "x";
  };
  /** Opening only: a "próximo andar" (next-floor.ts), a new position right
   * below `source` continuing its ramp. Like a ladder part: its range is kept
   * as given, SOL only below the price, and its deposit is the line
   * (`target`) read from the source. Written by the engine only. */
  nextFloor?: {
    source: string;
    target: BlockTarget;
    /** "x" in a SOL-TOKEN pool (split-ladder-model.ts solSide). */
    solSide?: "x";
  };
  /** Opening only, without a follower: one token alone (SOL, or the pool's
   * quote) in a range that goes past the price (headroom.ts): it goes in the
   * bins of its own side and the others are born empty. An Auto Grid says the
   * same with its own `abovePercent`. */
  headroom?: true;
  /** Opening only: arm "taxas ao sair por cima" for the new position
   * (fees-above.ts) before its first broadcast. */
  feesAbove?: boolean;
  /** Opening only, with `followRange`: the follower is armed in Auto Grid
   * mode (auto-grid-policy.ts). The range is the grid's own (its width below
   * the price) and the liquidity Bid-Ask. */
  autoGrid?: AutoGridSettings;
  action: Action;
  pool?: string;
  position?: string;
  strategy?: Strategy;
  minBin?: number;
  maxBin?: number;
  amountX?: string;
  amountY?: string;
  removeBps?: number;
  /** "remove" only: withdraw from these bins alone (inclusive, inside the
   * position's range), e.g. only the bins above the price, which hold just
   * the base token. Both or neither. */
  removeFromBin?: number;
  removeToBin?: number;
  slippageBps: number;
  priorityFeeLamports: number;
  tokenX?: string;
  tokenY?: string;
  preset?: string;
  initialPrice?: string;
  inputMint?: string;
  outputMint?: string;
  swapAmount?: string;
  /** `burn` only: the mints whose whole balance is burned and whose
   * accounts are closed (amounts and accounts in `details.burn`). */
  burnMints?: string[];
  /** `limit-order` only: the order placed or redeemed, exactly as reviewed
   * (limit-sale.ts; its guard holds the transaction to it). */
  limitOrder?: LimitOrderIntent;
}
export interface ExitTriggerConfig {
  unit: "sol" | "usd";
  takeProfitPercent?: number;
  stopLossPercent?: number;
  slippageBps: number;
  priorityFeeLamports: number;
  maxPriceImpactBps: number;
  /** Last slippage step of a protective sale; absent = 99%. */
  protectiveMaxSlippageBps?: number;
  /** Judge take profit, stop loss and trailing by the realizable value (what
   * would reach the wallet after selling the tokens now) instead of the
   * reference price. Absent or false = reference, as before the option. */
  realizablePnl?: boolean;
  /** With `realizablePnl`: minutes a take profit the reference reached may
   * stay without a valid realizable value before it fires by the
   * reference. Absent = it fires by the reference once the sale quote is
   * missing (quote-log.ts). */
  takeProfitFallbackMinutes?: number;
  /** With `realizablePnl`: the owner confirmed a stop loss at or under the
   * exit cost. */
  stopBelowCostConfirmed?: boolean;
  /** Trailing take profit: arms at activationPercent, then exits when the PnL
   * gives back givebackPercent of the peak or falls to minLockPercent. */
  trailing?: {
    activationPercent: number;
    givebackPercent: number;
    minLockPercent?: number;
  };
  /** Exit after the position stays out of range for this many minutes. */
  outOfRange?: { minutes: number; downsideOnly: boolean };
  /** Exit once the position is older than this (hours since opening). */
  maxAgeHours?: number;
  feeDecay?: { fractionPercent: number; readings: number };
  /** Take profit and stop loss at a level of the token's price, the way the
   * owner reads it (market cap, or US$ on a dollar pool): the pool's bin at
   * which each fires, in the TOKEN's direction (an inverted pool flips it,
   * token-side.ts). The panel turns the typed market cap into that bin with
   * the market cap and the price of that moment, the scale of the range's
   * edges. `takeProfitValue` / `stopLossValue`: what the owner typed (US$,
   * a market cap or a price as `scale` says), only to show it back. */
  levels?: {
    takeProfitBin?: number;
    stopLossBin?: number;
    takeProfitValue?: number;
    stopLossValue?: number;
    scale?: "mc" | "usd";
  };
}
/** Exit cost of one position reading: the tokens at the reference price
 * against what their sale quotes, plus the estimated network cost. */
export type ExitCostMeasure = {
  /** Identity of the reading it was quoted for (position, snapshot, amounts). */
  key: string;
  /** Epoch ms when the quote answered. */
  quotedAt: number;
  referenceSol: number;
  quotedSol: number;
  feesSol: number;
  /** referenceSol − quotedSol + feesSol. */
  costSol: number;
  /** (referenceSol − quotedSol) / referenceSol; 0 with nothing to sell. */
  rate: number;
  /** Jupiter requests it took. */
  requests: number;
};
export type PnlBasis = "reference" | "realizable" | "estimated";
export type PositionExitTriggerKind =
  | "take-profit"
  | "stop-loss"
  | "trailing-take-profit"
  | "out-of-range"
  | "max-age"
  | "fee-decay"
  | "level-take-profit"
  | "level-stop-loss";
export interface PositionExitRule {
  quote?: "USDC";
  /** Read-only runtime projection; does not replace the persisted enabled state. */
  runtimeWaiting?: boolean;
  /** How its check goes (rules-read.ts), put in by the panel: never stored. */
  monitor?: "late" | "retrying";
  id: string;
  wallet: string;
  network: string;
  pool: string;
  position: string;
  config: ExitTriggerConfig;
  state:
    | "arming"
    | "watching"
    | "exiting"
    | "paused"
    | "completed"
    | "disabled";
  openingOperation?: string;
  pendingOperation?: string;
  trigger?: {
    kind: PositionExitTriggerKind;
    /** Absent on a time exit that fired without a verified PnL. */
    pnlPercent?: number;
    observedAt: string;
    snapshotSlot: number;
    /** Absolute PnL observed at the trigger (estimate of the realized result);
     * `pnlUsd` in real dollars (the PnL's `usdHistorical`). */
    pnlSol?: number;
    pnlUsd?: number;
    /** The measure that fired it; absent (older records) = reference. */
    basis?: "reference" | "realizable";
    /** PnL by the reference price at the same reading, when `basis` is
     * realizable. */
    referencePercent?: number;
    /** Estimated exit cost at the trigger, in SOL (realizable basis). */
    exitCostSol?: number;
    /** A take profit that fired by the reference after this many minutes
     * without a valid realizable value (the rule's own deadline). */
    referenceFallbackMinutes?: number;
    quoteMissing?: {
      seconds: number;
      asks: number;
      estimatePercent?: number;
      estimateAgeSeconds?: number;
    };
  };
  /** Highest verified PnL% since the trailing take profit armed, by the
   * reference price (with the rule's `realizablePnl` on or off). */
  peakPercent?: number;
  /** The same for the realizable PnL (option on): armed and ratcheted only
   * by readings with a sale quote of their own. */
  realizablePeakPercent?: number;
  realizablePeakCandidate?: { percent: number; at: number };
  realizableMinCost?: { percent: number; at: number };
  /** When this configuration started watching the PnL (a stop loss born at
   * or under the exit cost is not fired by the realizable value at once). */
  watchSince?: string;
  /** Option on: the reference PnL is past the take profit and no valid
   * realizable value has come since `since`. Shown by the bot and the
   * panel; `noticedAt` is the last notice sent to the owner. */
  takeProfitHeld?: {
    since: string;
    code: "no-quote" | "implausible" | "quota" | "protective-sale";
    reason: string;
    referencePercent: number;
    /** Last estimate of the realizable PnL, when there is one. */
    estimatedPercent?: number;
    noticedAt?: string;
  };
  /** The completion notice was not delivered to the notifier yet: a
   * restart sends it (position-exit restore). */
  completionNoticePending?: boolean;
  /** The follower pause of a trigger that has not become an exit yet, to
   * be given back when a reading shows no trigger (position-exit
   * restoreFollow): the follower as the trigger found it (`before`) and
   * left it (`paused`), and the record of the operation that had it paused
   * already (`owner`, a ManualPause). Written with the pause so a restart
   * between the trigger and that reading does not lose it. Dropped when the
   * exit is committed, the follower was dealt with, or the rule leaves
   * "watching" (a pause, a switch-off) or is edited; too old, it is not
   * taken up (position-exit FOLLOW_PAUSE_MAX_AGE_MS). */
  followPause?: {
    /** When an evaluation last saw the trigger and wrote this. */
    at: string;
    before: RangeFollowRule | null;
    paused: RangeFollowRule | null;
    owner?: {
      operationId: string;
      wallet: string;
      network: string;
      position: string;
      createdAt: string;
      [key: string]: unknown;
    };
  };
  /** Completed with the sale proven and its SOL result not: a receipt came
   * without its costs (position-exit-completion: `costsUnproven`). The
   * result shown for it is the trigger's estimate. `receivedSol`: what the
   * wallet's SOL grew by in those receipts, costs and rent mixed in. */
  completionUnproven?: {
    receivedSol: string;
    /** In the receipt of a sale (`signature`) the wallet's SOL grew by
     * `solDelta`, no more than the account rent that came back in it
     * (`rentSol`): the sale itself brought no SOL, and the notice says so
     * instead of presenting that rent as proceeds. */
    onlyRent?: { solDelta: string; rentSol: string; signature: string };
  };
  /** The exit is sold and final and is NOT ended by itself: the receipt of
   * a sale came without its costs and shows no SOL coming in (position-exit
   * EXIT_SALE_DOUBT). It stays "exiting" until the owner resolves it, and
   * he is reminded while it lasts: since when, and when he was last told
   * (the first notice or a reminder), for which exit (`operation`). On the
   * rule so that a restart neither repeats a reminder nor skips one. */
  saleDoubt?: { operation: string; since: string; toldAt: string };
  /** The exit's withdrawal and Zap Out are completed and its records can
   * never prove it (position-exit EXIT_UNPROVABLE): the owner was told, at
   * `toldAt`, for this exit (`operation`). It stays "exiting" until he
   * switches it off (or a proof arrives); on the rule so that a restart
   * neither tells him again nor rewrites the message. */
  unprovable?: { operation: string; toldAt: string };
  /** Out-of-range timer observed by the monitor (chain data, not PnL). */
  outOfRangeSince?: string;
  outOfRangeSide?: "below" | "above";
  /** Level exits (config `levels`): since when every reading saw the
   * token's price at or past a level, and which one (chain data, like the
   * out-of-range timer; continuity by `rangeObservedAt`). */
  levelSince?: string;
  levelKind?: "level-take-profit" | "level-stop-loss";
  /** Last time the monitor actually observed the range on chain. A longer
   * gap (pause, restart, outage) restarts the out-of-range timer. */
  rangeObservedAt?: string;
  /** Last observed range status (drives "saiu/voltou da faixa" notices). */
  lastInRange?: boolean;
  feeDecayBaseline?: { percent: number; at: string };
  /** The monitor's last pool reading for it (at most one every
   * FEE_DECAY_READING_MS): an absent rate is unknown, never zero. */
  feeDecayReading?: {
    at: string;
    ratePercent?: number;
    normalPercent?: number;
  };
  /** Readings in a row that met the condition, the last one's time and the
   * first one's (`since`: the count must cover FEE_DECAY_MIN_SPAN_MS; absent
   * on a count an older release stored). Persisted: a restart keeps it, a
   * gap over FEE_DECAY_MAX_GAP_MS between two readings starts it again, an
   * edit of the rule drops it. */
  feeDecayStreak?: { count: number; at: string; since?: string };
  /** A protective trigger seen only on a pool price far below the last
   * Jupiter price: when and at which slot it was first seen, and the last
   * reading that still saw it. It must persist before the exit is sold. */
  poolDropSince?: string;
  poolDropSlot?: number;
  poolDropSeenAt?: string;
  /** The same persistence for a trigger only the realizable value crossed,
   * counted apart from the reference's (rules with `realizablePnl`). */
  realizableDropSince?: string;
  realizableDropSlot?: number;
  realizableDropSeenAt?: string;
  /** Take profit reached but held for lack of a confirming Jupiter price:
   * since when, and the last notice sent to the owner about it. Apart from
   * `takeProfitHeld` (the wait for a realizable value): both may run. */
  takeProfitHeldSince?: string;
  takeProfitHeldNotifiedAt?: string;
  /** Readings without a PnL to judge (the policy's "unavailable"): since
   * when, and when the owner was told, once per such episode. Cleared by the
   * first reading that judges the PnL again. */
  pnlUnavailableSince?: string;
  pnlUnavailableNotifiedAt?: string;
  /** Nothing has been evaluated since `since`: `conflict` held every reading
   * (an operation of the position that may still land, a follower moving).
   * `toldAt`: the owner was told, once per episode (position-exit
   * EXIT_HELD_NOTICE_MS). Dropped by the first reading it does not hold. */
  evaluationHeld?: { since: string; toldAt?: string };
  /** Readings without the position since `since`, its close not proven
   * (rule-closure archives the rule once it is). `toldAt`: the owner was
   * told, once (position-exit POSITION_UNSEEN_NOTICE_MS). Dropped by a
   * reading that finds it. */
  positionUnseen?: { since: string; toldAt?: string };
  lastPnlPercent?: number;
  lastCheckedAt?: string;
  /** What `lastPnlPercent` measures; absent = reference. */
  lastPnlBasis?: PnlBasis;
  /** PnL by the reference price at the same reading (option on only). */
  lastReferencePercent?: number;
  exitCost?: {
    at: string;
    rate: number;
    sol: number;
    /** Reference minus realizable PnL, in percentage points. */
    percent: number;
  };
  /** Armed by itself on an opening ended as partial: no evaluation (so no
   * sale) before this instant, and the first one after it reads the chain
   * anew. The owner is told when it arms and has this long to act. */
  armedGraceUntil?: string;
  /** Pool mints (backfilled from the pair account) so a card can show the
   * ticker pair even when the pool is not in any loaded list. */
  mintX?: string;
  mintY?: string;
  /** Set when the position no longer exists on chain: the rule is archived
   * (never scheduled again) and purged after 7 days. */
  endedAt?: string;
  endedReason?: "position-closed";
  /** What the rule said when it was archived (why it was paused): the
   * archive replaces `message`. */
  messageBeforeEnd?: string;
  /** `state: "paused"` only: whose pause it is (PositionExitPauseKind).
   * Absent on a pause written by an older release: its message says. */
  pauseKind?: PositionExitPauseKind;
  message: string;
  createdAt: string;
  updatedAt: string;
}
/** Whose pause a TP/SL is under. `owner`: the owner paused it, switched it
 * off, a manual operation or the global pause stopped it; only he resumes
 * it. `review`: a refusal or an interrupted exit that needs a look before
 * it goes on. `technical`: the provider failed (an older release paused on
 * that); the restore and the unlock resume its linked exit. */
export type PositionExitPauseKind = "owner" | "review" | "technical";
export interface RangeFollowRule {
  /** How its check goes (rules-read.ts), put in by the panel: never stored. */
  monitor?: "late" | "retrying";
  /** Dollar world (USDC pools). Written ONLY for a TOKEN-USDC pool and absent
   * for SOL, so every SOL record keeps its JSON byte-identical; absent reads
   * as "SOL" (lib/quote.ts `quote ?? derived`). */
  quote?: "USDC";
  /** `state: "paused"` only: the pause was written by a trigger of the
   * position's TP/SL (range-follow pauseForPositionExit), not by the owner
   * or for an operation. */
  pausedBy?: "exit-trigger";
  /** The owner is still to be told that this follower stays paused with
   * nothing to give it back (manual-automation-pause tellStuckFollowers):
   * written with the mark, dropped once the notice was handed to the
   * notifier, so a notice that failed is sent at a later cycle. */
  stuckNoticePending?: true;
  network?: string;
  limits?: FollowLimits;
  limitExpiresAt?: string;
  movesAtActivation?: number;
  budgetReservations?: { operationId: string; day: string; lamports: string }[];
  id: string;
  wallet: string;
  pool: string;
  position: string;
  strategy: Strategy;
  state: "arming" | "watching" | "moving" | "paused" | "entered" | "stopped";
  /** Percent trigger: the move is due with the price this far above the
   * top edge of the range (and above `anchor`). */
  thresholdPercent: number;
  /** Time trigger (absent or 0 = off): the move is also due after the price
   * stayed this many minutes two bins or more beyond the place a move
   * leaves it, `gap` bins above the range (followClockOut). */
  outMinutes?: number;
  /** Time trigger's clock: milliseconds one job actually watched with the
   * price where the clock counts (followOutClock). Only intervals between
   * two consecutive observations that both saw it there are ever added. */
  outMs?: number;
  /** When the clock was last written. */
  outSeenAt?: string;
  /** Since when the observations see the price back under the place where
   * the clock counts: the count is paused, and the clock is cleared once
   * that lasts (followOutClock). */
  outBackSince?: string;
  /** Moves in a row that landed on the range they left (the price fell
   * back while they were sent). While above zero the next move needs the
   * price one bin further; reset by a move that moves. */
  sameLandings?: number;
  /** A failed build stays enabled; this deadline survives engine restarts. */
  retryAfter?: string;
  width: number;
  /** Bins between the top of the range and the active bin right after a
   * move (1 = the range sits right under the price). */
  gap: number;
  /** Auto Grid with room above the price (headroom.ts): bins the range keeps
   * ABOVE the active bin each time it is placed, born empty. `width` counts
   * them (and the bin of the price); `gap` stays 1, which is what the
   * triggers above the top are measured with. Absent: none, the top `gap`
   * bins under the price. */
  headroom?: number;
  /** Active bin when the range was last placed. */
  anchor: number;
  minBin: number;
  maxBin: number;
  amountY: string;
  priorityFeeLamports: number;
  moves: number;
  failures?: number;
  /** Moves sent in a row that the program refused because the price left
   * their tolerance in flight (6004; also 6003 for a reshape): each one
   * paid its fees and moved nothing. Reset only by a move that lands or by the owner turning the
   * follower on again; repeated refusals lengthen the retry cooldown. */
  refusedSends?: number;
  /** When the last of those refused sends was proven failed (its failure
   * settled and the rule released): the next attempt waits only
   * followRefusedRetryMs from it, not the minute after a move
   * (lastMoveAt). Cleared with `refusedSends`. */
  refusedAt?: string;
  /** Auto Grid: the run of its paid sends that did not land (refused by
   * the price or failed on chain, each with a transaction that reached the
   * chain), none landing between (range-follow-policy gridUnlandedRun): when
   * the first and the last of it were, how many, and whether a side of a
   * rebalance in two transactions landed in it (`half`). A send an hour or
   * more after the last starts a new run. It pauses the grid at its brake.
   * Cleared by a landing and by Retomar. */
  unlandedRun?: { since: string; last: string; count: number; half?: true };
  /** Auto Grid: the price's exit below the floor (of THIS range) already
   * had its one redistribution (or the decision that nothing needed
   * moving): written when the operation is linked to the rule. The price
   * coming back inside the range does NOT clear it; only a real movement
   * that landed (a rebalance by the trigger or by the owner inside the
   * range, a rebuilt range), a change of the Auto Grid's settings or the
   * owner resuming the rule. Never a second automatic attempt without one
   * of those (network fees). */
  belowFloorDone?: { minBin: number; at: string };
  /** Auto Grid: a rebalance cut in its two sides (one transaction each)
   * left one side done and the other not (refused by the price in flight,
   * or failed): the liquidity is all in the pool and consistent, but half
   * rebalanced. While this stands (gridHalfRedoDue) the follower rebuilds
   * the rebalance from the position as it stands, on the next fresh read,
   * even if the price has since gone back under the trigger (with the price
   * moved both sides may go again: up to two transactions per attempt).
   * `tries`: half results AND attempts to finish it that were refused or
   * failed, in the window; builds that never reached the chain are bounded
   * by the window and the follower's own backoffs only. Cleared by any
   * rebalance or rebuild that lands. */
  halfRebalance?: { since: string; tries: number };
  message: string;
  updatedAt: string;
  lastMoveAt?: string;
  /** Dwell timer: when the price first entered the trigger zone. */
  triggerSince?: string;
  /** Why the last due move was deferred by a guard (dwell, churn, cost,
   * pending farm rewards). */
  deferredReason?: string;
  /** In-range episode (still "watching"): the position is in range, below it
   * or holds token X. It farms and never moves until the price exits above
   * with SOL-only liquidity, which re-baselines `amountY`. */
  inRangeSince?: string;
  openingOperation?: string;
  pendingOperation?: string;
  /** Pool mints (backfilled from the pair account) so a card can show the
   * ticker pair even when the pool is not in any loaded list. */
  mintX?: string;
  mintY?: string;
  /** Set when the position no longer exists on chain: the rule is archived
   * (never scheduled again) and purged after 7 days. */
  endedAt?: string;
  endedReason?: "position-closed";
  /** What the rule said when it was archived (why it was paused): the
   * archive replaces `message`. */
  messageBeforeEnd?: string;
  /** Auto Grid mode (auto-grid-policy.ts): inside the range the whole
   * position is redistributed when the grid's trigger hits; the follower's
   * own move rebuilds the range above the top. Absent: a plain follower. */
  grid?: AutoGridState;
  solSide?: "x";
}
export interface ServiceJobStatus {
  attached: boolean;
  busy: boolean;
  errors: number;
  lastStartedAt?: string;
  lastFinishedAt?: string;
}
export interface ServicesSnapshot {
  manualBatches?: ServicesSnapshot["server"];
  /** Full reconciliation loop of the engine (former `npm run worker`). */
  reconciliation?: ServicesSnapshot["server"];
  server: {
    startedAt?: string;
    heartbeatAt?: string;
    completedAt?: string;
    running: boolean;
    busy: boolean;
    error?: string;
  };
  network: string;
  /** This browser has a session (the rules below are its wallet's). */
  authenticated: boolean;
  /** The engine holds the vault grant of this session's wallet. */
  vaultUnlocked: boolean;
  /** The engine process's own vault state, independent of this browser
   * (open by password or automatically at start). */
  engineVault?: { unlocked: boolean; source: "auto" | "password" | null };
  followers: { rule: RangeFollowRule; job: ServiceJobStatus }[];
  exits: { rule: PositionExitRule; job: ServiceJobStatus }[];
  /** Rules archived because their position was closed (purged after 7 days). */
  endedFollowers?: { rule: RangeFollowRule; job: ServiceJobStatus }[];
  endedExits?: { rule: PositionExitRule; job: ServiceJobStatus }[];
  /** "Taxas ao sair por cima": one rule per position that ever had it. */
  feesAbove?: FeesAboveRule[];
  feesHealth?: { reason?: string; reads: Record<string, string> };
  /** Global pause of every automation of this wallet (kill switch). */
  automationPause?: AutomationKillSwitch;
  /** Jupiter quota in the last 60 s, read from the API's own headers. */
  jupiter?: JupiterUsage;
  /** The priority fee (lamports per transaction) a NEW TP/SL rule is born
   * with: the bot's "⛽ Taxa de prioridade das saídas do TP/SL", else the
   * engine's default. Absent: unknown (the engine's default). */
  newExitPriorityFeeLamports?: number;
}
/** Who asked Jupiter for something (quota accounting). */
export type JupiterOrigin =
  | "protective-exit"
  | "exit"
  | "preview"
  /** Sale quotes of the TP/SL monitor for the realizable PnL. */
  | "realizable-pnl"
  /** The sale cost "coletar na faixa" checks before a claim (optional). */
  | "fees-in-range"
  | "swap"
  | "atomic-exit"
  | "sweep"
  | "prices"
  /** The market price an opening's review compares the pool with. */
  | "opening"
  | "scanner"
  | "images"
  | "submission"
  | "execute";

export type JupiterUsage = {
  limit: number;
  measured: boolean;
  /** The bucket's window; `windowMeasured` false = fallback (one minute). */
  windowMs: number;
  windowMeasured: boolean;
  /** Requests of the bucket kept for the protective sales. */
  reserve: number;
  /** Requests sent and not answered yet (not in `used`). */
  pending: number;
  /** Use inside the bucket's window, and what is left of it. */
  used: number;
  remaining: number;
  ratio: number;
  resetAt?: string;
  byOrigin: Partial<Record<JupiterOrigin, number>>;
  rejected: number;
  deferred: number;
  /** Of those, the ones not sent to leave the protective share alone. */
  held: number;
  protectiveExits: number;
  overSince?: string;
  lastRejectedAt?: string;
  peak24h: number;
};
/** "Coletar e vender as taxas ao sair por cima" of one position
 * (fees-above.ts). The liquidity is never touched. */
export interface FeesAboveRule {
  id: string;
  network: string;
  wallet: string;
  pool: string;
  position: string;
  enabled: boolean;
  /** Who last set `enabled` with the switch, and when: the owner (the
   * position card) or the opening reviewed with the rule on. Nothing else
   * switches it; a record from before this mark has none. */
  switched?: { at: string; by: "owner" | "opening" };
  /** "collecting": its claim is in flight. "selling": a sale of collected
   * tokens is under way (or paused: `message` says). "reshaping": a
   * reshape of the "troca de forma na borda" is in flight (edge-flip.ts). */
  state: "watching" | "collecting" | "selling" | "reshaping";
  message: string;
  /** The claim this rule signed and has not seen settled yet. */
  pendingOperation?: string;
  /** The opening whose review armed it, while nothing else changed it. */
  openingOperation?: string;
  /** The sale it started and has not seen end yet. */
  saleOperation?: string;
  /** What the claim in flight was expected to bring (for the notice).
   * `inRange`: the claim of "coletar na faixa" (fees-in-range.ts). */
  collecting?: {
    feeX: string;
    feeY: string;
    symbolX: string;
    inRange?: true;
    /** The withdrawal of this step of the TP em escada (tp-ladder.ts). */
    ladderStep?: number;
    /** The claim's SOL and token go back into the position (inRange
     * reinvest), not sold. */
    reinvest?: true;
  };
  /** "Coletar taxas na faixa a partir de X" (fees-in-range.ts): with the
   * price in the range, pending fees worth `minSol` (SOL, at the pool price)
   * are collected and the token sold, by the same claim and sale as above
   * the range. Absent: off. Independent of `enabled` (above the range). */
  /** `reinvest`: what the claim brings goes back into the position (the
   * SOL and the pool's token, no sale) instead of being sold. Opt-in, off
   * unless the owner sets it. */
  inRange?: { minSol: string; setAt: string; reinvest?: true };
  /** Its cost could not be estimated, or was too high for `minSol`: not
   * looked at again before this. */
  inRangeRetryAt?: string;
  /** Since when collected fees wait to be sold (the global pause, a
   * protection under way), and whether the owner was told. */
  waitSince?: string;
  waitTold?: boolean;
  /** Since when the wallet's balance of the collected token cannot be read
   * to size its sale (bounded: FEES_ABOVE_RECEIPT_WAIT_MS). */
  balanceUnreadSince?: string;
  /** Largest pending token fees read since the last collection or move
   * (what a move's receipt is judged against). */
  feesSeen?: string;
  /** Follower moves created up to here were already looked at. */
  movesSince: string;
  /** Last collection (cooldown) and failed attempts in a row (backoff). */
  collectedAt?: string;
  failures?: number;
  retryAt?: string;
  /** First read in a row that did not find the position. */
  missingSince?: string;
  /** The wallet's "🔒 Não vender" list cannot be read and the rule does
   * nothing: since when, what `message` said before, and whether the owner
   * was told of this episode. */
  keepListUnreadable?: { since: string; message: string; told?: boolean };
  /** The last thing it did, for the services list. */
  last?: { at: string; text: string };
  /** "TP em escada" (tp-ladder.ts): parts of the position sold at market
   * cap levels, by this same service. Absent: off. */
  ladder?: TpLadder;
  /** "Troca de forma na borda" (edge-flip.ts): the position reshaped in its
   * own range between a shape for the middle and one near the edges, by
   * this same service. Absent: off. */
  edgeFlip?: EdgeFlip;
  updatedAt: string;
  endedAt?: string;
}
/** "Troca de forma na borda": while the active bin is less than `edgeBins`
 * bins from either edge of the range the position has the `edge` shape;
 * once it is `edgeBins + EDGE_FLIP_BUFFER` bins in, the `center` one. Each
 * change is one reshape of the whole range in one transaction (no swap, no
 * new bins). */
export interface EdgeFlip {
  center: Strategy;
  edge: Strategy;
  edgeBins: number;
  setAt: string;
  /** The shape the rule last gave the position (absent: none yet; the
   * first look reshapes to the one the price asks for, unless the position
   * already has it). */
  zone?: "center" | "edge";
  /** The reshape in flight (pendingOperation) goes to this zone. */
  to?: "center" | "edge";
  flips?: number;
  lastFlipAt?: string;
  /** When the last changes landed (at most EDGE_FLIP_DAY_CAP of them): the
   * cap of changes in 24 h. */
  recent?: string[];
  /** Failed reshapes in a row; the next try waits until `retryAt`. */
  failures?: number;
  retryAt?: string;
}
/** One step of "TP em escada": a level of the token's price (the pool bin
 * and the value typed, in `scale`) and the share of the position, as it was
 * when the ladder was armed, sold there. */
export interface TpLadderStep {
  bin: number;
  value: number;
  sellPercent: number;
  /** Its withdrawal settled (sold or not, said in `last`). */
  doneAt?: string;
  partialAt?: string;
  decision?: {
    at: string;
    bin: number;
    slot?: number;
    removeBps: number;
    amountX: string;
    amountY: string;
  };
  withdrawal?: {
    total: number;
    blocks: {
      index: number;
      signature?: string;
      slot?: number;
      tokens?: LedgerEvent["tokens"];
      solDelta?: string;
    }[];
  };
  sale?: {
    id?: string;
    state: "pending" | "completed" | "retained";
    at: string;
  };
  /** The withdrawal of this step. */
  operation?: string;
}
export interface TpLadder {
  review?: string;
  steps: TpLadderStep[];
  scale: "mc" | "usd";
  setAt: string;
  /** The next step: first reading of an unbroken run of readings at it,
   * and the last of them (tp-ladder.ts nextTpLadderWatch). */
  since?: string;
  seenAt?: string;
  /** A failed step is not tried again before this. */
  retryAt?: string;
  /** Failed tries of the next step (the owner is told on the first). */
  failures?: number;
}
export interface AutomationKillSwitch {
  active: boolean;
  source?: "manual" | "loss" | "tvl-drain";
  reason?: string;
  activatedAt?: string;
  /** Set on records put back from a copy: their
   * rules are of another moment and were not paused one by one; turning the
   * pause off does that first (automation-safety.ts deactivate). */
  restored?: true;
}
export interface AutomationAutoTrip {
  lossEnabled: boolean;
  /** Net realized loss (positive number) that trips the pause. */
  lossThreshold: number;
  lossUnit: "sol" | "usd";
  lossWindowHours: number;
  tvlDrainEnabled: boolean;
  /** Drop from the observed window peak, in percent. */
  tvlDrainPercent: number;
  tvlWindowHours: number;
}
export interface AutomationSafetyStatus {
  killSwitch: AutomationKillSwitch;
  autoTrip: AutomationAutoTrip;
  realized: {
    sol?: number;
    usd?: number;
    count: number;
    windowHours: number;
    /** The total counts a token left unsold at an estimated value. */
    kept?: true;
  };
  notifications: {
    telegram: boolean;
    discord: boolean;
    webhook: boolean;
  };
}
/** When a follower moves and where it puts the range (each one optional:
 * absent keeps the default of the caller it is given to). */
export interface FollowTrigger {
  thresholdPercent?: number;
  /** 0 = off. */
  outMinutes?: number;
  gap?: number;
}
export interface FollowLimits {
  maxMoves: number;
  dailyBudgetSol: string;
  durationMinutes: number;
  maxPriceSol?: string;
  /** Dollar world (USDC pools) ONLY: the price ceiling in USDC per token, a
   * decimal string. SOL pools keep `maxPriceSol` (SOL per token); the checker
   * (range-follow-budget maxPriceExceeded) reads the field of the position's
   * quote and never the other. */
  maxPriceQuote?: string;
  /** Seconds the price must stay in the trigger zone before moving (0 = off). */
  dwellSeconds?: number;
  /** Maximum follow moves per pool in a rolling 24 h window (any position). */
  maxMovesPerPool24h?: number;
  /** Refuse a move whose estimated cost exceeds this many hours of the
   * position's recent fee pace (claimed + pending fees over its age). */
  costGateHours?: number;
  /** Modo expander (opt-in, plain follower only): a due move WIDENS the
   * range up to the price (same bottom, top `gap` bins under the price, the
   * liquidity spread over the wider range) while the width stays at most
   * this many bins (range-follow-policy followMovePlan). Absent: off. */
  expanderMaxBins?: number;
  /** What the expander does when widening would pass `expanderMaxBins`:
   * "shift" (default) moves the range as without it, at the maximum width;
   * "stop" pauses the follower. */
  expanderAtMax?: "shift" | "stop";
}
export interface TxStep {
  /** The transaction of this step failed on chain and that failure is
   * finalized: it can no longer be replaced by a success on another fork.
   * Written only where the finalized status was read. */
  failureFinalizedAt?: string;
  /** Immutable slot observed before this revision could receive a signature. */
  buildContextSlot?: number;
  reshapeBlock?: {
    minBin: number;
    maxBin: number;
    kind: "setup" | "liquidity";
  };
  minContextSlot?: number;
  metrics?: {
    rpc?: RpcMeasurement;
    confirmedSlot?: number;
    provider?: "rpc" | "jito" | "jupiter" | "sender" | "jupiter-execute";
    /** Actual dispatch policy of the first send. One acknowledgement per
     * request, even for a bundle. This does not identify the landing route. */
    jitoDispatch?: {
      multiRegion: boolean;
      parallelRpc: boolean;
      bundleFollower?: true;
      firstAccept?: { via: "jito" | "rpc"; ms: number };
    };
    queueMs?: number;
    bytes?: number;
    unitsConsumed?: number;
    unitsRequested?: number;
    priorityMicroLamports?: string;
    /** Market-relative increase requested for recent bin motion; the
     * approved total can still trim it. Absent when it had no effect. */
    binMotionPriorityPct?: number;
    /** Protective withdrawal only (protective-priority.ts): the total in
     * lamports this bid was bounded by, proven payable by its simulation. */
    priorityCapLamports?: number;
    /** Protective withdrawal only: what its simulation also proved the
     * wallet keeps for the other exits that can run beside it. */
    priorityReserveLamports?: number;
    /** A protective withdrawal that bid as it always did, and why. */
    protectiveFallback?: "reserve-not-covered";
    simulationMs?: number;
    simulationSlot?: number;
    /** Blockhash of the exact-message simulation behind simulationSlot. */
    simulationBlockhash?: string;
    blocksBeforeSigning?: number;
    signingMarginBlocks?: number;
    blocksAtSubmit?: number;
    submitMarginBlocks?: number;
    optimizedAt?: string;
    /** Budgeted with the queue before its predecessor left (measureQueue):
     * only the operation's own recovery job sends it as signed. */
    measuredInQueue?: boolean;
    sendMs?: number;
    confirmationMs?: number;
    confirmedAt?: string;
    /** Jito tip raised by a renewal (lamports in this step's message). */
    tipLamports?: number;
    tipCapped?: boolean;
  };
  index: number;
  label: string;
  status: StepStatus;
  transaction: string;
  blockhash: string;
  lastValidBlockHeight: number;
  /** Quoted sending limit, separate from the conservative expiry proof. */
  sendUntilBlockHeight?: number;
  /** Omitted for legacy plans and external quotes without a known acquisition time. */
  blockhashReadAt?: string;
  signature?: string;
  feeLamports: number;
  simulation: "passed" | "pending";
  balanceChanges: { mint: string; delta: string }[];
  error?: string;
  submittedAt?: string;
  lastBroadcastAt?: string;
  broadcastAttempts?: number;
  /** Jito single-transaction bundle id (same bytes keep the same id). */
  bundleId?: string;
  /** Block engine reported the bundle as Failed: no rebroadcast of these
   * bytes; renewal still requires the quiet-period proof below. */
  bundleQuarantinedAt?: string;
  /** Persisted before the first send: these bytes also went out through the
   * RPC, so a Jito rejection is never proof they cannot land (no early
   * renewal or broadcast suspension; renewal waits for blockhash expiry). */
  parallelRpc?: boolean;
  /** Proof that this exact signature was rejected before landing: Jito
   * reported Failed after a quiet period without sends, the bundle has no
   * landed record and the RPC history has no status for any signature. */
  rejectedBeforeLanding?: { signature: string; bundleId: string; at: string };
}
/** Why a recovery paused, when the pause is no verdict on the plan: nothing
 * was learned about it, only that this attempt went nowhere. `provider`: the
 * job's deadline ended with the provider failing or behind. `renewals`:
 * three renewed attempts expired unlanded. `atomic-quote`: the quote of an
 * atomic Zap Out lapsed (30 s) before its only transaction landed.
 * `failed`: a TP/SL's exit failed (on chain, or in the simulation of its
 * send) with nothing of it done; written for its rule alone, which gives it
 * up for a new exit or pauses and says so (operation-recovery `undoneExit`). */
export type RecoveryPauseCause =
  | "provider"
  | "renewals"
  | "atomic-quote"
  | "failed";
export interface Operation {
  quote?: "USDC";
  reshapePreview?: {
    active: number;
    snapshotSlot?: number;
    bins: {
      binId: number;
      beforeXRaw: string;
      beforeYRaw: string;
      afterXRaw: string;
      afterYRaw: string;
      selected: boolean;
      state?: "confirmed" | "pending" | "not-selected";
    }[];
  };
  /** The owner's "Redistribuir por blocos" with one profile over the whole
   * range (reshape-episode-view.ts): the plan this operation reviewed and
   * the record of its blocks, written before each one is signed. Such an
   * operation has no transaction of its own (its blocks are operations of
   * their own). */
  reshapeEpisode?: ReshapeEpisode;
  reshapeContinuation?: {
    sourceId: string;
    rootId: string;
    completedRanges: { minBin: number; maxBin: number; signature: string }[];
    pendingRanges: { minBin: number; maxBin: number }[];
  };
  localExecution?: boolean;
  cyclePnl?: CyclePnl;
  exitPreview?: ExitPreview;
  executionMinContextSlot?: number;
  /** Zap Out, before anything is sized: a withdrawal receipt was not of the
   * slot its signature is finalized in and is being read again (zap-out).
   * `since`: when the wait for the final one started; absent after the
   * pause that told of it, so a resume gets the whole wait again. Removed
   * when the sale is sized. */
  zapReceiptReread?: { since?: string };
  metrics?: {
    schemaVersion?: 1;
    engineVersion?: string;
    startedAt?: string;
    completedAt?: string;
    buildMs?: number;
    prepareMs?: number;
    walletApprovalMs?: number;
    rpcBuild?: RpcMeasurement;
    rpcPrepare?: RpcMeasurement;
    quoteMs?: number;
    signMs?: number;
    totalMs?: number;
    workflowStartedAt?: string;
    workflowCompletedAt?: string;
    workflowMs?: number;
  };
  zapOut?: {
    version?: 2;
    state: "waiting" | "swapping" | "completed" | "paused";
    message: string;
    tokens: {
      mint: string;
      amount: string;
      decimals: number;
      operationId?: string;
      attempts: number;
      attemptSequence?: number;
      paused?: boolean;
      pauseReason?: string;
      minimumOutputSol?: string;
      completed?: boolean;
      /** Protective sale: slippage steps frozen when the sale was sized. */
      ladder?: number[];
      /** Step, slippage and impact limit of the current attempt. */
      step?: number;
      slippageBps?: number;
      maxPriceImpactBps?: number;
      /** The current step has no price-impact limit. */
      impactUnlimited?: boolean;
      /** Steps the market refused (the ladder position of the next attempt). */
      rung?: number;
      /** Doubtful refusals on the current step, and when the first was. */
      doubts?: number;
      doubtSince?: string;
      /** The confirmed sale against its quote (SOL; bps below the quote). */
      expectedSol?: number;
      receivedSol?: number;
      shortfallBps?: number;
      /** What the block of that sale said about a sandwich, looked at
       * afterwards and only when the sale was reported as far below its
       * quote (sandwich-check.ts). Absent: not looked at (yet). */
      sandwich?: SandwichRecord;
      lastAttemptAt?: string;
      lastStepSince?: string;
      /** Since when attempts fail for reasons other than the market. */
      stalledSince?: string;
      /** When the last attempt ended (no attempt under way since). */
      idleSince?: string;
      /** Why the previous attempt did not sell. */
      lastRefusal?: string;
      /** The owner was told this sale left its first step. */
      climbNotified?: true;
      /** Waiting for a protective exit that is selling (since when), and
       * how long it has waited so far in all (ms). */
      yieldSince?: string;
      yieldedMs?: number;
      /** The isolated sale of a protective exit (sale-isolated.ts): the
       * temporary account these tokens were moved to and every transaction
       * signed for it. While it is not `closed` the ordinary sale path does
       * nothing for this token. */
      isolated?: IsolatedSale;
      /** Why this token sells by the ordinary path for the rest of this
       * run (the isolated sale was left, or could not start). Cleared by a
       * resume. */
      isolatedOff?: string;
      /** A sale refused for lack of funds, and the wallet, read on chain
       * after the withdrawal, held less of this token than the sale was
       * sized from: it left the wallet outside this sale (the owner sold or
       * moved it). `amount`: what was to be sold; `held`: what was left
       * (both in token units). Nothing left: the token is done without a
       * sale. Some left: the sale is of that. */
      outside?: { at: string; amount: string; held: string };
      /** Dust (sale-dust.ts): the sale would pay less than sending it costs
       * (`expectedOutput`, in the output asset, from the fresh quote, or
       * from the withdrawal's reference price when no quote came back:
       * `source`). The token is `completed` with nothing sold and left in
       * the wallet; never retried, never paused. */
      dust?: {
        at: string;
        expectedOutput: string;
        source: "quote" | "estimate";
      };
    }[];
    /** Tokens of this withdrawal left in the wallet by the owner's decision
     * (`input.keepMints`): never quoted, never sold, never resumed. Amounts
     * from the receipts; `estimatedSol` is their value at the withdrawal's
     * own reference price (an estimate, absent without price evidence). */
    kept?: {
      mint: string;
      amount: string;
      decimals: number;
      estimatedSol?: string;
    }[];
    /** The sale of a protective exit went on although the withdrawal's
     * receipts did not prove the account rent (or the tip): the tokens sold
     * are still the ones those receipts prove, but the SOL the withdrawal
     * itself brought cannot be told apart from returned rent. */
    rentUnproven?: true;
    /** Sized from receipts read at `confirmed`, before the withdrawal was
     * finalized (sale-at-confirmed.ts): the amounts are not final and the
     * Zap Out is never completed while this stands. `doubtSince`: the
     * network stopped showing the withdrawal as its receipts say.
     * `rereadSince`: it was finalized in another slot and its receipts are
     * being read again. */
    provisional?: { since: string; doubtSince?: string; rereadSince?: string };
  };
  delivery?: {
    transport: "rpc" | "jito" | "jupiter" | "sender";
    tipLamports: number;
    tipAdaptiveFromLamports?: number;
    /** Absent for already pinned legacy Jupiter plans with an embedded tip. */
    jupiterSubmission?: "rpc-v2";
    jitoRegion?: "mainnet" | "ny" | "amsterdam" | "frankfurt" | "tokyo";
    /** How tipLamports was chosen (review display; not part of the policy). */
    tipSource?: "fixed" | "fallback" | "p50" | "p75" | "p95" | "p99" | "ultra";
    /** Approved per-transaction ceiling of a dynamic Jito tip. Renewals may
     * raise tipLamports up to it (operationIntent ignores the amount). */
    tipCapLamports?: number;
    /** The cap clipped the market choice (build or latest renewal). */
    tipCapped?: boolean;
  };
  bundle?: {
    indices: number[];
    signatures: string[];
    id?: string;
    lastBroadcastAt: string;
    attempts: number;
    /** Block engine reported Failed: rebroadcasts stop (see TxStep). */
    quarantinedAt?: string;
  };
  pnlCardSnapshot?: {
    distribution: { minBin: number; maxBin: number; weight: number }[];
  };
  closedPnl?: ClosedPositionPnl;
  reviewHash?: string;
  id: string;
  wallet: string;
  network: string;
  input: OperationInput;
  status:
    | "review"
    | "executing"
    | "completed"
    | "partial"
    | "failed"
    | "cancelled";
  cancelledAt?: string;
  /** "owner": cancelled by the owner's own hand (the panel's "Cancelar",
   * the bot's "✖ Cancelar"). Absent: by the system (an automation, an
   * expiry, a stop), or before this mark existed. */
  cancelledBy?: "owner";
  /** "exit-lapsed": the TP/SL monitor gave up this exit in one transaction
   * because it expired without landing (position-exit-retry.ts
   * `rebuildLapsedExit`): the rule watches again and the next exit goes by
   * steps. "exit-reverted": it gave up this exit because its transaction
   * landed and failed on chain with nothing of it done
   * (`rebuildRevertedExit`): the rule watches again and builds another. */
  cancelReason?: "exit-lapsed" | "exit-reverted";
  createdAt: string;
  expiresAt: string;
  steps: TxStep[];
  summary: string;
  details: Record<string, string | number | boolean>;
  verified?: boolean;
  openingApproval?: "prepared" | "signed";
  events?: LedgerEvent[];
  previousAttempts?: TxStep[];
  recovery?: {
    state: "running" | "paused" | "stopped";
    renewals: number;
    message: string;
    /** When the recovery wrote this state (ISO): a job starting or renewing
     * it, or its pause, and renewed about every minute while its job runs.
     * The engine start resumes only a recovery its
     * previous instance was running moments before (recovery-restart.ts). */
    at?: string;
    /** Why it paused, when the pause is no verdict on the plan: nothing was
     * learned about it, only that this attempt went nowhere. `provider`: the
     * job's deadline ended with the provider failing or behind. `renewals`:
     * three renewed attempts expired unlanded. `atomic-quote`: the quote of
     * an atomic Zap Out lapsed (30 s) before its only transaction landed.
     * Written for the automation that owns the operation: a TP/SL goes on
     * with its exit instead of pausing with it
     * (position-exit-tick-operation.ts). Absent on every other pause. */
    cause?: RecoveryPauseCause;
  };
  /** The exit of a TP/SL rule: who had the last word on its sale. It lives
   * on the operation because the rule does not outlive it (archived with
   * the closed position, purged, removed). `owner: true`: the owner said
   * stop (paused or disabled the TP/SL, removed it, opened a review, or the
   * global pause stopped it): nothing resumes or sends it until he resumes
   * it himself. `owner: false`: the system paused it, or the owner resumed
   * it. Absent: nothing says (an exit older than this mark). */
  exitHold?: { owner: boolean; reason: string; at: string };
  /** An Auto Grid opening: the mint it put on the wallet's
   * "🔒 Não vender" list before its first send (it was not listed). An
   * opening that ends without its position takes it out again, unless a
   * live Auto Grid holds it (auto-grid-guard.ts
   * releaseOpeningKeptToken); removed once that is decided. */
  keptByOpening?: string;
}
/** Level 2 of the sandwich detection (G16): the verdict on one confirmed
 * sale, from the block it entered (sandwich-block.ts). `unavailable`: the
 * block was never read (see `reason`) and the first notice stands as it is. */
export interface SandwichRecord {
  status: "confirmed" | "not-found" | "inconclusive" | "unavailable";
  checkedAt: string;
  /** The sale looked for, and the block read. */
  signature?: string;
  slot?: number;
  /** Why it is inconclusive or unavailable. */
  reason?: string;
  /** The signer of both legs, and the owner of the token accounts when it
   * is another account. */
  attacker?: string;
  holder?: string;
  /** The attacker's sale before ours and its purchase after ours. */
  frontSignature?: string;
  backSignature?: string;
  frontTokenAtomic?: string;
  backTokenAtomic?: string;
  /** SOL of each leg for the attacker (positive = received). */
  frontSol?: number;
  backSol?: number;
  tokenNetAtomic?: string;
  /** Other wallets that sold the token between the two legs. */
  otherVictims?: number;
  /** The two SOL legs plus the token left over, before `tipSol`. */
  grossSol?: number;
  /** SOL the attacker paid apart in the block (a tip), out of `profitSol`. */
  tipSol?: number;
  /** What the round trip left the attacker, in SOL (an estimate when
   * `tokenNetAtomic` is not zero); absent when tips sent apart took the
   * whole gain. Not what our sale lost: that cannot be
   * told from balances. */
  profitSol?: number;
}
/** One transaction of an isolated sale (sale-isolated.ts), recorded before
 * it is signed. Its bytes, signature and receipt are in the child operation
 * `operationId` (G13). */
export interface IsolatedTx {
  operationId: string;
  /** `fund`: creates the temporary account and moves the tokens in.
   * `sale`: one attempt to sell the whole account. `close`: closes the
   * account, first moving back whatever it still holds. */
  kind: "fund" | "sale" | "close";
  sequence: number;
  lastValidBlockHeight: number;
  preparedAt: string;
  signature?: string;
  sentAt?: string;
  /** What each channel answered ("accepted" or the error). */
  channels?: Record<string, string>;
  /** A sale: ladder step and limits it was signed with, the quote it was
   * built from, and how many other attempts were in the air. */
  rung?: number;
  slippageBps?: number;
  maxPriceImpactBps?: number;
  impactUnlimited?: boolean;
  others?: number;
  quote?: {
    at: string;
    expectedOutLamports: string;
    minimumOutLamports: string;
    priceImpactPercent?: number;
    route?: string;
    ms?: number;
  };
  /** Tokens a `close` moves back to the wallet's own account (atomic). */
  returnsAtomic?: string;
  /** Historical tip embedded in a transaction of the retired Jupiter channel. */
  tipLamports?: number;
  /** Absent while the network has not settled it. `unsent`: recorded and
   * never signed or sent (its blockhash is proven expired). */
  result?: "confirmed" | "failed" | "expired" | "unsent";
  resultAt?: string;
  slot?: number;
  error?: string;
}
export interface IsolatedSale {
  /** Token account derived from the wallet and `seed` (one per operation
   * and mint), owned by the wallet. */
  account: string;
  seed: string;
  amountAtomic: string;
  rentLamports: number;
  /** `funding`: the account is being created. `selling`: attempts go out.
   * `closed`: the account is gone on the finalized chain and nothing signed
   * for it can still change anything. */
  phase: "funding" | "selling" | "closed";
  startedAt: string;
  fundedAt?: string;
  fundedSlot?: number;
  closedAt?: string;
  txs: IsolatedTx[];
  /** The sale seen in a block without error: no other attempt is sent. */
  landed?: string;
  /** The isolated sale is being left: the tokens go back to the wallet's
   * own account and the temporary one is closed. `legacy`: the ordinary
   * path sells them next. `pause`: the sale stops for the owner. `stop`:
   * the operation itself was stopped, cancelled or orphaned. */
  leaving?: { to: "legacy" | "pause" | "stop"; reason: string; at: string };
  /** Attempts in a row that produced no transaction for a reason that is
   * not the market (provider, guard, simulation). */
  failures?: number;
  /** Sends in a row the protected channel refused. */
  senderFailures?: number;
  /** Sales in a row that expired with none of them (nor any other since)
   * entering a block: accepted for sending and never seen again. */
  expiredSales?: number;
  /** Closings in a row that did not confirm (refused in their simulation,
   * expired, or failed in their block), and when the owner was told that
   * the account is still open. */
  closeFailures?: number;
  stuckNoticeAt?: string;
  /** When a closing refused in its simulation (nothing signed) was last
   * counted, and the bank that answered: with the closings sent, what
   * paces the next one. */
  closeRefusedAt?: string;
  closeRefusedSlot?: number;
  /** Sales in a row that failed in their block for a reason that is not
   * the price (nor the account already emptied by another). */
  chainFailures?: number;
  /** Every sale ever sent, expired and failed in a block (`txs` keeps only
   * the latest ones). */
  salesSent?: number;
  salesExpired?: number;
  salesFailed?: number;
  /** The newest finalized slot a proof of this sale was read against: no
   * later reading of its account counts from an older bank. */
  provenSlot?: number;
  /** Since when the network gives no verdict about this sale (its answers
   * come from an older bank, or do not say from which). Nothing is signed
   * meanwhile; past a short time the sale stops for the owner. */
  noVerdictSince?: string;
  /** More than one sale finalized without error (signatures). */
  doubleSale?: string[];
}
export interface ExitPreview {
  /** Dollar world (USDC pools): the tokens are quoted INTO USDC and every
   * `*Sol` amount below (`nativeSol`, `expectedOutputSol`, `minimumOutputSol`,
   * a token's own, `approvedMinimumOutputLamports`) is in the USDC unit
   * (US$, or millionths); only `estimatedNetworkFeeSol` stays SOL (SOL pays
   * the network in both worlds). Written ONLY for USDC; absent = SOL, so
   * every SOL preview keeps its JSON byte-identical. */
  quote?: "USDC";
  /** "claim": fees and rewards of a "Coletar + vender" (no liquidity). */
  scope?: "position" | "remaining" | "claim";
  wallet: string;
  pool: string;
  position: string;
  quotedAt: string;
  status: "ready" | "partial" | "blocked";
  nativeSol: string;
  expectedOutputSol: string;
  minimumOutputSol: string;
  estimatedNetworkFeeSol: string;
  /** The atomic Zap Out's own quote: the route that sells the token. */
  atomicRoute?: "jupiter" | "meteora";
  blockedTokens: number;
  tokens: {
    mint: string;
    symbol: string;
    amountAtomic: string;
    decimals: number;
    expectedOutputSol?: string;
    minimumOutputSol?: string;
    priceImpactPercent?: number;
    /** "kept": withdrawn or collected but not sold; it stays in the
     * wallet. On a claim: dust, no route or outside the limits. On any
     * exit: the owner marked it not to sell (`keptByOwner`). */
    status: "ready" | "native" | "blocked" | "kept";
    /** Kept by the owner's decision (`input.keepMints`): never quoted. */
    keptByOwner?: true;
    reason?: string;
    /** Blocked because the quote did not arrive, not because of a limit. */
    unavailable?: boolean;
    approvedMinimumOutputLamports?: string;
  }[];
}
export interface ClosedPositionPnl {
  status: "ready" | "partial" | "unavailable";
  reason?: string;
  quote?: "USDC";
  closedAt?: string;
  openedAt?: string;
  /** The SOL PnL times the SOL price the withdrawals were valued at; its
   * percent the SOL percent. Never shown as the result in dollars: a screen
   * reads closedResultPnl (position-unit.ts). */
  usd?: number;
  sol?: number;
  usdPercent?: number;
  solPercent?: number;
  /** Real dollars: historical USD withdrawals + claims − deposits: what every
   * screen shows and the realized-loss breaker in USD counts. */
  usdHistorical?: number;
  usdHistoricalPercent?: number;
  depositsUsd?: number;
  depositsSol?: number;
  withdrawalsUsd?: number;
  withdrawalsSol?: number;
  feesUsd?: number;
  feesSol?: number;
  /** The owner's "Entrada" (position-entry.ts), display only: the result is
   * "capital at close − Entrada". Absent: as calculated. */
  entry?: EntryView<Omit<ClosedPositionPnl, "entry">>;
}
export interface LedgerEvent {
  transferFees?: {
    source: "spl-transfer-checked-with-fee";
    mint: string;
    decimals: number;
    grossAmountRaw: string;
    feeAmountRaw: string;
    sourceAccount: string;
    destination: string;
    instructionIndex: number;
    innerInstructionIndex: number;
  }[];
  slot?: number;
  receiptVerified?: boolean;
  tipLamports?: number;
  rentLockedLamports?: number;
  rentReturnedLamports?: number;
  /** Read since the rent a position that shrank hands back is counted in
   * rentReturnedLamports (receipt-costs.ts): an older receipt of a block
   * that may have shrunk it is read again once (operation-view.ts). */
  positionRentRead?: true;
  costsComplete?: boolean;
  pricesAtExecution?: Record<string, { usd: number; blockId: number }>;
  signature: string;
  timestamp: string;
  action: Action;
  pool?: string;
  position?: string;
  solDelta: string;
  feeLamports: number;
  tokens: { mint: string; delta: string; decimals: number }[];
  /** What the wallet held of each mint of `tokens` right before this
   * transaction, in atomic units: its preTokenBalances, summed over the
   * wallet's accounts the transaction names (a mint absent there: "0").
   * Absent on receipts read before it was recorded. */
  walletTokensBefore?: Record<string, string>;
  /** Those accounts, by mint: the wallet's token accounts of it that the
   * transaction names (its pre and post token balances). */
  walletTokenAccounts?: Record<string, string[]>;
}
export interface PnlPriceEvidence {
  mint: string;
  usd: number;
  blockId: number;
  referenceSlot?: number;
  ageSlots?: number;
  status: "fresh" | "stale" | "unverified";
  /** Where `usd` came from. "pool": the active bin of the position's own
   * account snapshot (blockId = that slot), converted by `via`. Absent in
   * records written before the pool fallback existed (= "jupiter"). */
  source?: "jupiter" | "pool";
  /** source "pool": the pair's other asset, whose Jupiter price converted
   * the bin price into dollars. */
  via?: string;
  /** source "pool": what Jupiter had for this mint when the pool price took
   * over, and how old it was. */
  jupiter?: {
    status: "fresh" | "stale" | "unverified" | "missing";
    usd?: number;
    blockId?: number;
    ageSlots?: number;
  };
  /** source "jupiter": the pool price of the same snapshot, kept only to
   * record a divergence. */
  poolUsd?: number;
  /** A farm reward valued by the last price Jupiter knew for it, although
   * that price is no longer accepted as fresh (`status` says so). */
  lastKnown?: boolean;
}
export interface PnlFlowEvidence {
  signature: string;
  slot: number;
  action: "add" | "remove" | "claim_fee" | "claim_reward";
  tokenX: string;
  tokenY: string;
  amountX: string;
  amountY: string;
  usd: string;
}
export interface PositionAccounting {
  checked: boolean;
  reason?: string;
  prices: PnlPriceEvidence[];
  flows: PnlFlowEvidence[];
  checkpoint?: Position["historyCheckpoint"];
  principalUsd?: number;
  pendingFeesUsd?: number;
  pendingRewardsUsd?: number;
  /** Farm rewards Jupiter has no price at all for in this reading: left
   * out of the values shown (a floor of the real PnL). A TP/SL rule never
   * decides on that floor: it stays unavailable. */
  unpricedRewards?: string[];
  depositsUsd?: number;
  depositsSol?: number;
  withdrawalsUsd?: number;
  withdrawalsSol?: number;
  /** withdrawalsSol is an estimate (the USD at the average SOL price Meteora
   * used for the withdrawals), not a recorded figure. */
  withdrawalsSolEstimated?: boolean;
  claimedUsd?: number;
  claimedSol?: number;
  hodl: {
    status: "ready" | "unavailable";
    reason?: string;
    baselineX?: string;
    baselineY?: string;
    valueUsd?: number;
    valueSol?: number;
    lpValueUsd?: number;
    lpValueSol?: number;
    differenceUsd?: number;
    differenceSol?: number;
    /** HODL value − deposit basis: market move of the deposited tokens. */
    marketUsd?: number;
    marketSol?: number;
    /** (PnL − fees) − market move: LP versus holding, fees excluded. */
    impermanentUsd?: number;
    impermanentSol?: number;
  };
}
export interface CyclePnl {
  status: "ready" | "partial" | "unavailable";
  /** Every flow of the position is in the local receipts: each finalized
   * signature of the position and each indexed Meteora event has one, and
   * the all-time totals match. Always set when ready or partial; also when
   * only held or unconverted tokens keep the SOL result unavailable. */
  covered?: true;
  reason?: string;
  sol?: number;
  /** `sol` at the exit's SOL price (its last receipt that priced SOL), the
   * way every PnL is shown in dollars. */
  usd?: number;
  networkFeeSol?: number;
  tipSol?: number;
  rentLockedSol?: number;
  rentReturnedSol?: number;
  rentStillAllocatedSol?: number;
  receipts: LedgerEvent[];
  operations: number;
  expectedReceipts: number;
  observedReceipts: number;
  unresolvedTokens: { mint: string; delta: string; decimals: number }[];
}
export interface AlertRule {
  edgePercent: number;
  minLiquidityUsd: number;
  enabled: boolean;
}
export interface TerminalAlert {
  id: string;
  level: "info" | "warning" | "error";
  title: string;
  text: string;
  time: string;
  pool?: string;
  /** The open position it is about ("Ver posição" opens its card). */
  position?: string;
  /** What makes it "the same alert" for its read mark (alert-read-state.ts):
   * a new signature makes a read alert unread again. Default: the title. */
  signature?: string;
}
export interface WatchedWallet {
  address: string;
  label: string;
  /** Followed by the smart wallets monitor (smart-wallets.ts). */
  smart?: boolean;
  /** Shown on the Painel and in Telegram, read only (outside-wallet.ts). */
  panel?: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface WalletHistoryPool {
  address: string;
  name: string;
  tokenX: string;
  tokenY: string;
  symbolX: string;
  symbolY: string;
  binStep: number;
  baseFee: number;
  tvl?: number;
  pnlUsd?: number;
  pnlSol?: number;
  depositsUsd?: number;
  withdrawalsUsd?: number;
  feesUsd?: number;
  lastClosedAt?: string;
}
export interface WalletHistoryPage {
  pools: WalletHistoryPool[];
  page: number;
  hasNext: boolean;
  totalPools: number;
  updatedAt: string;
}
export interface WalletClosedPosition {
  address: string;
  pool: WalletHistoryPool;
  pnl: ClosedPositionPnl;
}
export interface WalletPositionEvent {
  signature: string;
  ixIndex: number;
  action: "add" | "remove" | "claim_fee" | "claim_reward";
  timestamp: string;
  amountX: string;
  amountY: string;
  tokenX: string;
  tokenY: string;
  usd: number;
}
export interface PositionFeeApr {
  /** "estimated": capital is deposits net of withdrawals, not time-weighted,
   * or its SOL rests on a value at an estimated SOL price. */
  status: "ready" | "estimated" | "unavailable";
  reason?: string;
  /** constant: one funding, no withdrawals; time-weighted: external
   * deposits/withdrawals weighted by slot; net: deposits − withdrawals. */
  method?: "constant" | "time-weighted" | "net";
  /** Annualized percent (simple, not compounded). */
  usd?: number;
  sol?: number;
  incomeUsd?: number;
  incomeSol?: number;
  capitalUsd?: number;
  capitalSol?: number;
  /** The integral behind capitalUsd/capitalSol: capital × slots from the
   * first funding to `slot` (the snapshot), per currency. Recorded with each
   * fee-income sample, so the 24 h figures divide by the average capital of
   * their own window. Absent with the "net" method. */
  capitalArea?: { slot: number; usd?: number; sol?: number };
  days?: number;
}
export interface PnlDecomposition {
  status: "ready" | "partial" | "unavailable";
  reason?: string;
  /** Claimed fees/rewards (historical value) + pending fees/rewards (now). */
  feesUsd?: number;
  feesSol?: number;
  /** Total − fees: market move of the tokens plus impermanent loss. */
  priceUsd?: number;
  priceSol?: number;
  totalUsd?: number;
  totalSol?: number;
  /** Optional split of price/IL when the HODL baseline is available. */
  marketUsd?: number;
  marketSol?: number;
  impermanentUsd?: number;
  impermanentSol?: number;
}
/** Fee APR over the last 24 h (or the shorter span recorded, at least 1 h). */
export interface PositionFeeApr24h {
  status: "ready" | "unavailable";
  reason?: string;
  /** Annualized percent (simple), per currency. */
  usd?: number;
  sol?: number;
  /** Real span between the oldest sample used and now. */
  spanMs?: number;
}
/** What the position farmed in the last 24 h (or the shorter span recorded,
 * at least 1 h), plain percent of capital, not annualized. */
export interface PositionFeeEarned24h {
  status: "ready" | "unavailable";
  reason?: string;
  /** Percent of capital per currency. */
  usd?: number;
  sol?: number;
  /** Fee income gained in the window, per currency. */
  incomeUsd?: number;
  incomeSol?: number;
  spanMs?: number;
}
/** Whole-result APR: fees + price/IL (what the reshapes realized included)
 * since the opening, over the same average capital as the fee APR,
 * annualized (simple). SOL world: SOL only (the dollar figure the panel
 * shows is the SOL one at today's price, the same percent); dollar world:
 * US$ only. */
export interface PositionTotalApr {
  status: "ready" | "estimated" | "unavailable";
  reason?: string;
  usd?: number;
  sol?: number;
}
/** How much the whole result (fees + price/IL) moved in the last 24 h (or the
 * shorter span recorded, at least 1 h): plain percent of the window's
 * capital, not annualized, and the amount. Can be negative. */
export interface PositionTotalEarned24h {
  status: "ready" | "unavailable";
  reason?: string;
  usd?: number;
  sol?: number;
  gainUsd?: number;
  gainSol?: number;
  spanMs?: number;
}
export interface PositionPerformance {
  feeApr: PositionFeeApr;
  totalApr?: PositionTotalApr;
  totalEarned24h?: PositionTotalEarned24h;
  /** Filled from recorded fee-income samples (fee-income-history.ts). */
  feeApr24h?: PositionFeeApr24h;
  feeEarned24h?: PositionFeeEarned24h;
  decomposition: PnlDecomposition;
}
export interface RangePresenceSummary {
  windowMs: number;
  /** Observed (sampled) time within the window; gaps are excluded. */
  observedMs: number;
  inRangeMs: number;
  percent?: number;
  streakInRange?: boolean;
  streakMs?: number;
  firstSampleAt?: string;
  updatedAt: string;
}
