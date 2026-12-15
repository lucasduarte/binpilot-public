import type { RangeFollowRule, ServiceJobStatus } from "./types";

export const activeServiceState = (state: string) =>
  ["arming", "watching", "moving", "exiting"].includes(state);
export function serviceStatus(
  state: string,
  job: ServiceJobStatus,
  unlocked: boolean,
  now = Date.now(),
  /** Longer than the monitor's slowest idle HTTP fallback. */
  staleMs = 45000,
) {
  if (!activeServiceState(state))
    return {
      label:
        (
          {
            paused: "Pausado",
            disabled: "Desativado",
            entered: "Entrou na faixa",
            completed: "Concluído",
            stopped: "Encerrado",
          } as Record<string, string>
        )[state] || state,
      tone: state === "completed" || state === "entered" ? "green" : "",
    };
  if (!unlocked) return { label: "Aguardando cofre", tone: "amber" };
  if (!job.attached)
    return { label: "Retomando automaticamente", tone: "amber" };
  const at = job.lastStartedAt ? Date.parse(job.lastStartedAt) : undefined;
  if (at !== undefined && now - at > (job.busy ? 120000 : staleMs))
    return { label: "Verificação atrasada", tone: "amber" };
  if (job.errors) return { label: "Tentando novamente", tone: "amber" };
  if (state === "arming")
    return { label: "Aguardando depósito", tone: "amber" };
  if (state === "moving" || state === "exiting")
    return { label: "Executando operação", tone: "amber" };
  return { label: job.busy ? "Verificando" : "Monitorando", tone: "green" };
}
/** Range follower: its idle fallback reaches 60 s (always while farming),
 * and a follower inside its range is farming, not idle. */
export function followerStatus(
  rule: Pick<RangeFollowRule, "state" | "inRangeSince">,
  job: ServiceJobStatus,
  unlocked: boolean,
  now = Date.now(),
) {
  const status = serviceStatus(rule.state, job, unlocked, now, 90000);
  return rule.state === "watching" &&
    rule.inRangeSince &&
    status.label === "Monitorando"
    ? { label: "Na faixa (farmando)", tone: "green" }
    : status;
}
