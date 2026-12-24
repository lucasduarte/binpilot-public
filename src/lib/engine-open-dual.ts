import { countOf } from "./plural";
import { z } from "zod";
import Decimal from "decimal.js";
import type { AuditInput } from "./audit-model";
import { openingRefusedByPrice } from "./opening-reanchor";
import {
  OPENING_TOLERANCE_BINS,
  openingTolerance,
  toleranceLines,
} from "./opening-tolerance";
import { refusalKind } from "./refusal";
import { operationSettled, solCostText } from "./telegram-format";
import { sweepInterrupted, sweepRefusal } from "./wallet-sweep";
import { SELL_TOKEN_ACTOR } from "./engine-sell-token";
import {
  HOOK_RISK_TEXT,
  HOOK_RISK_TITLE,
  isTransferHookAllowedMint,
} from "./transfer-hook-allowlist";
import {
  AUTO_GRID_DUAL_OFF_TEXT,
  autoGridDualEnabled,
} from "./auto-grid-dual-flag";
import {
  DUAL_DAILY_BUDGET_DEFAULT_SOL,
  DUAL_MAX_SIDE_BINS,
  DUAL_OPEN_PREVIEW_MAX_AGE_MS,
  dualDailyBudgetProblem,
  dualSettingsProblem,
  dualShapeText,
  type AutoGridDualSettings,
  type DualShape,
} from "./auto-grid-dual-policy";
import {
  dualDefaultsFrom,
  dualLastUsedOf,
  normalizeDualSettings,
  type DualLastUsed,
} from "./auto-grid-dual-last-used";
import {
  DUAL_WRONG_POOL,
  dualOpeningInput,
  dualWorldOf,
} from "./auto-grid-dual-opening";
import { usdcSolReserveLamports } from "./usdc-limits";
import { dualOpenedFromOperation } from "./auto-grid-dual-opened";
import {
  DUAL_AUTO_REBALANCE_DEFAULT,
  dualAutoRebalanceNotice,
  dualAutoRebalanceText,
  dualOneSideAutoWarning,
} from "./auto-grid-dual-auto-rebalance";
import { assertUsdcWorldEnabled } from "./usdc-flag";
import { rebalanceNowMaxDriftBins } from "./rebalance-now";
import { dualBalancesOf } from "./auto-grid-dual-panel";
import { SOL_MINT, type Quote } from "./quote";
import type { Operation, OperationInput, Pool } from "./types";

/** `POST /engine/control/open-dual`: the local, narrow way to open ONE Auto
 * Grid dual (auto-grid-dual-policy.ts): the amount of EACH token in UNITS of
 * the token (never dollars; one of them may be left out or be "0": a dual of
 * a single token, the other side stays empty, never both), the % above (token X) and below (token Y) the
 * price, one shape for both sides, and for each direction whether to follow
 * the price and at which trigger. Whatever the body leaves out takes the value
 * of the LAST opening (auto-grid-dual-last-used.ts), else the default. It goes
 * through the same planner and submission as every opening (planVaultOperation
 * / executeVaultOperation: the signing policy, the transfer-hook allowlist,
 * the simulation, the follower armed before the first broadcast), and never
 * swaps: a wallet short of one of the two tokens is refused, with the numbers,
 * before anything is built. With `dryRun` the plan is built and simulated
 * without being stored (no operation, no audit line), and the answer says the
 * active bin and the time it was built at; an opening that carries them back
 * (`previewActive`, `previewAt`: the panel always does) is sent only for that
 * preview, recent, at the same terms and with the price within the drift
 * limit of "Rebalancear agora". No amount limit: the owner chooses what to
 * open with.
 *
 * Pure decisions and the order of the steps live here; all I/O comes in
 * through `OpenDualDependencies`, so tests run offline. */
export const OPEN_DUAL_ACTOR = SELL_TOKEN_ACTOR;
export const OPEN_DUAL_WAIT_MS = 240_000;
const POLL_MS = 2_000;

const AMOUNT = /^(?:[1-9]\d{0,17}|0)(?:\.\d{1,12})?$/;
const direction = z
  .object({
    follow: z.boolean().optional(),
    triggerPercent: z.number().finite().optional(),
  })
  .strict();
const bodySchema = z
  .object({
    pool: z.string().min(32).max(44),
    /** One of the two may be left out (= "0"): a dual of a single token. */
    amountX: z.string().regex(AMOUNT).optional(),
    amountY: z.string().regex(AMOUNT).optional(),
    abovePercent: z.number().finite().optional(),
    belowPercent: z.number().finite().optional(),
    shape: z.enum(["bidask", "curve", "spot", "mix"]).optional(),
    bidaskPercent: z.number().int().optional(),
    up: direction.optional(),
    down: direction.optional(),
    rebuildAbovePercent: z.number().finite().optional(),
    rebuildAboveMinutes: z.number().int().optional(),
    hysteresisBins: z.number().int().optional(),
    /** The automatic rebalance inside the band (default: ON, trigger 10%). */
    autoRebalance: z
      .object({
        enabled: z.boolean().optional(),
        triggerPercent: z.number().finite().optional(),
      })
      .strict()
      .optional(),
    /** The rule's daily budget in SOL (default 0.1, at most 10). */
    dailyBudgetSol: z.string().max(40).optional(),
    dryRun: z.boolean().optional(),
    acceptHookRisk: z.boolean().optional(),
    /** The preview the owner read (its `activeBin` and `builtAt`): the
     * opening is sent only for that preview, recent, at the same terms and
     * with the price where it was (the panel always sends them). */
    previewActive: z.number().int().optional(),
    previewAt: z.string().max(40).optional(),
  })
  .strict();
/** The body as the engine reads it: both amounts present (a side left out is
 * "0"). */
export type OpenDualBody = Omit<
  z.infer<typeof bodySchema>,
  "amountX" | "amountY" | "previewActive" | "previewAt"
> & { amountX: string; amountY: string };

