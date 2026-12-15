// Shared by the server (simulation rejection) and the panel (offering the
// close-and-reopen alternative), without pulling server modules into the UI.
export const COMPUTE_LIMIT_HINT =
  " A instrução excedeu o limite de 1.4M unidades de computação da Solana, mesmo no teto máximo, e não cabe em uma transação. Nada foi assinado. Em faixas largas, reduza a quantidade de bins ou encerre e abra uma nova posição.";
export const isComputeLimitError = (message: string) =>
  message.includes(COMPUTE_LIMIT_HINT.trim());
export const ONE_TRANSACTION_REBALANCE_MAX_BINS = 130;
/** How many blocks (transactions) a reshape of a range of `bins` takes when
 * each block holds at most `maxBins` (1 up to `maxBins`, the single
 * transaction of always). */
export const blockCount = (
  bins: number,
  maxBins = ONE_TRANSACTION_REBALANCE_MAX_BINS,
) =>
  !(Number.isSafeInteger(bins) && bins > 0) ? 0 : Math.ceil(bins / maxBins);
/** The blocks of a range: `blockCount` contiguous windows, bottom first, as
 * even as they can be (131 bins: 66 and 65; 260: two of 130). */
export function blockWindows(
  range: { minBin: number; maxBin: number },
  maxBins = ONE_TRANSACTION_REBALANCE_MAX_BINS,
): { minBin: number; maxBin: number }[] {
  const bins = range.maxBin - range.minBin + 1;
  const count = blockCount(bins, maxBins);
  if (!count) return [];
  const base = Math.floor(bins / count),
    extra = bins % count;
  const windows: { minBin: number; maxBin: number }[] = [];
  let minBin = range.minBin;
  for (let i = 0; i < count; i++) {
    // The larger windows first, at the bottom.
    const size = base + (i < extra ? 1 : 0);
    windows.push({ minBin, maxBin: minBin + size - 1 });
    minBin += size;
  }
  return windows;
}
