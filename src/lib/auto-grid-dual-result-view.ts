import Decimal from "decimal.js";
import {
  dualShapeText,
  type AutoGridDualSettings,
} from "./auto-grid-dual-policy";
import {
  dualAutoRebalanceOn,
  dualAutoRebalanceText,
} from "./auto-grid-dual-auto-rebalance";
import {
  dualBandView,
  dualEmptySide,
  dualFollowBlockOf,
  dualHiddenReview,
  dualHideAmounts,
  dualSettingsLine,
  type DualBalances,
  type DualForm,
} from "./auto-grid-dual-view";
import { formatPriceRange, positionPriceRange } from "./position-price-range";
import { SOL_MINT } from "./quote";
import type { Operation, Pool } from "./types";

/** What the "Execução" step of the opening wizard says about a FINISHED Auto
 * Grid dual opening (pure, no network): the engine's answer to the real
 * `POST open-dual` turned into the lines of the screen. The opening itself is
 * the engine's (engine-open-dual.ts); nothing here signs or sends. */

/** What the wizard keeps of the opening once the engine answered. */
export type DualOpeningResult = {
  /** done: opened; pending: may still land (never sent again); refused:
   * nothing was opened. */
  phase: "done" | "pending" | "refused";
  /** The engine's own words. */
  message: string;
  position?: string;
  operation?: string;
  signature?: string;
  /** The engine's review of the plan, one fact per line. */
  review: string[];
  /** The settings used (the engine's, else the form's). */
  settings: AutoGridDualSettings;
  /** What the form asked to deposit, in units of each token. */
  amounts: { x: string; y: string };
  balancesBefore?: DualBalances;
  balancesAfter?: DualBalances;
  /** The engine's non-blocking notice of the automatic rebalance for the
   * band it drew (a side over one transaction at the trigger, with the widest
   * trigger that fits; Curve): `autoRebalanceWarning` of the answer. */
  autoRebalanceWarning?: string;
  autoRebalanceMaxTriggerPercent?: number;
  /** The form that was sent: a refused opening goes back to it. */
  form?: DualForm;
};

const MASK = "••••••";

/** The heading of the Execução step, by how the opening ended. */
/** What the form says next to the "fica desligado" note: the last used
 * values are remembered with the switches as they were opened. */
export const DUAL_FOLLOW_BLOCK_REMEMBER =
  "A próxima abertura também começa com acompanhar desligado: o último usado grava as direções como foram abertas.";

export const dualResultTitle = (phase: DualOpeningResult["phase"]) =>
  phase === "done"
    ? "Auto Grid dual aberto"
    : phase === "pending"
      ? "Abertura em andamento: não reenvie"
      : "Abertura recusada: nada foi aberto";

export type DualResultView = {
  phase: DualOpeningResult["phase"];
  tone: "ok" | "warn" | "error";
  /** The heading of the screen and of the wizard. */
  title: string;
  /** The engine's message (amounts masked in the hidden mode). */
  message: string;
  position?: {
    address: string;
    short: string;
    solscan: string;
    meteora: string;
  };
  band?: {
    text: string;
    aboveBins: number;
    belowBins: number;
    /** The band was read from the engine's review (true) or worked out from
     * the pool's price now (false: the engine did not say). */
    exact: boolean;
  };
  /** "Depositado" once opened; "Pedido" while it may not have landed. */
  depositedLabel: string;
  deposited: {
    symbol: string;
    side: "above" | "below";
    amount: string;
    /** This side was asked at 0 (a dual of a single token): it holds nothing. */
    empty?: true;
  }[];
  /** Said once a side was left empty (pt-BR). */
  oneSideNote?: string;
  wallet: { symbol: string; before: string; after: string; note?: string }[];
  shape: string;
  follow: { label: string; text: string; on: boolean }[];
  /** The automatic rebalance: whether the opening left it on and its one
   * trigger ("Rebalanceamento automático ligado · gatilho 10%"). */
  auto: { on: boolean; text: string; value: string; warning?: string };
  /** Why "Acompanhar" is off, when the band is too wide to follow. */
  followNote?: string;
  ruleLine: string;
  /** The review lines the owner may read (hidden mode: no money line). */
  review: string[];
  hiddenNote?: string;
  /** The last transaction the engine reported. */
  signature?: { short: string; url: string };
  canView: boolean;
};

const shortAddress = (value: string) =>
  `${value.slice(0, 5)}…${value.slice(-5)}`;

/** Amounts in the screen: up to 9 decimals, no trailing zeros. */
export function dualAmountText(value: string | number): string {
  try {
    const d = new Decimal(value);
    if (!d.isFinite()) return "—";
    return d
      .toDecimalPlaces(9)
      .toFixed()
      .replace(/(\.\d*?)0+$/, "$1")
      .replace(/\.$/, "");
  } catch {
    return "—";
  }
}

