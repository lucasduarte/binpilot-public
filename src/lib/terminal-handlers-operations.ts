/** The panel API's operation commands (POST /plans and /operation/*),
 * split out of handlePOST in terminal-handlers.ts. */
import { preparePositionCommand } from "@/lib/position-command";
import { withManualAutomationPause } from "@/lib/manual-automation-pause";
import {
  assertManualWalletInput,
  assertManualWalletOperation,
} from "@/lib/external-wallet-policy";
import { prepareExternalOperation } from "@/lib/external-preparation";
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import { sessionMode, sessionGrant } from "@/lib/auth";
import { requireLoopback, assertVaultUnlocked } from "@/lib/server-wallet";
import {
  presentOperations,
  reviewHash as operationReviewHash,
} from "@/lib/server-execution";
import {
  stopRecovery,
  stopRecoveryByOwner,
  cancelOperation,
  followerSettling,
  isRecoveryActive,
} from "@/lib/operation-recovery";
import {
  previewPositionExit,
  attachExitProtection,
  prepareRemainingExitPreview,
} from "@/lib/exit-preview";
import { pausePositionExit } from "@/lib/position-exit";
import { pauseZapToken } from "@/lib/zap-out";
import { recalculateExit } from "@/lib/exit-requote";
import { retryWithSlippage } from "@/lib/slippage-retry";
import { recalculatePendingReshape } from "@/lib/reshape-requote";
import { network } from "@/lib/meteora";
import {
  createOperation,
  prepareNext,
  submit,
  submitOpeningBatch,
} from "@/lib/execution";
import { quoteSwap } from "@/lib/jupiter";
import { get } from "@/lib/store";
import { operationSchema } from "@/lib/validation";
import { sessionKeepMints, stampKeepDecision } from "@/lib/owner-keep-list";
import {
  executeVaultOperation,
  planVaultOperation,
} from "@/lib/vault-commands";
import {
  assertUsdcInputPreflight,
  assertUsdcOpeningAtSubmit,
} from "@/lib/auto-grid-guard";
import type { Operation } from "@/lib/types";
import { json, type PostArgs } from "./terminal-handlers-common";

/** POST /plans: plans an operation (the vault's, or one an external wallet
 * signs). */
export async function postPlans({
  request,
  body,
  wallet,
}: Omit<PostArgs, "path">) {
  const input = operationSchema.parse(body);
  await assertUsdcInputPreflight(input, wallet);
  const requestKey =
    request.headers.get("Idempotency-Key") || crypto.randomUUID();
  if (!/^[a-zA-Z0-9:_-]{1,128}$/.test(requestKey))
    throw new Error("Identificador de solicitação inválido.");
  if ((await sessionMode()) !== "external")
    return json(
      await planVaultOperation(input, wallet, await sessionGrant(), requestKey),
    );
  assertManualWalletInput(input);
  if (input.action === "open" && !input.position)
    throw new Error("Endereço da nova posição ausente.");
  const build = async () => {
    if (input.action === "swap")
      return quoteSwap(input, wallet, undefined, { persist: false });
    // The "🔒 Não vender" list of this instant, written on the plan:
    // this wallet's own (the vault's list is the vault wallet's).
    const planned = await stampKeepDecision(input, wallet, sessionKeepMints);
    const preview = planned.zapOut
      ? await previewPositionExit(planned, wallet)
      : undefined;
    let op = await createOperation(planned, wallet, preview, {
      persist: false,
    });
    assertManualWalletOperation(op);
    if (preview) op = attachExitProtection(op, op.exitPreview || preview);
    return op;
  };
  return json(
    await preparePositionCommand(
      input,
      wallet,
      network,
      requestKey,
      build,
      {},
      input.position && input.action !== "open"
        ? (work) =>
            withManualAutomationPause(wallet, input.position!, network, work)
        : undefined,
    ),
  );
}
/** POST /operation/<id>/*: requotes, execute, Zap Out review, cancel,
 * prepare and submit. Undefined for any other path. */
