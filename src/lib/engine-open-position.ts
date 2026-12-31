import type { AuditInput } from "./audit-model";
import {
  OPEN_LINK_ACUMULA_NOTICE,
  gridFromLink,
  isUsdcLink,
  parseOpenLink,
} from "./telegram-open-link";
import type { UsdcOpenLink } from "./telegram-open-link";
import { SELL_TOKEN_ACTOR } from "./engine-sell-token";
import { assertUsdcGridOpeningReview, gridOpeningInput } from "./grid-opening";
import {
  autoGridOpeningTip,
  autoGridAboveText,
  autoGridWide,
  autoGridWideWarning,
  gridName,
} from "./auto-grid-policy";
import { openingRefusedByPrice } from "./opening-reanchor";
import { openingTolerance, toleranceLines } from "./opening-tolerance";
import { fmtQuoteAmount, quoteOfPool } from "./quote";
import { refusalKind } from "./refusal";
import { operationSettled, solCostText } from "./telegram-format";
import type { Operation, OperationInput, Pool } from "./types";
import { usdcWorldState } from "./usdc-flag";
import { usdcCapsLine } from "./usdc-limits";
import { tokenHookLine } from "./opening-checks";
import {
  HOOK_RISK_TEXT,
  HOOK_RISK_TITLE,
  isTransferHookAllowedMint,
} from "./transfer-hook-allowlist";
import { sweepInterrupted, sweepRefusal } from "./wallet-sweep";

export const OPEN_POSITION_ACTOR = SELL_TOKEN_ACTOR;
/** How long the call follows the opening before saying it is still in flight. */
export const OPEN_POSITION_WAIT_MS = 240_000;
const POLL_MS = 2_000;

export const OPEN_SOL_POOL_REFUSAL =
  "Esta pool não é em dólar (USDC). Este comando só abre pools TOKEN-USDC; abertura em pools SOL não é feita por aqui. Nada foi aberto.";
export const OPEN_ARGS_INVALID =
  "Pool, valor, largura ou gatilho inválidos. Use <pool> --amount <USD com até 2 casas> --width <1 a 90> [--trigger N].";

export type OpenPositionRequest = {
  link: UsdcOpenLink;
  dryRun: boolean;
  /** `--accept-hook-risk`: the owner read the warning of a token whose issuer
   * could switch on a transfer hook (transfer-hook-allowlist.ts). */
  acceptHookRisk?: true;
};
export type OpenPositionResult = {
  ok: boolean;
  dryRun?: true;
  /** The opening may still land: do not send it again. */
  pending?: true;
  operation?: string;
  position?: string;
  signature?: string;
  /** What the owner reads before anything is signed, one fact per line. */
  review?: string[];
  balancesBefore?: Balances;
  balancesAfter?: Balances;
  message: string;
};
export type Balances = { usdc: number; sol: number };
export type OpenPositionParsed =
  | { ok: true; request: OpenPositionRequest }
  | { ok: false; message: string };

const AMOUNT = /^(?:[1-9]\d{0,3}|0)(?:\.\d{1,2})?$/;
const KEYS = [
  "pool",
  "amountUsd",
  "widthPercent",
  "mode",
  "triggerPercent",
  "quote",
  "dryRun",
  "acceptHookRisk",
];

/** The body, strictly: the pool, the US$ amount (a decimal string, at most two
 * decimals), the width and the optional mode, trigger, quote and dryRun. Any
 * other key (an amount in SOL, a mint, a destination) refuses the call, and
 * the link's own parser judges the rest, so the command opens exactly what a
 * link of the same values opens. */