const isZero = (value: string | number) => {
  try {
    return new Decimal(value).isZero();
  } catch {
    return false;
  }
};

/** The engine's review names the band it actually drew:
 * "Acima do preço (X): P% · N bins · abaixo (Y): Q% · M bins · bins A a B".
 * (engine-open-dual.ts `dualReviewLines`; a test holds the two together.) */
const REVIEW_BAND =
  /· (\d+) bins · abaixo \([^)]*\): [\d.,]+% · (\d+) bins · bins (-?\d+) a (-?\d+)/;
export function dualReviewBand(review: string[]):
  | {
      aboveBins: number;
      belowBins: number;
      minBin: number;
      maxBin: number;
    }
  | undefined {
  for (const line of review) {
    const m = REVIEW_BAND.exec(line);
    if (m)
      return {
        aboveBins: Number(m[1]),
        belowBins: Number(m[2]),
        minBin: Number(m[3]),
        maxBin: Number(m[4]),
      };
  }
  return undefined;
}

function bandOf(result: DualOpeningResult, pool: Pool) {
  const read = dualReviewBand(result.review);
  if (read) {
    const range = positionPriceRange({
      pool,
      minBin: read.minBin,
      maxBin: read.maxBin,
    });
    if (range)
      return {
        text: formatPriceRange(range),
        aboveBins: read.aboveBins,
        belowBins: read.belowBins,
        exact: true,
      };
  }
  const worked = dualBandView(
    {
      abovePercent: String(result.settings.abovePercent),
      belowPercent: String(result.settings.belowPercent),
    },
    pool,
  );
  return worked
    ? {
        text: worked.text,
        aboveBins: worked.aboveBins,
        belowBins: worked.belowBins,
        exact: false,
      }
    : undefined;
}

/** The SOL the wallet kept and the token amounts before and after, one row
 * per token of the pool (and SOL on its own when neither token is SOL: the
 * rent and the fees come out of it). */
function walletRows(
  result: DualOpeningResult,
  pool: Pool,
  veil: (text: string) => string,
) {
  const { balancesBefore: before, balancesAfter: after } = result;
  if (!before || !after) return [];
  const row = (
    symbol: string,
    was: string | number,
    now: string | number,
    note?: string,
  ) => ({
    symbol,
    before: veil(dualAmountText(was)),
    after: veil(dualAmountText(now)),
    ...(note ? { note } : {}),
  });
  const solNote = "inclui o depósito, o aluguel das contas e as taxas";
  const rows = [
    row(
      pool.x.symbol,
      before.x,
      after.x,
      pool.x.mint === SOL_MINT ? solNote : undefined,
    ),
    row(
      pool.y.symbol,
      before.y,
      after.y,
      pool.y.mint === SOL_MINT ? solNote : undefined,
    ),
  ];
  if (pool.x.mint !== SOL_MINT && pool.y.mint !== SOL_MINT)
    rows.push(row("SOL", before.sol, after.sol, "aluguel das contas e taxas"));
  return rows;
}

