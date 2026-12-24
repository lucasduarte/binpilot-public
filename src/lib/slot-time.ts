/** Mainnet's slot target since 2026-10-09 (it was 400 ms). Limits written as
 * a number of slots lasted half as long after that change, so a limit that
 * means a duration is written as one and converted here. */
export const SLOT_MS = 200;

/** Slots a duration takes at the target. Skipped and slower slots make the
 * real span a little longer (8% at 216 ms). Never a proof that a blockhash
 * expired: that one is counted in blocks. */
export const slotsIn = (ms: number) => Math.round(ms / SLOT_MS);

const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;

/** A price and an event this close are the same moment: the price a receipt
 * was valued at, or a quote that landed just after the balances were read. */
export const SAME_MOMENT_SLOTS = slotsIn(MINUTE_MS);
