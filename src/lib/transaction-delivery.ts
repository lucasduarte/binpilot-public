import { createHash, randomInt } from "node:crypto";
import {
  Connection,
  VersionedTransaction,
  SystemProgram,
  PublicKey,
  type Message,
  type MessageCompiledInstruction,
  type SendOptions,
  type VersionedMessage,
} from "@solana/web3.js";
import bs58 from "bs58";
import {
  backupRpcUrls,
  deliveryTuning,
  runtimeSettings,
  serverEnv,
} from "./runtime-config";
import type { Operation, OperationInput } from "./types";
import { jupiterFetch } from "./jupiter-budget";
import { jitoScheduler } from "./transaction-scheduler";
import { scheduledRpcFetch } from "./rpc-scheduler";
import { chooseJitoTip, jitoTipFloor } from "./jito-tip-floor";
import { logSwallowed } from "./diagnostic-log";
type DeliveryHooks = {
  beforeSend?: () => Promise<void>;
  onQueue?: (milliseconds: number) => void;
  onJitoMode?: (multiRegion: boolean) => void;
  onFirstAccept?: (via: "jito" | "rpc", elapsedMs: number) => void;
  /** Observation only. A valid RPC acknowledgement already released the caller. */
  onLateBundleId?: (id: string) => void;
};
type Delivery = NonNullable<Operation["delivery"]>;
/** Thrown by a non-blocking provider read when a send holds the slot. */
export class ProviderBusy extends Error {}

// Helius Sender (https://sender.helius-rpc.com/fast). Tip accounts, tier
// minimums and send options follow helius-labs/helius-sdk (MIT) types.ts and
// sendViaSender.ts; see THIRD_PARTY_NOTICES.md.
export const SENDER_URL = "https://sender.helius-rpc.com";
export const senderTipAccounts = [
  "4ACfpUFoaSD9bfPdeu6DBt89gB6ENTeHBXCAi87NhDEE",
  "D2L6yPZ2FmmmTKPgzaMKdhu6EWZcTpLy1Vhx8uvZe7NZ",
  "9bnz4RShgq1hAnLnZbP8kbgBg1kEmcJBYQq3gQbmnSta",
  "5VY91ws6B2hMmBFRsXkoAAdsPHBJwRfBht4DXox3xkwn",
  "2nyhqdwKcJZR2vcqCyrYsaPVdAnFoJjiksCXJ7hfEYgD",
  "2q5pghRs6arqVjRvT5gfgWfWcHWmw1ZuCzphgd5KfWGJ",
  "wyvPkWjVZz1M8fHQnMMCDTQDbkManefNNhweYk5WkcF",
  "3KCKozbAaF75qEU33jtzozcJ29yJuaLJTy2jFdzUY8bT",
  "4vieeGHPYPG2MmyPRcYjdiDmmhN3ww7hsFNap8pVN3Ey",
  "4TQLFNWK8AovT1gFvda5jfw2oJeRMKEmw7aH6MGBJ3or",
];
export function senderEndpoint(swqosOnly: boolean) {
  return `${SENDER_URL}/fast${swqosOnly ? "?swqos_only=true" : ""}`;
}
// /ping keeps the TLS connection warm only while operations are being sent:
// every Sender send extends the window; an idle window stops the timer.
const SENDER_PING_MS = 30000;
const SENDER_WARM_WINDOW_MS = 90000;
let senderWarm: {
  timer: ReturnType<typeof setInterval>;
  until: number;
} | null = null;
export function keepSenderWarm(now = Date.now()) {
  if (senderWarm) {
    senderWarm.until = now + SENDER_WARM_WINDOW_MS;
    return;
  }
  const state = {
    until: now + SENDER_WARM_WINDOW_MS,
    timer: setInterval(() => {
      if (Date.now() > state.until) {
        stopSenderWarm();
        return;
      }
      void fetch(`${SENDER_URL}/ping`, { signal: AbortSignal.timeout(3000) })
        .then((response) => response.body?.cancel())
        .catch(() => {});
    }, SENDER_PING_MS),
  };
  state.timer.unref?.();
  senderWarm = state;
}
export function stopSenderWarm() {
  if (senderWarm) clearInterval(senderWarm.timer);
  senderWarm = null;
}
export function senderWarmActive() {
  return !!senderWarm;
}

