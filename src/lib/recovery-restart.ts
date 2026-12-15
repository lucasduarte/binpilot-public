import { appendAudit, list } from "./store";
import { network as engineNetwork } from "./meteora";
import { engineVaultGrant, vaultStatus } from "./server-wallet";
import { automationPaused } from "./automation-safety";
import { notify, type NotificationEvent } from "./notify";
import { isFeesAboveClaim, isFeesAboveSale } from "./fees-above-policy";
import { recoveryJobActive } from "./operation-state";
import { describeError } from "./http-errors";
import type { Operation } from "./types";

/** Operations an engine restart left in the middle of their recovery.
 *
 * The record says "running", but the job that resent its signatures and
 * renewed what expired (operation-recovery.ts) lived in the process that is
 * gone: steps signed with their batch and never sent stay "signed" for ever,
 * and whatever waits for the operation (the TP/SL or follower asked for with
 * an opening, a manual Zap Out half withdrawn) waits with it. Once per start,
 * after the vault's auto-unlock: with the vault open and no global pause,
 * the job is started again (it does exactly what it would have done without
 * the restart: the same signatures, a renewal only after the finalized
 * proof); otherwise the recovery is paused with its reason and the owner is
 * told, as any pause of it is told.
 *
 * Only a recovery the instance that just stopped was running moments before
 * is resumed (recoveryOfPreviousRun): a record an older crash left
 * "running" (days or weeks ago, the position since handled by hand, maybe)
 * would otherwise have its remaining steps signed and sent again. Those are
 * paused, and told once for all of them. */

export const RESTART_LOCKED_MESSAGE =
  "O engine reiniciou no meio desta operação e o cofre ficou travado: a recuperação automática não foi retomada. Desbloqueie o cofre e retome a operação pelo histórico.";
export const RESTART_PAUSED_MESSAGE =
  "O engine reiniciou no meio desta operação com a pausa global das automações ativa: a recuperação automática não foi retomada. Desative a pausa e retome a operação pelo histórico.";
export const restartFailedMessage = (reason: string) =>
  `O engine reiniciou no meio desta operação e a recuperação automática não pôde ser retomada (${reason.slice(0, 200)}). Confira e retome a operação pelo histórico.`;
export const RESTART_OLD_MESSAGE =
  "Esta operação ficou interrompida num reinício antigo do engine e não foi retomada sozinha. Confira a posição antes de retomar.";
/** How recent the recovery's last state must be, before this start, for
 * the start to resume it; and how old its plan may be at most. */
export const RESTART_RESUME_WINDOW_MS = 15 * 60_000;
export const RESTART_RESUME_MAX_AGE_MS = 24 * 3_600_000;

/** The run before this one and this start: the recovery a job of that run
 * wrote last is the only one resumed. */
export type RestartRun = {
  /** When this instance started (ms). */
  startedAt: number;
  /** The instance that held the engine before (its lease record): when it
   * started. Absent: nothing is known of it, and nothing is resumed. */
  previousStartedAt?: string;
};
/** Its recovery was written by a job of the instance that just stopped
 * (within that instance's life, before this start), at most
 * RESTART_RESUME_WINDOW_MS before this start, on a plan created at most
 * RESTART_RESUME_MAX_AGE_MS ago. A record with no time on its recovery
 * (older than the mark) is not. */
export function recoveryOfPreviousRun(op: Operation, run: RestartRun) {
  const at = Date.parse(op.recovery?.at ?? "");
  const since = Date.parse(run.previousStartedAt ?? "");
  const created = Date.parse(op.createdAt);
  return (
    Number.isFinite(at) &&
    Number.isFinite(since) &&
    Number.isFinite(created) &&
    at >= since &&
    at <= run.startedAt &&
    at >= run.startedAt - RESTART_RESUME_WINDOW_MS &&
    created >= run.startedAt - RESTART_RESUME_MAX_AGE_MS
  );
}

/** Left "running" by the process before this one, and no one else picks it
 * up: not the TP/SL or follower whose own operation it is (their jobs resume
 * it after the unlock, or pause it), not "taxas ao sair por cima" (its rule
 * ends or restarts what it left), not the conversion of a withdrawal that is
 * complete (the automatic resume of a Zap Out takes that one, by the owner's
 * switch), and never a swap or a dust burn (no recovery renews them). */
