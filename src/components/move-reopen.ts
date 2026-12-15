import { exitTriggerConfigSchema } from "@/lib/position-exit-policy";
import { parseStored } from "@/lib/stored-schema";
import {
  defaultFollowLimits,
  followLimitsSchema,
  storedFollowLimits,
  withoutFollowExpander,
} from "@/lib/range-follow-budget";
import {
  followExpanderWidthError,
  followingRange,
} from "@/lib/range-follow-policy";
import {
  followTriggerOf,
  followTriggerSchema,
} from "@/lib/range-follow-trigger";
import { isFollowActive } from "@/lib/rule-state";
import { SOL } from "@/lib/tokens";
import type {
  ExitTriggerConfig,
  FollowLimits,
  FollowTrigger,
  OperationInput,
  PositionExitRule,
  RangeFollowRule,
  Strategy,
} from "@/lib/types";

export type MovePlan = {
  width: number;
  strategy: Strategy;
  amountY: string;
  /** The position's TP/SL, armed again on the new one. */
  exitTrigger?: ExitTriggerConfig;
  /** Its follower, armed again on the new one. */
  follow?: { limits: FollowLimits; trigger: FollowTrigger };
  /** What happens to each automation, in the words of the authorization. */
  automations: string[];
};

const exitPaused: Partial<Record<PositionExitRule["state"], string>> = {
  paused: "está pausado nesta posição",
  disabled: "está desligado nesta posição",
  exiting: "uma saída dele está em andamento",
  completed: "já saiu nesta posição",
};
const followPaused: Partial<Record<RangeFollowRule["state"], string>> = {
  paused: "está pausado nesta posição",
  stopped: "está parado nesta posição",
  entered: "já terminou nesta posição",
};

/** The reopening planned for `position` and what it carries. */
export function movePlanFor(
  position: {
    minBin: number;
    maxBin: number;
    amountX: string;
    amountY: string;
    pool: { y: { mint: string } };
  },
  strategy: Strategy,
  rules: { exit?: PositionExitRule; follower?: RangeFollowRule },
  /** A new TP/SL needs the mainnet and a Jupiter key (execution.ts). */
  exitAvailable: boolean,
): MovePlan {
  const plan: MovePlan = {
    width: position.maxBin - position.minBin + 1,
    strategy,
    amountY: position.amountY,
    automations: [],
  };
  const exit = rules.exit && !rules.exit.endedAt ? rules.exit : undefined;
  // The stored rule: a key a newer version wrote is left out (said below)
  // instead of dropping the whole TP/SL; a known bad value still does.
  const storedExit = exit
    ? parseStored(exitTriggerConfigSchema, exit.config, "TP/SL da posição")
    : undefined;
  const exitConfig = storedExit?.result;
  if (!exit) plan.automations.push("Sem TP/SL na nova posição (esta não tem).");
  else if (exit.state !== "arming" && exit.state !== "watching")
    plan.automations.push(
      `O TP/SL não é recriado: ${exitPaused[exit.state] ?? "não está ativo"}.`,
    );
  else if (!exitAvailable)
    plan.automations.push(
      "O TP/SL não é recriado: exige a mainnet e a chave Jupiter.",
    );
  else if (!exitConfig?.success)
    plan.automations.push(
      "O TP/SL não é recriado: as regras dele não valem para uma nova abertura. Configure-o de novo na nova posição.",
    );
  else {
    plan.exitTrigger = exitConfig.data;
    plan.automations.push(
      "O TP/SL desta posição é recriado na nova com as mesmas regras; o PnL dela conta a partir da reabertura.",
      ...(storedExit!.dropped.length
        ? [
            `Campos do TP/SL que esta versão não conhece ficam de fora: ${storedExit!.dropped.join(", ")}.`,
          ]
        : []),
    );
  }
  const follower =
    rules.follower && !rules.follower.endedAt ? rules.follower : undefined;
  // Its limits as stored: an expander maximum saved before the compute
  // bound is carried at the bound, said below (never a reason to drop it).
  const storedFollow = follower
    ? storedFollowLimits(follower.limits ?? defaultFollowLimits)
    : undefined;
  const limits = storedFollow
    ? followLimitsSchema.safeParse(storedFollow.limits)
    : undefined;
  const trigger = follower
    ? followTriggerSchema.safeParse(followTriggerOf(follower))
    : undefined;
  if (!follower)
    plan.automations.push("Sem acompanhamento na nova posição (esta não tem).");
  else if (follower.grid)
    plan.automations.push("O Auto Grid não é recriado na nova posição.");
  else if (!isFollowActive(follower))
    plan.automations.push(
      `O acompanhamento não é religado: ${followPaused[follower.state] ?? "não está ativo"}.`,
    );
  else if (
    position.pool.y.mint !== SOL ||
    !(Number(position.amountY) > 0) ||
    Number(position.amountX) !== 0
  )
    plan.automations.push(
      "O acompanhamento não é religado: a nova posição não seria só SOL abaixo do preço.",
    );
  else if (!limits?.success || !trigger?.success)
    plan.automations.push(
      "O acompanhamento não é religado: as configurações dele não valem para uma nova abertura. Ligue-o de novo na nova posição.",
    );
  else {
    // The reopen is sent once the close landed: an expander whose maximum
    // is not above the width the new range keeps would refuse it (the
    // opening's check) and leave the SOL in the wallet. It is left off,
    // said so; the rest of the follower is carried.
    const widthError = followExpanderWidthError(limits.data, plan.width);
    plan.follow = {
      limits: widthError ? withoutFollowExpander(limits.data) : limits.data,
      trigger: trigger.data,
    };
    plan.automations.push(
      "O acompanhamento é religado na nova com o mesmo gatilho e os mesmos limites; a contagem de movimentos e o prazo recomeçam.",
      ...(widthError
        ? [
            `O modo expander não é religado: a largura máxima dele (${limits.data.expanderMaxBins} bins) não passa da largura da faixa nova (${plan.width} bins), então ele não alargaria nada. Ligue-o de novo nos limites, se quiser, com uma largura máxima maior.`,
          ]
        : storedFollow?.note
          ? [storedFollow.note]
          : []),
    );
  }
  return plan;
}