export async function postOperation({ request, path, body, wallet }: PostArgs) {
  if (path[0] === "operation" && path[1] && path[2] === "retry-slippage") {
    requireLoopback(request.url, request.headers.get("host"));
    const { reviewHash, slippageBps } = z
      .object({
        reviewHash: z.string().regex(/^[a-f0-9]{64}$/),
        slippageBps: z.number().int().min(1).max(500),
      })
      .strict()
      .parse(body);
    const mode = await sessionMode();
    if (mode !== "external") assertVaultUnlocked(await sessionGrant(), wallet);
    const result = await retryWithSlippage(
      path[1],
      wallet,
      reviewHash,
      slippageBps,
      { vaultPlan: mode === "vault" },
    );
    return json({
      operation: presentOperations(result.operation),
      replaced: presentOperations(result.replaced),
    });
  }
  if (path[0] === "operation" && path[1] && path[2] === "requote-reshape") {
    requireLoopback(request.url, request.headers.get("host"));
    const { reviewHash } = z
      .object({ reviewHash: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .parse(body);
    if ((await sessionMode()) !== "external")
      assertVaultUnlocked(await sessionGrant(), wallet);
    const result = await recalculatePendingReshape(path[1], wallet, reviewHash);
    return json({
      operation: presentOperations(result.operation),
      replaced: presentOperations(result.replaced),
    });
  }
  if (path[0] === "operation" && path[1] && path[2] === "requote-exit") {
    requireLoopback(request.url, request.headers.get("host"));
    const { reviewHash } = z
      .object({ reviewHash: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .parse(body);
    if ((await sessionMode()) !== "external")
      assertVaultUnlocked(await sessionGrant(), wallet);
    const result = await recalculateExit(path[1], wallet, reviewHash);
    return json({
      operation: presentOperations(result.operation),
      replaced: presentOperations(result.replaced),
    });
  }
  if (path[0] === "operation" && path[1] && path[2] === "execute") {
    if ((await sessionMode()) === "external")
      throw new Error("Aprove esta operação na carteira externa.");
    requireLoopback(request.url, request.headers.get("host"));
    const { reviewHash } = z
      .object({ reviewHash: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .parse(body);
    return json(
      await executeVaultOperation(
        path[1],
        wallet,
        await sessionGrant(),
        reviewHash,
      ),
    );
  }
  if (path[0] === "operation" && path[1] && path[2] === "review-zap-out") {
    requireLoopback(request.url, request.headers.get("host"));
    const limits = z
      .object({
        takeManualControl: z.boolean().optional(),
        zapMaxPriceImpactBps: z.number().int().min(0).max(10000).optional(),
        zapMinOutputSol: z
          .string()
          .max(40)
          .regex(/^\d+(\.\d+)?$/)
          .optional(),
      })
      .strict()
      .parse(body);
    const source = await get<Operation>("operation", path[1], wallet);
    if (!source) throw new Error("Operação não encontrada.");
    if (source.input.exitRuleId) {
      if (!limits.takeManualControl)
        throw new Error(
          "Confirme Assumir conversão manual para revisar esta saída TP/SL.",
        );
      if (!source.input.position)
        throw new Error("Posição vinculada ao TP/SL não encontrada.");
      await pausePositionExit(wallet, source.input.position);
    }
    // The owner taking over a TP/SL sale is his decision, written on the
    // operation (its review is stored at once). Otherwise only a sale under
    // way is stopped: a review that then cannot quote (and stores nothing)
    // leaves a paused operation exactly as it was.
    if (source.input.exitRuleId) await stopRecoveryByOwner(path[1], wallet);
    else if (
      isRecoveryActive(path[1]) ||
      (await get<Operation>("operation", path[1], wallet))?.recovery?.state ===
        "running"
    )
      await stopRecovery(path[1], wallet);
    return json(await prepareRemainingExitPreview(path[1], wallet, limits));
  }
  if (path[0] === "operation" && path[1] && path[2] === "pause-zap-token") {
    requireLoopback(request.url, request.headers.get("host"));
    const { mint } = z
      .object({ mint: z.string().max(44) })
      .strict()
      .parse(body);
    new PublicKey(mint);
    return json(await pauseZapToken(path[1], wallet, mint));
  }
  if (path[0] === "operation" && path[1] && path[2] === "cancel") {
    z.object({}).strict().parse(body);
    // The follower is settling a move the price refused (and, for a
    // rebalance of two sides, redoing what is left within seconds):
    // cancelling it as the owner would only pause the follower.
    const current = await get<Operation>("operation", path[1], wallet);
    if (current && (await followerSettling(current)))
      throw new Error(
        "Nada a cancelar: o acompanhamento já cuida desta operação, em segundos. Cancelar só o pausaria.",
      );
    // The owner's own "Cancelar": no automation builds it again.
    return json(await cancelOperation(path[1], wallet, { byOwner: true }));
  }
  if (
    path[0] === "operation" &&
    path[1] &&
    ["prepare", "prepare-wallet", "submit", "submit-opening"].includes(
      path[2],
    ) &&
    (await sessionMode()) === "external"
  ) {
    const source = await get<Operation>("operation", path[1], wallet);
    if (!source) throw new Error("Operação não encontrada.");
    assertManualWalletOperation(source);
    // A dollar-world opening not yet signed: the switches and the caps are
    // checked again now, before the wallet is asked to sign (no-op for
    // everything else; the send checks once more, execution.ts).
    await assertUsdcOpeningAtSubmit(source, wallet);
    const { assertExitProtection } = await import("@/lib/exit-preview");
    assertExitProtection(source);
    if (path[2] === "prepare")
      return json(await prepareExternalOperation(source));
  }
  if (path[0] === "operation" && path[1] && path[2] === "prepare-wallet") {
    if ((await sessionMode()) !== "external")
      throw new Error("Conecte uma carteira externa primeiro.");
    const { reviewHash } = z
      .object({ reviewHash: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .parse(body);
    const op = await get<Operation>("operation", path[1], wallet);
    if (!op || operationReviewHash(op) !== reviewHash)
      throw new Error("A operação mudou. Atualize antes de assinar.");
    return json(await prepareExternalOperation(op));
  }
  if (path[0] === "operation" && path[1] && path[2] === "prepare")
    return json(await prepareNext(path[1], wallet));
  if (path[0] === "operation" && path[1] && path[2] === "submit-opening") {
    const { transactions, walletApprovalMs } = z
      .object({
        transactions: z.array(z.string().max(2000)).min(1).max(64),
        walletApprovalMs: z.number().finite().min(0).max(3600000).optional(),
      })
      .parse(body);
    return json(
      await submitOpeningBatch(path[1], wallet, transactions, false, {
        walletApprovalMs,
      }),
    );
  }
  if (path[0] === "operation" && path[1] && path[2] === "submit") {
    const { transaction, walletApprovalMs } = z
      .object({
        transaction: z.string().max(5000),
        walletApprovalMs: z.number().finite().min(0).max(3600000).optional(),
      })
      .parse(body);
    return json(
      await submit(path[1], wallet, transaction, false, { walletApprovalMs }),
    );
  }
  return undefined;
}