export function interruptedByRestart(
  op: Operation,
  network: string,
  active: (id: string) => boolean = recoveryJobActive,
) {
  return (
    op.network === network &&
    !op.cancelledAt &&
    op.recovery?.state === "running" &&
    !active(op.id) &&
    op.status !== "completed" &&
    op.status !== "cancelled" &&
    op.input.action !== "swap" &&
    op.input.action !== "burn" &&
    op.input.action !== "limit-order" &&
    !op.input.exitRuleId &&
    !op.input.followRuleId &&
    // A block of the owner's "Redistribuir por blocos": its episode's job
    // takes it up after the restart, or stops with the resume
    // (reshape-episode.ts resumeInterruptedReshapeEpisodes).
    !op.input.reshapeBlock &&
    !isFeesAboveClaim(op) &&
    !isFeesAboveSale(op)
  );
}

export type RecoveryRestartDependencies = {
  network: string;
  /** This start and the run before it (engine-runtime.ts). Absent: every
   * interrupted recovery is an old one. */
  run?: RestartRun;
  /** The unlocked vault of the engine; null while it is locked. */
  vault: () => { wallet: string; grant: string } | null;
  /** The vault's wallet even while it is locked. */
  address: () => string | null;
  operations: (wallet: string) => Promise<Operation[]>;
  /** Global pause of the automations. */
  paused: (wallet: string) => Promise<boolean>;
  active: (id: string) => boolean;
  start: (op: Operation, grant: string) => Promise<Operation>;
  pause: (
    id: string,
    wallet: string,
    message: string,
    options?: { quiet?: boolean },
  ) => Promise<Operation | null>;
  notify: (event: NotificationEvent) => void;
  audit: typeof appendAudit;
  log: (message: string) => void;
};
const defaults: RecoveryRestartDependencies = {
  network: engineNetwork,
  vault: engineVaultGrant,
  address: () => vaultStatus().address,
  operations: (wallet) => list<Operation>("operation", wallet),
  paused: automationPaused,
  active: recoveryJobActive,
  start: async (op, grant) =>
    (await import("./operation-recovery")).startRecovery(op, grant),
  pause: async (id, wallet, message, options) =>
    (await import("./operation-recovery")).pauseOrphanedRecovery(
      id,
      wallet,
      message,
      options,
    ),
  notify,
  audit: appendAudit,
  log: (message) => console.log(message),
};

/** Engine start, once: the operations the restart interrupted
 * (resumeInterruptedRecoveries), then the owner's reshapes in blocks
 * (reshape-episode.ts resumeInterruptedReshapeEpisodes), each in its own
 * try: a failure of one is told and never skips the other. */
export async function resumeAfterRestart(steps: {
  recoveries: () => Promise<unknown>;
  episodes: () => Promise<unknown>;
  failed: (what: "recoveries" | "episodes", error: unknown) => void;
}) {
  try {
    await steps.recoveries();
  } catch (error) {
    steps.failed("recoveries", error);
  }
  try {
    await steps.episodes();
  } catch (error) {
    steps.failed("episodes", error);
  }
}
/** Resume (or pause, saying why) every operation of the engine's wallet that
 * the restart interrupted. Returns the ids of each kind. */
