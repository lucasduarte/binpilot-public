import { z } from "zod";
import Decimal from "decimal.js";
import {
  DUAL_REBUILD_MINUTES_MAX,
  dualDailyBudgetProblem,
  dualFollowWidthProblem,
  dualRange,
  dualSetDirection,
  dualSettingsProblem,
  dualShapeProblem,
  dualShapeText,
  dualTriggerSummary,
  type AutoGridDualRule,
  type DualShape,
  type DualSide,
} from "./auto-grid-dual-policy";
import {
  DUAL_AUTO_REBALANCE_DEFAULT,
  dualAutoRebalanceNotice,
  dualAutoRebalanceOf,
  dualAutoRebalanceOn,
  dualAutoRebalanceText,
  dualCurrentShape,
  dualDirectionAfter,
  dualRebalanceDecision,
  dualRebalanceTriggerFor,
  dualRebalanceTriggerView,
  type DualTriggerView,
} from "./auto-grid-dual-auto-rebalance";
import {
  DUAL_NEAR_BINS,
  dualRebalanceNear,
  type DualRebalanceNear,
} from "./auto-grid-dual-rebalance-view";
import { dualOpenedChangePercent } from "./auto-grid-dual-opened";
import {
  DUAL_OPENING_WAIT,
  DUAL_OWNER_PAUSED,
  dualWatchingMessage,
  dualAudit,
  dualBlocksLeft,
  dualCostReservation,
  dualPendingFate,
  dualRequestedPatch,
  dualSameShape,
  dualSettingsChanged,
  dualSettingsPatch,
  halfWithoutRun,
  launch,
  planDualOperation,
  type DualDeps,
  type DualRebalanceActor,
} from "./auto-grid-dual-follower";
import {
  dualDefaultsFrom,
  normalizeDualSettings,
  type DualLastUsed,
} from "./auto-grid-dual-last-used";
import { AUTO_GRID_DUAL_OFF_TEXT } from "./auto-grid-dual-flag";
import {
  rebalanceNowDriftRefusal,
  rebalanceNowHoldRefusal,
} from "./rebalance-now";
import { currentHistoryOrigin, withHistoryOrigin } from "./history-capture";
import { RefusalError } from "./refusal";
import type { Operation, OperationInput } from "./types";
import type { Quote } from "./quote";

/** What the owner does to a running Auto Grid dual (the control route of the
 * panel and the bot, parts 2 and 3): look at the rules and at the defaults of
 * the next opening, turn a direction ON or OFF, change the settings, pause,
 * resume, end, and "Rebalancear agora" with its preview. Nothing here moves
 * capital except the rebalance, which takes out the tokens and puts them back
 * in the SAME band with what the position holds now (no swap, nothing from the
 * wallet), after a preview the owner confirms, at the shape he picks (the
 * opening's by default). All I/O comes in through `DualControlDeps`. */

export type DualControlDeps = DualDeps & {
  rules: {
    list: (wallet: string) => Promise<AutoGridDualRule[]>;
    get: (wallet: string, id: string) => Promise<AutoGridDualRule | null>;
  };
  /** Plans WITHOUT storing it (the preview). */
  createPreview: (input: OperationInput, wallet: string) => Promise<Operation>;
  lastUsed: (wallet: string, world: Quote) => Promise<DualLastUsed | undefined>;
  poolInfo: (address: string) => Promise<{
    address: string;
    binStep: number;
    name: string;
    quote?: Quote;
  }>;
  vault: () => { wallet: string; grant: string } | null;
};

export type DualRuleView = AutoGridDualRule & {
  /** The trigger bins and the price moves they stand for (when readable). */
  triggers?: ReturnType<typeof dualTriggerSummary>;
  activeId?: number;
  binStep?: number;
  /** The fixed mark of the opening is in the rule (`openedBin`, `openedPrice`,
   * `openedAt`); this is how far the price is from it now, in % of the
   * opening's price (positive: above where it opened), when the pool is
   * readable. */
  openedChangePercent?: number;
  /** The shape of the OPENING (`settings.shape`). */
  shapeText: string;
  /** The shape the automatic rebalance redeposits in now. */
  currentShape: DualShape;
  currentShapeText: string;
  /** The automatic rebalance: its setting, the text of its state and, when the
   * pool is readable, its trigger bins and the price moves they stand for
   * (`downPercent`: the price falls this much; `upPercent`: it rises this
   * much, from the reference). */
  autoRebalance: {
    enabled: boolean;
    triggerPercent: number;
    text: string;
    downBin?: number;
    upBin?: number;
    downPercent?: number;
    upPercent?: number;
    /** That side's trigger bin is out of the band (the automatic rebalance
     * does not act there; its bin and price are left out). */
    downOutside?: true;
    upOutside?: true;
    /** A non-blocking warning (pt-BR) when a side would not fit one
     * transaction at the trigger, or the shape (Curve) tends to leave dust
     * out; and the widest trigger whose two sides fit. */
    warning?: string;
    maxTriggerPercent?: number;
  };
};