export const jupiterTipAccounts = [
  "GGztQqQ6pCPaJQnNpXBgELr5cs3WwDakRbh1iEMzjgSJ",
  "2MFoS3MPtvyQ4Wh4M9pdfPjz6UhVoNbFbGJAskCPCj3h",
  "BQ72nSv9f3PRyRKCBnHLVrerrv37CYTHm5h3s9VSGQDV",
  "6U91aKa8pmMxkJwBCfPTmUEfZi6dHe7DcFq2ALvB2tbB",
  "4xDsmeTWPNjgSVSS1VTfzFq3iHZhp77ffPkAmkZkdu71",
  "CapuXNQoDviLvU1PxFiizLgPNQCxrsag1uMeyk6zLVps",
  "9nnLbotNTcUhvbrsA6Mdkx45Sm82G35zo28AqUvjExn8",
  "6LXutJvKUw8Q5ue2gCgKHQdAN4suWW8awzFVC6XCguFx",
  "HFqp6ErWHY6Uzhj8rFyjYuDya2mXUpYEk8VW75K9PSiY",
  "DSN3j1ykL3obAVNv7ZX49VsFCPe4LqzxHnmtLiPwY6xg",
  "69yhtoJR4JYPPABZcSNkzuqbaFbwHsCkja1sP1Q2aVT5",
  "HU23r7UoZbqTUuh3vA7emAGztFtqwTeVips789vqxxBw",
  "3LoAYHuSd7Gh8d7RTFnhvYtiTiefdZ5ByamU42vkzd76",
  "3CgvbiM3op4vjrrjH2zcrQUwsqh5veNVRjFCB9N6sRoD",
  "GP8StUXNYSZjPikyRsvkTbvRV1GBxMErb59cpeCJnDf1",
  "7iWnBRRhBCiNXXPhqiGzvvBkKrvFSWqqmxRyu9VyYBxE",
];
export function jitoEndpoint(region: string = "mainnet") {
  if (!["mainnet", "ny", "amsterdam", "frankfurt", "tokyo"].includes(region))
    throw new Error("Região Jito inválida.");
  return `https://${region === "mainnet" ? "mainnet" : `${region}.mainnet`}.block-engine.jito.wtf/api/v1/bundles`;
}
const JUPITER_RPC = "https://solana.mainnet.jup.ag";
// Only one active credential at a time. Remember a digest, never the API key.
let jupiterBackoff: { key: string; until: number } | undefined;

async function jsonRpc(
  url: string,
  method: string,
  params: unknown[],
  headers: Record<string, string> = {},
  hooks: DeliveryHooks = {},
  options: {
    nonBlocking?: boolean;
    protective?: boolean;
    queueSignal?: AbortSignal;
    timeoutMs?: number;
  } = {},
) {
  const scheduler = new URL(url).hostname.endsWith(".block-engine.jito.wtf")
    ? jitoScheduler(url)
    : undefined;
  if (scheduler && options.nonBlocking) {
    if (!scheduler.tryAcquire())
      throw new ProviderBusy("Provedor ocupado com envios.");
  } else if (scheduler) {
    const elapsed =
      options.queueSignal && scheduler.tryAcquire()
        ? 0
        : await scheduler.acquire(options.queueSignal);
    options.queueSignal?.throwIfAborted();
    hooks.onQueue?.(elapsed);
  }
  // Cancellation and grants are checked after waiting for a shared send slot.
  await hooks.beforeSend?.();
  const submission = url === JUPITER_RPC;
  const credential = submission
    ? createHash("sha256").update(headers["x-api-key"]).digest("hex")
    : undefined;
  if (
    credential &&
    jupiterBackoff?.key === credential &&
    jupiterBackoff.until > Date.now()
  )
    throw new ProviderBusy(
      "Jupiter ocupada (HTTP 429). Aguardando a próxima janela de envio.",
    );
  let response: Response;
  try {
    const init: RequestInit = {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
    };
    // Account for RPC traffic in the shared API quota. A signed POST is never
    // retried inside fetch: cancellation and chain status must be checked first.
    response = submission
      ? await jupiterFetch(
          url,
          { ...init, redirect: "error" },
          {
            origin: options.protective ? "protective-exit" : "submission",
            signedSubmission: true,
          },
        )
      : await fetch(url, init);
  } catch {
    throw new Error(
      "Provedor de envio indisponível. A assinatura será conferida antes de tentar novamente.",
    );
  }
  if (credential && !response.ok) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 429) {
      const retry = response.headers.get("retry-after");
      const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
      const now = Date.now();
      const delay =
        retry && Number.isFinite(Number(retry))
          ? Number(retry) * 1000
          : retry && Number.isFinite(Date.parse(retry))
            ? Date.parse(retry) - now
            : reset > now
              ? reset - now
              : 1000;
      const until = now + Math.max(250, Math.min(60_000, delay));
      jupiterBackoff = {
        key: credential,
        until: Math.max(
          until,
          jupiterBackoff?.key === credential ? jupiterBackoff.until : 0,
        ),
      };
    }
    // Never copy a provider body into a log for authenticated submissions.
    throw new Error(
      response.status === 403
        ? "Jupiter recusou a chave (HTTP 403). Autorize solana.mainnet.jup.ag nas permissões da chave."
        : `Jupiter indisponível (HTTP ${response.status}). A assinatura será conferida antes de tentar novamente.`,
    );
  }
  if (response.status === 429 && scheduler) {
    const retryAfter = response.headers.get("retry-after");
    const seconds = Number(retryAfter);
    scheduler.coolDown(
      retryAfter && Number.isFinite(seconds) ? seconds * 1000 : 2000,
    );
  }
  if (!response.ok) {
    // The message stays as it was (other code classifies it); the host and the
    // start of the provider's answer ride along for the error log only.
    const providerBody = await response
      .text()
      .then((text) => text.slice(0, 300))
      .catch(() => "");
    throw Object.assign(
      new Error(`Provedor indisponível (HTTP ${response.status}).`),
      { providerHost: new URL(url).hostname, providerBody },
    );
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(
      "Resposta inválida do provedor de envio. Conferindo as assinaturas originais.",
    );
  }
  if (body.error) {
    const error = new Error(
      `Provedor recusou ${method} (código ${Number(body.error.code)}).`,
    ) as Error & { code: number };
    error.code = Number(body.error.code);
    throw error;
  }
  return body.result;
}
/** Configured delivery with the fixed tip (no network read). */
export function deliverySettings(network: string): Delivery {
  const settings = runtimeSettings();
  if (network !== "mainnet-beta" && settings.transactionTransport !== "rpc")
    throw new Error("Jito/Jupiter/Sender exigem mainnet.");
  if (settings.transactionTransport === "jupiter" && !settings.jupiterApiKey)
    throw new Error("Configure a chave Jupiter.");
  return {
    transport: settings.transactionTransport,
    ...(settings.transactionTransport === "jupiter"
      ? { jupiterSubmission: "rpc-v2" as const }
      : {}),
    tipLamports:
      settings.transactionTransport === "jito"
        ? settings.jitoTipLamports
        : settings.transactionTransport === "sender"
          ? deliveryTuning().senderTipLamports
          : 0,
    jitoRegion: settings.jitoRegion,
  };
}
/** Delivery for a new plan. Jito tips follow the landed-tip floor:
 * min(cap, max(configured tip, chosen percentile)), or the configured tip
 * when the floor is unavailable (2s timeout, 10s cache) or dynamic is off.
 * The value is fixed in the reviewed transactions; a renewal after a lost
 * auction may raise a dynamic tip up to its approved cap (renewalTip). */