export const OPEN_DUAL_ARGS_INVALID =
  "Pool ou quantidades inválidas. Use <pool> --amount-x <unidades do token X> --amount-y <unidades do token Y> (um dos dois pode ser 0 ou ficar de fora para abrir só com um token, nunca os dois) [--above N] [--below N] [--shape bidask|curve|spot|mix] [--bidask-percent N] [--up on|off] [--down on|off] [--trigger-up N] [--trigger-down N] [--rebuild-percent N] [--rebuild-minutes N] [--hysteresis N] [--auto-rebalance on|off] [--auto-trigger N] [--daily-budget SOL] [--send] [--accept-hook-risk].";

export type OpenDualRequest = {
  body: OpenDualBody;
  dryRun: boolean;
  acceptHookRisk: boolean;
  /** The preview the opening is bound to (the active bin it was built at and
   * when). */
  preview?: { active: number; at: string };
};
export type OpenDualParsed =
  | { ok: true; request: OpenDualRequest }
  | { ok: false; message: string };
export function parseOpenDualBody(raw: unknown): OpenDualParsed {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return {
      ok: false,
      message: "Corpo inválido: envie { pool, amountX, amountY }.",
    };
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      message:
        issue?.code === "unrecognized_keys"
          ? `Campo não aceito: ${issue.keys.slice(0, 3).join(", ").slice(0, 60)}. O Auto Grid dual recebe a quantidade de cada token (amountX, amountY), nunca dólares nem swap.`
          : OPEN_DUAL_ARGS_INVALID,
    };
  }
  const { previewActive, previewAt, ...b } = parsed.data;
  if (b.bidaskPercent !== undefined && b.shape !== "mix")
    return { ok: false, message: 'bidaskPercent só vale com shape "mix".' };
  if (
    (previewActive === undefined) !== (previewAt === undefined) ||
    (previewActive !== undefined && b.dryRun === true)
  )
    return {
      ok: false,
      message:
        "A prévia vai inteira (previewActive e previewAt) e só no envio, nunca numa simulação.",
    };
  const budgetProblem =
    b.dailyBudgetSol !== undefined
      ? dualDailyBudgetProblem(b.dailyBudgetSol)
      : undefined;
  if (budgetProblem) return { ok: false, message: budgetProblem };
  // A side left out is a side at zero; both at zero is no position.
  const body: OpenDualBody = {
    ...b,
    amountX: b.amountX ?? "0",
    amountY: b.amountY ?? "0",
  };
  if (!new Decimal(body.amountX).gt(0) && !new Decimal(body.amountY).gt(0))
    return {
      ok: false,
      message:
        "Informe a quantidade de pelo menos um dos tokens (amountX ou amountY), maior que zero. Um lado pode ficar de fora ou em 0 (abre só com o outro token, sem swap); os dois zerados não abrem nada.",
    };
  return {
    ok: true,
    request: {
      body,
      dryRun: b.dryRun === true,
      acceptHookRisk: b.acceptHookRisk === true,
      ...(previewActive !== undefined && previewAt !== undefined
        ? { preview: { active: previewActive, at: previewAt } }
        : {}),
    },
  };
}

/** One of the two amounts is zero (a dual of a single token). */
export const dualOneSided = (amounts: {
  amountX?: string;
  amountY?: string;
}) => {
  const zero = (v?: string) => v === undefined || Number(v) === 0;
  return zero(amounts.amountX) !== zero(amounts.amountY);
};

/** The settings of an opening: what the body gave, over the last used (or the
 * default). `undefined` + the problem when something present is unusable. */
export function dualSettingsFromBody(
  body: OpenDualBody,
  last: DualLastUsed | undefined,
  pool: { address: string; binStep: number },
):
  | { ok: true; settings: AutoGridDualSettings; fromLast: boolean }
  | { ok: false; problem: string } {
  const defaults = dualDefaultsFrom(last, pool);
  const base = defaults.settings;
  const shape: DualShape | undefined =
    body.shape === undefined
      ? undefined
      : body.shape === "mix"
        ? { kind: "mix", bidaskPercent: body.bidaskPercent ?? 50 }
        : { kind: body.shape };
  // The automatic rebalance: ON by default, with the trigger of the last
  // opening, else 10%. Left out of the request, a default that does not fit
  // this band or pool is turned OFF (it never refuses an opening that did not
  // ask for it); asked for, a trigger that does not fit is refused.
  const baseAuto = base.autoRebalance ?? DUAL_AUTO_REBALANCE_DEFAULT;
  // A dual of a single token (one amount 0) is OFF unless asked for: ON, the
  // rebalance would spread the token into the side opened empty (a sell
  // ladder above the price getting the token below the opening price).
  const oneSide = dualOneSided(body);
  const autoRebalance = {
    enabled:
      body.autoRebalance?.enabled ?? (oneSide ? false : baseAuto.enabled),
    triggerPercent:
      body.autoRebalance?.triggerPercent ?? baseAuto.triggerPercent,
  };
  const merged = normalizeDualSettings({
    autoRebalance,
    abovePercent: body.abovePercent ?? base.abovePercent,
    belowPercent: body.belowPercent ?? base.belowPercent,
    shape: shape ?? base.shape,
    up: {
      follow: body.up?.follow ?? base.up.follow,
      triggerPercent: body.up?.triggerPercent ?? base.up.triggerPercent,
    },
    down: {
      follow: body.down?.follow ?? base.down.follow,
      triggerPercent: body.down?.triggerPercent ?? base.down.triggerPercent,
    },
    rebuildAbovePercent: body.rebuildAbovePercent ?? base.rebuildAbovePercent,
    rebuildAboveMinutes: body.rebuildAboveMinutes ?? base.rebuildAboveMinutes,
    hysteresisBins: body.hysteresisBins ?? base.hysteresisBins,
  });
  if (!merged) return { ok: false, problem: OPEN_DUAL_ARGS_INVALID };
  let problem = dualSettingsProblem(merged, pool.binStep);
  if (
    problem &&
    body.autoRebalance === undefined &&
    merged.autoRebalance?.enabled &&
    !dualSettingsProblem(
      { ...merged, autoRebalance: { ...merged.autoRebalance, enabled: false } },
      pool.binStep,
    )
  ) {
    merged.autoRebalance = { ...merged.autoRebalance, enabled: false };
    problem = undefined;
  }
  if (problem) return { ok: false, problem };
  return { ok: true, settings: merged, fromLast: defaults.fromLast };
}

