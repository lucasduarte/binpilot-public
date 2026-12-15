import { RefusalError } from "./refusal";
import { createHash, randomUUID } from "node:crypto";
import { create, get, list, replace, replaceAndCreateRecord } from "./store";
import {
  assertPositionExitAttemptsResolved,
  PositionExitResolutionPending,
} from "./position-exit-resolution";
import {
  failedUnconfirmed,
  liveSignature,
  operationEverSigned,
  operationNeverSigned,
  recoveryJobActive,
} from "./operation-state";
import { isFeesAboveSale } from "./fees-above-policy";
import { pauseDualForExit } from "./auto-grid-dual-guard";
import {
  reshapeEpisodeOpen,
  reshapeEpisodeRunning,
} from "./reshape-episode-view";
import type {
  Operation,
  OperationInput,
  PositionExitRule,
  RangeFollowRule,
} from "./types";

type Command = {
  hash: string;
  state: "building" | "published" | "failed";
  expires: number;
  operationId?: string;
};
type Owner = { request: string };
const deps = {
  create,
  get,
  list,
  replace,
  commit: replaceAndCreateRecord,
  resolve: assertPositionExitAttemptsResolved,
  /** `onlyIf` runs on the record the cancel replaces (operation-recovery);
   * `byOwner`: the owner's own cancel (`cancelledBy`). */
  cancel: async (
    id: string,
    wallet: string,
    onlyIf?: (op: Operation) => boolean,
    byOwner?: boolean,
  ) =>
    (await import("./operation-recovery")).cancelOperation(id, wallet, {
      onlyIf,
      byOwner,
    }),
  /** Pauses the cancelled plan made (manual-automation-pause). */
  release: async (op: Operation) =>
    (await import("./manual-automation-pause")).releaseManualPause(op, {
      resolved: true,
    }),
  active: recoveryJobActive,
  now: Date.now,
};
export function positionCommandScope(
  input: OperationInput,
  wallet: string,
  network: string,
) {
  return input.position &&
    input.action !== "open" &&
    !input.exitRuleId &&
    !input.followRuleId &&
    // The Auto Grid dual's own move or rebalance is an automation's, like the
    // follower's: it never reserves the position against an exit (the exit
    // pauses the dual first, auto-grid-dual-guard.ts), and a plan does not
    // replace it. Its opening has no position yet.
    !(input.autoGridDual && input.autoGridDual.kind !== "open") &&
    // A block of the owner's "Redistribuir por blocos": its plan operation
    // holds the position for every block (reshape-episode.ts) until it ends.
    !input.reshapeBlock
    ? `${network}:${wallet}:${input.position}`
    : undefined;
}
const pairOf = (op: Operation) =>
  typeof op.details.name === "string"
    ? op.details.name.replace(/\s*-\s*(?=[^-]+$)/, "/")
    : undefined;
/** Refusal while a signature of `op` can still land (or its recovery runs). */
export function operationInFlightError(op: Operation) {
  const pair = pairOf(op);
  return new Error(
    `Operação anterior ${pair ? `de ${pair}` : "desta posição"} ainda em voo. Aguarde a confirmação.`,
  );
}
/** Every signature is finalized or proven expired (none can still land).
 * `owner` names the refusal (a Zap Out for its conversion swaps). */
async function provenIdle(op: Operation, d: typeof deps, owner = op) {
  if (d.active(op.id)) throw operationInFlightError(owner);
  if (operationNeverSigned(op)) return;
  try {
    await d.resolve(op);
  } catch (error) {
    if (error instanceof PositionExitResolutionPending)
      throw operationInFlightError(owner);
    throw error;
  }
}
/** A Zap Out's conversion swaps (its children) can no longer land either. */
async function conversionIdle(op: Operation, d: typeof deps) {
  if (!op.input.zapOut) return;
  for (const child of await d.list<Operation>("operation", op.wallet))
    if (
      child.details.zapParentId === op.id &&
      !(child.status === "completed" && child.verified) &&
      (d.active(child.id) || operationEverSigned(child))
    )
      await provenIdle(child, d, op);
}
async function settled(op: Operation, d: typeof deps) {
  if (op.cancelledAt || op.status === "cancelled") {
    await provenIdle(op, d);
    return true;
  }
  if (op.status === "completed" && op.verified) {
    if (!op.input.zapOut || op.zapOut?.state === "completed") return true;
    // "Taxas ao sair por cima" selling what it collected: only tokens in
    // the wallet, for as long as its ladder takes. It never holds the
    // position (a manual close must not wait for it).
    if (isFeesAboveSale(op)) return true;
    // The close (or claim) is final; only its conversion stopped (a swap
    // failed or was paused): tokens wait in the wallet, nothing more touches
    // the position.
    if (
      (op.input.action !== "close" && op.input.action !== "claim") ||
      op.zapOut?.state !== "paused" ||
      d.active(op.id)
    )
      return false;
    await conversionIdle(op, d);
    return true;
  }
  // A failure counts once every signature is proven failed or expired.
  if (failedUnconfirmed(op)) {
    await provenIdle(op, d);
    return true;
  }
  return false;
}
/** An automation is executing this operation right now (TP/SL exiting or a
 * follower moving with it): it is not this plan's to replace. */