export type DualRebalancePreview = {
  rule: string;
  /** The active bin the preview was built at: the confirm carries it back. */
  activeBin: number;
  shape: DualShape;
  shapeText: string;
  mode: "full" | "sides" | "blocks";
  /** With "blocks": how many blocks (transactions, one after another). */
  blocks?: number;
  bins: NonNullable<Operation["reshapePreview"]>["bins"];
  builtAt: string;
  cost: { feesLamports: string; rentSol: number; reservedLamports?: string };
  moves: number;
  rebalances: number;
  /** The trigger of the automatic rebalance around this rebalance (the Auto
   * Grid's "Referência do gatilho: bin X → Y", "Próximo gatilho depois
   * disto" and "o gatilho já pede este rebalanceamento"). */
  trigger?: {
    /** The automatic rebalance is ON (else there is no trigger to say). */
    enabled: boolean;
    triggerPercent: number;
    referenceFrom: number;
    /** The price now inside the band: the reference becomes it; out of the
     * band the reference stays. */
    referenceTo: number;
    inBand: boolean;
    before: DualTriggerView;
    after: DualTriggerView;
    /** The automatic rebalance would do this one by itself now. */
    asks: boolean;
  };
  /** Each token in the bins nearest the price, before and after. */
  near?: DualRebalanceNear;
};
const PREVIEW_MAX_AGE_MS = 10 * 60_000;
const previews = new Map<string, DualRebalancePreview>();

const refuse = (message: string) => new RefusalError("limit", message);
type Notice = { warning?: string; maxTriggerPercent?: number };
/** The notice as the answers of the API carry it. */
const noticeApi = (notice: Notice) => ({
  ...(notice.warning ? { autoRebalanceWarning: notice.warning } : {}),
  ...(notice.maxTriggerPercent !== undefined
    ? { autoRebalanceMaxTriggerPercent: notice.maxTriggerPercent }
    : {}),
});
const noticeFields = (notice: Notice) => ({
  ...(notice.warning ? { warning: notice.warning } : {}),
  ...(notice.maxTriggerPercent !== undefined
    ? { maxTriggerPercent: notice.maxTriggerPercent }
    : {}),
});
const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
/** A shape from a request's value, or undefined when it is not one. */
function shapeFromRaw(raw: unknown): DualShape | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.kind === "mix")
    return {
      kind: "mix",
      bidaskPercent:
        typeof raw.bidaskPercent === "number" ? raw.bidaskPercent : 50,
    };
  return raw.kind === "bidask" || raw.kind === "curve" || raw.kind === "spot"
    ? { kind: raw.kind }
    : undefined;
}
/** The automatic rebalance of a settings change: `{enabled?, triggerPercent?}`
 * over what the rule has (a rule from before it existed is OFF, with 10%);
 * undefined = not changed; a string = why it is refused. */
function autoRebalanceChange(
  rule: Pick<AutoGridDualRule, "settings">,
  change: unknown,
) {
  if (change === undefined) return undefined;
  if (!isRecord(change)) return "Rebalanceamento automático inválido.";
  const current = dualAutoRebalanceOf(rule.settings);
  if (change.enabled !== undefined && typeof change.enabled !== "boolean")
    return "Rebalanceamento automático: ligado ou desligado.";
  if (
    change.triggerPercent !== undefined &&
    (typeof change.triggerPercent !== "number" ||
      !Number.isFinite(change.triggerPercent))
  )
    return "O gatilho do rebalanceamento automático deve ser um número.";
  return {
    enabled: change.enabled ?? current.enabled,
    triggerPercent: change.triggerPercent ?? current.triggerPercent,
  };
}
/** The price moves the trigger bins stand for, from the reference. */
function dualRebalanceMoves(
  referenceBin: number,
  binStep: number,
  bins: { downBin?: number; upBin?: number },
) {
  const r = new Decimal(1).plus(new Decimal(binStep).div(10_000));
  return {
    downPercent:
      bins.downBin !== undefined
        ? new Decimal(1)
            .minus(r.pow(bins.downBin - referenceBin))
            .mul(100)
            .toNumber()
        : undefined,
    upPercent:
      bins.upBin !== undefined
        ? r
            .pow(bins.upBin - referenceBin)
            .minus(1)
            .mul(100)
            .toNumber()
        : undefined,
  };
}
/** The trigger of the automatic rebalance before and after a "Rebalancear
 * agora" at `active` (what the follower writes when it lands: the reference
 * becomes the price inside the band, stays out of it; the direction of the
 * hysteresis as `settlePending` records it). Nothing when the pool step is
 * not known. */
export function rebalanceTriggerFacts(
  rule: Pick<AutoGridDualRule, "settings" | "referenceBin" | "lastDirection">,
  read: { minBin: number; maxBin: number; binStep: number },
  active: number,
): Pick<DualRebalancePreview, "trigger"> {
  if (
    !(Number.isSafeInteger(read.binStep) && read.binStep > 0) ||
    !Number.isSafeInteger(active)
  )
    return {};
  const auto = dualAutoRebalanceOf(rule.settings);
  const inBand = active >= read.minBin && active <= read.maxBin;
  const referenceTo = inBand ? active : rule.referenceBin;
  const band = { minBin: read.minBin, maxBin: read.maxBin };
  const before = {
    ...band,
    referenceBin: rule.referenceBin,
    lastDirection: rule.lastDirection,
  };
  const turned =
    inBand && (rule.settings.hysteresisBins ?? 0) > 0
      ? dualDirectionAfter(
          rule.settings,
          rule.referenceBin,
          active,
          rule.lastDirection,
        )
      : undefined;
  const after = {
    ...band,
    referenceBin: referenceTo,
    lastDirection: turned ?? rule.lastDirection,
  };
  return {
    trigger: {
      enabled: auto.enabled,
      triggerPercent: auto.triggerPercent,
      referenceFrom: rule.referenceBin,
      referenceTo,
      inBand,
      before: dualRebalanceTriggerView(before, rule.settings, read.binStep),
      after: dualRebalanceTriggerView(after, rule.settings, read.binStep),
      asks:
        dualRebalanceDecision(before, rule.settings, active, read.binStep)
          .kind === "rebalance",
    },
  };
}

