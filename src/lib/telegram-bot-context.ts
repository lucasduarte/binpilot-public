import type { TelegramOwner } from "./telegram-auth";
import type { PickMode, Screen } from "./telegram-menu";
import type { TelegramListing } from "./telegram-store";
import type { Position } from "./types";
import type { BotApi, TelegramBotDependencies } from "./telegram-bot";
import type {
  PositionBook,
  Pending,
  Wizard,
  Prompt,
  TpState,
  AddState,
  Undo,
} from "./telegram-bot-types";
import type { createBotScreen } from "./telegram-bot-screen";
import type { createBotReads } from "./telegram-bot-reads";
import type { createBotPrepare } from "./telegram-bot-prepare";
import type { createBotWrite } from "./telegram-bot-write";
import type { createBotWalletSweep } from "./telegram-bot-wallet-sweep";
import type { createBotFollowUp } from "./telegram-bot-follow-up";
import type { createBotApprove } from "./telegram-bot-approve";
import type { createBotViews } from "./telegram-bot-views";
import type { createBotOutside } from "./telegram-bot-outside";
import type { createBotMenu } from "./telegram-bot-menu";
import type { createBotMenuTap } from "./telegram-bot-menu-tap";
import type { createBotReviews } from "./telegram-bot-reviews";
import type { createBotWizard } from "./telegram-bot-wizard";
import type { createBotCardTap } from "./telegram-bot-card-tap";
import type { createBotRangePicture } from "./telegram-bot-range-picture";
import type { createBotReopen } from "./telegram-bot-reopen";

/** The context the Telegram bot's modules share: createTelegramBot
 * (telegram-bot.ts) makes one per bot, with its dependencies, its state and
 * the helpers of every telegram-bot-*.ts module, which reach each other
 * through it. */

type BotScreen = ReturnType<typeof createBotScreen>;
type BotReads = ReturnType<typeof createBotReads>;
type BotPrepare = ReturnType<typeof createBotPrepare>;
type BotWrite = ReturnType<typeof createBotWrite>;
type BotWalletSweep = ReturnType<typeof createBotWalletSweep>;
type BotFollowUp = ReturnType<typeof createBotFollowUp>;
type BotApprove = ReturnType<typeof createBotApprove>;
type BotViews = ReturnType<typeof createBotViews>;
type BotOutside = ReturnType<typeof createBotOutside>;
type BotMenu = ReturnType<typeof createBotMenu>;
type BotMenuTap = ReturnType<typeof createBotMenuTap>;
type BotReviews = ReturnType<typeof createBotReviews>;
type BotWizard = ReturnType<typeof createBotWizard>;
type BotCardTap = ReturnType<typeof createBotCardTap>;
type BotRangePicture = ReturnType<typeof createBotRangePicture>;
type BotReopen = ReturnType<typeof createBotReopen>;

/** What createTelegramBot itself holds: the dependencies, the state its
 * modules share (a `let` is read through a getter, so always as it is now)
 * and the helpers that stay in it. */