export function parseOpenPositionBody(raw: unknown): OpenPositionParsed {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { ok: false, message: "Corpo inválido: envie { pool, amountUsd }." };
  const body = raw as Record<string, unknown>;
  const extra = Object.keys(body).filter((key) => !KEYS.includes(key));
  if (extra.length)
    return {
      ok: false,
      message: `Campo não aceito: ${extra.slice(0, 3).join(", ").slice(0, 60)}. Este comando só aceita valor em USD (amountUsd) numa pool TOKEN-USDC.`,
    };
  if (body.quote !== undefined && body.quote !== "usdc")
    return {
      ok: false,
      message:
        'quote aceita só "usdc": abertura em pools SOL não é feita por este comando.',
    };
  if (
    body.mode !== undefined &&
    body.mode !== "accumulate" &&
    body.mode !== "autogrid"
  )
    return {
      ok: false,
      message: 'mode deve ser "autogrid" (ou "accumulate", o nome antigo).',
    };
  if (body.dryRun !== undefined && typeof body.dryRun !== "boolean")
    return { ok: false, message: "dryRun deve ser true ou false." };
  if (
    body.acceptHookRisk !== undefined &&
    typeof body.acceptHookRisk !== "boolean"
  )
    return { ok: false, message: "acceptHookRisk deve ser true ou false." };
  if (
    typeof body.pool !== "string" ||
    typeof body.amountUsd !== "string" ||
    !AMOUNT.test(body.amountUsd) ||
    typeof body.widthPercent !== "number" ||
    !Number.isInteger(body.widthPercent) ||
    (body.triggerPercent !== undefined &&
      (typeof body.triggerPercent !== "number" ||
        !Number.isInteger(body.triggerPercent)))
  )
    return { ok: false, message: OPEN_ARGS_INVALID };
  const cents = Math.round(Number(body.amountUsd) * 100);
  const letter = body.mode === "accumulate" ? "v" : "u";
  const payload = `${letter}${body.pool}_${cents}_${body.widthPercent}${
    body.triggerPercent !== undefined ? `_t${body.triggerPercent}` : ""
  }`;
  const parsed = parseOpenLink(payload);
  if (!parsed.ok)
    return {
      ok: false,
      message: parsed.error.startsWith("Link de abertura inválido")
        ? OPEN_ARGS_INVALID
        : parsed.error.replace(/ no link/g, ""),
    };
  if (!isUsdcLink(parsed.link))
    return { ok: false, message: OPEN_ARGS_INVALID };
  return {
    ok: true,
    request: {
      link: parsed.link,
      dryRun: body.dryRun === true,
      ...(body.acceptHookRisk === true
        ? { acceptHookRisk: true as const }
        : {}),
    },
  };
}

export const OPEN_POSITION_USAGE =
  "Uso: open-position.ts <pool> --amount <USD> --width <1 a 90> [--mode autogrid] [--trigger N] [--quote usdc] [--send] [--accept-hook-risk] (sem --send, só simula)";
const VALUE_FLAGS = ["--amount", "--width", "--mode", "--trigger", "--quote"];
export function openPositionBodyFromArgs(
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
    else if (VALUE_FLAGS.includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--"))
        return fail(`${arg} precisa de um valor. ${OPEN_POSITION_USAGE}`);
      if (values.has(arg)) return fail(`${arg} repetido.`);
      values.set(arg, value);
      i++;
    } else if (arg.startsWith("--"))
      return fail(
        `Opção não aceita: ${arg.slice(0, 30)}. Este comando só aceita valor em USD (--amount). ${OPEN_POSITION_USAGE}`,
      );
    else positional.push(arg);
  }
  if (send && dryRun)
    return fail(
      "--send e --dry-run juntos: use só um. Sem --send o comando só simula.",
    );
  if (
    positional.length !== 1 ||
    !values.has("--amount") ||
    !values.has("--width")
  )
    return fail(OPEN_POSITION_USAGE);
  const width = values.get("--width")!;
  const trigger = values.get("--trigger");
  if (
    !/^\d{1,2}$/.test(width) ||
    (trigger !== undefined && !/^\d{1,2}$/.test(trigger))
  )
    return fail(OPEN_ARGS_INVALID);
  return {
    ok: true,
    body: {
      pool: positional[0],
      amountUsd: values.get("--amount"),
      widthPercent: Number(width),
      ...(values.has("--mode") ? { mode: values.get("--mode") } : {}),
      ...(trigger !== undefined ? { triggerPercent: Number(trigger) } : {}),
      ...(values.has("--quote") ? { quote: values.get("--quote") } : {}),
      ...(send ? {} : { dryRun: true }),
      ...(acceptHookRisk ? { acceptHookRisk: true } : {}),
    },
  };
}

export type OpenPositionDependencies = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The unlocked vault; null while it is locked. */
  vault: () => { wallet: string; grant: string } | null;
  /** Global pause / kill switch of the automations. */
  paused: (wallet: string) => Promise<boolean>;
  stopping?: () => boolean;
  /** The owner's Ajustes (slippage, priority fee, minimum bins); null:
   * unknown (nobody paired). */
  settings: () => Promise<{
    slippageBps: number;
    priorityFeeLamports: number;
    depositMinBins: boolean;
  } | null>;
  poolInfo: (address: string) => Promise<Pool>;
  poolWarnings?: (address: string) => Promise<string[]>;
  /** US$ per SOL, for the cost line only. */
  solPrice?: () => Promise<number | undefined>;
  /** The wallet's USDC (US$) and SOL. */
  balances: (wallet: string) => Promise<Balances>;
  validate: (input: OperationInput) => OperationInput;
  plan: (
    input: OperationInput,
    wallet: string,
    grant: string,
    requestKey: string,
  ) => Promise<Operation>;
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
const signatureOf = (op: Operation) =>
  [...op.steps].reverse().find((step) => step.signature)?.signature;