/** Said by a rule moving whose owner asked to pause it, or to adjust it. */
export const DUAL_PAUSE_LATER =
  "Pausa pedida por você: aplico assim que o envio em andamento terminar (nada do que já saiu é cancelado).";
export const DUAL_ADJUST_LATER =
  "Ajuste pedido por você: aplico assim que o envio em andamento terminar (nada do que já saiu é cancelado).";

export function createDualControl(d: DualControlDeps) {
  async function ruleOf(wallet: string, position: string) {
    const rule = await d.rules.get(wallet, `${wallet}:${position}`);
    if (!rule || rule.endedAt)
      throw refuse("Esta posição não tem Auto Grid dual ativo.");
    // What the owner asked while an operation was in flight, which settled
    // before the follower's next look applied it: applied here first, so
    // every command builds on what he already asked (a Retomar is never
    // undone by an older "Pausar").
    if (rule.requested && rule.state !== "moving" && rule.state !== "arming") {
      const applied = await d.save(rule, dualRequestedPatch(rule));
      if (!applied)
        throw refuse("A regra mudou enquanto isto era feito. Tente de novo.");
      return applied;
    }
    return rule;
  }
  /** An operation of the rule is in flight: with the dual ON the follower
   * settles it at its next looks, so "Pausar" and "Ajustar" are kept for
   * then (`requested`) instead of refused; with it OFF nothing would apply
   * them. */
  const inFlight = (rule: AutoGridDualRule) =>
    rule.state === "moving" || !!rule.pendingOperation;
  const watchingOnly = (rule: AutoGridDualRule) => {
    if (rule.state === "arming") throw refuse(DUAL_OPENING_WAIT);
    if (rule.state === "moving" || rule.pendingOperation)
      throw new RefusalError(
        "pending",
        "Há um movimento ou rebalanceamento em andamento nesta posição. Tente de novo quando terminar.",
      );
    if (rule.state === "paused")
      throw refuse("O Auto Grid dual está pausado. Retome antes.");
    if (rule.blocksEpisode)
      throw new RefusalError(
        "pending",
        "Há um rebalanceamento em blocos desta posição que parou no meio: o Auto Grid dual termina ele primeiro. Tente de novo quando terminar.",
      );
  };
  const readOrNull = (rule: AutoGridDualRule) => d.read(rule).catch(() => null);
  /** The audit of what the owner changed (the panel, the bot) or the engine
   * did: who, and the values before and after. */
  const actor = () => currentHistoryOrigin() ?? "engine";
  const byWhom = () =>
    actor() === "manual_bot"
      ? "por você no Telegram"
      : actor() === "manual_panel"
        ? "por você no painel"
        : "pelo motor";
  const configOf = (rule: AutoGridDualRule) => ({
    settings: rule.settings,
    currentShape: rule.currentShape,
    dailyBudgetSol: rule.dailyBudgetSol,
    referenceBin: rule.referenceBin,
    lastDirection: rule.lastDirection,
  });
  /** With the dual switched OFF nothing can send a rule's pending operation
   * any more (canDualBroadcast): one that can no longer land lets the owner
   * pause or end the rule, one that landed lets him end it (read from the
   * operations store only, nothing signed; the service also releases such a
   * rule by itself while off). With the dual ON the follower settles it at
   * its next look. */
  const pendingLetGo = async (rule: AutoGridDualRule, landedToo: boolean) => {
    if (d.enabled()) return false;
    const fate = await dualPendingFate(rule, d);
    return fate === "gone" || (landedToo && fate === "landed");
  };
  const busyRefusal = () =>
    new RefusalError(
      "pending",
      "Há um movimento em andamento nesta posição. Tente de novo quando terminar.",
    );
  const noteSettings = (
    rule: AutoGridDualRule,
    saved: AutoGridDualRule,
    what: string,
  ) =>
    dualAudit(d, rule, "info", `Auto Grid dual: ${what} ${byWhom()}.`, {
      actor: actor(),
      // "config": kept in the audit as the TP/SL configuration is (it
      // decides when the follower moves the owner's capital).
      changed: ["config"],
      before: { config: configOf(rule) },
      after: { config: configOf(saved) },
    });
  const noteSwitch = (
    rule: AutoGridDualRule,
    saved: AutoGridDualRule,
    what: string,
  ) =>
    dualAudit(d, rule, "info", `Auto Grid dual ${what} ${byWhom()}.`, {
      actor: actor(),
      switched: true,
      before: { state: rule.state },
      after: { state: saved.state },
    });

  return {
    /** The rules of the wallet, each with its triggers and the price now. */
    async list(wallet: string): Promise<DualRuleView[]> {
      const rules = await d.rules.list(wallet);
      return Promise.all(
        rules.map(async (rule) => {
          const read =
            rule.endedAt || rule.state === "arming"
              ? null
              : await readOrNull(rule);
          const auto = dualAutoRebalanceOf(rule.settings);
          const all =
            read && !read.missing && auto.enabled
              ? dualRebalanceTriggerFor(rule, rule.settings, read.binStep)
              : undefined;
          // Only the trigger bins inside the band, where the automatic
          // rebalance acts (out of it the move, or nothing, decides).
          const inside = (bin: number | undefined): bin is number =>
            bin !== undefined && bin >= rule.minBin && bin <= rule.maxBin;
          const bins = all && {
            ...(inside(all.downBin) ? { downBin: all.downBin } : {}),
            ...(inside(all.upBin) ? { upBin: all.upBin } : {}),
            ...(all.downBin !== undefined && !inside(all.downBin)
              ? { downOutside: true as const }
              : {}),
            ...(all.upBin !== undefined && !inside(all.upBin)
              ? { upOutside: true as const }
              : {}),
          };
          const moves =
            bins && read && !read.missing
              ? dualRebalanceMoves(rule.referenceBin, read.binStep, bins)
              : undefined;
          return {
            ...rule,
            ...(read && !read.missing
              ? {
                  openedChangePercent: dualOpenedChangePercent(
                    rule.openedBin,
                    read.activeId,
                    read.binStep,
                  ),
                }
              : {}),
            shapeText: dualShapeText(rule.settings.shape),
            currentShape: dualCurrentShape(rule),
            currentShapeText: dualShapeText(dualCurrentShape(rule)),
            autoRebalance: {
              ...auto,
              text: dualAutoRebalanceText(rule.settings),
              ...(bins ?? {}),
              ...(moves ?? {}),
              ...(read && !read.missing && auto.enabled
                ? noticeFields(
                    dualAutoRebalanceNotice(
                      rule.settings,
                      rule,
                      read.binStep,
                      dualCurrentShape(rule),
                    ),
                  )
                : {}),
            },
            ...(read && !read.missing
              ? {
                  activeId: read.activeId,
                  binStep: read.binStep,
                  triggers: dualTriggerSummary(rule, read.binStep),
                }
              : {}),
          };
        }),
      );
    },

    /** The default of the next opening: the last used values of this wallet
     * and world, else the factory's. */
    async defaults(wallet: string, pool?: string) {
      const info = pool ? await d.poolInfo(pool) : undefined;
      const world: Quote = info?.quote ?? "SOL";
      const last = await d.lastUsed(wallet, world);
      const defaults = dualDefaultsFrom(
        last,
        info ? { address: info.address, binStep: info.binStep } : undefined,
      );
      // The automatic rebalance is ON by default, with the last opening's
      // trigger; a default that does not fit the pool is offered OFF.
      const wanted = defaults.settings.autoRebalance ?? {
        ...DUAL_AUTO_REBALANCE_DEFAULT,
      };
      const settings = {
        ...defaults.settings,
        autoRebalance:
          wanted.enabled &&
          info &&
          dualSettingsProblem(
            { ...defaults.settings, autoRebalance: wanted },
            info.binStep,
          )
            ? { ...wanted, enabled: false }
            : wanted,
      };
      const notice = info
        ? dualAutoRebalanceNotice(
            settings,
            { ...dualRange(settings, info.binStep, 0), referenceBin: 0 },
            info.binStep,
            settings.shape,
          )
        : {};
      return { world, ...defaults, settings, ...noticeApi(notice) };
    },

    /** A direction ON or OFF (nothing is closed or moved). ON with the price
     * already out that side stays put on this band until a real change (a
     * rebalance or a move that lands, Ajustar, Retomar). Asking for what the
     * rule already has changes nothing (a stale screen, a second tap): the
     * rule comes back untouched, its marks and clocks as they were. */
    async setDirection(
      wallet: string,
      position: string,
      side: DualSide,
      follow: boolean,
    ) {
      if (!d.enabled()) throw refuse(AUTO_GRID_DUAL_OFF_TEXT);
      const rule = await ruleOf(wallet, position);
      if (rule.state === "arming") throw refuse(DUAL_OPENING_WAIT);
      // An Ajustar kept for when the operation in flight settles carries
      // this direction too: it takes the owner's latest word, so it never
      // turns back what he switches now.
      const asked = rule.requested?.settings;
      const askedSide = asked?.settings[side];
      const kept =
        asked && askedSide && askedSide.follow !== follow
          ? {
              ...asked,
              settings: { ...asked.settings, [side]: { ...askedSide, follow } },
            }
          : undefined;
      const requested = kept
        ? { requested: { ...rule.requested!, settings: kept } }
        : {};
      if (rule.settings[side].follow === follow) {
        if (!kept) return rule;
        const saved = await d.save(rule, requested);
        if (!saved)
          throw refuse("A regra mudou enquanto isto era feito. Tente de novo.");
        return saved;
      }
      const read = await readOrNull(rule);
      const patch = dualSetDirection(
        rule,
        side,
        follow,
        read && !read.missing ? read.activeId : undefined,
        new Date(d.now()).toISOString(),
      );
      // Turning a direction ON needs the whole band to fit one transaction
      // (the move redraws it at once); unreadable fails closed.
      if (follow) {
        if (!read || read.missing)
          throw refuse(
            "Não consegui ler a posição agora para conferir a faixa. Nada foi alterado; tente de novo.",
          );
        // With the widths an Ajustar kept for later will write, too.
        const ahead = asked
          ? (normalizeDualSettings({
              ...patch.settings,
              ...(kept ?? asked).settings,
            }) ?? patch.settings)
          : patch.settings;
        const wide =
          dualFollowWidthProblem(patch.settings, read.binStep) ??
          dualFollowWidthProblem(ahead, read.binStep);
        if (wide) throw refuse(wide);
      }
      const saved = await d.save(rule, {
        ...patch,
        ...requested,
        // A direction really changed rearms the one redistribution out of
        // the band (the Auto Grid's belowFloorDone).
        outRedistributed: undefined,
        // A paused rule keeps saying why it is paused.
        message:
          rule.state === "watching"
            ? dualWatchingMessage(
                { ...rule, ...patch },
                read && !read.missing ? read.binStep : undefined,
              )
            : rule.message,
      });
      if (!saved)
        throw refuse("A regra mudou enquanto isto era feito. Tente de novo.");
      noteSettings(
        rule,
        saved,
        `acompanhar para ${side === "up" ? "cima" : "baixo"} ${follow ? "ligado" : "desligado"}`,
      );
      return saved;
    },

    /** New settings for the next moves (the band as it is stays until the
     * next move), and the rule's daily budget (`dailyBudgetSol`, SOL). Each
     * change clears only what it touches (dualSettingsPatch). Nothing
     * changed: no write. While an operation of the rule is in flight the
     * change is kept and applied once it settled (`requested`, on top of
     * what the owner already asked meanwhile): never refused for it. */
    async updateSettings(
      wallet: string,
      position: string,
      change: Record<string, unknown>,
    ) {
      if (!d.enabled()) throw refuse(AUTO_GRID_DUAL_OFF_TEXT);
      const rule = await ruleOf(wallet, position);
      const later = inFlight(rule);
      const asked = rule.requested?.settings;
      // The rule as the owner's earlier request will leave it.
      const base: AutoGridDualRule =
        later && asked
          ? { ...rule, ...dualSettingsPatch(rule, asked)?.patch }
          : rule;
      const read = await d.read(rule);
      if (read.missing) throw refuse("A posição não existe mais.");
      const {
        autoRebalance: autoChange,
        currentShape: shapeChange,
        dailyBudgetSol: budgetChange,
        ...rest
      } = change;
      const auto = autoRebalanceChange(base, autoChange);
      if (typeof auto === "string") throw refuse(auto);
      if (budgetChange !== undefined) {
        const budgetProblem = dualDailyBudgetProblem(budgetChange);
        if (budgetProblem) throw refuse(budgetProblem);
      }
      const budget =
        typeof budgetChange === "string" ? budgetChange : base.dailyBudgetSol;
      const merged = normalizeDualSettings({
        ...base.settings,
        ...rest,
        ...(auto ? { autoRebalance: auto } : {}),
      });
      if (!merged) throw refuse("Configuração inválida.");
      const problem = dualSettingsProblem(merged, read.binStep);
      if (problem) throw refuse(problem);
      // The current shape (the automatic rebalance's) can be changed here
      // without rebalancing: it counts from the next one.
      let currentShape: DualShape | undefined;
      if (shapeChange !== undefined) {
        currentShape = shapeFromRaw(shapeChange);
        const shapeProblem = currentShape
          ? dualShapeProblem(currentShape)
          : "Forma atual inválida: Bid-Ask, Curve, Spot ou Bid-Ask + Spot.";
        if (shapeProblem) throw refuse(shapeProblem);
      }
      // Only what changed (a hysteresis turned off as 0), as it is kept
      // for later too.
      const changedSettings = dualSettingsChanged(base.settings, merged);
      const settled = {
        settings: changedSettings,
        ...(currentShape ? { currentShape } : {}),
        dailyBudgetSol: budget,
      };
      const result = dualSettingsPatch(base, settled, read.binStep);
      if (!result) return rule;
      const what = result.budgetOnly
        ? `orçamento diário: ${budget} SOL`
        : "configurações alteradas";
      if (later) {
        // Applied by the follower once the operation in flight settled,
        // before anything else, over the settings as they are then: only
        // what the owner changed is kept (with what he asked before), so a
        // direction he switches meanwhile is never turned back.
        const shape = currentShape ?? asked?.currentShape;
        const budgetAsked =
          typeof budgetChange === "string"
            ? budgetChange
            : asked?.dailyBudgetSol;
        const saved = await d.save(rule, {
          requested: {
            ...rule.requested,
            at: new Date(d.now()).toISOString(),
            settings: {
              settings: {
                ...asked?.settings,
                ...changedSettings,
              },
              ...(shape ? { currentShape: shape } : {}),
              ...(budgetAsked !== undefined
                ? { dailyBudgetSol: budgetAsked }
                : {}),
            },
          },
          ...(rule.requested?.pause ? {} : { message: DUAL_ADJUST_LATER }),
        });
        if (!saved)
          throw refuse("A regra mudou enquanto isto era feito. Tente de novo.");
        noteSettings(
          rule,
          { ...base, ...result.patch },
          `${what} (aplicado quando o envio em andamento terminar)`,
        );
        return saved;
      }
      const saved = await d.save(rule, result.patch);
      if (!saved)
        throw refuse("A regra mudou enquanto isto era feito. Tente de novo.");
      noteSettings(rule, saved, what);
      return saved;
    },

    /** The engine command `auto-grid-rebuild-minutes`: changes ONLY
     * `settings.rebuildAboveMinutes`, by compare-and-swap. Unlike
     * `updateSettings` ("Ajustar") it keeps `mark`, `aboveSince`, the
     * reference, the direction and the message as they are, so a rule that
     * has been above the top for longer than the new wait moves on its next
     * look, and a "wait for a real move" mark is not lost. It reads nothing
     * from the chain (the field is checked on its own). A rule moving or
     * rebalancing is refused. Returns the rule as it is; at the value
     * already, untouched (no write). */
    async setRebuildMinutes(wallet: string, position: string, minutes: number) {
      if (!d.enabled()) throw refuse(AUTO_GRID_DUAL_OFF_TEXT);
      if (
        !Number.isInteger(minutes) ||
        minutes < 0 ||
        minutes > DUAL_REBUILD_MINUTES_MAX
      )
        throw refuse(
          `Mover ao sair por cima: de 0 a ${DUAL_REBUILD_MINUTES_MAX} minutos acima do topo (0 desliga).`,
        );
      const rule = await ruleOf(wallet, position);
      if (rule.state === "moving" || rule.pendingOperation)
        throw new RefusalError(
          "pending",
          "Há um movimento em andamento nesta posição. Tente de novo quando terminar.",
        );
      if (rule.settings.rebuildAboveMinutes === minutes) return rule;
      const saved = await d.save(rule, {
        settings: { ...rule.settings, rebuildAboveMinutes: minutes },
      });
      if (!saved)
        throw refuse("A regra mudou enquanto isto era feito. Tente de novo.");
      noteSettings(rule, saved, `mover ao sair por cima: ${minutes} min`);
      return saved;
    },

    /** The non-blocking notice of the rule as it is now (a side that would not
     * fit one transaction at the trigger; the Curve shape): `autoRebalanceWarning`
     * and `autoRebalanceMaxTriggerPercent`, both absent when there is nothing
     * to say. The route adds them to the answer of "settings" and
     * "auto-rebalance". */
    async autoRebalanceNotice(wallet: string, position: string) {
      const rule = await ruleOf(wallet, position);
      const read = await readOrNull(rule);
      if (!read || read.missing) return {};
      return noticeApi(
        dualAutoRebalanceNotice(
          rule.settings,
          { ...rule, minBin: read.minBin, maxBin: read.maxBin },
          read.binStep,
          dualCurrentShape(rule),
        ),
      );
    },

    /** The automatic rebalance ON or OFF (and, optionally, its trigger), without
     * touching the directions that move the band or anything on the chain. */
    async setAutoRebalance(
      wallet: string,
      position: string,
      change: { enabled: boolean; triggerPercent?: number },
    ) {
      return this.updateSettings(wallet, position, {
        autoRebalance: {
          enabled: change.enabled,
          ...(change.triggerPercent === undefined
            ? {}
            : { triggerPercent: change.triggerPercent }),
        },
      });
    },

    /** Pause. While an operation of the rule is in flight (the dual ON) the
     * pause is kept and applied once it settled, before anything else is
     * launched (`requested`): nothing in flight is cancelled, and the owner
     * is never refused for it. */
    async pause(wallet: string, position: string) {
      const rule = await ruleOf(wallet, position);
      if (inFlight(rule) && !(await pendingLetGo(rule, false))) {
        if (!d.enabled()) throw busyRefusal();
        if (rule.requested?.pause) return rule;
        const saved = await d.save(rule, {
          requested: {
            ...rule.requested,
            at: new Date(d.now()).toISOString(),
            pause: true,
          },
          message: DUAL_PAUSE_LATER,
        });
        if (!saved)
          throw refuse("A regra mudou enquanto isto era feito. Tente de novo.");
        noteSwitch(
          rule,
          saved,
          "pausado (aplicado quando o envio em andamento terminar)",
        );
        return saved;
      }
      if (rule.state === "paused") return rule;
      const saved = await d.save(rule, {
        state: "paused",
        pendingOperation: undefined,
        pendingKind: undefined,
        message: DUAL_OWNER_PAUSED,
      });
      if (!saved)
        throw refuse("A regra mudou enquanto isto era feito. Tente de novo.");
      noteSwitch(rule, saved, "pausado");
      return saved;
    },

    /** Resume: the position is read again and watched as it is now; the
     * marks, the half rebalance and the refusals are cleared (a real
     * movement of the owner). */
    async resume(wallet: string, position: string) {
      // Off = the engine refuses it too (the rule would act the moment the
      // dual is switched on, without the owner having resumed it then).
      if (!d.enabled()) throw refuse(AUTO_GRID_DUAL_OFF_TEXT);
      const rule = await ruleOf(wallet, position);
      if (rule.state !== "paused")
        throw refuse("O Auto Grid dual não está pausado.");
      if (await d.paused(wallet))
        throw refuse(
          "Pausa global/kill switch ligado: desative a pausa antes de retomar.",
        );
      if (d.worldRefusal?.(rule))
        throw refuse(
          "Pools em dólar (USDC) desligadas: ligue-as nas configurações antes de retomar este Auto Grid dual. Nada foi alterado.",
        );
      const read = await d.read(rule);
      // One read that does not find the position could be a lagging node: it
      // is refused, never ended (the service ends a closed position after two
      // reads a few seconds apart, auto-grid-dual-engine.ts).
      if (read.missing)
        throw refuse(
          "Não encontrei a posição nesta leitura. Nada foi alterado; tente de novo em alguns segundos (se ela foi fechada, o Auto Grid dual se encerra sozinho).",
        );
      // The reference of the triggers is kept (the Auto Grid's resume keeps
      // its lastBin): a trigger already reached acts on the next look.
      const saved = await d.save(rule, {
        state: "watching",
        minBin: read.minBin,
        maxBin: read.maxBin,
        mark: undefined,
        outRedistributed: undefined,
        tooLargeRefusals: undefined,
        // A half rebalance stays the follower's to finish after the pause (it
        // is never left half for hours), its run of refusals starting over;
        // only the automatic rebalance OFF lets go of it.
        ...(!dualAutoRebalanceOn(rule.settings)
          ? { halfRebalance: undefined }
          : rule.halfRebalance
            ? { halfRebalance: halfWithoutRun(rule.halfRebalance) }
            : {}),
        aboveSince: undefined,
        refusedAt: undefined,
        refusedSends: undefined,
        // Resumed by the owner: a run of paid sends that did not land starts
        // over (the Auto Grid's resume).
        unlandedRun: undefined,
        retryAfter: undefined,
        failures: undefined,
        pendingOperation: undefined,
        pendingKind: undefined,
        // A rebalance in blocks stopped in the middle goes on at the next
        // look, with a new allowance of resumes.
        ...(rule.blocksEpisode
          ? { blocksEpisode: { ...rule.blocksEpisode, resumes: 0 } }
          : {}),
        message: dualWatchingMessage(
          {
            ...rule,
            minBin: read.minBin,
            maxBin: read.maxBin,
          },
          read.binStep,
        ),
      });
      if (!saved)
        throw refuse("A regra mudou enquanto isto era feito. Tente de novo.");
      noteSwitch(rule, saved, "retomado");
      return saved;
    },

    /** Ends the strategy: nothing more moves; the position stays as it is. */
    async end(wallet: string, position: string) {
      const rule = await ruleOf(wallet, position);
      if (
        (rule.state === "moving" || rule.pendingOperation) &&
        !(await pendingLetGo(rule, true))
      )
        throw busyRefusal();
      const saved = await d.save(rule, {
        state: "ended",
        endedAt: new Date(d.now()).toISOString(),
        pendingOperation: undefined,
        pendingKind: undefined,
        blocksEpisode: undefined,
        message: rule.blocksEpisode
          ? "Encerrado pelo dono. A posição ficou como estava; o rebalanceamento em blocos que parou no meio ficou em Operações (Retomar o resto termina; o que ele devolveu à carteira não é vendido nem varrido)."
          : "Encerrado pelo dono. A posição ficou como estava.",
      });
      if (!saved)
        throw refuse("A regra mudou enquanto isto era feito. Tente de novo.");
      noteSwitch(rule, saved, "encerrado");
      return saved;
    },

    /** The preview of "Rebalancear agora": the build and the simulation of the
     * rebalance at the price now, nothing stored or signed. */
    async previewRebalance(
      wallet: string,
      position: string,
      shape?: DualShape,
    ): Promise<DualRebalancePreview> {
      if (!d.enabled()) throw refuse(AUTO_GRID_DUAL_OFF_TEXT);
      const rule = await ruleOf(wallet, position);
      watchingOnly(rule);
      const chosen = shape ?? dualCurrentShape(rule);
      const problem = dualShapeProblem(chosen);
      if (problem) throw refuse(problem);
      const read = await d.read(rule).catch(() => {
        throw new Error(
          "Não foi possível ler a posição agora. Nada foi enviado; tente de novo.",
        );
      });
      if (read.missing) throw refuse("A posição não existe mais.");
      const what = {
        kind: "rebalance" as const,
        shape: chosen,
        now: true as const,
      };
      const op = await planDualOperation(rule, what, read, (input) =>
        d.createPreview(input, wallet),
      );
      const shown = op.reshapePreview;
      if (!shown?.bins.length)
        throw new Error("A prévia do rebalanceamento não saiu. Tente de novo.");
      let reserved: string | undefined;
      try {
        reserved = dualCostReservation(op).toString();
      } catch {
        reserved = undefined;
      }
      const blocks = op.reshapeEpisode ? dualBlocksLeft(op) : undefined;
      const preview: DualRebalancePreview = {
        rule: rule.id,
        activeBin: shown.active,
        shape: chosen,
        shapeText: dualShapeText(chosen),
        mode:
          op.input.reshapeMode === "sides"
            ? "sides"
            : blocks !== undefined
              ? "blocks"
              : "full",
        ...(blocks !== undefined ? { blocks } : {}),
        bins: shown.bins,
        builtAt: new Date(d.now()).toISOString(),
        cost: {
          feesLamports: String(
            (op.input.priorityFeeLamports +
              5000 +
              (op.delivery?.tipLamports ?? 0)) *
              (blocks ?? op.steps.length),
          ),
          rentSol: Number(op.details.rentEstimateSol) || 0,
          ...(reserved ? { reservedLamports: reserved } : {}),
        },
        moves: rule.moves,
        rebalances: rule.rebalances,
        ...rebalanceTriggerFacts(rule, read, shown.active),
        near: dualRebalanceNear(shown.bins, shown.active, DUAL_NEAR_BINS),
      };
      previews.set(rule.id, preview);
      while (previews.size > 100)
        previews.delete(previews.keys().next().value!);
      return preview;
    },

    /** "Rebalancear agora" confirmed: only what the owner previewed (same shape,
     * same active bin within the drift limit, recent, the rule unchanged since).
     * Ignores the triggers, the marks and the hold between moves. */
    async rebalance(
      wallet: string,
      position: string,
      options: { previewActive: number; shape?: DualShape },
    ) {
      if (!d.enabled()) throw refuse(AUTO_GRID_DUAL_OFF_TEXT);
      // A request that arrives while the engine stops is never started.
      if (d.stopping?.())
        throw refuse(
          "O engine está encerrando: nada foi enviado. Tente de novo quando ele voltar.",
        );
      const vault = d.vault();
      if (!vault || vault.wallet !== wallet)
        throw refuse("Cofre travado: destrave antes de rebalancear.");
      const rule = await ruleOf(wallet, position);
      watchingOnly(rule);
      if (await d.paused(wallet))
        throw refuse(
          "Pausa global/kill switch ligado: nada é feito enquanto estiver ativo.",
        );
      // The follower's interval after a transaction of this position reached
      // the chain (the Auto Grid's): "Espere N s".
      const hold = rebalanceNowHoldRefusal(rule, d.now());
      if (hold) throw new RefusalError("market", hold);
      const shown = previews.get(rule.id);
      const shape = options.shape ?? dualCurrentShape(rule);
      if (
        !Number.isSafeInteger(options.previewActive) ||
        !shown ||
        shown.activeBin !== options.previewActive ||
        !dualSameShape(shown.shape, shape) ||
        d.now() - Date.parse(shown.builtAt) > PREVIEW_MAX_AGE_MS
      )
        throw new RefusalError(
          "market",
          "Não há uma prévia recente deste rebalanceamento. Abra a prévia de novo antes de confirmar.",
        );
      if (shown.moves !== rule.moves || shown.rebalances !== rule.rebalances) {
        previews.delete(rule.id);
        throw new RefusalError(
          "market",
          "A posição mudou desde a prévia (houve outro movimento). Nada foi enviado; abra a prévia de novo.",
        );
      }
      const read = await d.read(rule);
      if (read.missing) throw refuse("A posição não existe mais.");
      const drift = rebalanceNowDriftRefusal(
        options.previewActive,
        read.activeId,
        read.binStep,
      );
      if (drift) throw new RefusalError("market", drift);
      if (await d.busy(rule))
        throw new RefusalError(
          "pending",
          "Há outra operação em andamento nesta posição. Tente de novo quando terminar.",
        );
      // A preview confirms once.
      previews.delete(rule.id);
      // Who asked (the panel or the bot): the history and the logs name him.
      const actor: DualRebalanceActor =
        currentHistoryOrigin() === "manual_bot" ? "manual_bot" : "manual_panel";
      const result = await withHistoryOrigin(actor, () =>
        launch(rule, vault.grant, d, read, {
          kind: "rebalance",
          shape,
          now: true,
          at: options.previewActive,
          actor,
        }),
      );
      if (!result.ok) throw refuse(result.message);
      return { ...result, shape };
    },
  };
}