export async function resumeInterruptedRecoveries(
  overrides: Partial<RecoveryRestartDependencies> = {},
) {
  const d = { ...defaults, ...overrides };
  const done = {
    resumed: [] as string[],
    paused: [] as string[],
    /** Left by an older run: paused, told once for all. */
    old: [] as string[],
  };
  const vault = d.vault();
  const wallet = vault?.wallet ?? d.address();
  if (!wallet) return done;
  const interrupted = (await d.operations(wallet)).filter(
    (op) =>
      op.wallet === wallet && interruptedByRestart(op, d.network, d.active),
  );
  if (!interrupted.length) return done;
  const held = vault ? await d.paused(wallet) : false;
  const resumed: Operation[] = [];
  const old: Operation[] = [];
  for (const op of interrupted) {
    // Read again by each call: a job may have been attached meanwhile.
    if (d.active(op.id)) continue;
    if (!d.run || !recoveryOfPreviousRun(op, d.run)) {
      const paused = await d.pause(op.id, wallet, RESTART_OLD_MESSAGE, {
        quiet: true,
      });
      if (paused?.recovery?.state === "paused") {
        old.push(paused);
        done.old.push(op.id);
        d.log(
          `[engine] Recuperação deixada por um reinício antigo pausada: ${op.id} (${op.summary}).`,
        );
      }
      continue;
    }
    let reason = !vault
      ? RESTART_LOCKED_MESSAGE
      : held
        ? RESTART_PAUSED_MESSAGE
        : undefined;
    if (!reason) {
      try {
        const started = await d.start(op, vault!.grant);
        if (d.active(op.id) && started.recovery?.state === "running") {
          resumed.push(started);
          done.resumed.push(op.id);
          d.log(
            `[engine] Recuperação retomada após o reinício: ${op.id} (${op.summary}).`,
          );
          await d
            .audit({
              wallet,
              category: "operation",
              level: "info",
              operation: op.id,
              position: op.input.position,
              message:
                "Recuperação retomada após o reinício do engine (mesmas assinaturas; renovação só após a prova finalizada).",
            })
            .catch(() => undefined);
        }
        continue;
      } catch (error) {
        reason = restartFailedMessage(describeError(error));
      }
    }
    const paused = await d.pause(op.id, wallet, reason);
    if (paused?.recovery?.state === "paused") {
      done.paused.push(op.id);
      d.log(
        `[engine] Recuperação interrompida pelo reinício pausada: ${op.id} (${op.summary}).`,
      );
    }
  }
  if (old.length)
    // Once for all of them: a store full of old records is not a burst of
    // notices. Each one's own record says the same in the history.
    d.notify({
      type: "operation-attention",
      level: "warning",
      wallet,
      ...(old.length === 1
        ? { pool: old[0].input.pool, position: old[0].input.position }
        : {}),
      title: (old.length === 1
        ? `Operação interrompida num reinício antigo: ${old[0].summary}`
        : `${old.length} operações interrompidas em reinícios antigos do engine`
      ).slice(0, 160),
      details: [
        old.length === 1
          ? RESTART_OLD_MESSAGE
          : "Ficaram interrompidas em reinícios antigos do engine e não foram retomadas sozinhas. Confira cada posição antes de retomar.",
        ...old
          .slice(0, 5)
          .map((op) => `• ${op.summary} (${op.id.slice(0, 8)})`),
        ...(old.length > 5 ? [`… e mais ${old.length - 5}.`] : []),
        "Nada foi assinado nem enviado agora. Para continuar uma delas: Histórico → a operação → Retomar.",
      ],
      subject: `recovery-restart-old:${old.map((op) => op.id).join(",")}`.slice(
        0,
        200,
      ),
    });
  if (resumed.length)
    // Once, for all of them: what each one does next is told as it happens.
    // Its own type: the "⚙️ Engine" group, off by default, never silences it.
    d.notify({
      type: "operation-resumed",
      level: "info",
      wallet,
      ...(resumed.length === 1
        ? { pool: resumed[0].input.pool, position: resumed[0].input.position }
        : {}),
      title: (resumed.length === 1
        ? `Operação retomada após o reinício: ${resumed[0].summary}`
        : `${resumed.length} operações retomadas após o reinício`
      ).slice(0, 160),
      details: [
        "O engine reiniciou no meio da operação. A recuperação automática voltou a acompanhá-la: reenvia as mesmas assinaturas e renova só as etapas pendentes, nos limites aprovados.",
        ...(resumed.length > 1
          ? [
              ...resumed.slice(0, 5).map((op) => `• ${op.summary}`),
              ...(resumed.length > 5
                ? [`… e mais ${resumed.length - 5}.`]
                : []),
            ]
          : []),
      ],
      subject: `recovery-restart:${resumed.map((op) => op.id).join(",")}`.slice(
        0,
        200,
      ),
    });
  return done;
}