/** One opening at a time in this process, whoever asks. */
const runtime = globalThis as unknown as { openPositionInFlight?: boolean };

export function createOpenPosition(d: OpenPositionDependencies) {
  async function open(
    request: OpenPositionRequest,
    options: { waitMs?: number; actor?: string } = {},
  ): Promise<OpenPositionResult> {
    const { link } = request;
    const actor = options.actor ?? OPEN_POSITION_ACTOR;
    const waitMs = options.waitMs ?? OPEN_POSITION_WAIT_MS;
    const refuse = (
      message: string,
      extra: Partial<OpenPositionResult> = {},
    ): OpenPositionResult => ({ ok: false, ...extra, message });
    if (d.stopping?.()) return refuse("O engine está encerrando.");
    const vault = d.vault();
    if (!vault) return refuse("Cofre travado: destrave antes de abrir.");
    const { wallet, grant } = vault;
    if (await d.paused(wallet))
      return refuse(
        "Pausa global/kill switch ligado: nada é aberto enquanto estiver ativo.",
      );
    if (runtime.openPositionInFlight)
      return refuse("Já há uma abertura em andamento neste engine.");
    runtime.openPositionInFlight = true;
    let planned: Operation | undefined;
    let before: Balances | undefined;
    const record = (
      message: string,
      level: AuditInput["level"],
      data: Record<string, unknown>,
    ) => {
      d.log(
        `[${actor}] open-position ${link.pool}: ${message}${data.signature ? ` (assinatura ${data.signature})` : ""}`,
      );
      return d
        .audit({
          wallet,
          category: "system",
          level,
          message: `${actor}: abertura de posição em dólar · ${message}`,
          data: {
            actor,
            pool: link.pool,
            amountUsd: link.amountUsd,
            mode: link.mode,
            ...data,
          },
        })
        .catch(() => undefined);
    };
    try {
      const settings = await d.settings();
      if (!settings)
        return refuse(
          "Ajustes (tolerância e taxa de prioridade) indisponíveis.",
        );
      let pool: Pool;
      try {
        pool = await d.poolInfo(link.pool);
      } catch (error) {
        return refuse(
          `Não consegui ler a pool: ${text(error)}. Nada foi aberto.`,
        );
      }
      // The two worlds never mix: a SOL pool is never opened from here.
      if (quoteOfPool(pool) !== "USDC") return refuse(OPEN_SOL_POOL_REFUSAL);
      // A token whose issuer could switch on a transfer hook opens only with
      // the owner's explicit flag, after the warning is printed (the planner
      // refuses it without the acknowledgement too).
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
      const grid = gridFromLink(link);
      // The world, its grid switch, the strategy, the per-opening and the
      // total caps: the Telegram review's own checks.
      let total: { warning?: string };
      try {
        total = await assertUsdcGridOpeningReview(
          Number(link.amountUsd),
          wallet,
        );
      } catch (error) {
        if (refusalKind(error) === "limit")
          return refuse(`${text(error)} Nada foi aberto.`);
        throw error;
      }
      const warnings = [
        ...(total.warning ? [total.warning] : []),
        ...(await (d.poolWarnings?.(link.pool) ?? Promise.resolve([])).catch(
          () => [] as string[],
        )),
      ];
      const name = gridName({ settings: grid });
      const opening = gridOpeningInput(
        pool,
        grid,
        { dollar: true, value: link.amountUsd, name },
        { priorityFeeLamports: settings.priorityFeeLamports },
        (p) =>
          openingTolerance(settings.slippageBps, p.binStep, {
            floor: settings.depositMinBins,
          }),
      );
      if (!opening.ok) return refuse(`${opening.problem} Nada foi aberto.`);
      if (d.stopping?.()) return refuse("O engine está encerrando.");
      const current = d.vault();
      if (!current || current.wallet !== wallet)
        return refuse("Cofre travado: destrave antes de abrir.");
      before = await d.balances(wallet).catch(() => undefined);
      const id = d.id();
      const op = await d.plan(
        d.validate(
          hookTokens.length
            ? { ...opening.input, acceptHookRisk: true }
            : opening.input,
        ),
        wallet,
        grant,
        `engine-control-open-${id}`,
      );
      planned = op;
      const solUsd = await d.solPrice?.().catch(() => undefined);
      const review = reviewLines({
        op,
        pool,
        name,
        amountUsd: link.amountUsd,
        ...(link.legacyAcumula ? { legacyAcumula: true as const } : {}),
        settings: opening.settings,
        tolerance: opening.tolerance,
        note: opening.note,
        warnings,
        solUsd,
      });
      await record("plano de abertura criado", "info", {
        operation: op.id,
        dryRun: request.dryRun,
      });
      if (request.dryRun) {
        await d.cancel(op.id, wallet).catch(() => undefined);
        planned = undefined;
        return {
          ok: true,
          dryRun: true,
          operation: op.id,
          ...(op.input.position ? { position: op.input.position } : {}),
          review,
          ...(before ? { balancesBefore: before } : {}),
          message:
            "Simulação: o plano foi montado e cancelado, nada foi assinado nem enviado.",
        };
      }
      let settled = await d.execute(op.id, wallet, grant, d.reviewHash(op));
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
        ...(signature ? { signature } : {}),
        review,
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
          `A abertura não concluiu: ${sweepRefusal(text(reason)) ?? text(reason)}.${signature ? " Confira em Operações antes de repetir: algo pode ter sido enviado." : ""}`,
          {
            ...common,
            ...(signature ? { pending: true as const } : {}),
          },
        );
      }
      const after = await d.balances(wallet).catch(() => undefined);
      await record("posição aberta", "info", {
        operation: op.id,
        position,
        signature,
      });
      return {
        ok: true,
        ...common,
        ...(after ? { balancesAfter: after } : {}),
        message: `${name} aberto em dólar.`,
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
      runtime.openPositionInFlight = false;
    }
  }
  return { open };
}