export async function resolveDeliverySettings(
  network: string,
  floor: typeof jitoTipFloor = jitoTipFloor,
  pinned?: Operation["delivery"],
  vault?: { input: OperationInput; wallet: string; endpoint: string },
): Promise<Delivery> {
  const delivery = deliverySettings(network);
  const tuning = deliveryTuning();
  // A rebuild of an already reviewed plan keeps the reviewed tip while the
  // transport/region still match and the tip remains inside the settings.
  if (
    pinned &&
    pinned.transport === delivery.transport &&
    pinned.jupiterSubmission === delivery.jupiterSubmission &&
    pinned.jitoRegion === delivery.jitoRegion &&
    (delivery.transport === "jito"
      ? pinned.tipLamports >=
          Math.min(delivery.tipLamports, tuning.jitoTipMaxLamports) &&
        pinned.tipLamports <= tuning.jitoTipMaxLamports
      : pinned.tipLamports === delivery.tipLamports)
  ) {
    const kept = structuredClone(pinned);
    // A lowered setting also lowers what a renewal of the rebuild may reach.
    if (kept.tipCapLamports !== undefined)
      kept.tipCapLamports = Math.min(
        kept.tipCapLamports,
        tuning.jitoTipMaxLamports,
      );
    return kept;
  }
  if (delivery.transport === "jito") {
    const quote = {
      floor: tuning.jitoTipPercentile === "fixed" ? undefined : await floor(),
      percentile: tuning.jitoTipPercentile,
      minimum: delivery.tipLamports,
      cap: tuning.jitoTipMaxLamports,
    };
    let choice = chooseJitoTip(quote);
    if (
      !pinned &&
      vault?.input.action === "reshape" &&
      quote.floor &&
      quote.percentile !== "p50" &&
      quote.percentile !== "ultra" &&
      choice.lamports > quote.minimum &&
      tuning.jitoRpcFanout &&
      serverEnv().BINPILOT_JITO_ADAPTIVE === "on"
    ) {
      try {
        const { adaptiveTip } = await import("./jito-adaptive");
        const adjusted = adaptiveTip(quote, choice, {
          ...vault,
          network,
          region: delivery.jitoRegion,
          multiRegion: tuning.jitoMultiRegion,
        });
        if (adjusted && adjusted.lamports < choice.lamports) {
          delivery.tipAdaptiveFromLamports = choice.lamports;
          choice = adjusted;
        }
      } catch (error) {
        // History is optional. Never postpone or refuse a conventional quote.
        logSwallowed("transaction-delivery:adaptiveTip", error);
      }
    }
    delivery.tipLamports = choice.lamports;
    delivery.tipSource = choice.source;
    // Dynamic tips are approved "up to the cap": renewals may raise them.
    if (choice.source !== "fixed")
      delivery.tipCapLamports = tuning.jitoTipMaxLamports;
    if (choice.capped) delivery.tipCapped = true;
  } else if (delivery.tipLamports) delivery.tipSource = "fixed";
  return delivery;
}
/** Tip for a renewal after a lost auction: min(cap, max(previous × 1.5,
 * current market choice)). The cap is the approved one, never above the
 * current setting. Undefined when the tip is not dynamic or would not rise. */
