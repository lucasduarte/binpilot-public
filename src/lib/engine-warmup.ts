import { PublicKey } from "@solana/web3.js";
import { ALT_ADDRESS } from "./sdk";
import { network, rpc } from "./meteora";
import { lookupTable } from "./transaction-codec";
import { refreshJitoTipAccounts } from "./transaction-delivery";
import { jitoTipFloor } from "./jito-tip-floor";
import { runtimeSettings } from "./runtime-config";
import { warmCluster } from "./execution";

export type WarmUpDependencies = {
  cluster: () => Promise<unknown>;
  lookupTable: () => Promise<unknown>;
  tipAccounts: () => Promise<unknown>;
  tipFloor: () => Promise<unknown>;
  jito: () => boolean;
};
const defaults: WarmUpDependencies = {
  cluster: warmCluster,
  lookupTable: () => lookupTable(rpc(), new PublicKey(ALT_ADDRESS[network])),
  tipAccounts: () => refreshJitoTipAccounts(),
  tipFloor: () => jitoTipFloor(),
  jito: () => runtimeSettings().transactionTransport === "jito",
};

/** Engine start/unlock: open the connections and fill the caches the first
 * build would otherwise pay for (genesis check, Meteora ALT, Jito tip
 * accounts and floor). Best effort and parallel: never throws. */
export async function warmConnections(d: WarmUpDependencies = defaults) {
  let jito = false;
  try {
    jito = d.jito();
  } catch {
    /* settings unreadable: RPC reads only */
  }
  const reads = [
    d.cluster,
    d.lookupTable,
    ...(jito ? [d.tipAccounts, d.tipFloor] : []),
  ];
  const results = await Promise.allSettled(
    reads.map((read) => Promise.resolve().then(read)),
  );
  return results.filter((result) => result.status === "fulfilled").length;
}

const TIP_REFRESH_MS = 30 * 60_000;
/** Jito tip accounts refresh in the background (never on the build path). */
export function startTipAccountRefresh(d: WarmUpDependencies = defaults) {
  const timer = setInterval(() => {
    try {
      if (d.jito()) void d.tipAccounts();
    } catch {
      /* next interval */
    }
  }, TIP_REFRESH_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
