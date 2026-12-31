import type { SplitLadderRule } from "./split-ladder-policy";

/** The owner's switches of a ladder (Telegram card, panel): pause, resume
 * and "Encerrar". None of them signs anything here: a pause only stops the
 * watch's automatic steps and notices, and "Encerrar" marks the ladder for
 * the watch, which closes every open part (tokens kept, nothing sold) and
 * ends it (split-ladder-watch.ts). Every change is a compare-and-swap on the
 * stored ladder, tried again when the watch changed it meanwhile. */

export type SplitLadderControlDependencies = {
  get: (wallet: string, id: string) => Promise<SplitLadderRule | null>;
  replace: (
    before: SplitLadderRule,
    patch: Partial<SplitLadderRule>,
  ) => Promise<SplitLadderRule | null>;
};

export type SplitLadderControlResult = {
  ok: boolean;
  message: string;
  ladder?: SplitLadderRule;
  /** It already was what was asked: nothing changed. */
  already?: boolean;
};

type Change =
  | { refuse: string }
  | { already: string }
  | { patch: Partial<SplitLadderRule>; message: string };

/** What each switch does to a ladder as it is now (pure). */
export function splitLadderChange(
  rule: SplitLadderRule,
  action: "pause" | "resume" | "end",
): Change {
  if (rule.state === "ended")
    return { refuse: "Esta escada já foi encerrada." };
  if (rule.ending)
    return action === "end"
      ? { already: "A escada já está sendo encerrada." }
      : { refuse: "A escada está sendo encerrada: as partes estão fechando." };
  if (action === "end")
    return {
      patch: { ending: true },
      message:
        "Encerrando: fecho as partes abertas uma por vez (os tokens voltam para a carteira, nada é vendido) e aviso quando terminar.",
    };
  if (action === "pause")
    return rule.state === "paused"
      ? { already: "A escada já está pausada." }
      : {
          patch: { state: "paused" },
          message:
            "Escada pausada: sem avisos e sem remontagem automática até retomar. As partes abertas continuam na pool.",
        };
  return rule.state === "active"
    ? { already: "A escada já está ativa." }
    : {
        patch: { state: "active", aboveSince: undefined },
        message: "Escada retomada.",
      };
}

/** A ladder of records restored from a copy, before the global pause is
 * turned off (automation-safety.ts deactivate): paused, and whatever it had
 * under way when the copy was made dropped (drawing itself again, the first
 * part to open again, an "Encerrar" half way), so nothing of another moment
 * goes on by itself. The owner resumes it (the watch then decides by the
 * price of that moment) or ends it again. Undefined: nothing to change. */
export function splitLadderRestoredPatch(
  rule: SplitLadderRule,
): Partial<SplitLadderRule> | undefined {
  if (rule.state === "ended") return undefined;
  if (
    rule.state === "paused" &&
    !rule.rebuilding &&
    !rule.ending &&
    rule.reopenTries === undefined &&
    rule.reopenAt === undefined
  )
    return undefined;
  return {
    state: "paused",
    rebuilding: undefined,
    ending: undefined,
    reopenTries: undefined,
    reopenAt: undefined,
    aboveSince: undefined,
  };
}

export function createSplitLadderControl(d: SplitLadderControlDependencies) {
  async function apply(
    wallet: string,
    id: string,
    action: "pause" | "resume" | "end",
  ): Promise<SplitLadderControlResult> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const rule = await d.get(wallet, id);
      if (!rule) return { ok: false, message: "Escada não encontrada." };
      const change = splitLadderChange(rule, action);
      if ("refuse" in change)
        return { ok: false, message: change.refuse, ladder: rule };
      if ("already" in change)
        return {
          ok: true,
          already: true,
          message: change.already,
          ladder: rule,
        };
      const next = await d.replace(rule, change.patch);
      if (next) return { ok: true, message: change.message, ladder: next };
    }
    return {
      ok: false,
      message: "A escada mudou várias vezes seguidas; tente de novo.",
    };
  }
  return {
    pause: (wallet: string, id: string) => apply(wallet, id, "pause"),
    resume: (wallet: string, id: string) => apply(wallet, id, "resume"),
    end: (wallet: string, id: string) => apply(wallet, id, "end"),
  };
}