export async function renewalTip(
  delivery: Operation["delivery"],
  floor: typeof jitoTipFloor = jitoTipFloor,
): Promise<{ lamports: number; capped: boolean } | undefined> {
  if (delivery?.transport !== "jito" || !delivery.tipCapLamports) return;
  const tuning = deliveryTuning();
  if (tuning.jitoTipPercentile === "fixed") return;
  const cap = Math.min(delivery.tipCapLamports, tuning.jitoTipMaxLamports);
  const choice = chooseJitoTip({
    floor: await floor(),
    percentile: tuning.jitoTipPercentile,
    minimum: runtimeSettings().jitoTipLamports,
    cap,
  });
  const wanted = Math.max(
    Math.ceil(delivery.tipLamports * 1.5),
    choice.lamports,
  );
  const lamports = Math.min(cap, wanted);
  if (lamports <= delivery.tipLamports) return;
  return { lamports, capped: wanted > cap };
}
/** Upper bound of the per-transaction tip before a plan exists (previews
 * and cost gates): a dynamic Jito tip may reach its cap. */
export function estimatedTipLamports() {
  const settings = runtimeSettings();
  const tuning = deliveryTuning();
  switch (settings.transactionTransport) {
    case "jito":
      return tuning.jitoTipPercentile === "fixed"
        ? settings.jitoTipLamports
        : tuning.jitoTipMaxLamports;
    case "sender":
      return tuning.senderTipLamports;
    default:
      return 0;
  }
}
// The 8 official Jito mainnet tip accounts (docs.jito.wtf, getTipAccounts).
// They are the allowlist: a provider answer can only narrow this set, never
// add an address, and building a transaction never waits for that answer.
export const jitoTipAccounts = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
];
const officialJito = new Set(jitoTipAccounts);
export const isJitoTipAccount = (address: string) => officialJito.has(address);
const TIP_REFRESH_MS = 30 * 60_000;
const TIP_RETRY_MS = 60_000;
const tipState: {
  accounts: string[];
  nextAt: number;
  pending?: Promise<void>;
} = { accounts: jitoTipAccounts, nextAt: 0 };
/** Accounts used for new tips: the official list, narrowed by the latest
 * successful getTipAccounts answer. */
export const activeJitoTipAccounts = () => [...tipState.accounts];
/** Background refresh (engine warm-up and timer only). Uses a non-primary
 * region with a non-blocking slot, so it never delays or fails a send or a
 * build; any failure keeps the current list. */
export function refreshJitoTipAccounts(now = Date.now()) {
  if (tipState.pending) return tipState.pending;
  if (now < tipState.nextAt) return Promise.resolve();
  let primary = "mainnet";
  try {
    primary = runtimeSettings().jitoRegion;
  } catch {
    /* settings unreadable: any region answers the same list */
  }
  const region = JITO_REGIONS.find((r) => r !== primary) ?? "mainnet";
  const pending = (async () => {
    try {
      const result = await jsonRpc(
        jitoMethodUrl(region, "getTipAccounts"),
        "getTipAccounts",
        [],
        {},
        {},
        { nonBlocking: true },
      );
      const listed = new Set(
        Array.isArray(result)
          ? result.filter((a): a is string => typeof a === "string")
          : [],
      );
      const accounts = jitoTipAccounts.filter((a) => listed.has(a));
      if (accounts.length) tipState.accounts = accounts;
      tipState.nextAt =
        Date.now() + (accounts.length ? TIP_REFRESH_MS : TIP_RETRY_MS);
    } catch (error) {
      logSwallowed("transaction-delivery:refreshJitoTipAccounts", error);
      tipState.nextAt = Date.now() + TIP_RETRY_MS;
    } finally {
      tipState.pending = undefined;
    }
  })();
  tipState.pending = pending;
  return pending;
}
/** Tests only: back to the embedded list. */
export function resetJitoTipAccounts() {
  tipState.accounts = jitoTipAccounts;
  tipState.nextAt = 0;
  tipState.pending = undefined;
}
export async function deliveryTip(delivery: Delivery, payer: PublicKey) {
  if (delivery.jupiterSubmission === "rpc-v2" && delivery.tipLamports !== 0)
    throw new Error("O RPC da Jupiter não admite gorjeta.");
  if (!delivery.tipLamports) return undefined;
  const accounts =
    delivery.transport === "sender"
      ? senderTipAccounts
      : delivery.transport === "jito"
        ? tipState.accounts
        : jupiterTipAccounts;
  return SystemProgram.transfer({
    fromPubkey: payer,
    toPubkey: new PublicKey(accounts[randomInt(accounts.length)]),
    lamports: delivery.tipLamports,
  });
}
const SYSTEM_PROGRAM = SystemProgram.programId.toBase58();
/** Lamports of a SystemProgram.transfer from the fee payer to an official
 * Jito tip account, or undefined for any other instruction. Accounts must be
 * static keys (a lookup-table entry cannot be checked here). */
