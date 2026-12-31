import { PublicKey } from "@solana/web3.js";
import type { PositionHistoryRead } from "./position-story";
import { seriesRecord } from "./position-series";
import { presenceRecord } from "./range-presence";

/** `GET position-history/<position>`: what the bot recorded of one position
 * of the wallet, open or closed (in and out of the range, the result over
 * time). Store only: no network. */
export async function engineReadPositionHistory(
  wallet: string,
  rawPosition: string,
): Promise<PositionHistoryRead> {
  const position = new PublicKey(rawPosition).toBase58();
  const [presence, series] = await Promise.all([
    presenceRecord(wallet, position),
    seriesRecord(wallet, position),
  ]);
  return {
    presence: presence?.intervals ?? [],
    samples: series?.samples ?? [],
  };
}
