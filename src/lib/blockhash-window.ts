import type { Connection } from "@solana/web3.js";
import { contextFloor, RpcContextLag } from "./transaction-rpc";
import type { Operation, TxStep } from "./types";

// Only for estimating the time still needed. Neither wall time nor an
// estimate of slot duration proves that an earlier signature has expired.
type HeightReader = Pick<Connection, "getBlockHeight">;
const TARGET_SLOT_MS = 200;
const history = new WeakMap<
  HeightReader,
  { wallet: number[]; vault: number[]; delivery: number[] }
>();

export function noteLandingTime(
  connection: HeightReader,
  op: Operation,
  step: TxStep,
) {
  const ms = step.metrics?.confirmationMs;
  if (ms === undefined || !Number.isFinite(ms) || ms < 0 || ms > 30_000) return;
  const times = history.get(connection) ?? {
    wallet: [],
    vault: [],
    delivery: [],
  };
  const append = (samples: number[], value?: number) => {
    if (value === undefined || !Number.isFinite(value) || value < 0) return;
    samples.push(value);
    if (samples.length > 64) samples.shift();
  };
  // confirmationMs already includes queueing, sending and confirmation.
  append(times.delivery, ms);
  if (step.index === 0) {
    append(times.wallet, op.metrics?.walletApprovalMs);
    append(times.vault, op.metrics?.signMs);
  }
  history.set(connection, times);
}

function p95(samples: number[] | undefined, baseline: number) {
  if (!samples || samples.length < 5) return baseline;
  const sorted = [...samples].sort((a, b) => a - b);
  return Math.max(baseline, sorted[Math.ceil(sorted.length * 0.95) - 1]);
}

export function requiredBlockMargin(
  connection: HeightReader,
  op: Operation,
  count: number,
  phase: "wallet" | "vault" | "signed",
) {
  const times = history.get(connection);
  const sign =
    phase === "signed"
      ? 0
      : Math.min(9_000, p95(times?.[phase], phase === "wallet" ? 5_000 : 800));
  const rounds = op.details.parallelOpening ? Math.ceil(count / 3) : count;
  // Do not assume Jito will bundle: it can fall back to ordered submissions.
  // Bound outliers so a single slow batch cannot permanently block signing.
  const delivery = Math.min(15_000, rounds * p95(times?.delivery, 600));
  return Math.ceil((sign + delivery + 600) / TARGET_SLOT_MS);
}

/** Jupiter's quoted sending height can be earlier than our deliberately
 * padded proof horizon. Never grant that padding to a new broadcast. */
export function sendUntil(step: TxStep) {
  return Math.min(
    step.sendUntilBlockHeight ?? step.lastValidBlockHeight,
    step.lastValidBlockHeight,
  );
}

export function blocksRemaining(steps: TxStep[], height: number) {
  const end = Math.min(...steps.map(sendUntil));
  if (
    !Number.isSafeInteger(height) ||
    height <= 0 ||
    !Number.isSafeInteger(end) ||
    end <= 0
  )
    throw new RpcContextLag(
      "O RPC não informou uma altura válida para o envio.",
    );
  return end - height;
}

export async function readSigningHeight(
  c: HeightReader,
  op: Operation,
  steps: TxStep[],
) {
  const minContextSlot = Math.max(
    ...steps.map((step) =>
      Math.max(
        contextFloor(op, step),
        step.buildContextSlot ?? 0,
        step.metrics?.simulationSlot ?? 0,
      ),
    ),
  );
  const started = performance.now();
  const height = await c.getBlockHeight({
    commitment: "confirmed",
    ...(minContextSlot > 0 ? { minContextSlot } : {}),
  });
  if (!Number.isSafeInteger(height) || height <= 0)
    throw new RpcContextLag(
      "O RPC não informou uma altura válida para o envio.",
    );
  return { height, started };
}

/** Only called on unsigned plans or newly returned bytes, before any send
 * reservation. Never changes a signature, a submitted step or expiry proof. */
export function checkSigningWindow(
  c: HeightReader,
  op: Operation,
  steps: TxStep[],
  phase: "wallet" | "vault" | "signed",
  reading: { height: number; started: number },
) {
  const margin = requiredBlockMargin(c, op, steps.length, phase);
  const remaining = blocksRemaining(steps, reading.height);
  const elapsed = Math.ceil(
    (performance.now() - reading.started) / TARGET_SLOT_MS,
  );
  if (remaining < 0)
    throw new RpcContextLag(
      "O lote expirou durante a assinatura. Nenhuma transação foi enviada. Prepare um plano atualizado.",
    );
  if (remaining < margin + elapsed)
    throw new RpcContextLag(
      "Validade insuficiente para enviar com segurança. Nenhuma transação foi enviada. Atualize o plano.",
    );
  for (const step of steps) {
    step.metrics = {
      ...step.metrics,
      ...(phase === "signed"
        ? { blocksAtSubmit: remaining, submitMarginBlocks: margin + elapsed }
        : {
            blocksBeforeSigning: remaining,
            signingMarginBlocks: margin + elapsed,
          }),
    };
  }
}