export function jitoTipTransfer(
  message: VersionedMessage,
  ix: MessageCompiledInstruction,
) {
  const keys = message.staticAccountKeys;
  const data = Buffer.from(ix.data);
  if (
    keys[ix.programIdIndex]?.toBase58() !== SYSTEM_PROGRAM ||
    data.length !== 12 ||
    data.readUInt32LE(0) !== 2 ||
    ix.accountKeyIndexes.length !== 2 ||
    ix.accountKeyIndexes[0] !== 0 ||
    ix.accountKeyIndexes[1] >= keys.length ||
    !isJitoTipAccount(keys[ix.accountKeyIndexes[1]].toBase58())
  )
    return undefined;
  return data.readBigUInt64LE(4);
}
/** Rewrites the trailing Jito tip of an unsigned message in place (same
 * accounts and size; only the transfer amount changes). False when the last
 * instruction is not a tip of exactly `from` lamports. */
export function rewriteJitoTip(
  message: VersionedMessage,
  from: number,
  to: number,
) {
  const ix = message.compiledInstructions.at(-1);
  if (!ix || jitoTipTransfer(message, ix) !== BigInt(from)) return false;
  const data = Buffer.from(ix.data);
  data.writeBigUInt64LE(BigInt(to), 4);
  // Legacy messages expose compiledInstructions as a computed copy.
  if (message.version === "legacy")
    (message as Message).instructions.at(-1)!.data = bs58.encode(data);
  else ix.data = data;
  return true;
}
export async function simulateDeliveryBundle(
  transactions: string[],
  options: {
    verifySignatures?: boolean;
    minContextSlot?: number;
    timeoutMs?: number;
  } = {},
) {
  const url = runtimeSettings().bundleSimulationRpc;
  if (!url || transactions.length < 2) return null;
  try {
    const result = await jsonRpc(
      url,
      "simulateBundle",
      [
        { encodedTransactions: transactions },
        {
          transactionEncoding: "base64",
          // Never the bare word: the provider refuses it (-32602).
          simulationBank: { commitment: { commitment: "confirmed" } },
          skipSigVerify: options.verifySignatures === false,
          replaceRecentBlockhash: false,
          preExecutionAccountsConfigs: transactions.map(() => null),
          postExecutionAccountsConfigs: transactions.map(() => null),
        },
      ],
      {},
      {},
      options.timeoutMs
        ? {
            timeoutMs: options.timeoutMs,
            queueSignal: AbortSignal.timeout(options.timeoutMs),
          }
        : {},
    );
    const value = result?.value ?? result;
    const slot = Number(result?.context?.slot ?? value?.context?.slot);
    if (
      options.minContextSlot &&
      (!Number.isSafeInteger(slot) || slot < options.minContextSlot)
    )
      return null; // This provider cannot prove a bank at/after the predecessor.
    if (
      value?.summary !== "succeeded" ||
      !Array.isArray(value.transactionResults) ||
      value.transactionResults.length !== transactions.length ||
      value.transactionResults.some((tx: { err?: unknown }) => tx.err !== null)
    )
      throw new Error(
        "O lote Jito não passou na simulação sequencial. Nenhuma transação foi enviada.",
      );
    return (
      value.transactionResults as { err: null; unitsConsumed?: number }[]
    ).map((entry) => ({
      ...entry,
      slot: Number.isSafeInteger(slot) ? slot : undefined,
    }));
  } catch (error) {
    if ((error as { code?: number }).code === -32601) return null;
    throw error;
  }
}
// Every Jito region forwards to the leader; the 1 req/s limit is per region,
// so the same bundle also goes to the other regions without waiting in their
// queues (a busy region is skipped). The bundle id is the same everywhere.
const JITO_REGIONS = ["mainnet", "ny", "amsterdam", "frankfurt", "tokyo"];
const validBundleId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-f\d]{64}$/i.test(id);
/** First valid bundle id among sends that never reject, or undefined once
 * all have answered without one. The bytes already left with each request:
 * waiting for the slowest region would only hold the worker. */
