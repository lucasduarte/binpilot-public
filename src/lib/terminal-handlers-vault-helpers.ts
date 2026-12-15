/** The vault routes' helpers (terminal-handlers-vault.ts): password attempts
 * under the unlock throttle, the auto-unlock set up after a password unlock,
 * and the emergency lock that survives a restart. */
import { randomBytes } from "node:crypto";
import { isTrustedDevice, requireBrowserKey } from "@/lib/auth";
import { brokenAutoUnlockNotice } from "@/lib/locked-start-notice";
import {
  vaultStatus,
  throttleUnlock,
  setVaultLockedByUser,
  verifyVaultPassword,
} from "@/lib/server-wallet";
import {
  AutoUnlockLeftoverError,
  autoUnlockStatus,
  disableAutoUnlock,
  ensureAutoUnlock,
  keystoreKeepsKey,
  type AutoUnlockSetup,
} from "@/lib/auto-unlock";
import { appendSystemEvent } from "@/lib/store";
import { notify } from "@/lib/notify";
import { logSwallowed } from "./diagnostic-log";

export const newGrantId = () => `engine:${randomBytes(24).toString("hex")}`;
export const verifyPassword = (password: string) =>
  verifyVaultPassword(password);
/** One password attempt under the unlock throttle, counted for this
 * browser's key; a trusted browser is exempt from the global ceiling. */
export async function unlockAttempt() {
  const browser = await requireBrowserKey();
  const address = vaultStatus().address;
  return throttleUnlock(browser, {
    trusted: !!address && (await isTrustedDevice(address)),
  });
}
/** The password check of an attempt: a failure grows this browser's pause,
 * a success clears it. */
export async function passwordAttempt<T>(
  work: () => Promise<T>,
  attempt?: Awaited<ReturnType<typeof unlockAttempt>>,
) {
  const current = attempt ?? (await unlockAttempt());
  try {
    const result = await work();
    current.succeeded();
    return result;
  } catch (error) {
    current.failed();
    throw error;
  }
}
/** After a password unlock/import: keep the vault opening by itself on every
 * engine start (DPAPI), unless the user turned that off. Never throws. */
export async function setupAutoUnlock(
  wallet: string,
  password: string,
): Promise<AutoUnlockSetup> {
  const secret = Buffer.from(password, "utf8");
  try {
    const result = await ensureAutoUnlock(secret);
    if (result.state === "enabled")
      await appendSystemEvent({
        wallet,
        category: "system",
        level: "info",
        message: "Abertura automática do cofre ativada neste computador.",
      });
    if (result.state === "failed")
      await appendSystemEvent({
        wallet,
        category: "system",
        level: "warning",
        message: "Não foi possível ativar a abertura automática do cofre.",
        data: { error: result.message },
      });
    return result.state;
  } catch (error) {
    logSwallowed("terminal-handlers:setupAutoUnlock", error);
    return "failed";
  } finally {
    secret.fill(0);
    await tellBrokenAutoUnlock(wallet);
  }
}
/** The vault was just opened with the password while the saved auto-unlock
 * (Linux) cannot work: the owner is told now, once per engine run, instead
 * of finding out at the next reboot. Paths stay in the local log and the
 * panel; the notification carries the short reason. Never throws. */
async function tellBrokenAutoUnlock(wallet: string) {
  const state = globalThis as unknown as {
    binpilotAutoUnlockBrokenTold?: true;
  };
  try {
    if (!keystoreKeepsKey()) return;
    const status = autoUnlockStatus();
    const problem =
      status.broken ??
      (status.invalid
        ? {
            reason: "o arquivo salvo não corresponde a este cofre",
            short: "o arquivo salvo não corresponde a este cofre",
          }
        : undefined);
    if (!problem) {
      state.binpilotAutoUnlockBrokenTold = undefined;
      return;
    }
    if (state.binpilotAutoUnlockBrokenTold) return;
    state.binpilotAutoUnlockBrokenTold = true;
    console.error(
      `[cofre] A abertura automática está ligada mas não vai funcionar: ${problem.reason}`,
    );
    await appendSystemEvent({
      wallet,
      category: "system",
      level: "warning",
      message: "A abertura automática está ligada mas não vai funcionar.",
      data: { reason: problem.short },
    });
    notify(brokenAutoUnlockNotice(problem.short, wallet));
  } catch (error) {
    logSwallowed("terminal-handlers:tellBrokenAutoUnlock", error);
    /* the unlock itself succeeded */
  }
}
export const EMERGENCY_LOCK_NOT_DURABLE =
  "O bloqueio do cofre não sobrevive a um reinício: a abertura automática continua ativa.";
/** Emergency lock: recorded in the owner-only vault preferences so the
 * engine's auto-unlock skips it on every start. If that write fails, the
 * auto-unlock blob is removed instead (the next password unlock recreates
 * it), so the lock still survives a restart. False when neither could be
 * written: the vault is locked now and opens by itself on the next start.
 *
 * Where the keystore keeps a key of its own on disk (Linux), an emergency
 * lock also zeroes and deletes that key and the blob: nothing that opens the
 * vault without the password stays on this computer. `leftover` names a file
 * that could not be deleted (the lock itself holds either way). */
export async function persistEmergencyLock(
  wallet: string,
): Promise<{ durable: boolean; leftover?: string }> {
  /** Removes the auto-unlock. Throws only when it is still able to open. */
  const wipe = async () => {
    try {
      disableAutoUnlock({ because: "emergency" });
      return {};
    } catch (error) {
      if (!(error instanceof AutoUnlockLeftoverError)) throw error;
      // Off for good (one of its two files is gone); say what stayed. The
      // path goes to the local log and the panel, not to the system log
      // (redacted) nor to a notification.
      console.error(`[cofre] ${error.message}`);
      await appendSystemEvent({
        wallet,
        category: "system",
        level: "warning",
        message: error.message,
      });
      return { leftover: error.file };
    }
  };
  let recorded = false;
  try {
    setVaultLockedByUser(true);
    recorded = true;
  } catch (error) {
    await appendSystemEvent({
      wallet,
      category: "system",
      level: "warning",
      message: "Não foi possível gravar o bloqueio do cofre.",
      data: { error: error instanceof Error ? error.message : String(error) },
    });
  }
  if (recorded && !keystoreKeepsKey()) return { durable: true };
  try {
    return { durable: true, ...(await wipe()) };
  } catch {
    if (!recorded) {
      await appendSystemEvent({
        wallet,
        category: "system",
        level: "error",
        message: EMERGENCY_LOCK_NOT_DURABLE,
      });
      return { durable: false };
    }
    // The recorded lock holds across restarts; the files are still there.
    const leftover = "os arquivos da abertura automática deste computador";
    await appendSystemEvent({
      wallet,
      category: "system",
      level: "warning",
      message: `O cofre está bloqueado, mas não foi possível apagar ${leftover}.`,
    });
    return { durable: true, leftover };
  }
}
/** A password unlock is the only way out of the emergency lock. */
export async function clearEmergencyLock(wallet: string) {
  try {
    if (autoUnlockStatus().lockedByUser) setVaultLockedByUser(false);
  } catch (error) {
    await appendSystemEvent({
      wallet,
      category: "system",
      level: "warning",
      message: "Não foi possível liberar o bloqueio do cofre.",
      data: { error: error instanceof Error ? error.message : String(error) },
    });
  }
}