export type OpenDualBalances = {
  /** Units of the token X and of the token Y (exact decimal strings: a number
   * loses digits past 2^53 atomic units), and SOL. */
  x: string | number;
  y: string | number;
  sol: number;
};
export type OpenDualResult = {
  ok: boolean;
  dryRun?: true;
  /** A preview: the active bin it was built at and when (the opening sent
   * from it carries both back as `previewActive` / `previewAt`). */
  activeBin?: number;
  builtAt?: string;
  /** The opening may still land: do not send it again. */
  pending?: true;
  operation?: string;
  position?: string;
  signature?: string;
  /** What the owner reads before anything is signed, one fact per line. */
  review?: string[];
  /** The active bin the opening was planned at and its price (the pool's):
   * the fixed mark of the opening the rule keeps. */
  openedBin?: number;
  openedPrice?: number;
  /** A non-blocking warning (pt-BR): at the trigger chosen a side of this
   * band would pass one transaction (130 bins, so it goes in blocks), or the
   * shape is Curve; and the widest trigger whose two sides fit one each. The
   * opening is never refused for it. */
  autoRebalanceWarning?: string;
  autoRebalanceMaxTriggerPercent?: number;
  /** The settings used (and now remembered as the last used). */
  settings?: AutoGridDualSettings;
  balancesBefore?: OpenDualBalances;
  balancesAfter?: OpenDualBalances;
  message: string;
};

export type OpenDualDependencies = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  vault: () => { wallet: string; grant: string } | null;
  paused: (wallet: string) => Promise<boolean>;
  stopping?: () => boolean;
  settings: () => Promise<{
    slippageBps: number;
    priorityFeeLamports: number;
    depositMinBins: boolean;
  } | null>;
  poolInfo: (address: string) => Promise<Pool>;
  poolWarnings?: (address: string) => Promise<string[]>;
  solPrice?: () => Promise<number | undefined>;
  /** The wallet's units of both tokens of the pool, and its SOL. */
  balances: (wallet: string, pool: Pool) => Promise<OpenDualBalances>;
  lastUsed: (wallet: string, world: Quote) => Promise<DualLastUsed | undefined>;
  saveLastUsed: (
    wallet: string,
    world: Quote,
    value: DualLastUsed,
  ) => Promise<unknown>;
  plan: (
    input: OperationInput,
    wallet: string,
    grant: string,
    requestKey: string,
  ) => Promise<Operation>;
  /** Builds and simulates the opening WITHOUT storing it (the preview): no
   * operation, no position key of the vault, no audit line. */
  preview: (input: OperationInput, wallet: string) => Promise<Operation>;
  reviewHash: (op: Operation) => string;
  execute: (
    id: string,
    wallet: string,
    grant: string,
    reviewHash: string,
  ) => Promise<Operation>;
  getOperation: (id: string, wallet: string) => Promise<Operation | null>;
  cancel: (id: string, wallet: string) => Promise<unknown>;
  audit: (input: AuditInput) => Promise<unknown>;
  log: (message: string) => void;
  id: () => string;
};

const text = (error: unknown) =>
  (error instanceof Error ? error.message : String(error ?? "")).split("\n")[0];
/** What the answer carries of the opening it planned: the fixed mark (the bin
 * and the price the rule will keep) and the non-blocking notice of the
 * automatic rebalance for this band (a side that would not fit one
 * transaction at its trigger, with the widest trigger that fits; Curve). */
export const plannedMark = (
  op: Operation,
  settings: AutoGridDualSettings,
  binStep: number,
) => {
  const opened = dualOpenedFromOperation(op);
  const notice =
    opened && op.input.minBin !== undefined && op.input.maxBin !== undefined
      ? dualAutoRebalanceNotice(
          settings,
          {
            minBin: op.input.minBin,
            maxBin: op.input.maxBin,
            referenceBin: opened.openedBin,
          },
          binStep,
          settings.shape,
        )
      : {};
  return {
    ...(opened
      ? {
          openedBin: opened.openedBin,
          ...(opened.openedPrice !== undefined
            ? { openedPrice: opened.openedPrice }
            : {}),
        }
      : {}),
    ...(notice.warning ? { autoRebalanceWarning: notice.warning } : {}),
    ...(notice.maxTriggerPercent !== undefined
      ? { autoRebalanceMaxTriggerPercent: notice.maxTriggerPercent }
      : {}),
  };
};
const signatureOf = (op: Operation) =>
  [...op.steps].reverse().find((step) => step.signature)?.signature;
const units = (n: string | number) =>
  new Decimal(n)
    .toDecimalPlaces(9)
    .toFixed()
    .replace(/(\.\d*?)0+$/, "$1")
    .replace(/\.$/, "");

/** One opening at a time in this process, whoever asks. */
const runtime = globalThis as unknown as { openDualInFlight?: boolean };

/** How long a preview stays good to open from (the panel shows it expired
 * after the same time and offers to refresh it). */
export const OPEN_DUAL_PREVIEW_MAX_AGE_MS = DUAL_OPEN_PREVIEW_MAX_AGE_MS;
/** A preview shown to the owner: the active bin it was built at, when, and
 * the terms it was built with (the amounts, the settings as resolved, the
 * budget, the tolerance and the priority fee of that moment). */
type ShownPreview = { activeBin: number; builtAt: string; terms: string };
/** Why an opening bound to a preview is refused before anything is planned
 * (pt-BR), or undefined: the preview must be the last one shown for this
 * pool, the same one, recent and with the same terms. */
