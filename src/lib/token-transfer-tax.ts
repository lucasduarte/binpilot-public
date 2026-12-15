import {
  calculateFee,
  getTransferFeeConfig,
  getEpochFee,
  getTransferHook,
  type Mint,
} from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import type { Token, TokenTransferTax, Operation } from "./types";

// Decode the actual mint snapshot. Indexed metadata is not evidence of a zero tax.
export function tokenTransferTax(mint: Mint, epoch?: bigint): TokenTransferTax {
  try {
    if (!mint.tlvData) return { status: "unknown" };
    for (let offset = 0; offset < mint.tlvData.length; ) {
      if (offset + 4 > mint.tlvData.length) {
        if (mint.tlvData.subarray(offset).some((byte) => byte !== 0))
          return { status: "unknown" };
        break;
      }
      const next = offset + 4 + mint.tlvData.readUInt16LE(offset + 2);
      if (next > mint.tlvData.length) return { status: "unknown" };
      offset = next;
    }
    const hook = getTransferHook(mint);
    if (
      hook &&
      (!hook.programId.equals(PublicKey.default) ||
        !hook.authority.equals(PublicKey.default))
    )
      return { status: "unknown" };
    const config = getTransferFeeConfig(mint);
    if (!config) return { status: "none" };
    const same =
      config.olderTransferFee.transferFeeBasisPoints ===
        config.newerTransferFee.transferFeeBasisPoints &&
      config.olderTransferFee.maximumFee === config.newerTransferFee.maximumFee;
    if (epoch === undefined && !same) return { status: "unknown" };
    const fee =
      epoch === undefined
        ? config.olderTransferFee
        : getEpochFee(config, epoch);
    return {
      status: "configured",
      basisPoints: fee.transferFeeBasisPoints,
      maximumFeeRaw: fee.maximumFee.toString(),
      ...(epoch === undefined ? {} : { epoch: epoch.toString() }),
      mutable: !config.transferFeeConfigAuthority.equals(PublicKey.default),
      ...(epoch !== undefined && config.newerTransferFee.epoch > epoch && !same
        ? {
            next: {
              basisPoints: config.newerTransferFee.transferFeeBasisPoints,
              maximumFeeRaw: config.newerTransferFee.maximumFee.toString(),
              epoch: config.newerTransferFee.epoch.toString(),
            },
          }
        : {}),
    };
  } catch {
    return { status: "unknown" };
  }
}

/** The mint carries a transfer fee setting of any kind (in force, 0 bps, or
 * a change scheduled for a later epoch), read from the mint itself, with no
 * epoch: what the Auto Grid in blocks refuses (its blocks hand liquidity to
 * the wallet and take it back, and the builder refuses any such setting). An
 * extension list that cannot be read counts as one. */
export function hasTransferFeeSetting(mint: Mint) {
  try {
    return !!getTransferFeeConfig(mint);
  } catch {
    return true;
  }
}
export function needsTransferTaxEpoch(mint: Mint) {
  try {
    if (!mint.tlvData) return false;
    const config = getTransferFeeConfig(mint);
    return (
      !!config &&
      (config.olderTransferFee.transferFeeBasisPoints !==
        config.newerTransferFee.transferFeeBasisPoints ||
        config.olderTransferFee.maximumFee !==
          config.newerTransferFee.maximumFee)
    );
  } catch {
    return false;
  }
}

export function transferTaxDetails(x: Token, y: Token): Operation["details"] {
  const details: Operation["details"] = {
    decimalsX: x.decimals,
    decimalsY: y.decimals,
  };
  for (const [side, token] of [
    ["X", x],
    ["Y", y],
  ] as const) {
    const tax = token.transferTax;
    const prefix = `token${side}Tax`;
    details[`${prefix}Status`] = tax?.status || "unknown";
    if (tax?.basisPoints !== undefined)
      details[`${prefix}Bps`] = tax.basisPoints;
    if (tax?.maximumFeeRaw !== undefined)
      details[`${prefix}MaximumRaw`] = tax.maximumFeeRaw;
    if (tax?.next) {
      details[`${prefix}NextBps`] = tax.next.basisPoints;
      details[`${prefix}NextEpoch`] = tax.next.epoch;
      details[`${prefix}NextMaximumRaw`] = tax.next.maximumFeeRaw;
    }
  }
  return details;
}

/** The fee Token-2022 withholds from one transfer of `grossRaw`: basis points
 * rounded up, capped at the maximum fee (the program's own rule). */
export function transferFeeRaw(
  grossRaw: bigint,
  basisPoints: number,
  maximumFeeRaw: bigint,
) {
  return calculateFee(
    {
      epoch: 0n,
      maximumFee: maximumFeeRaw,
      transferFeeBasisPoints: basisPoints,
    },
    grossRaw,
  );
}

/** Mainnet epochs are 432,000 slots long (after the warm-up epochs, long past). */
export const SLOTS_PER_EPOCH = 432_000;
export const epochOfSlot = (slot: number | undefined) =>
  slot !== undefined && Number.isSafeInteger(slot) && slot >= 0
    ? BigInt(Math.floor(slot / SLOTS_PER_EPOCH))
    : undefined;

/** The fee schedule an operation recorded for one side of its pair when it
 * was built (transferTaxDetails) that applied at `epoch`: the schedule of the
 * epoch it was built in, or the one the mint announced once that epoch is
 * reached. With no known epoch only the current one is used: an announced
 * schedule is never assumed. Empty for a token without a fee, with an unknown
 * one or from an operation that predates the record: nothing then explains a
 * difference between what was claimed and what arrived. */
export function recordedTransferFees(
  details: Operation["details"],
  side: "X" | "Y",
  epoch?: bigint,
) {
  const prefix = `token${side}Tax`;
  if (details[`${prefix}Status`] !== "configured") return [];
  const schedule = (bps: unknown, maximum: unknown) =>
    typeof bps === "number" &&
    Number.isInteger(bps) &&
    bps > 0 &&
    bps <= 10000 &&
    typeof maximum === "string" &&
    /^\d+$/.test(maximum)
      ? [{ basisPoints: bps, maximumFeeRaw: BigInt(maximum) }]
      : [];
  const start = details[`${prefix}NextEpoch`];
  const announced =
    epoch !== undefined && typeof start === "string" && /^\d+$/.test(start)
      ? epoch >= BigInt(start)
      : false;
  return announced
    ? schedule(details[`${prefix}NextBps`], details[`${prefix}NextMaximumRaw`])
    : schedule(details[`${prefix}Bps`], details[`${prefix}MaximumRaw`]);
}