function firstBundleId(sends: Promise<unknown>[]) {
  return new Promise<string | undefined>((resolve) => {
    let left = sends.length;
    for (const send of sends)
      void send.then((value) => {
        if (validBundleId(value)) resolve(value);
        else if (--left === 0) resolve(undefined);
      });
  });
}
/** A region's answer that the bundle (or one of its transactions) was
 * already processed: it came in through another region. */
export const alreadyProcessed = (error: unknown) =>
  /already processed/i.test(
    String((error as { providerBody?: unknown } | null)?.providerBody ?? ""),
  );

function sendBundleToRegions(
  transactions: string[],
  delivery: NonNullable<Operation["delivery"]>,
  hooks: DeliveryHooks,
) {
  const started = performance.now();
  // Only the primary can be queued. The signal is never passed to fetch:
  // a request that has already left the queue can still return a bundle id.
  const waiting = new AbortController();
  const accepted = (via: "jito" | "rpc") => {
    if (waiting.signal.aborted) return;
    const elapsed = Math.round(performance.now() - started);
    waiting.abort();
    hooks.onFirstAccept?.(via, elapsed);
  };
  const params = [transactions, { encoding: "base64" }];
  let multiRegion = true;
  try {
    multiRegion = deliveryTuning().jitoMultiRegion;
  } catch {
    /* settings unreadable: keep the default */
  }
  hooks.onJitoMode?.(multiRegion);
  const extra = (multiRegion ? JITO_REGIONS : [])
    .filter((region) => region !== (delivery.jitoRegion ?? "mainnet"))
    .map((region) =>
      jsonRpc(jitoEndpoint(region), "sendBundle", params, {}, hooks, {
        nonBlocking: true,
      }).catch(
        (error) => (
          error instanceof ProviderBusy ||
            alreadyProcessed(error) ||
            logSwallowed("transaction-delivery:sendBundleToRegions", error, {
              region,
              ...(error as { providerHost?: string; providerBody?: string }),
            }),
          undefined
        ),
      ),
    );
  const primary = jsonRpc(
    jitoEndpoint(delivery.jitoRegion),
    "sendBundle",
    params,
    {},
    hooks,
    { queueSignal: waiting.signal },
  ).catch((error: unknown) => error);
  // The first region with an id answers; the others go on in the background
  // (their failures are already handled above).
  const id = firstBundleId([primary, ...extra]).then(async (id) => {
    if (id) {
      accepted("jito");
      return id;
    }
    const failure = await primary;
    if (failure instanceof Error) throw failure;
    throw new Error(
      "Resposta Jito desconhecida. Conferindo as assinaturas na rede.",
    );
  });
  return { id, accepted };
}
export async function sendDeliveryBundle(
  transactions: string[],
  delivery: NonNullable<Operation["delivery"]>,
  hooks: DeliveryHooks = {},
) {
  if (transactions.length < 1 || transactions.length > 5)
    throw new Error("Um bundle aceita de 1 a 5 transações.");
  return sendBundleToRegions(transactions, delivery, hooks).id;
}
export async function sendDeliveryTransaction(
  encoded: string,
  expectedSignature: string,
  connection: Connection,
  delivery: Operation["delivery"],
  simulationSlot?: number,
  hooks: DeliveryHooks = {},
  options: { parallelRpc?: boolean; protective?: boolean } = {},
): Promise<string | undefined> {
  if (delivery?.transport === "jito") {
    if (!options.parallelRpc)
      return sendDeliveryBundle([encoded], delivery, hooks);
    // Same signed bytes through Jito and the RPC: whichever path reaches the
    // leader first lands it; the shared signature makes a double landing
    // impossible. The first acceptance cancels only unsent queue work.
    // A refusal on one path still leaves the other path eligible.
    const send = sendBundleToRegions([encoded], delivery, hooks);
    let readyId: string | undefined;
    const bundle = send.id.then(
      (id) => {
        readyId = id;
        return { id };
      },
      (error: unknown) => ({ error }),
    );
    const direct = (async () => {
      await hooks.beforeSend?.();
      return broadcastRaw(
        Buffer.from(encoded, "base64"),
        expectedSignature,
        connection,
        {
          skipPreflight: true,
          preflightCommitment: "confirmed",
          maxRetries: 0,
        },
      );
    })().then(
      (signature) => {
        if (!validSignature(signature, expectedSignature)) return false;
        send.accepted("rpc");
        return true;
      },
      () => false,
    );
    const first = await Promise.race([bundle, direct]);
    if (first === true) {
      // Neither a timer nor a late provider failure should hold confirmation.
      // The signed bytes have already been accepted. Keep any eventual id
      // for diagnostics on this signature, never as a reason to send again.
      if (readyId) return readyId;
      const report = hooks.onLateBundleId;
      if (report)
        void bundle
          .then((result) => {
            if ("id" in result) return report(result.id);
          })
          .catch((error) => logSwallowed("transaction-delivery:lateId", error));
      return undefined;
    }
    // One path failed: the other one decides.
    if (first === false) {
      const settled = await bundle;
      if ("id" in settled) return settled.id;
      throw settled.error;
    }
    if ("id" in first) return first.id;
    if (await direct) return undefined;
    throw first.error;
  }
  // The standard RPC accepts legacy signed plans as-is, including an
  // already authorized tip. Never rebuild or strip a pending signature.
  if (delivery?.transport === "jupiter") {
    if (delivery.jupiterSubmission === "rpc-v2" && delivery.tipLamports !== 0)
      throw new Error("O RPC da Jupiter não admite gorjeta.");
    if (!Number.isSafeInteger(simulationSlot) || !(simulationSlot! > 0)) {
      // A migrated record may have no simulation slot. The endpoint ignores
      // skipPreflight=false, so fail closed before any broadcast.
      const simulation = await connection.simulateTransaction(
        VersionedTransaction.deserialize(Buffer.from(encoded, "base64")),
        { sigVerify: true, commitment: "confirmed" },
      );
      if (simulation.value.err !== null || !(simulation.context.slot > 0))
        throw new Error(
          "A simulação recusou a transação antes do envio pela Jupiter.",
        );
    }
  }
  await hooks.beforeSend?.();
  let signature: unknown;
  if (delivery?.transport === "jupiter") {
    const apiKey = runtimeSettings().jupiterApiKey;
    if (!apiKey) throw new Error("Configure a chave Jupiter.");
    signature = await jsonRpc(
      JUPITER_RPC,
      "sendTransaction",
      [encoded, { encoding: "base64" }],
      { "x-api-key": apiKey },
      {},
      { protective: options.protective },
    );
  } else if (delivery?.transport === "sender") {
    keepSenderWarm();
    signature = await jsonRpc(
      senderEndpoint(deliveryTuning().senderSwqosOnly),
      "sendTransaction",
      [encoded, { encoding: "base64", skipPreflight: true, maxRetries: 0 }],
    );
  } else
    // An own simulation already covered the preflight. No minContextSlot
    // then: the node validates it even with skipPreflight, so a lagging
    // node (often a backup) would reject (-32016) the already signed bytes.
    signature = await broadcastRaw(
      Buffer.from(encoded, "base64"),
      expectedSignature,
      connection,
      {
        skipPreflight: simulationSlot !== undefined,
        preflightCommitment: "confirmed",
        maxRetries: 0,
      },
    );
  if (!validSignature(signature, expectedSignature))
    throw new Error(
      "Resposta de envio desconhecida. Conferindo a assinatura original.",
    );
  return signature as string;
}
function validSignature(signature: unknown, expected: string) {
  try {
    return (
      typeof signature === "string" &&
      signature === expected &&
      bs58.decode(signature).length === 64
    );
  } catch {
    return false;
  }
}