export function openDualPreviewProblem(
  shown: ShownPreview | undefined,
  sent: { active: number; at: string },
  terms: string,
  now: number,
): string | undefined {
  if (!shown || shown.activeBin !== sent.active || shown.builtAt !== sent.at)
    return "Não há uma prévia recente desta abertura (ou ela já foi usada). Nada foi aberto; veja a prévia de novo.";
  if (now - Date.parse(shown.builtAt) > OPEN_DUAL_PREVIEW_MAX_AGE_MS)
    return `A prévia tem mais de ${OPEN_DUAL_PREVIEW_MAX_AGE_MS / 60_000} min. Nada foi aberto; atualize a prévia antes de abrir.`;
  if (shown.terms !== terms)
    return "A abertura mudou desde a prévia (valores, tolerância, taxa de prioridade ou orçamento). Nada foi aberto; veja a prévia de novo.";
  return undefined;
}
/** The price moved past the drift limit from the preview's active bin, or
 * the bin is not readable: refused (pt-BR). The limit is the "Rebalancear
 * agora" one (1% of the price), never fewer bins than the opening's own
 * deposit tolerates (OPENING_TOLERANCE_BINS): on a wide bin step 1% is a
 * single bin, and a move the deposit would take must not burn the preview. */
export function openDualDriftProblem(
  previewActive: number,
  active: number,
  binStep: number,
): string | undefined {
  if (!Number.isSafeInteger(active))
    return "Não consegui conferir o preço do plano com o da prévia. Nada foi aberto; veja a prévia de novo.";
  const moved = Math.abs(active - previewActive);
  const max = Math.max(
    rebalanceNowMaxDriftBins(binStep),
    OPENING_TOLERANCE_BINS,
  );
  return moved > max
    ? `O preço andou ${moved} bins desde a prévia (limite ${max}). Nada foi aberto; veja a prévia de novo no preço de agora.`
    : undefined;
}

/** The wallet's units of both tokens of the pool and its SOL, from its token
 * holdings and lamports: the token amounts as exact decimal strings (the
 * panel's "máx" is the same string; a float reads a balance past 2^53 atomic
 * units a hair lower and refuses it). Pure. */
export function dualOpenBalances(
  pool: Pick<Pool, "x" | "y">,
  holdings: { mint: string; amountAtomic: string; decimals: number }[],
  lamports: number,
): OpenDualBalances {
  const exact = dualBalancesOf(pool, holdings, lamports, SOL_MINT);
  return { x: exact.x, y: exact.y, sol: lamports / 1e9 };
}

/** The wallet holds what the opening asks, of each token, with the numbers
 * (pt-BR); the SOL side keeps the fee reserve. Pure. */
export function dualFundsProblem(
  pool: Pick<Pool, "x" | "y">,
  world: Quote,
  amounts: { x: string; y: string },
  balances: OpenDualBalances,
): string | undefined {
  const needX = new Decimal(amounts.x),
    needY = new Decimal(amounts.y);
  if (new Decimal(balances.x).lt(needX))
    return `Saldo insuficiente de ${pool.x.symbol}: a carteira tem ${units(balances.x)} e a abertura pede ${units(needX.toNumber())}. O Auto Grid dual não faz swap: coloque o token na carteira ou peça menos. Nada foi aberto.`;
  if (new Decimal(balances.y).lt(needY))
    return `Saldo insuficiente de ${pool.y.symbol}: a carteira tem ${units(balances.y)} e a abertura pede ${units(needY.toNumber())}. O Auto Grid dual não faz swap: coloque o token na carteira ou peça menos. Nada foi aberto.`;
  if (world === "SOL") {
    const reserve = usdcSolReserveLamports / 1e9;
    if (new Decimal(balances.sol).minus(needY).lt(reserve))
      return `A carteira precisa manter pelo menos ${reserve} SOL depois de abrir (taxas e aluguel). Com ${units(needY.toNumber())} SOL no depósito restariam ${units(Math.max(0, balances.sol - needY.toNumber()))} SOL. Nada foi aberto.`;
  }
  return undefined;
}

export function dualSolAfterPlanProblem(
  world: Quote,
  op: Pick<Operation, "details" | "input" | "steps">,
  amountY: string,
  solBalance: number,
): string | undefined {
  if (world !== "SOL") return undefined;
  const rent = Number(op.details.rentEstimateSol);
  const tips = Number(op.details.tipTotalLamports ?? 0);
  if (!Number.isFinite(rent) || rent < 0 || !Number.isFinite(tips))
    return "O plano não disse quanto custa o aluguel das contas. Nada foi aberto.";
  const fees =
    (op.steps.length * (op.input.priorityFeeLamports + 5000) + tips) / 1e9;
  const reserve = usdcSolReserveLamports / 1e9;
  const need = new Decimal(amountY).plus(rent).plus(fees).plus(reserve);
  if (new Decimal(solBalance).gte(need)) return undefined;
  return `A carteira precisa manter pelo menos ${reserve} SOL depois de abrir. Com o depósito de ${amountY} SOL, ${units(rent)} SOL de aluguel das contas e ${units(fees)} SOL de taxas, pede ${units(need.toNumber())} SOL e há ${units(solBalance)} SOL. Nada foi aberto.`;
}

