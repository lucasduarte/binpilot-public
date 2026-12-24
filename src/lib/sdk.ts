import { createRequire } from "node:module";
import { join } from "node:path";
// The SDK's ESM build imports an Anchor directory that Node cannot resolve.
// Use its officially exported CommonJS build without changing vendor files.
const loaded = createRequire(join(process.cwd(), "package.json"))(
  "@meteora-ag/dlmm",
);
const DLMM = loaded as typeof import("@meteora-ag/dlmm").default;
export default DLMM;
export const {
  getBaseFee,
  FEE_PRECISION,
  StrategyType,
  DEFAULT_BIN_PER_POSITION,
  MAX_BINS_PER_POSITION,
  MAX_RESIZE_LENGTH,
  MAX_ACTIVE_BIN_SLIPPAGE,
  deriveLbPairWithPresetParamWithIndexKey,
  LBCLMM_PROGRAM_IDS,
  deriveTokenBadge,
  createProgram,
  POSITION_BIN_DATA_SIZE,
  buildLiquidityStrategyParameters,
  getLiquidityStrategyParameterBuilder,
  RebalancePosition,
  ALT_ADDRESS,
  chunkDepositWithRebalanceEndpoint,
  getAndCapMaxActiveBinSlippage,
  deriveBinArray,
  getRebalanceBinArrayIndexesAndBitmapCoverage,
  MEMO_PROGRAM_ID,
  ClockLayout,
  wrapPosition,
  positionLbPairFilter,
  positionV2Filter,
  decodeAccount,
  BIN_ARRAY_FEE_BN,
  BIN_ARRAY_BITMAP_FEE_BN,
  toAmountIntoBins,
  toAmountsBothSideByStrategy,
  findBinsBelowMinimumLiquidity,
  resetUninvolvedLiquidityParams,
  isSupportLimitOrder,
  limitOrderFilter,
  limitOrderOwnerFilter,
} = loaded as typeof import("@meteora-ag/dlmm");