const usd = (value: number) => fmtQuoteAmount("USDC", value);
const networkSol = (op: Operation) =>
  op.input.priorityFeeLamports / 1e9 + (op.delivery?.tipLamports ?? 0) / 1e9;

/** The review the Telegram card shows for this opening, as plain lines. */
function reviewLines(c: {
  op: Operation;
  pool: Pool;
  name: string;
  amountUsd: string;
  legacyAcumula?: true;
  settings: ReturnType<typeof gridFromLink>;
  tolerance: Parameters<typeof toleranceLines>[0];
  note?: string;
  warnings: string[];
  solUsd?: number;
}): string[] {
  const { op, pool } = c;
  const state = usdcWorldState();
  const capsLine = usdcCapsLine(state.maxOpenUsd, state.maxTotalUsd);
  const bins = Number(op.details.autoGridBins);
  const rent = Number(op.details.rentEstimateSol);
  return [
    ...(c.legacyAcumula ? [OPEN_LINK_ACUMULA_NOTICE] : []),
    `Abrir ${c.name} · ${pool.x.symbol}-${pool.y.symbol} (${pool.address})`,
    ...(tokenHookLine(op.details) ? [tokenHookLine(op.details)!.text] : []),
    `Capital: ${usd(Number(c.amountUsd))} (USDC)`,
    "Pool em dólar (USDC): tudo em USD, nunca misturado com SOL",
    `Faixa: ${c.settings.widthPercent}% abaixo${autoGridAboveText(c.settings)}${
      Number.isFinite(bins) && bins > 0 ? ` · ${bins} bins` : ""
    } · bins ${op.input.minBin} a ${op.input.maxBin} (bin ativo ${String(op.details.activeId ?? pool.activeId)})`,
    ...(c.note ? [`Ajuste: ${c.note}`] : []),
    "Bid-Ask · todo o USDC abaixo do preço",
    `Gatilho em preço: ${c.settings.triggerPercent}% · refaz a faixa acima do topo a ${c.settings.rebuildAbovePercent}%${
      c.settings.rebuildAboveMinutes
        ? ` ou ${c.settings.rebuildAboveMinutes} min`
        : ""
    }`,
    "Auto Grid: o token entra na lista Não vender; sair é só sacar.",
    // Wider than one transaction: its blocks, its caps and, at the
    // transport's tip, its budget (autoGridWideWarning).
    ...(Number.isFinite(bins) && autoGridWide(bins)
      ? [
          autoGridWideWarning(
            bins,
            c.settings,
            op.input.priorityFeeLamports,
            autoGridOpeningTip(op.details),
          )!,
        ]
      : []),
    ...toleranceLines(c.tolerance, pool.binStep),
    `Taxas/aluguel: ~${solCostText(networkSol(op) + (Number.isFinite(rent) ? rent : 0), c.solUsd)}`,
    ...(capsLine ? [capsLine] : []),
    ...c.warnings,
  ];
}

let shared: ReturnType<typeof createOpenPosition> | undefined;
export async function handleOpenPosition(
  raw: unknown,
  make: () => Promise<ReturnType<typeof createOpenPosition>>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = parseOpenPositionBody(raw);
  if (!parsed.ok)
    return { status: 400, body: { ok: false, message: parsed.message } };
  shared ??= await make();
  const result = await shared.open(parsed.request);
  return {
    status: result.ok ? 200 : result.pending ? 202 : 409,
    body: { ...result },
  };
}