async function automationOwns(op: Operation, d: typeof deps) {
  if (op.input.exitRuleId) {
    const rule = await d.get<PositionExitRule>(
      "position-exit",
      op.input.exitRuleId,
      op.wallet,
    );
    return rule?.state === "exiting" && rule.pendingOperation === op.id;
  }
  if (op.input.followRuleId) {
    const rule = await d.get<RangeFollowRule>(
      "range-follow",
      op.input.followRuleId,
      op.wallet,
    );
    if (!rule) return false;
    if (rule.pendingOperation === op.id) return rule.state === "moving";
    // The follower persists its move one write before linking it: a fresh
    // move of an active follower is still its own.
    return (
      !rule.endedAt &&
      ["watching", "moving"].includes(rule.state) &&
      d.now() - Date.parse(op.createdAt) < FRESH_AUTOMATION_MS
    );
  }
  return false;
}
const FRESH_AUTOMATION_MS = 120_000;
/** Before a new plan: cancel the position's own operations that never got a
 * signature (a review abandoned, lost on restart, or a failure before any
 * send), through the same cancel the panel uses (it restores the automation
 * pauses those plans made). Signed ones are left for settled(). */
async function releaseAbandoned(
  position: string,
  wallet: string,
  network: string,
  d: typeof deps,
) {
  const abandoned = (op: Operation) =>
    op.network === network &&
    op.input.position === position &&
    !op.cancelledAt &&
    op.status !== "completed" &&
    operationNeverSigned(op) &&
    // A reshape in blocks running, or stopped with a block out, landed or
    // funds of it in the wallet: never dropped unasked (its plan has no
    // signature of its own); the owner ends it.
    !reshapeEpisodeOpen(op) &&
    !d.active(op.id);
  for (const op of await d.list<Operation>("operation", wallet)) {
    if (!abandoned(op) || (await automationOwns(op, d))) continue;
    // Re-checked on the record the cancel replaces: an execution that
    // stored its first signature meanwhile is never cut short.
    await d.cancel(op.id, wallet, abandoned);
  }
}
/** The refusal for an unsettled operation of the position. */
function blocked(op: Operation, d: typeof deps, message: string) {
  // A reshape in blocks of the position: what to do with it, in its words.
  if (op.reshapeEpisode && !op.cancelledAt)
    return new RefusalError(
      "pending",
      reshapeEpisodeRunning(op)
        ? "Uma redistribuição em blocos está em andamento nesta posição. Espere terminar ou cancele-a no histórico antes de preparar outra operação."
        : "Uma redistribuição em blocos desta posição parou no meio. Retome o resto ou cancele-a no histórico antes de preparar outra operação.",
    );
  return d.active(op.id) || op.steps.some(liveSignature)
    ? operationInFlightError(op)
    : new RefusalError("pending", message);
}
async function reserve(
  scope: string,
  wallet: string,
  request: string,
  d: typeof deps,
) {
  const next: Owner = { request };
  for (let i = 0; i < 5; i++) {
    const owner = await d.get<Owner>("position-command", scope, wallet);
    if (!owner) {
      if (await d.create("position-command", scope, wallet, next)) return;
      continue;
    }
    if (owner.request === request) return;
    const prior = await d.get<Command>(
      "command-request",
      owner.request,
      wallet,
    );
    if (!prior)
      throw new Error(
        "Reserva da posição inconsistente. Verifique o histórico antes de continuar.",
      );
    if (prior.state === "building") {
      if (prior.expires > d.now())
        throw new Error(
          "Esta posição já está preparando uma operação em outra aba.",
        );
      // Invalidate the old builder BEFORE releasing its reservation. A late
      // response can no longer publish an executable plan.
      if (
        !(await d.replace("command-request", owner.request, wallet, prior, {
          ...prior,
          state: "failed",
        }))
      )
        continue;
    } else if (prior.state === "published") {
      const op = await d.get<Operation>(
        "operation",
        prior.operationId!,
        wallet,
      );
      if (!op || !(await settled(op, d)))
        throw op
          ? (await automationOwns(op, d))
            ? operationInFlightError(op)
            : blocked(
                op,
                d,
                "Esta posição já tem uma operação pendente. Retome ou cancele pelo histórico.",
              )
          : new RefusalError(
              "pending",
              "Esta posição já tem uma operação pendente. Retome ou cancele pelo histórico.",
            );
    }
    if (await d.replace("position-command", scope, wallet, owner, next)) return;
  }
  throw new Error(
    "A posição mudou durante a reserva. Atualize e tente novamente.",
  );
}

/** Idempotency survives reloads and processes; a position has one executable
 * manual intent until its prior signatures and result are resolved. Prior
 * plans that never got a signature are cancelled (Telegram retry, a review
 * lost on restart, a notice's Zap Out, bulk lines); a failure whose every
 * signature is proven failed or expired counts as settled. */