/** The whole screen as data. `hidden`: no amount, balance or fee in any text. */
export function dualResultView(
  result: DualOpeningResult,
  pool: Pool,
  hidden: boolean,
): DualResultView {
  const symbols = [pool.x.symbol, pool.y.symbol];
  const shield = (text: string) =>
    hidden ? dualHideAmounts(text, symbols) : text;
  const veil = (text: string) => (hidden ? MASK : text);
  const { settings } = result;
  const block = dualFollowBlockOf(settings, pool.binStep);
  const direction = (side: "up" | "down", label: string) => {
    const d = settings[side];
    return {
      label,
      on: d.follow,
      text: d.follow
        ? `ligado · gatilho ${new Decimal(d.triggerPercent).toDecimalPlaces(2).toFixed()}% do preço`
        : "desligado",
    };
  };
  const opened = result.phase !== "refused";
  const emptySide = dualEmptySide({
    amountX: result.amounts.x,
    amountY: result.amounts.y,
  });
  const position =
    opened && result.position
      ? {
          address: result.position,
          short: shortAddress(result.position),
          solscan: `https://solscan.io/account/${result.position}`,
          meteora: `https://app.meteora.ag/dlmm/${encodeURIComponent(pool.address)}`,
        }
      : undefined;
  return {
    phase: result.phase,
    tone:
      result.phase === "done"
        ? "ok"
        : result.phase === "pending"
          ? "warn"
          : "error",
    title: dualResultTitle(result.phase),
    message: shield(result.message),
    ...(position ? { position } : {}),
    ...(opened ? { band: bandOf(result, pool) } : {}),
    depositedLabel:
      result.phase === "done"
        ? "Depositado (o pedido)"
        : "Pedido (pode não ter entrado)",
    deposited: opened
      ? [
          {
            symbol: pool.x.symbol,
            side: "above" as const,
            amount: veil(dualAmountText(result.amounts.x)),
            ...(isZero(result.amounts.x) ? { empty: true as const } : {}),
          },
          {
            symbol: pool.y.symbol,
            side: "below" as const,
            amount: veil(dualAmountText(result.amounts.y)),
            ...(isZero(result.amounts.y) ? { empty: true as const } : {}),
          },
        ]
      : [],
    ...(opened && emptySide
      ? {
          oneSideNote: `Só ${pool[emptySide === "x" ? "y" : "x"].symbol}: o lado de ${pool[emptySide].symbol} ficou sem liquidez (sem swap).`,
        }
      : {}),
    wallet:
      opened && result.phase === "done" ? walletRows(result, pool, veil) : [],
    shape: dualShapeText(settings.shape),
    follow: [
      direction("up", "Acompanhar para cima"),
      direction("down", "Acompanhar para baixo"),
    ],
    auto: {
      on: dualAutoRebalanceOn(settings),
      text: dualAutoRebalanceText(settings),
      value: dualAutoRebalanceOn(settings)
        ? `ligado · gatilho ${new Decimal(settings.autoRebalance!.triggerPercent).toDecimalPlaces(2).toFixed()}% do preço`
        : "desligado",
      // The engine's own notice for this band (never repeated here).
      ...(result.autoRebalanceWarning
        ? { warning: result.autoRebalanceWarning }
        : {}),
    },
    ...(block && !settings.up.follow && !settings.down.follow
      ? { followNote: block.text }
      : {}),
    ruleLine: dualSettingsLine(settings, {
      x: pool.x.symbol,
      y: pool.y.symbol,
    }),
    review: hidden ? dualHiddenReview(result.review, symbols) : result.review,
    ...(hidden
      ? {
          hiddenNote:
            "Valores e taxas ocultos (modo oculto): as linhas com dinheiro não aparecem.",
        }
      : {}),
    ...(result.signature
      ? {
          signature: {
            short: shortAddress(result.signature),
            url: `https://solscan.io/tx/${result.signature}`,
          },
        }
      : {}),
    canView: result.phase === "done" && !!position,
  };
}

// ---------------------------------------------------------------------------
// The operation behind the opening (read from the panel, never sent)
// ---------------------------------------------------------------------------

export type DualResultStep = {
  label: string;
  status: string;
  /** pt-BR, as the ordinary execution step says it. */
  state: string;
  /** Where the transaction is seen on the network (once it was sent). */
  url?: string;
  fee?: string;
};

const STEP_STATE: Record<string, string> = {
  confirmed: "Confirmada",
  submitted: "Enviada: aguardando confirmação",
  unknown: "Envio incerto: verificando a rede",
  failed: "Falhou",
  expired: "Blockhash expirado",
  signed: "Assinada: aguardando envio",
  pending: "Aguardando",
};

/** The transactions of the opening and what they cost, from the operation the
 * engine made (the `progress` read: persisted state only). */
export function dualOperationView(
  operation: Pick<Operation, "steps" | "details" | "network">,
  hidden: boolean,
): {
  steps: DualResultStep[];
  network?: string;
  /** Some transaction is not confirmed yet: the fee is still an estimate. */
  networkEstimated?: boolean;
  rent?: string;
} {
  const fee = (lamports: number) =>
    hidden ? MASK : `${dualAmountText(lamports / 1e9)} SOL`;
  const steps = operation.steps.map((step) => ({
    label: step.label,
    status: step.status,
    state:
      step.status === "failed" && !step.submittedAt
        ? "Simulação recusada antes do envio"
        : (STEP_STATE[step.status] ?? "Aguardando"),
    ...(step.signature && step.submittedAt
      ? {
          url: `https://solscan.io/tx/${step.signature}${operation.network === "devnet" ? "?cluster=devnet" : ""}`,
        }
      : {}),
    ...(step.feeLamports > 0 ? { fee: fee(step.feeLamports) } : {}),
  }));
  const lamports = operation.steps.reduce(
    (total, step) => total + (step.feeLamports || 0),
    0,
  );
  const tips = Number(operation.details.tipTotalLamports ?? 0);
  const rent = Number(operation.details.rentEstimateSol);
  return {
    steps,
    ...(lamports > 0 || tips > 0
      ? {
          network: fee(lamports + (Number.isFinite(tips) ? tips : 0)),
          networkEstimated: operation.steps.some(
            (step) => step.status !== "confirmed",
          ),
        }
      : {}),
    ...(Number.isFinite(rent) && rent >= 0
      ? { rent: hidden ? MASK : `${dualAmountText(rent)} SOL` }
      : {}),
  };
}