// Same signed bytes to the primary RPC plus up to three opt-in backups
// (idea from blockworks-foundation/mangolana, ISC; see THIRD_PARTY_NOTICES).
// Confirmation keeps polling only the primary. Bytes that still need a
// preflight go to the primary alone first: a preflight rejection never fans
// out, and its acceptance answers at once (the backups get the bytes in the
// background). Already simulated bytes go to every endpoint at once and the
// first valid acceptance answers, whichever endpoint it came from: the
// others go on in the background, never holding the send. An acceptance is
// not a confirmation; the caller still follows the signature.
// After a primary failure the backups get up to this long (from the
// fan-out) to accept.
const BACKUP_WAIT_MS = 1500;
// Agave checks minContextSlot even with skipPreflight: without a preflight it
// only lets a lagging node refuse (-32016) bytes that are already signed.
function withoutSkippedContext(options: SendOptions): SendOptions {
  if (!options.skipPreflight || options.minContextSlot === undefined)
    return options;
  const { minContextSlot: _skipped, ...rest } = options;
  void _skipped;
  return rest;
}
const backupPool = new Map<string, Connection>();
export function backupConnections(primary: Pick<Connection, "rpcEndpoint">) {
  return backupRpcUrls()
    .filter((url) => url !== primary.rpcEndpoint)
    .map((url) => {
      let connection = backupPool.get(url);
      if (!connection) {
        connection = new Connection(url, {
          commitment: "confirmed",
          disableRetryOnRateLimit: true,
          fetch: scheduledRpcFetch(url),
        });
        backupPool.set(url, connection);
        if (backupPool.size > 8)
          backupPool.delete(backupPool.keys().next().value!);
      }
      return connection;
    });
}
export async function broadcastRaw(
  raw: Buffer,
  expectedSignature: string,
  primary: Connection,
  options: SendOptions,
  backups: Pick<Connection, "sendRawTransaction">[] = backupConnections(
    primary,
  ),
) {
  options = withoutSkippedContext(options);
  if (!backups.length) return primary.sendRawTransaction(raw, options);
  const fanOut = (preflighted: boolean) => {
    const sends = backups.map((backup) =>
      backup.sendRawTransaction(
        raw,
        withoutSkippedContext({
          ...options,
          // The primary (or our own simulation) already ran the preflight.
          skipPreflight: preflighted || options.skipPreflight,
        }),
      ),
    );
    // Background propagation: a backup's failure is never the send's.
    for (const send of sends)
      send.catch(
        (error) => (
          logSwallowed("transaction-delivery:fanOut", error),
          undefined
        ),
      );
    return sends;
  };
  if (!options.skipPreflight) {
    const signature = await primary.sendRawTransaction(raw, options);
    fanOut(true);
    return signature;
  }
  const backupSends = fanOut(false);
  const primarySend = primary.sendRawTransaction(raw, options);
  return new Promise<string>((resolve, reject) => {
    let done = false;
    let pending = backupSends.length;
    // The backups' window closes when its own timer fires, never by
    // comparing clocks: a timer may fire a few ms before Date.now() reaches
    // the deadline, and a check that then declined to act with nothing to
    // re-arm it left the send unsettled until the last backup answered.
    let windowOpen = true;
    let primaryOutcome:
      | { ok: true; value: string }
      | { ok: false; error: unknown }
      | undefined;
    const finish = (settle: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(windowTimer);
      settle();
    };
    // Nothing accepted yet: the primary's own answer decides, once the
    // backups had their chance (each settled, or the window is over).
    const decide = () => {
      if (!primaryOutcome || (pending > 0 && windowOpen)) return;
      const outcome = primaryOutcome;
      finish(() =>
        outcome.ok ? resolve(outcome.value) : reject(outcome.error),
      );
    };
    const windowTimer = setTimeout(() => {
      windowOpen = false;
      decide();
    }, BACKUP_WAIT_MS);
    windowTimer.unref?.();
    const primaryDone = (outcome: NonNullable<typeof primaryOutcome>) => {
      primaryOutcome = outcome;
      decide();
    };
    primarySend.then(
      (value) => {
        // A valid acceptance answers now; anything else is the caller's to
        // judge (it checks the signature), after the backups.
        if (validSignature(value, expectedSignature))
          return finish(() => resolve(value));
        primaryDone({ ok: true, value });
      },
      (error: unknown) => primaryDone({ ok: false, error }),
    );
    for (const send of backupSends)
      send.then(
        (value) => {
          pending--;
          // Only the expected signature counts as these bytes accepted.
          if (validSignature(value, expectedSignature))
            return finish(() => resolve(expectedSignature));
          decide();
        },
        () => {
          pending--;
          decide();
        },
      );
  });
}