export function createOpenDual(d: OpenDualDependencies) {
  /** The previews shown, by wallet and pool (in this process only: after a
   * restart the owner sees the preview again). */
  const previews = new Map<string, ShownPreview>();
  async function open(
    request: OpenDualRequest,
    options: { waitMs?: number; actor?: string } = {},
  ): Promise<OpenDualResult> {
    const actor = options.actor ?? OPEN_DUAL_ACTOR;
    const waitMs = options.waitMs ?? OPEN_DUAL_WAIT_MS;
    const refuse = (
      message: string,
      extra: Partial<OpenDualResult> = {},
    ): OpenDualResult => ({ ok: false, ...extra, message });
    if (!autoGridDualEnabled()) return refuse(AUTO_GRID_DUAL_OFF_TEXT);
    if (d.stopping?.()) return refuse("O engine está encerrando.");
    const vault = d.vault();
    if (!vault) return refuse("Cofre travado: destrave antes de abrir.");
    const { wallet, grant } = vault;
    if (await d.paused(wallet))
      return refuse(
        "Pausa global/kill switch ligado: nada é aberto enquanto estiver ativo.",
      );
    if (runtime.openDualInFlight)
      return refuse("Já há uma abertura em andamento neste engine.");
    runtime.openDualInFlight = true;
    let planned: Operation | undefined;
    let before: OpenDualBalances | undefined;
    const body = request.body;
    const record = (
      message: string,
      level: AuditInput["level"],
      data: Record<string, unknown>,
    ) => {
      d.log(
        `[${actor}] open-dual ${body.pool}: ${message}${data.signature ? ` (assinatura ${data.signature})` : ""}`,
      );
      return d
        .audit({
          wallet,
          category: "system",
          level,
          message: `${actor}: abertura de Auto Grid dual · ${message}`,
          data: { actor, pool: body.pool, ...data },
        })
        .catch(() => undefined);
    };
    try {
      const prefs = await d.settings();
      if (!prefs)
        return refuse(
          "Ajustes (tolerância e taxa de prioridade) indisponíveis.",
        );
      let pool: Pool;
      try {
        pool = await d.poolInfo(body.pool);
      } catch (error) {
        return refuse(
          `Não consegui ler a pool: ${text(error)}. Nada foi aberto.`,
        );
      }
      const world = dualWorldOf(pool);
      if (!world) return refuse(DUAL_WRONG_POOL);
      if (world === "USDC") {
        try {
          assertUsdcWorldEnabled();
        } catch (error) {
          if (refusalKind(error) === "limit")
            return refuse(`${text(error)} Nada foi aberto.`);
          throw error;
        }
      }
      const hookTokens = [pool.x, pool.y].filter((token) =>
        isTransferHookAllowedMint(token.mint),
      );
      if (hookTokens.length && !request.acceptHookRisk)
        return refuse(
          [
            `${HOOK_RISK_TITLE} · ${hookTokens.map((token) => token.symbol).join(", ")}`,
            ...HOOK_RISK_TEXT,
            "Para abrir mesmo assim, repita o comando com --accept-hook-risk. Nada foi aberto.",
          ].join("\n"),
        );
      const last = await d.lastUsed(wallet, world).catch(() => undefined);
      const settings = dualSettingsFromBody(body, last, pool);
      if (!settings.ok) return refuse(settings.problem);
      // The rule's daily budget: the body's, else the last opening's, else
      // the default (never more than the owner chose).
      const dailyBudgetSol =
        body.dailyBudgetSol ??
        last?.dailyBudgetSol ??
        DUAL_DAILY_BUDGET_DEFAULT_SOL;
      const warnings = await (
        d.poolWarnings?.(body.pool) ?? Promise.resolve([] as string[])
      ).catch(() => [] as string[]);
      const opening = dualOpeningInput(
        pool,
        settings.settings,
        { x: body.amountX, y: body.amountY },
        { priorityFeeLamports: prefs.priorityFeeLamports, dailyBudgetSol },
        (p) =>
          openingTolerance(prefs.slippageBps, p.binStep, {
            floor: prefs.depositMinBins,
          }),
      );
      if (!opening.ok) return refuse(`${opening.problem}`);
      // What a preview binds the opening to: everything the plan is built
      // from, the settings as resolved (the "último usado" included) and the
      // tolerance and priority fee of the owner's settings now.
      const previewKey = `${wallet}:${pool.address}`;
      const terms = JSON.stringify({
        pool: pool.address,
        amountX: body.amountX,
        amountY: body.amountY,
        settings: settings.settings,
        dailyBudgetSol,
        acceptHookRisk: request.acceptHookRisk,
        slippageBps: prefs.slippageBps,
        priorityFeeLamports: prefs.priorityFeeLamports,
        depositMinBins: prefs.depositMinBins,
      });
      if (!request.dryRun && request.preview) {
        // A preview confirms once, whatever comes of it.
        const shown = previews.get(previewKey);
        previews.delete(previewKey);
        const problem =
          openDualPreviewProblem(shown, request.preview, terms, d.now()) ??
          openDualDriftProblem(
            request.preview.active,
            Number(pool.activeId),
            pool.binStep,
          );
        if (problem) return refuse(problem);
      }
      if (d.stopping?.()) return refuse("O engine está encerrando.");
      const current = d.vault();
      if (!current || current.wallet !== wallet)
        return refuse("Cofre travado: destrave antes de abrir.");
      before = await d.balances(wallet, pool).catch(() => undefined);
      // Fails closed: a wallet that cannot be read is not opened from.
      if (!before)
        return refuse(
          "Não consegui ler os saldos da carteira. Nada foi aberto; tente de novo.",
        );
      const short = dualFundsProblem(
        pool,
        world,
        { x: body.amountX, y: body.amountY },
        before,
      );
      if (short) return refuse(short, { balancesBefore: before });
      const input: OperationInput = hookTokens.length
        ? { ...opening.input, acceptHookRisk: true }
        : opening.input;
      // The preview is built and simulated but never stored: no operation,
      // no position key of the vault, no audit line, nothing to cancel.
      const op = request.dryRun
        ? await d.preview(input, wallet)
        : await d.plan(
            input,
            wallet,
            grant,
            `engine-control-open-dual-${d.id()}`,
          );
      if (!request.dryRun) planned = op;
      const drop = async () => {
        if (!planned) return;
        await d.cancel(planned.id, wallet).catch(() => undefined);
        planned = undefined;
      };
      // The SOL reserve again, now that the plan says what the opening costs
      // (the rent of its accounts, the fees, the tips): the balance read
      // afresh, and fails closed.
      const fresh = await d.balances(wallet, pool).catch(() => undefined);
      const reserve = fresh
        ? dualSolAfterPlanProblem(world, op, body.amountY, fresh.sol)
        : "Não consegui conferir o saldo de SOL depois do plano. Nada foi aberto; tente de novo.";
      if (reserve) {
        await drop();
        return refuse(reserve, { balancesBefore: before });
      }
      const solUsd = await d.solPrice?.().catch(() => undefined);
      const review = dualReviewLines({
        op,
        pool,
        world,
        amounts: { x: body.amountX, y: body.amountY },
        settings: settings.settings,
        fromLast: settings.fromLast,
        tolerance: opening.tolerance,
        warnings,
        solUsd,
        dailyBudgetSol,
      });
      if (request.dryRun) {
        const activeBin = Number(op.details.activeId);
        const builtAt = new Date(d.now()).toISOString();
        // The preview the opening may be sent from (one per wallet and pool:
        // the newest wins).
        if (Number.isSafeInteger(activeBin)) {
          previews.delete(previewKey);
          previews.set(previewKey, { activeBin, builtAt, terms });
          while (previews.size > 50)
            previews.delete(previews.keys().next().value!);
        }
        return {
          ok: true,
          dryRun: true,
          ...(Number.isSafeInteger(activeBin) ? { activeBin, builtAt } : {}),
          ...plannedMark(op, settings.settings, pool.binStep),
          review,
          settings: settings.settings,
          ...(before ? { balancesBefore: before } : {}),
          message:
            "Simulação: o plano foi montado e simulado sem ser guardado; nada foi assinado nem enviado.",
        };
      }
      // Bound to a preview: the band is drawn around the active bin the plan
      // read, so that bin is held to the preview's as well.
      const drift = request.preview
        ? openDualDriftProblem(
            request.preview.active,
            Number(op.details.activeId),
            pool.binStep,
          )
        : undefined;
      if (drift || d.stopping?.()) {
        await drop();
        return refuse(drift ?? "O engine está encerrando.", {
          balancesBefore: before,
        });
      }
      await record("plano de abertura criado", "info", {
        operation: op.id,
        ...(request.preview
          ? {
              previewActive: request.preview.active,
              previewAt: request.preview.at,
              planActive: Number(op.details.activeId),
            }
          : {}),
      });
      let settled = await d.execute(op.id, wallet, grant, d.reviewHash(op));
      // The values used become the default of the next opening.
      await d
        .saveLastUsed(
          wallet,
          world,
          dualLastUsedOf(
            {
              pool: pool.address,
              amountX: body.amountX,
              amountY: body.amountY,
              dailyBudgetSol,
              // A single-token opening's automatic rebalance (OFF by
              // default for it) is not the default of the next opening of
              // two tokens: the last one's switch is kept.
              settings:
                dualOneSided(body) && settings.settings.autoRebalance
                  ? {
                      ...settings.settings,
                      autoRebalance: {
                        ...settings.settings.autoRebalance,
                        enabled: (
                          last?.settings.autoRebalance ??
                          DUAL_AUTO_REBALANCE_DEFAULT
                        ).enabled,
                      },
                    }
                  : settings.settings,
            },
            new Date(d.now()).toISOString(),
          ),
        )
        .catch(() => undefined);
      const started = d.now();
      while (
        !operationSettled(settled) &&
        !openingRefusedByPrice(settled) &&
        d.now() - started < waitMs
      ) {
        await d.sleep(POLL_MS);
        settled =
          (await d.getOperation(op.id, wallet).catch(() => null)) ?? settled;
      }
      const signature = signatureOf(settled);
      const position = settled.input.position;
      const common = {
        operation: op.id,
        ...(position ? { position } : {}),
        ...plannedMark(op, settings.settings, pool.binStep),
        ...(signature ? { signature } : {}),
        review,
        settings: settings.settings,
        ...(before ? { balancesBefore: before } : {}),
      };
      if (!operationSettled(settled) && !openingRefusedByPrice(settled)) {
        await record("abertura ainda em andamento", "warning", {
          operation: op.id,
          signature,
        });
        return refuse(
          "A abertura ainda está em andamento. Não reenvie: acompanhe em Operações.",
          { pending: true, ...common },
        );
      }
      if (settled.status !== "completed") {
        const reason = openingRefusedByPrice(settled)
          ? "o preço andou além da tolerância antes do envio"
          : settled.steps.find((step) => step.error)?.error ||
            settled.recovery?.message ||
            settled.status;
        await record("abertura não concluiu", "warning", {
          operation: op.id,
          signature,
          reason: text(reason),
        });
        return refuse(
          `A abertura não concluiu: ${sweepRefusal(text(reason)) ?? text(reason)}.${signature ? " Confira em Operações antes de repetir: algo pode ter sido enviado (um lado pode ter entrado e o outro não)." : ""}`,
          { ...common, ...(signature ? { pending: true as const } : {}) },
        );
      }
      const after = await d.balances(wallet, pool).catch(() => undefined);
      await record("posição aberta", "info", {
        operation: op.id,
        position,
        signature,
      });
      return {
        ok: true,
        ...common,
        ...(after ? { balancesAfter: after } : {}),
        message: `Auto Grid dual aberto em ${pool.name}.`,
      };
    } catch (error) {
      const message = text(error);
      let landed = false;
      if (planned) {
        await d.cancel(planned.id, wallet).catch(() => undefined);
        const after = await d
          .getOperation(planned.id, wallet)
          .catch(() => undefined);
        landed =
          after === undefined ||
          (!!after && (!!signatureOf(after) || after.status === "executing"));
      }
      const why = sweepInterrupted(error) ?? sweepRefusal(message) ?? message;
      await record(`falhou: ${why}`, "warning", {
        ...(planned ? { operation: planned.id } : {}),
      });
      return landed
        ? refuse(
            `Falha com a abertura possivelmente em andamento (${why}). Não reenvie: confira em Operações.`,
            { pending: true, ...(planned ? { operation: planned.id } : {}) },
          )
        : refuse(`Posição não aberta: ${why}. Nada foi assinado.`, {
            ...(planned ? { operation: planned.id } : {}),
          });
    } finally {
      runtime.openDualInFlight = false;
    }
  }
  return { open };
}

