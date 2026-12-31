import { SL_CHIPS, TP_CHIPS } from "./telegram-prefs";
import type { InlineButton } from "./telegram-api";

export {
  CALLBACK_DATA_LIMIT,
  MENU_LIST_MAX,
  WIDTH_CHIPS,
  MENU_STRATEGY_LABELS,
  PREFS_FIELDS,
  gridOnDraftCode,
  parseGridOnDraft,
  followDraftCode,
  parseFollowDraft,
  menuData,
  withoutFast,
  parseMenuData,
  isMenuWrite,
  isMenuRender,
  needsVault,
} from "./telegram-menu-codec";
export {
  ZAP_SELLS_ANYWAY,
  ZAP_SELLS_ANYWAY_USDC,
  transportLabel,
} from "./telegram-menu-common";
export {
  homeScreen,
  moreScreen,
  collapsedScreen,
  textScreen,
  worldGroups,
  worldTitle,
  poolsScreen,
} from "./telegram-menu-home";
export {
  KEEP_UNREADABLE_MARK,
  cardFootLine,
  KEEP_CHANGED,
  keepSides,
  keepToast,
  keepAlready,
  KEEP_CONFIRM_MS,
  KEEP_CONFIRM_GAP_MS,
  KEEP_CONFIRM,
  KEEP_UNREADABLE_TOAST,
  KEEP_FULL,
  keepGridHeld,
  keepResetToast,
  feesAboveSwitchLabel,
  feesAboveToast,
  feesAboveAlready,
  FEES_ABOVE_REARM_MS,
  FEES_ABOVE_JUST_OFF,
  DUAL_REARM_MS,
  dualJustOff,
  KEEP_PROTECTED,
} from "./telegram-menu-keep";
export {
  positionScreen,
  dualAutomationRows,
  dualShapeScreen,
  feesInRangeLabel,
  feesInRangeToast,
  feesInRangeReinvestToast,
  FEES_IN_RANGE_SAME,
  FEES_IN_RANGE_REINVEST_FIRST,
  feesInRangeScreen,
  entryScreen,
  entrySavedToast,
} from "./telegram-menu-position";
export {
  GRID_ON_REBUILD_PERCENT_CHOICES,
  GRID_ON_MINUTE_CHOICES,
  GRID_ON_HYSTERESIS_CHOICES,
  gridOnScreen,
  gridOnReviewScreen,
  gridOnDoneScreen,
} from "./telegram-menu-grid";
export {
  positionBack,
  menuOnly,
  reshapeScreen,
  USD_ADD_CHOICES,
  usdAddChoices,
  spendableUsd,
  maxChipUsd,
  addScreen,
} from "./telegram-menu-reshape";
export {
  selectionBelowCost,
  selectionText,
  selectionTrailingLines,
  selectionEmpty,
  SELECTION_EMPTY,
  timeExitWith,
  timeExitRows,
  selectionTimeDue,
  trailingWith,
  tpslScreen,
  appliedScreen,
} from "./telegram-menu-tpsl";
export {
  followGapChoices,
  followLimitsToEnable,
  followGuardsLine,
  FOLLOW_LIMITS_REFUSED,
  followScreen,
  followOffScreen,
  pausedRules,
  resultKeyboard,
  expiredScreen,
} from "./telegram-menu-follow";
export {
  notificationKeyboard,
  sweepForceKeyboard,
  ladderNoticeKeyboard,
  attentionKeyboard,
  openingEndedKeyboard,
  attentionFooter,
  resolveConsequence,
  resolveConfirmScreen,
  ARMING_MARK,
  resolvedScreen,
  closedNotificationKeyboard,
  cardKeyboard,
  digestKeyboard,
  actionsScreen,
  bulkKeyboard,
  bulkProgressText,
} from "./telegram-menu-notify";
export {
  REALIZABLE_DEFAULT_HELP,
  TPSL_FEE_LABEL,
  TPSL_FEE_HELP,
  TPSL_FEE_HELP_PROTECTIVE,
  TPSL_FEE_APPLY_LABEL,
  tpslFeeText,
  TRAILING_DEFAULT_HELP,
  FEES_ABOVE_DEFAULT_LABEL,
  FEES_ABOVE_DEFAULT_HELP,
  FEES_ABOVE_OFF_HERE,
  TOKENS_STAY,
  tokensStayLine,
  AUTO_SWEEP_WARNING,
  KEEP_LIST_WALLET,
  KEEP_LIST_BROKEN,
  keepListLines,
  volumeAlertLine,
  applyVolumeAlertChip,
  isVolumeAlertField,
  prefsScreen,
} from "./telegram-menu-prefs";
export {
  FAST_OPEN_BOT_HELP,
  FAST_ACTIONS_LINE,
  FAST_CARD_MARK,
  FAST_SETTLE_MS,
  FAST_TOO_SOON,
  INSTANT_TAPS,
  isInstantTap,
  INSTANT_TOO_SOON,
  REVIEW_TOO_SOON,
  FAST_ACTIONS_BULK_LINE,
  openingSettingsLines,
  entryLimitLines,
  applyOpeningChip,
  prefsChipError,
  applyPrefsChip,
  prefsSectionOf,
} from "./telegram-menu-prefs-chips";
export {
  dailySummaryScreen,
  TOKEN_POOL_LIMIT,
  openPromptScreen,
  maxZapAmountSol,
  zapAmountError,
  amountChoices,
  spendableSol,
  maxChipSol,
  parseWidthPercent,
  maxWidthPercent,
  widthChoices,
  openRangeLine,
  tokenPoolsScreen,
  DEFAULT_OPEN_FOLLOW,
  nextOpenFollow,
  wizardTrail,
  repeatLabel,
  defaultLabel,
  wizardScreen,
} from "./telegram-menu-open";
export {
  ageText,
  OPS_PAGE_SIZE,
  operationCancellable,
  operationPartlyDone,
  operationReviewable,
  RESHAPE_EPISODE_AUTOMATIONS_LINE,
  reshapeEpisodeReviewLines,
  reshapeEpisodeCostLine,
  reshapeEpisodeResumeLines,
  operationResumable,
  needsAttention,
  blockingOperation,
  operationGroups,
  operationAction,
  operationPair,
  operationReason,
  RESOLVE_LABEL,
  operationKeyboard,
  operationDetailScreen,
  replacedOpeningScreen,
  operationsView,
  operationsScreen,
} from "./telegram-menu-ops";
export type {
  PickMode,
  TrailField,
  ListMode,
  PrefsSection,
  PrefsField,
  MenuAction,
  FollowField,
  GridOnDraft,
  MenuTap,
} from "./telegram-menu-codec";
export type { HomeData } from "./telegram-menu-home";
export type {
  PositionSection,
  PositionsAround,
} from "./telegram-menu-position";
export type { TpSlSelection } from "./telegram-menu-tpsl";
export type { KeepShown } from "./telegram-menu-prefs";
export type {
  DailySummary,
  TokenCard,
  WizardStep,
  OpenFollowTrigger,
  OpenSelection,
} from "./telegram-menu-open";
export type { LatestBySubject, OperationButtons } from "./telegram-menu-ops";

/** Telegram inline menu: pure screen builders (data → text + keyboard) and
 * the callback_data codec. Callback data only carries navigation tokens,
 * refs (HMAC of a position or operation for this chat, or a wizard/undo
 * nonce) and indexes into the fixed chip sets; the bot resolves every ref on
 * its side and never trusts it. */

export type Screen = { text: string; keyboard: InlineButton[][] };
export { TP_CHIPS, SL_CHIPS };

/** Every callback_data of a screen (tests: ≤ 64 bytes, decodable). */
export const screenData = (screen: Screen) =>
  screen.keyboard.flat().map((b) => b.callback_data);