export interface BotState {
  d: TelegramBotDependencies;
  nonce: () => string;
  reviewTtlMs: number;
  pollIntervalMs: number;
  pollTimeoutMs: number;
  followUpMaxMs: number;
  pending: Map<string, Pending>;
  running: Map<string, { label: string; startedAt: number }>;
  followed: Set<string>;
  answering: Map<string, number>;
  undos: Map<string, Undo>;
  listings: Map<number, TelegramListing>;
  tasks: Set<Promise<void>>;
  wizards: Map<number, Wizard>;
  prompts: Map<number, Prompt>;
  tpStates: Map<number, TpState>;
  addStates: Map<number, AddState>;
  readonly currentToken: string;
  readonly api: BotApi | undefined;
  readonly resumed: boolean;
  readonly stopSignal: AbortSignal | undefined;
  drawnRefs: Map<string, string>;
  readPositions: (wallet: string) => Promise<Position[]>;
  /** When a position of the last reads was read (ms); undefined: unknown. */
  readAtOf: (position: Position) => number | undefined;
  readBook: (chatId: number, wallet: string) => Promise<PositionBook>;
  listView: (chatId: number, mode: PickMode, page: number) => Promise<Screen>;
  readonly currentOwner: TelegramOwner | null;
}
/** The state, plus the helpers each module's factory (createBot*) adds. */
export interface BotContext extends BotState {
  // telegram-bot-screen.ts
  track: BotScreen["track"];
  audit: BotScreen["audit"];
  send: BotScreen["send"];
  edit: BotScreen["edit"];
  show: BotScreen["show"];
  drawOutcome: BotScreen["drawOutcome"];
  typing: BotScreen["typing"];
  editQuiet: BotScreen["editQuiet"];
  forget: BotScreen["forget"];
  dropPrompt: BotScreen["dropPrompt"];
  askFor: BotScreen["askFor"];
  answered: BotScreen["answered"];
  wrongAnswer: BotScreen["wrongAnswer"];
  answer: BotScreen["answer"];
  failure: BotScreen["failure"];
  tapsInHand: BotScreen["tapsInHand"];
  noteFreshScreen: BotScreen["noteFreshScreen"];
  fastTooSoon: BotScreen["fastTooSoon"];
  // telegram-bot-reads.ts
  refSecret: BotReads["refSecret"];
  positionRef: BotReads["positionRef"];
  commandRef: BotReads["commandRef"];
  prefsOf: BotReads["prefsOf"];
  savePrefsOf: BotReads["savePrefsOf"];
  prefsView: BotReads["prefsView"];
  applyTpslFee: BotReads["applyTpslFee"];
  keepOf: BotReads["keepOf"];
  sellKeepOf: BotReads["sellKeepOf"];
  gridHolding: BotReads["gridHolding"];
  keepShown: BotReads["keepShown"];
  volumeShown: BotReads["volumeShown"];
  openingShown: BotReads["openingShown"];
  fastOpenOn: BotReads["fastOpenOn"];
  stayPrefs: BotReads["stayPrefs"];
  withSymbols: BotReads["withSymbols"];
  poolInfo: BotReads["poolInfo"];
  tickers: BotReads["tickers"];
  warningsFor: BotReads["warningsFor"];
  capsOf: BotReads["capsOf"];
  capOf: BotReads["capOf"];
  listingStateOf: BotReads["listingStateOf"];
  listedNumber: BotReads["listedNumber"];
  locate: BotReads["locate"];
  runningLadders: BotReads["runningLadders"];
  outOf: BotReads["outOf"];
  resolvePosition: BotReads["resolvePosition"];
  busyFor: BotReads["busyFor"];
  pendingOf: BotReads["pendingOf"];
  rulesFor: BotReads["rulesFor"];
  noStopOf: BotReads["noStopOf"];
  statusText: BotReads["statusText"];
  checkLines: BotReads["checkLines"];
  attentionOf: BotReads["attentionOf"];
  automationsOn: BotReads["automationsOn"];
  planOperation: BotReads["planOperation"];
  balance: BotReads["balance"];
  // telegram-bot-prepare.ts
  usdcBalance: BotPrepare["usdcBalance"];
  prepare: BotPrepare["prepare"];
  register: BotPrepare["register"];
  fastTap: BotPrepare["fastTap"];
  replacePending: BotPrepare["replacePending"];
  discard: BotPrepare["discard"];
  sweep: BotPrepare["sweep"];
  // telegram-bot-write.ts
  writeCommand: BotWrite["writeCommand"];
  failureRows: BotWrite["failureRows"];
  operationsOf: BotWrite["operationsOf"];
  blockingOf: BotWrite["blockingOf"];
  writeBulk: BotWrite["writeBulk"];
  // telegram-bot-wallet-sweep.ts
  sweepStarts: BotWalletSweep["sweepStarts"];
  writeWalletSweep: BotWalletSweep["writeWalletSweep"];
  sweepCard: BotWalletSweep["sweepCard"];
  burnCallback: BotWalletSweep["burnCallback"];
  writeForcedSale: BotWalletSweep["writeForcedSale"];
  runWalletSweep: BotWalletSweep["runWalletSweep"];
  // telegram-bot-follow-up.ts
  resultButtons: BotFollowUp["resultButtons"];
  operationButtons: BotFollowUp["operationButtons"];
  executingHere: BotFollowUp["executingHere"];
  zapChildren: BotFollowUp["zapChildren"];
  resultExtras: BotFollowUp["resultExtras"];
  followUp: BotFollowUp["followUp"];
  closeHealedAttention: BotFollowUp["closeHealedAttention"];
  sweepHoldsQuiet: BotFollowUp["sweepHoldsQuiet"];
  // telegram-bot-approve.ts
  bulkWait: BotApprove["bulkWait"];
  runBulk: BotApprove["runBulk"];
  callback: BotApprove["callback"];
  runApproved: BotApprove["runApproved"];
  // telegram-bot-views.ts
  homeView: BotViews["homeView"];
  actionsView: BotViews["actionsView"];
  moreView: BotViews["moreView"];
  positionView: BotViews["positionView"];
  // telegram-bot-outside.ts
  outsideHome: BotOutside["outsideHome"];
  outsideView: BotOutside["outsideView"];
  sendPerformance: BotViews["sendPerformance"];
  performanceReading: BotViews["performanceReading"];
  tpslView: BotViews["tpslView"];
  followView: BotViews["followView"];
  tpStateFor: BotViews["tpStateFor"];
  addStateFor: BotViews["addStateFor"];
  addView: BotViews["addView"];
  drawTp: BotViews["drawTp"];
  locateCommand: BotViews["locateCommand"];
  // telegram-bot-menu.ts
  runMenu: BotMenu["runMenu"];
  // telegram-bot-menu-tap.ts
  dualOf: BotMenuTap["dualOf"];
  menuCallback: BotMenuTap["menuCallback"];
  // telegram-bot-reviews.ts
  reviewOpen: BotReviews["reviewOpen"];
  reviewResume: BotReviews["reviewResume"];
  reviewResumeRules: BotReviews["reviewResumeRules"];
  operationDetail: BotReviews["operationDetail"];
  replacedOpening: BotReviews["replacedOpening"];
  reviewResumeOperation: BotReviews["reviewResumeOperation"];
  reviewRemaining: BotReviews["reviewRemaining"];
  resolvedView: BotReviews["resolvedView"];
  reviewSlippage: BotReviews["reviewSlippage"];
  // telegram-bot-wizard.ts
  activeWizard: BotWizard["activeWizard"];
  endWizard: BotWizard["endWizard"];
  newWizard: BotWizard["newWizard"];
  widthError: BotWizard["widthError"];
  wizardView: BotWizard["wizardView"];
  goTo: BotWizard["goTo"];
  pasted: BotWizard["pasted"];
  promptAnswer: BotWizard["promptAnswer"];
  // telegram-bot-card-tap.ts
  cardTap: BotCardTap["cardTap"];
  // telegram-bot-range-picture.ts
  showPicture: BotRangePicture["showPicture"];
  dropPicture: BotRangePicture["dropPicture"];
  rangePictureTap: BotRangePicture["rangePictureTap"];
  // telegram-bot-reopen.ts
  reopening: BotReopen["reopening"];
  reopen: BotReopen["reopen"];
}