// ---------------------------------------------------------------------------
// The control route's body
// ---------------------------------------------------------------------------

const shapeSchema = z
  .object({
    kind: z.enum(["bidask", "curve", "spot", "mix"]),
    bidaskPercent: z.number().int().optional(),
  })
  .strict();
const position = z.string().min(32).max(44);
const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }).strict(),
  z
    .object({ action: z.literal("defaults"), pool: position.optional() })
    .strict(),
  z
    .object({
      action: z.literal("direction"),
      position,
      side: z.enum(["up", "down"]),
      follow: z.boolean(),
    })
    .strict(),
  z
    .object({
      action: z.literal("settings"),
      position,
      settings: z.record(z.string(), z.unknown()),
    })
    .strict(),
  z
    .object({
      action: z.literal("auto-rebalance"),
      position,
      enabled: z.boolean(),
      triggerPercent: z.number().finite().optional(),
    })
    .strict(),
  z.object({ action: z.literal("pause"), position }).strict(),
  z.object({ action: z.literal("resume"), position }).strict(),
  z.object({ action: z.literal("end"), position }).strict(),
  z
    .object({
      action: z.literal("rebalance-preview"),
      position,
      shape: shapeSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("rebalance"),
      position,
      previewActive: z.number().int(),
      shape: shapeSchema.optional(),
    })
    .strict(),
]);
export type DualControlBody = z.infer<typeof bodySchema>;
const shapeOf = (
  shape: z.infer<typeof shapeSchema> | undefined,
): DualShape | undefined =>
  !shape
    ? undefined
    : shape.kind === "mix"
      ? { kind: "mix", bidaskPercent: shape.bidaskPercent ?? 50 }
      : { kind: shape.kind };