/** The opening of the reopen, at the active bin read after the close:
 * SOL only right below the price, with the slippage and priority limits
 * approved for the close, and the automations the plan carries (none when
 * the global pause of the automations is on: such an opening is refused,
 * vault-commands.ts). */
export function reopenInput(
  plan: MovePlan,
  pool: { address: string; activeId: number },
  limits: Pick<OperationInput, "slippageBps" | "priorityFeeLamports">,
  automationsPaused = false,
): OperationInput {
  const range = followingRange({ width: plan.width, gap: 1 }, pool.activeId);
  const follow = automationsPaused ? undefined : plan.follow;
  const exitTrigger = automationsPaused ? undefined : plan.exitTrigger;
  return {
    action: "open",
    pool: pool.address,
    strategy: plan.strategy,
    minBin: range.minBin,
    maxBin: range.maxBin,
    amountX: "0",
    amountY: plan.amountY,
    followRange: !!follow,
    ...(follow
      ? {
          followLimits: follow.limits,
          followTrigger: follow.trigger,
          // Re-anchored right below the price at the build, as an opening
          // from the wizard is (range-follow-policy.ts).
          followAnchorBin: pool.activeId,
        }
      : {}),
    ...(exitTrigger ? { exitTrigger } : {}),
    slippageBps: limits.slippageBps,
    priorityFeeLamports: limits.priorityFeeLamports,
  };
}

/** Whether the plan carries any automation (what the global pause drops). */
export const carriesAutomation = (plan: MovePlan) =>
  !!plan.exitTrigger || !!plan.follow;

/** The global pause of the automations as the move reads it: a read that
 * fails is tried once more; undefined when both fail. */
export async function readAutomationPause(
  read: () => Promise<boolean>,
): Promise<boolean | undefined> {
  for (let attempt = 0; attempt < 2; attempt++)
    try {
      return await read();
    } catch {
      /* Tried once more, then unknown. */
    }
  return undefined;
}

export const PAUSE_UNREADABLE =
  "Não foi possível ler o estado das automações (pausa global): nada foi feito, a posição continua aberta. Tente de novo.";
/** Before the close: why the move must not start. With automations to
 * carry and the pause unreadable, the reopen could be refused after the
 * close (the engine counts a pause it cannot read as on), leaving the
 * position closed and its SOL in the wallet: nothing starts. */
export function moveStartRefusal(
  plan: MovePlan,
  pause: boolean | undefined,
  /** The symbols of the pool's tokens on the transfer-hook allowlist. */
  hookSymbols: readonly string[] = [],
): string | undefined {
  if (hookSymbols.length) return hookMoveRefusal(hookSymbols);
  return carriesAutomation(plan) && pause === undefined
    ? PAUSE_UNREADABLE
    : undefined;
}

/** Closing and reopening needs the reopen to be an opening, and an opening of
 * a transfer-hook allowlist token is built only with the owner's reading of
 * the risk notice (execution.ts, acceptHookRisk). The reopen runs unattended
 * right after the close, so the move does not start at all: nothing is
 * closed, the position stays as it is. */
export const hookMoveRefusal = (symbols: readonly string[]) =>
  `${symbols.join(", ")}: para este token, feche e reabra a posição manualmente. A reabertura exige ler o aviso de risco de bloqueio, e a troca automática de faixa (fechar e reabrir) não pode pedir isso depois que a posição já foi fechada. Nada foi feito, a posição continua aberta.`;

/** At the reopen (the close is done): the automations stay out when the
 * pause is on or could not be read, so the opening itself is never refused
 * for them. */
export const reopenWithoutAutomations = (pause: boolean | undefined) =>
  pause !== false;