/** The network cost of every transaction of the opening (the priority fee
 * and the 5000 lamports of each, and the tips): the reserve check's own
 * count (`dualSolAfterPlanProblem`). */
const networkSol = (op: Operation) => {
  const tips = Number(op.details.tipTotalLamports ?? 0);
  return (
    (op.steps.length * (op.input.priorityFeeLamports + 5000) +
      (Number.isFinite(tips) ? tips : 0)) /
    1e9
  );
};

/** The review the owner reads before anything is signed, one fact per line. */
export function dualReviewLines(c: {
  op: Operation;
  pool: Pool;
  world: Quote;
  amounts: { x: string; y: string };
  settings: AutoGridDualSettings;
  fromLast: boolean;
  tolerance: Parameters<typeof toleranceLines>[0];
  warnings: string[];
  solUsd?: number;
  /** The rule's daily budget in SOL (absent: the default). */
  dailyBudgetSol?: string;
}): string[] {
  const { op, pool, settings } = c;
  const rent = Number(op.details.rentEstimateSol);
  const aboveBins = Number(op.details.dualAboveBins);
  const belowBins = Number(op.details.dualBelowBins);
  const trigger = (side: "up" | "down") =>
    settings[side].follow
      ? `${settings[side].triggerPercent}% do preço`
      : "desligado";
  const emptyX = !new Decimal(c.amounts.x).gt(0),
    emptyY = !new Decimal(c.amounts.y).gt(0);
  const only = emptyY ? pool.x : emptyX ? pool.y : undefined;
  const empty = emptyY ? pool.y : emptyX ? pool.x : undefined;
  return [
    `Abrir Auto Grid dual · ${pool.x.symbol}-${pool.y.symbol} (${pool.address})${c.world === "USDC" ? " · pool em dólar (USDC)" : ""}`,
    only
      ? `Capital: ${only === pool.x ? c.amounts.x : c.amounts.y} ${only.symbol} (unidades do token; até 0.1% pode voltar à carteira pelo arredondamento da forma) · só ${only.symbol}: o lado de ${empty!.symbol} fica vazio (quantidade 0), sem swap`
      : `Capital: ${c.amounts.x} ${pool.x.symbol} + ${c.amounts.y} ${pool.y.symbol} (unidades dos tokens; cada lado usa o que foi dado, e até 0.1% pode voltar à carteira pelo arredondamento da forma)`,
    `Acima do preço (${pool.x.symbol}): ${settings.abovePercent}% · ${aboveBins} bins · abaixo (${pool.y.symbol}): ${settings.belowPercent}% · ${belowBins} bins · bins ${op.input.minBin} a ${op.input.maxBin} (bin ativo ${String(op.details.activeId ?? pool.activeId)})`,
    `Forma nos dois lados: ${dualShapeText(settings.shape)}`,
    "Sem swap: nem ao abrir, nem ao rebalancear, nem ao mover.",
    `Acompanhar para cima: ${trigger("up")} · para baixo: ${trigger("down")}`,
    settings.up.follow
      ? `Fora do topo: move a faixa a ${settings.rebuildAbovePercent}% acima${settings.rebuildAboveMinutes ? ` ou ${settings.rebuildAboveMinutes} min` : ""}${settings.hysteresisBins ? ` · histerese ${settings.hysteresisBins} bins` : ""}`
      : `Fora do topo: nada move (acompanhar para cima desligado)${settings.down.follow && settings.hysteresisBins ? ` · histerese ${settings.hysteresisBins} bins` : ""}`,
    `${dualAutoRebalanceText(settings)}${settings.autoRebalance?.enabled ? ": com o preço dentro da faixa, ao andar esse % do último rebalanceamento (para cima ou para baixo) tira e redeposita tudo na MESMA faixa, na forma atual, sem swap" : ""}.`,
    `Mover recentra a faixa no preço com as mesmas % e a mesma forma, com o que a posição tem: ao sair por baixo ela está toda em ${pool.x.symbol} e o lado de ${pool.y.symbol} fica vazio até o preço andar; ao sair por cima, o contrário.`,
    ...(only
      ? [
          `Posição de um lado só: a faixa (${settings.abovePercent}% acima, ${settings.belowPercent}% abaixo) segue inteira, com o lado de ${empty!.symbol} sem liquidez; o rebalancear e o mover não trazem o outro token (sem swap): ele só entra na posição quando o preço andar e a pool trocar parte de ${only.symbol}.`,
          settings.autoRebalance?.enabled
            ? dualOneSideAutoWarning(emptyY ? "y" : "x", pool)
            : "Rebalanceamento automático desligado nesta abertura de um lado só (padrão): ligado, ele espalharia o token também pelo lado que abriu vazio. Ligue só se quiser isso (--auto-rebalance on).",
        ]
      : []),
    ...(c.fromLast
      ? ["Valores da última abertura usados onde o pedido não disse."]
      : []),
    op.details.parallelOpening === false
      ? `Abertura em ${op.steps.length} transações, uma depois da outra (a faixa passa do que cabe em pacotes independentes: a primeira cria a posição e cada seguinte a estende e deposita mais um bloco de até 70 bins). Um lado com mais de ${DUAL_MAX_SIDE_BINS} bins rebalanceia em blocos.`
      : `Abertura em ${countOf(Number(op.details.depositTransactions ?? op.steps.length), "transação independente", "transações independentes")} (o SDK corta em blocos de até 70 bins).${Number(op.details.dualAboveBins) > DUAL_MAX_SIDE_BINS || Number(op.details.dualBelowBins) > DUAL_MAX_SIDE_BINS ? ` Um lado com mais de ${DUAL_MAX_SIDE_BINS} bins rebalanceia em blocos.` : ""}`,
    ...toleranceLines(c.tolerance, pool.binStep),
    `Taxas/aluguel: ~${solCostText(networkSol(op) + (Number.isFinite(rent) ? rent : 0), c.solUsd)}`,
    `Orçamento diário do Auto Grid dual: ${c.dailyBudgetSol ?? DUAL_DAILY_BUDGET_DEFAULT_SOL} SOL de taxas e contas novas dos movimentos e rebalanceamentos (sem ele, a regra pausa até o dia virar; muda em Ajustar).`,
    ...c.warnings,
  ];
}