/** `POST /engine/control/auto-grid-dual`: one body, one action. */
export async function handleDualControl(
  raw: unknown,
  wallet: () => string | undefined,
  make: () => Promise<ReturnType<typeof createDualControl>>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success)
    return {
      status: 400,
      body: { ok: false, message: "Pedido do Auto Grid dual inválido." },
    };
  const owner = wallet();
  if (!owner)
    return {
      status: 409,
      body: { ok: false, message: "Cofre travado: destrave antes." },
    };
  const b = parsed.data;
  try {
    const control = await make();
    switch (b.action) {
      case "list":
        return {
          status: 200,
          body: { ok: true, rules: await control.list(owner) },
        };
      case "defaults":
        return {
          status: 200,
          body: { ok: true, ...(await control.defaults(owner, b.pool)) },
        };
      case "direction":
        return {
          status: 200,
          body: {
            ok: true,
            rule: await control.setDirection(
              owner,
              b.position,
              b.side,
              b.follow,
            ),
          },
        };
      case "settings":
        return {
          status: 200,
          body: {
            ok: true,
            rule: await control.updateSettings(owner, b.position, b.settings),
            ...(await control.autoRebalanceNotice(owner, b.position)),
          },
        };
      case "auto-rebalance":
        return {
          status: 200,
          body: {
            ok: true,
            rule: await control.setAutoRebalance(owner, b.position, {
              enabled: b.enabled,
              triggerPercent: b.triggerPercent,
            }),
            ...(await control.autoRebalanceNotice(owner, b.position)),
          },
        };
      case "pause":
        return {
          status: 200,
          body: { ok: true, rule: await control.pause(owner, b.position) },
        };
      case "resume":
        return {
          status: 200,
          body: { ok: true, rule: await control.resume(owner, b.position) },
        };
      case "end":
        return {
          status: 200,
          body: { ok: true, rule: await control.end(owner, b.position) },
        };
      case "rebalance-preview":
        return {
          status: 200,
          body: {
            ok: true,
            preview: await control.previewRebalance(
              owner,
              b.position,
              shapeOf(b.shape),
            ),
          },
        };
      case "rebalance":
        return {
          status: 200,
          body: {
            ok: true,
            ...(await control
              .rebalance(owner, b.position, {
                previewActive: b.previewActive,
                shape: shapeOf(b.shape),
              })
              .then(({ operation, shape }) => ({
                operation,
                shape,
                shapeText: dualShapeText(shape),
              }))),
          },
        };
    }
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message.split("\n")[0]
        : "Não foi possível concluir.";
    return {
      status:
        error instanceof RefusalError && error.kind === "pending" ? 202 : 409,
      body: { ok: false, message },
    };
  }
}
