import { formatLocalStamp } from "./telegram-format";
import type { NotificationEvent } from "./notify";
import type { PositionExitRule, RangeFollowRule } from "./types";

/** "O engine iniciou com o cofre travado": after a reboot, a crash or a
 * restart the engine may come up without the vault key, and then no stop
 * loss, take profit or range follower can sign. The owner is told at each
 * such start:
 * - the auto-unlock was on and failed: always;
 * - the auto-unlock is off, or the vault was locked by hand: only when there
 *   are automations waiting for the vault.
 * Once per start (never per tick), and an engine restarting in a loop tells
 * at most once per NOTIFICATION_COOLDOWN_MS["vault-locked-start"] (10 min),
 * across restarts: the subject is the same for every start, so the notifier's
 * persisted cooldown applies, and the start time in the text keeps a later
 * start from being taken for a repeat of an earlier one.
 * Nothing here carries a local path or the user name: it leaves the computer.
 * Kept free of the execution stack: the engine imports it at start. */
export const LOCKED_START_SUBJECT = "locked-start";
export type LockedStart =
  | { state: "failed"; notice: string }
  | { state: "absent" }
  | { state: "locked-by-user" };

/** Rules that would act if the vault were open: TP/SL not paused, finished
 * or archived, and range followers not paused, stopped or archived. */
export function countWaitingAutomations(
  exits: Pick<PositionExitRule, "state" | "endedAt">[],
  followers: Pick<RangeFollowRule, "state" | "endedAt">[],
) {
  return {
    exits: exits.filter(
      (rule) =>
        !rule.endedAt && ["arming", "watching", "exiting"].includes(rule.state),
    ).length,
    followers: followers.filter(
      (rule) =>
        !rule.endedAt && ["arming", "watching", "moving"].includes(rule.state),
    ).length,
  };
}
export type WaitingAutomations = ReturnType<typeof countWaitingAutomations>;

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** The notice for this start, or null when there is nothing to tell.
 * `waiting: null` means the rules could not be read: said, not hidden. */
export function lockedStartNotice(
  start: LockedStart,
  waiting: WaitingAutomations | null,
  startedAt: number,
): NotificationEvent | null {
  const total = waiting ? waiting.exits + waiting.followers : 0;
  if (start.state !== "failed" && waiting && total === 0) return null;
  const reason =
    start.state === "failed"
      ? `A abertura automática falhou: ${start.notice}`
      : start.state === "locked-by-user"
        ? "O cofre foi bloqueado manualmente e continua assim até ser aberto com a senha."
        : "A abertura automática do cofre está desligada.";
  const protection = !waiting
    ? "Não foi possível conferir as automações salvas: nenhuma delas assina com o cofre travado."
    : total === 0
      ? "Nenhuma automação ativa no momento; as próximas não assinam com o cofre travado."
      : `Sem proteção até abrir o cofre: ${[
          waiting.exits
            ? plural(
                waiting.exits,
                "saída automática (stop loss/take profit)",
                "saídas automáticas (stop loss/take profit)",
              )
            : "",
          waiting.followers
            ? plural(
                waiting.followers,
                "acompanhamento de faixa",
                "acompanhamentos de faixa",
              )
            : "",
        ]
          .filter(Boolean)
          .join(" e ")}.`;
  return {
    type: "vault-locked-start",
    level: "error",
    title: "O engine iniciou com o cofre travado",
    subject: LOCKED_START_SUBJECT,
    details: [
      reason,
      protection,
      "Abra o cofre com a senha no painel.",
      `Engine iniciado em ${formatLocalStamp(startedAt)}.`,
    ],
  };
}

/** The saved auto-unlock (Linux) is on and cannot open the vault: told when
 * the vault is opened with the password, so the owner learns it the same
 * day instead of at the next reboot. */
export function brokenAutoUnlockNotice(
  short: string,
  wallet?: string,
): NotificationEvent {
  return {
    type: "vault-auto-unlock-failed",
    level: "warning",
    wallet,
    title: "A abertura automática não vai funcionar",
    subject: "auto-unlock-broken",
    details: [
      `A abertura automática está ligada mas não vai funcionar: ${short}. Ligue de novo em Serviços → Cofre.`,
      "Até lá, depois de reiniciar o computador o cofre só abre com a senha.",
    ],
  };
}

/** The vault opened by itself, but a folder above the key can be changed by
 * other users (Linux): a warning, never a refusal to open at start. */
export function looseKeyFolderNotice(shorts: string[]): NotificationEvent {
  return {
    type: "vault-auto-unlock-failed",
    level: "warning",
    title: "Abertura automática: pasta aberta a outros usuários",
    subject: "auto-unlock-warning",
    details: [
      ...shorts.map((short) => `${short[0].toUpperCase()}${short.slice(1)}.`),
      "O cofre abriu normalmente. Corrija a permissão: o comando está em Serviços → Cofre e no log do engine.",
    ],
  };
}