// Jito block-engine bundle status (JSON-RPC). Taxonomy per Jito docs and
// jito-labs/jito-ts (Apache-2.0): Invalid | Pending | Failed | Landed.
export type InflightBundleStatus = "Invalid" | "Pending" | "Failed" | "Landed";
function jitoMethodUrl(region: string | undefined, method: string) {
  return jitoEndpoint(region).replace(/\/bundles$/, `/${method}`);
}
export async function inflightBundleStatus(
  id: string,
  delivery: Delivery,
  options: { nonBlocking?: boolean } = {},
): Promise<InflightBundleStatus> {
  const result = await jsonRpc(
    jitoMethodUrl(delivery.jitoRegion, "getInflightBundleStatuses"),
    "getInflightBundleStatuses",
    [[id]],
    {},
    {},
    options,
  );
  const entry = Array.isArray(result?.value)
    ? result.value.find(
        (value: { bundle_id?: unknown }) => value?.bundle_id === id,
      )
    : undefined;
  const status = entry?.status;
  if (!["Invalid", "Pending", "Failed", "Landed"].includes(status))
    throw new Error("Status de bundle Jito desconhecido.");
  return status;
}
/** true = a landed record exists; false = provider has no record. */
export async function bundleLanded(
  id: string,
  delivery: Delivery,
  options: { nonBlocking?: boolean } = {},
) {
  const result = await jsonRpc(
    jitoMethodUrl(delivery.jitoRegion, "getBundleStatuses"),
    "getBundleStatuses",
    [[id]],
    {},
    {},
    options,
  );
  if (result === null) return false;
  if (!Array.isArray(result?.value))
    throw new Error("Status de bundle Jito desconhecido.");
  return result.value.some(
    (value: { bundle_id?: unknown } | null) => value?.bundle_id === id,
  );
}
export function rebroadcastInterval(attempts: number, transport = "rpc") {
  return Math.max(
    transport === "jito" ? 1500 : 750,
    Math.min(2000, 500 + attempts * 100),
  );
}