export async function preparePositionCommand(
  input: OperationInput,
  wallet: string,
  network: string,
  requestKey: string,
  build: () => Promise<Operation>,
  overrides: Partial<typeof deps> = {},
  around: (work: () => Promise<Operation>) => Promise<Operation> = (work) =>
    work(),
) {
  const d = { ...deps, ...overrides };
  const key = createHash("sha256")
    .update(`${network}:${wallet}:${requestKey}`)
    .digest("hex");
  const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const command: Command = {
    hash,
    state: "building",
    expires: d.now() + 300_000,
  };
  if (!(await d.create("command-request", key, wallet, command))) {
    const previous = await d.get<Command>("command-request", key, wallet);
    if (previous?.hash !== hash)
      throw new Error("Identificador já utilizado para outra operação.");
    if (previous.state === "published") {
      const op = await d.get<Operation>(
        "operation",
        previous.operationId!,
        wallet,
      );
      if (op) return op;
    }
    throw new Error(
      "Esta solicitação já foi recebida. Consulte as operações antes de tentar novamente.",
    );
  }
  try {
    const scope = positionCommandScope(input, wallet, network);
    if (scope) {
      await releaseAbandoned(input.position!, wallet, network, d);
      await reserve(scope, wallet, key, d);
      // Include plans created before persistent reservations were introduced.
      for (const op of await d.list<Operation>("operation", wallet)) {
        if (op.network !== network || op.input.position !== input.position)
          continue;
        if (!(await settled(op, d)))
          throw (await automationOwns(op, d))
            ? operationInFlightError(op)
            : blocked(
                op,
                d,
                "Conclua ou cancele a operação pendente desta posição antes de preparar outra.",
              );
        // Proven idle: what its plan paused comes back before this plan's
        // own pause takes a new snapshot.
        if (op.cancelledAt || op.status === "failed") await d.release(op);
      }
    }
    return await around(async () => {
      const op = await build();
      if (
        op.wallet !== wallet ||
        op.network !== network ||
        op.steps.some((s) => s.signature)
      )
        throw new Error("Plano incompatível com a solicitação.");
      const published: Command = {
        ...command,
        state: "published",
        operationId: op.id,
      };
      if (
        !(await d.commit(
          "command-request",
          key,
          wallet,
          command,
          published,
          "operation",
          op.id,
          op,
        ))
      )
        throw new Error(
          "A reserva expirou ou mudou. Nenhuma nova transação foi enviada.",
        );
      return op;
    });
  } catch (error) {
    await d.replace("command-request", key, wallet, command, {
      ...command,
      state: "failed",
    });
    throw error;
  }
}

/** Cancel an operation once none of its signatures can still land: never
 * signed, or every signature finalized or proven expired. Goes through the
 * panel's cancel and gives back the TP/SL/follower its plan paused. Throws
 * operationInFlightError() while a signature can still land or its recovery
 * runs. For the bot's operation history ("🧹 Cancelar"). */
export async function cancelIdleOperation(
  id: string,
  wallet: string,
  overrides: Partial<typeof deps> = {},
) {
  const d = { ...deps, ...overrides };
  const op = await d.get<Operation>("operation", id, wallet);
  if (!op) throw new Error("Operação não encontrada.");
  if (op.cancelledAt) return op;
  // A verified withdrawal is final: what may still land is its conversion.
  const withdrawn = op.status === "completed" && op.verified;
  if (d.active(op.id) || (!withdrawn && operationEverSigned(op)))
    await provenIdle(op, d);
  await conversionIdle(op, d);
  // Only the attempts just proven: a renewal that signed meanwhile wins.
  const proven = attemptsOf(op);
  // The owner's "✖ Cancelar": recorded as his (no automation builds it
  // again).
  const cancelled = await d.cancel(
    id,
    wallet,
    (current) => !d.active(current.id) && attemptsOf(current) === proven,
    true,
  );
  if (!cancelled.cancelledAt) throw operationInFlightError(cancelled);
  await d.release(cancelled);
  return cancelled;
}
/** Every signature and send ever recorded, to compare two reads. */
const attemptsOf = (op: Operation) =>
  JSON.stringify(
    [...op.steps, ...(op.previousAttempts || [])].map((step) => [
      step.signature,
      step.submittedAt,
    ]),
  );

/** Also covers old plans and explicit requotes that bypass the plans endpoint. */
export async function reservePositionExecution(op: Operation) {
  // An exit on a position that runs an Auto Grid dual pauses the dual first
  // (auto-grid-dual-guard.ts): the exit itself is never held.
  await pauseDualForExit(op).catch(() => undefined);
  const scope = positionCommandScope(op.input, op.wallet, op.network);
  if (
    !scope ||
    op.details.zapParentId ||
    op.status === "completed" ||
    op.cancelledAt
  )
    return;
  const owner = await get<Owner>("position-command", scope, op.wallet);
  if (owner) {
    const command = await get<Command>(
      "command-request",
      owner.request,
      op.wallet,
    );
    if (command?.state === "published" && command.operationId === op.id) return;
  }
  const key = `execute:${op.id}`;
  await create("command-request", key, op.wallet, {
    hash: randomUUID(),
    state: "published",
    expires: 0,
    operationId: op.id,
  } satisfies Command);
  await reserve(scope, op.wallet, key, deps);
}