let shared: ReturnType<typeof createOpenDual> | undefined;
export async function handleOpenDual(
  raw: unknown,
  make: () => Promise<ReturnType<typeof createOpenDual>>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = parseOpenDualBody(raw);
  if (!parsed.ok)
    return { status: 400, body: { ok: false, message: parsed.message } };
  shared ??= await make();
  const result = await shared.open(parsed.request);
  return {
    status: result.ok ? 200 : result.pending ? 202 : 409,
    body: { ...result },
  };
}

/** The command line as the route's body, or why it is refused (nothing is
 * sent). Only these flags exist: a dollar amount or a SOL unit for the token X
 * is never accepted. It simulates (`dryRun`) unless `--send` is given, so a
 * typo in an amount never opens a position at once; `--dry-run` is still
 * accepted (the same simulation), never with `--send`. */
const VALUE_FLAGS = {
  "--amount-x": "amountX",
  "--amount-y": "amountY",
  "--above": "abovePercent",
  "--below": "belowPercent",
  "--shape": "shape",
  "--bidask-percent": "bidaskPercent",
  "--up": "up",
  "--down": "down",
  "--trigger-up": "triggerUp",
  "--trigger-down": "triggerDown",
  "--rebuild-percent": "rebuildAbovePercent",
  "--rebuild-minutes": "rebuildAboveMinutes",
  "--hysteresis": "hysteresisBins",
  "--auto-rebalance": "autoRebalance",
  "--auto-trigger": "autoTrigger",
  "--daily-budget": "dailyBudgetSol",
} as const;
export function openDualBodyFromArgs(
  argv: readonly string[],
):
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message });
  const values = new Map<string, string>();
  const positional: string[] = [];
  let dryRun = false;
  let send = false;
  let acceptHookRisk = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--send") send = true;
    else if (arg === "--accept-hook-risk") acceptHookRisk = true;
    else if (arg in VALUE_FLAGS) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--"))
        return fail(`${arg} precisa de um valor. ${OPEN_DUAL_ARGS_INVALID}`);
      if (values.has(arg)) return fail(`${arg} repetido.`);
      values.set(arg, value);
      i++;
    } else if (arg.startsWith("--"))
      return fail(
        `Opção não aceita: ${arg.slice(0, 30)}. ${OPEN_DUAL_ARGS_INVALID}`,
      );
    else positional.push(arg);
  }
  if (send && dryRun)
    return fail(
      "--send e --dry-run juntos: use só um. Sem --send o comando só simula.",
    );
  if (
    positional.length !== 1 ||
    (!values.has("--amount-x") && !values.has("--amount-y"))
  )
    return fail(OPEN_DUAL_ARGS_INVALID);
  const number = (flag: string) => {
    const raw = values.get(flag);
    if (raw === undefined) return undefined;
    return /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
  };
  const onOff = (flag: string) => {
    const raw = values.get(flag);
    return raw === undefined
      ? undefined
      : raw === "on"
        ? true
        : raw === "off"
          ? false
          : null;
  };
  const up = onOff("--up"),
    down = onOff("--down"),
    auto = onOff("--auto-rebalance");
  const numeric = [
    "--above",
    "--below",
    "--bidask-percent",
    "--trigger-up",
    "--trigger-down",
    "--rebuild-percent",
    "--rebuild-minutes",
    "--hysteresis",
    "--auto-trigger",
  ].map((flag) => [flag, number(flag)] as const);
  if (
    up === null ||
    down === null ||
    auto === null ||
    numeric.some(([, n]) => Number.isNaN(n))
  )
    return fail(OPEN_DUAL_ARGS_INVALID);
  const n = Object.fromEntries(numeric) as Record<string, number | undefined>;
  const direction = (
    follow: boolean | undefined,
    trigger: number | undefined,
  ) =>
    follow === undefined && trigger === undefined
      ? undefined
      : {
          ...(follow === undefined ? {} : { follow }),
          ...(trigger === undefined ? {} : { triggerPercent: trigger }),
        };
  const body: Record<string, unknown> = {
    pool: positional[0],
    ...(values.has("--amount-x") ? { amountX: values.get("--amount-x") } : {}),
    ...(values.has("--amount-y") ? { amountY: values.get("--amount-y") } : {}),
    ...(n["--above"] !== undefined ? { abovePercent: n["--above"] } : {}),
    ...(n["--below"] !== undefined ? { belowPercent: n["--below"] } : {}),
    ...(values.has("--shape") ? { shape: values.get("--shape") } : {}),
    ...(n["--bidask-percent"] !== undefined
      ? { bidaskPercent: n["--bidask-percent"] }
      : {}),
    ...(direction(up, n["--trigger-up"])
      ? { up: direction(up, n["--trigger-up"]) }
      : {}),
    ...(direction(down, n["--trigger-down"])
      ? { down: direction(down, n["--trigger-down"]) }
      : {}),
    ...(n["--rebuild-percent"] !== undefined
      ? { rebuildAbovePercent: n["--rebuild-percent"] }
      : {}),
    ...(n["--rebuild-minutes"] !== undefined
      ? { rebuildAboveMinutes: n["--rebuild-minutes"] }
      : {}),
    ...(n["--hysteresis"] !== undefined
      ? { hysteresisBins: n["--hysteresis"] }
      : {}),
    ...(auto !== undefined || n["--auto-trigger"] !== undefined
      ? {
          autoRebalance: {
            ...(auto === undefined ? {} : { enabled: auto }),
            ...(n["--auto-trigger"] === undefined
              ? {}
              : { triggerPercent: n["--auto-trigger"] }),
          },
        }
      : {}),
    // The budget goes as typed: the body's own check says what is wrong.
    ...(values.has("--daily-budget")
      ? { dailyBudgetSol: values.get("--daily-budget") }
      : {}),
    ...(send ? {} : { dryRun: true }),
    ...(acceptHookRisk ? { acceptHookRisk: true } : {}),
  };
  return { ok: true, body };
}
