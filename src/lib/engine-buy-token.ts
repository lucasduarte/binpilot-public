import Decimal from "decimal.js";
import type { AuditInput } from "./audit-model";
import type { NotificationEvent } from "./notify";
import { isSweepMint, sweepAlwaysProtected } from "./keep-mints";
import { toAtomic } from "./math";
import { USDC_MINT } from "./quote";
import { SOL } from "./tokens";
import {
  HOOK_RISK_TEXT,
  HOOK_RISK_TITLE,
  isTransferHookAllowedMint,
} from "./transfer-hook-allowlist";
import type { Operation, OperationInput } from "./types";
import { usdcSolReserveLamports } from "./usdc-limits";
import {
  atomicToDecimal,
  sweepInterrupted,
  sweepQuotaAllows,
  sweepQuotaText,
  sweepRefusal,
  type SweepHolding,
  type SweepUsage,
} from "./wallet-sweep";
import { SELL_TOKEN_ACTOR } from "./engine-sell-token";

/** `POST /engine/control/buy-token`: the owner's local, narrow way to BUY ONE
 * token with USDC from the command line: the mirror image of `sell-token`.
 * It was made to test the dollar world's sale route (buy a little of a token,
 * then `sell-token --to usdc`). It is deliberately NOT a trading tool: the
 * input is always USDC, the output is never SOL/USDC/USDT, and nothing here
 * ever touches a rule, the 🔒 "Não vender" list or the sweeps.
 *
 * The amount has NO fixed ceiling: it
 * is bounded by the wallet's USDC balance, by the SOL kept for fees, by the
 * price-impact limit, checked on the live quote of the very amount that is
 * bought (the larger the amount, the more the impact matters: a quote above
 * the limit is refused before anything is signed), and by the owner's own
 * optional cap per purchase (`maxBuyUsd`, usdc-flag.ts; off by default). It
 * runs only with the dollar world on.
 *
 * Two steps, so nothing is bought without a look at it first: a simulation
 * (`dryRun`) builds, simulates and cancels the swap and hands back a code that
 * lives BUY_TOKEN_CONFIRM_MS; the real purchase needs that code (`confirm`),
 * for the same wallet, token, amount and impact limit, once. It quotes again,
 * and a quote that moved beyond the slippage since the simulation, or whose
 * minimum is under the simulation's, is refused before anything is signed. The command line simulates unless `--send` is
 * given (the real purchase, with `--confirm <code>`). Every real purchase is
 * audited (amount, token, impact) and told on Telegram.
 *
 * It reuses the sale machinery: the same Jupiter swap quote (quoteSwap, via
 * `planVaultOperation`) with its impact limit, the same vault signing path
 * (`executeVaultOperation`: the swap guard checks the route arguments against
 * the reviewed quote right before the key touches the bytes), the same audit
 * and log style, the same actor. The pure decisions and the order of the steps
 * live here; all I/O comes in through `BuyTokenDependencies`, so tests run
 * offline.
 *
 * "Venda nunca travada": this module never takes the sweeps' hold and
 * never takes a lock a sale needs; it yields to a protective exit and to the
 * Jupiter quota exactly as the sales do. Its own single-flight flag is only
 * read by other buys. */
export const BUY_TOKEN_ACTOR = SELL_TOKEN_ACTOR;
export const BUY_TOKEN_DEFAULT_IMPACT_BPS = 100;
export const BUY_TOKEN_MAX_IMPACT_BPS = 300;
/** The swap's slippage: fixed and small (the owner's Ajustes tolerance is
 * for sales, which must always leave). */
export const BUY_TOKEN_SLIPPAGE_BPS = 100;
/** Jupiter rounds its minimum by an atomic unit or two: one basis point of
 * room under the slippage floor, never a loose floor. */
const FLOOR_ROOM_BPS = 1;
const FEE_MARGIN_LAMPORTS = 5_000_000;
/** Rent of a token account when the node cannot say (Token-2022 included). */
const RENT_FALLBACK_LAMPORTS = 2_500_000;
export const BUY_TOKEN_WAIT_MS = 120_000;
const POLL_MS = 2_000;
const SYMBOL_WAIT_MS = 3_000;
/** The whole part of the amount: up to 12 digits (a text format limit, not a
 * spending ceiling: the wallet's balance is the limit). */
const AMOUNT = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,6})?$/;
/** How long a simulation's code is good for the real purchase. */
export const BUY_TOKEN_CONFIRM_MS = 60_000;
/** A simulation's code: 12 hex characters (48 random bits, used once). */
const CONFIRM = /^[0-9a-f]{12}$/;
/** Codes kept at most (the newest win). */
const CONFIRM_KEPT = 20;

export const BUY_PROTECTED_REFUSAL =
  "Token protegido (SOL, USDC, USDT): não é comprado aqui. Nada foi comprado.";
export const BUY_WORLD_OFF =
  "As pools em dólar (USDC) estão desligadas: a compra com USDC só vale com elas ligadas nas configurações. Nada foi comprado.";
export const BUY_CONFIRM_REQUIRED =
  "A compra real exige o código da simulação: rode antes sem --send (só simula) e repita em até 60 s com --send --confirm <código>. Nada foi comprado.";
export const BUY_CONFIRM_UNKNOWN =
  "Código de confirmação desconhecido ou já usado: simule de novo (sem --send). Nada foi comprado.";
export const BUY_CONFIRM_EXPIRED =
  "O código da simulação expirou (60 s): simule de novo (sem --send). Nada foi comprado.";
export const BUY_CONFIRM_MISMATCH =
  "O código da simulação é de outra compra (token, valor ou limite de impacto diferentes): simule de novo (sem --send). Nada foi comprado.";
export const buyCapRefusal = (usdc: string, cap: number) =>
  `O valor de $${usdc} passa do limite de $${cap} por compra que você escolheu nas configurações das pools em dólar. Nada foi comprado.`;

export type BuyTokenRequest = {
  mint: string;
  /** The US$ (USDC) to spend, a decimal string (at most 6 decimals). */
  usdc: string;
  maxImpactBps: number;
  dryRun: boolean;
  /** The real purchase: the code the simulation of this same purchase
   * returned (`confirmCode`). */
  confirm?: string;
};
export type BuyBalances = {
  usdc: number;
  sol: number;
  /** The bought token in the wallet: atomic units and as a number. */
  tokenAtomic: string;
  token: number;
};
export type BuyTokenResult = {
  ok: boolean;
  dryRun?: true;
  /** The purchase may still land: do not send it again. */
  pending?: true;
  operation?: string;
  signature?: string;
  mint?: string;
  usdcSpent?: number;
  tokenReceivedAtomic?: string;
  tokenReceived?: string;
  /** What the owner reads before anything is signed, one fact per line. */
  review?: string[];
  warnings?: string[];
  /** A simulation: the code the real purchase needs, and until when. */
  confirmCode?: string;
  confirmExpiresAt?: string;
  balancesBefore?: BuyBalances;
  balancesAfter?: BuyBalances;
  message: string;
};
export type BuyTokenParsed =
  | { ok: true; request: BuyTokenRequest }
  | { ok: false; message: string };

/** The body, strictly: only `mint`, `usdc`, `maxImpactBps`, `dryRun` and
 * `confirm` exist. Any other key (a SOL amount, an input mint, a destination)
 * refuses the call: the input is always USDC and the swap always lands in the
 * wallet. */
export function parseBuyTokenBody(raw: unknown): BuyTokenParsed {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { ok: false, message: "Corpo inválido: envie { mint, usdc }." };
  const body = raw as Record<string, unknown>;
  const extra = Object.keys(body).filter(
    (key) =>
      !["mint", "usdc", "maxImpactBps", "dryRun", "confirm"].includes(key),
  );
  if (extra.length)
    return {
      ok: false,
      message: `Campo não aceito: ${extra.slice(0, 3).join(", ").slice(0, 60)}. Este comando só compra um token com USDC (usdc) na própria carteira.`,
    };
  if (!isSweepMint(body.mint)) return { ok: false, message: "Mint inválido." };
  if (body.dryRun !== undefined && typeof body.dryRun !== "boolean")
    return { ok: false, message: "dryRun deve ser true ou false." };
  if (
    body.confirm !== undefined &&
    (typeof body.confirm !== "string" || !CONFIRM.test(body.confirm))
  )
    return {
      ok: false,
      message: "confirm deve ser o código de 12 caracteres da simulação.",
    };
  if (body.confirm !== undefined && body.dryRun === true)
    return {
      ok: false,
      message: "confirm é da compra real: não vale com dryRun.",
    };
  if (typeof body.usdc !== "string" || !AMOUNT.test(body.usdc))
    return {
      ok: false,
      message:
        "usdc deve ser um valor em USD (texto, até 6 casas), maior que zero.",
    };
  if (!/[1-9]/.test(body.usdc))
    return { ok: false, message: "usdc deve ser maior que zero." };
  let maxImpactBps = BUY_TOKEN_DEFAULT_IMPACT_BPS;
  if (body.maxImpactBps !== undefined) {
    const value = body.maxImpactBps;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > BUY_TOKEN_MAX_IMPACT_BPS
    )
      return {
        ok: false,
        message: `maxImpactBps deve ser inteiro de 1 a ${BUY_TOKEN_MAX_IMPACT_BPS}.`,
      };
    maxImpactBps = value;
  }
  return {
    ok: true,
    request: {
      mint: body.mint,
      usdc: body.usdc,
      maxImpactBps,
      dryRun: body.dryRun === true,
      ...(typeof body.confirm === "string" ? { confirm: body.confirm } : {}),
    },
  };
}

export const BUY_TOKEN_USAGE =
  "Uso: buy-token.ts <mint> --usdc <USD, até o saldo de USDC da carteira> [--max-impact-bps N (1 a 300)] [--send --confirm <código da simulação>] (sem --send, só simula e mostra o código)";
/** The command line as the route's body, or why it is refused (nothing is
 * sent). Only these flags exist: a SOL unit or another input is never
 * accepted. It simulates (`dryRun`, which prints the code) unless `--send` is
 * given, as open-position and open-dual do; `--dry-run` is still accepted
 * (the same simulation), never with `--send`. `--send` is the real purchase
 * and needs the simulation's code (`--confirm`), which only it takes. */
export function buyTokenBodyFromArgs(
  argv: readonly string[],
):
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message });
  const values = new Map<string, string>();
  const positional: string[] = [];
  let dryRun = false;
  let send = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--send") send = true;
    else if (
      arg === "--usdc" ||
      arg === "--max-impact-bps" ||
      arg === "--confirm"
    ) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--"))
        return fail(`${arg} precisa de um valor. ${BUY_TOKEN_USAGE}`);
      if (values.has(arg)) return fail(`${arg} repetido.`);
      values.set(arg, value);
      i++;
    } else if (arg.startsWith("--"))
      return fail(
        `Opção não aceita: ${arg.slice(0, 30)}. Este comando só compra com USDC (--usdc). ${BUY_TOKEN_USAGE}`,
      );
    else positional.push(arg);
  }
  if (positional.length !== 1 || !values.has("--usdc"))
    return fail(BUY_TOKEN_USAGE);
  const impact = values.get("--max-impact-bps");
  if (impact !== undefined && !/^\d{1,4}$/.test(impact))
    return fail(
      `--max-impact-bps deve ser inteiro de 1 a ${BUY_TOKEN_MAX_IMPACT_BPS}.`,
    );
  if (send && dryRun)
    return fail(
      "--send e --dry-run juntos: use só um. Sem --send o comando só simula.",
    );
  const confirm = values.get("--confirm");
  if (send && confirm === undefined)
    return fail(
      "--send precisa do código da simulação: rode antes sem --send e repita em até 60 s com --send --confirm <código>.",
    );
  if (!send && confirm !== undefined)
    return fail(
      "--confirm é da compra real: use junto com --send. Sem --send o comando só simula.",
    );
  return {
    ok: true,
    body: {
      mint: positional[0],
      usdc: values.get("--usdc"),
      ...(impact !== undefined ? { maxImpactBps: Number(impact) } : {}),
      ...(send ? { confirm } : { dryRun: true }),
    },
  };
}

/** What the mint check (the one every swap runs: `tokenInfo`) reports. */
export type BuyMintInfo = {
  decimals: number;
  program: string;
  extensions: string[];
  freezeAuthority: string | null;
  transferFee: boolean;
};
/** Token-2022 extensions a purchase accepts: metadata only, plus the transfer
 * fee (warned). Everything else (a transfer hook of any kind, a permanent
 * delegate, pausable, scaled amounts, confidential or default-frozen
 * accounts...) is refused, even when the protocol's badge lets a deposit
 * through: nothing here is worth a token that may refuse to be sold. */
const BUY_ALLOWED_EXTENSIONS = [
  "MetadataPointer",
  "TokenMetadata",
  "TransferFeeConfig",
];
/** Why this mint is not bought, or undefined. No allowlist bypass: a token
 * of the transfer-hook allowlist is refused here, always. */
export function buyMintRefusal(
  mint: string,
  info: BuyMintInfo,
): string | undefined {
  if (
    info.extensions.includes("TransferHook") ||
    isTransferHookAllowedMint(mint)
  )
    return [
      `${HOOK_RISK_TITLE}: este token tem (ou pode ligar) um TransferHook e não é comprado por este comando, nem com aviso aceito.`,
      ...HOOK_RISK_TEXT,
      "Nada foi comprado.",
    ].join("\n");
  const unsupported = info.extensions.filter(
    (name) => !BUY_ALLOWED_EXTENSIONS.includes(name),
  );
  if (unsupported.length)
    return `Token com extensões Token-2022 não suportadas aqui (${unsupported.join(", ")}). Nada foi comprado.`;
  if (info.program !== "spl-token" && info.freezeAuthority)
    return "Token-2022 com freeze authority não é comprado aqui. Nada foi comprado.";
  return undefined;
}

/** The least the swap may deliver: its expected output less the slippage (and
 * the rounding room). */
export function buyFloorAtomic(
  expectedOutputAtomic: bigint,
  slippageBps: number,
): bigint {
  return (
    (expectedOutputAtomic * BigInt(10_000 - slippageBps - FLOOR_ROOM_BPS)) /
    10_000n
  );
}
/** The SOL a purchase needs: the reserve the dollar world keeps, the rent of
 * the token's account when the wallet has none yet, the priority fee and a
 * margin for the base fee and the delivery tip. */
export function buySolNeeded(c: {
  hasTokenAccount: boolean;
  rentLamports: number;
  priorityFeeLamports: number;
}): number {
  return (
    usdcSolReserveLamports +
    (c.hasTokenAccount ? 0 : c.rentLamports) +
    c.priorityFeeLamports +
    FEE_MARGIN_LAMPORTS
  );
}

export type BuyTokenDependencies = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The unlocked vault; null while it is locked. */
  vault: () => { wallet: string; grant: string } | null;
  /** Global pause / kill switch of the automations. */
  paused: (wallet: string) => Promise<boolean>;
  /** Mainnet and a Jupiter key. */
  available: () => boolean;
  stopping?: () => boolean;
  /** The dollar world's switch and the owner's optional cap per purchase in
   * US$ (usdc-flag.ts; undefined = no cap). */
  world: () => { enabled: boolean; maxBuyUsd?: number };
  /** A fresh code for a simulation (12 hex characters, random). */
  confirmCode: () => string;
  /** The owner's priority fee (Ajustes); null: unknown. */
  settings: () => Promise<{ priorityFeeLamports: number } | null>;
  usage: () => SweepUsage & { protectiveExits: number };
  tokens: (wallet: string) => Promise<{ holdings: SweepHolding[] }>;
  /** The wallet's SOL, lamports. */
  solLamports: (wallet: string) => Promise<number>;
  /** Rent of a token account, lamports (throws: the fallback is used). */
  accountRent: () => Promise<number>;
  /** The mint check of every swap (`tokenInfo`); throws when the terminal
   * does not support the mint. */
  mintInfo: (mint: string) => Promise<BuyMintInfo>;
  /** The worlds the wallet's tokens are known from (a warning only: an
   * unreadable store never blocks a purchase). */
  tokenWorlds?: (
    wallet: string,
  ) => Promise<{ dollar: ReadonlySet<string>; sol: ReadonlySet<string> }>;
  plan: (
    input: OperationInput,
    wallet: string,
    grant: string,
    requestKey: string,
    options: { jupiterOrigin: "sweep"; sweepId: string },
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
  /** Tells the owner (Telegram and the other channels) about a real
   * purchase; best effort, never throws to the purchase. */
  notify?: (event: NotificationEvent) => void;
  /** The token's symbol for that notice; undefined: the mint is shown. */
  symbol?: (mint: string) => Promise<string | undefined>;
  log: (message: string) => void;
  id: () => string;
};

const text = (error: unknown) =>
  (error instanceof Error ? error.message : String(error ?? "")).split("\n")[0];
const isSettled = (op: Operation) =>
  op.status === "completed" ||
  op.status === "failed" ||
  op.status === "cancelled";
const signatureOf = (op: Operation) =>
  [...op.steps].reverse().find((step) => step.signature)?.signature;
/** The wallet's token delta of a confirmed purchase, atomic units, from the
 * verified receipts of its steps; undefined until every one has a receipt. */
export function tokenDeltaAtomic(op: Operation, mint: string) {
  const confirmed = op.steps.filter(
    (step) => step.status === "confirmed" && step.signature,
  );
  if (!confirmed.length) return undefined;
  let total = 0n;
  for (const step of confirmed) {
    const event = op.events?.find((e) => e.signature === step.signature);
    if (!event) return undefined;
    for (const token of event.tokens)
      if (token.mint === mint) {
        if (!/^-?\d+$/.test(token.delta)) return undefined;
        total += BigInt(token.delta);
      }
  }
  return total;
}

/** One purchase at a time in this process, whoever asks. Only buys read it:
 * it never blocks a sale. */
const runtime = globalThis as unknown as { buyTokenInFlight?: boolean };

/** A simulation that may still be confirmed: what it was for, and what its
 * quote expected and guaranteed at least. */
type PendingBuy = {
  wallet: string;
  mint: string;
  amountAtomic: string;
  maxImpactBps: number;
  expectedOutputAtomic: string;
  minimumOutputAtomic: string;
  expiresAt: number;
};

export function createBuyToken(d: BuyTokenDependencies) {
  /** The simulations' codes (memory: a restart forgets them). */
  const pending = new Map<string, PendingBuy>();
  async function buy(request: BuyTokenRequest): Promise<BuyTokenResult> {
    const { mint } = request;
    const refuse = (
      message: string,
      extra: Partial<BuyTokenResult> = {},
    ): BuyTokenResult => ({ ok: false, ...extra, message });
    if (sweepAlwaysProtected(mint) || mint === SOL)
      return refuse(BUY_PROTECTED_REFUSAL);
    // The amount again, whoever built the request (the route parsed it, a
    // direct caller may not have).
    if (!AMOUNT.test(request.usdc) || !/[1-9]/.test(request.usdc))
      return refuse(
        "Valor inválido: use um valor em USD maior que zero (até 6 casas). Nada foi comprado.",
      );
    const amountAtomic = BigInt(toAtomic(request.usdc, 6));
    // The dollar world on, and the owner's cap (if any), before anything.
    const world = d.world();
    if (!world.enabled) return refuse(BUY_WORLD_OFF);
    if (
      world.maxBuyUsd !== undefined &&
      new Decimal(request.usdc).gt(world.maxBuyUsd)
    )
      return refuse(buyCapRefusal(request.usdc, world.maxBuyUsd));
    if (d.stopping?.()) return refuse("O engine está encerrando.");
    if (!d.available())
      return refuse("Compra indisponível: exige mainnet e a chave Jupiter.");
    const vault = d.vault();
    if (!vault) return refuse("Cofre travado: destrave antes de comprar.");
    const { wallet, grant } = vault;
    if (await d.paused(wallet))
      return refuse(
        "Pausa global/kill switch ligado: nada é comprado enquanto estiver ativo.",
      );
    // The real purchase only after its own simulation: the code is used
    // once (refused or not), for the same wallet, token, amount and limit.
    let reviewed: PendingBuy | undefined;
    if (!request.dryRun) {
      const code = request.confirm;
      if (!code) return refuse(BUY_CONFIRM_REQUIRED);
      reviewed = pending.get(code);
      pending.delete(code);
      if (!reviewed) return refuse(BUY_CONFIRM_UNKNOWN);
      if (d.now() >= reviewed.expiresAt) return refuse(BUY_CONFIRM_EXPIRED);
      if (
        reviewed.wallet !== wallet ||
        reviewed.mint !== mint ||
        reviewed.amountAtomic !== amountAtomic.toString() ||
        reviewed.maxImpactBps !== request.maxImpactBps
      )
        return refuse(BUY_CONFIRM_MISMATCH);
    }
    if (runtime.buyTokenInFlight)
      return refuse("Já há uma compra em andamento neste engine.");
    // Taken before any await below: a second call finds it busy.
    runtime.buyTokenInFlight = true;
    let planned: Operation | undefined;
    const warnings: string[] = [];
    const record = (
      message: string,
      level: AuditInput["level"],
      data: Record<string, unknown>,
    ) => {
      d.log(
        `[${BUY_TOKEN_ACTOR}] buy-token ${mint}: ${message}${data.signature ? ` (assinatura ${data.signature})` : ""}`,
      );
      return d
        .audit({
          wallet,
          category: "system",
          level,
          message: `${BUY_TOKEN_ACTOR}: compra de token · ${message}`,
          data: {
            actor: BUY_TOKEN_ACTOR,
            mint,
            usdc: request.usdc,
            ...data,
          },
        })
        .catch(() => undefined);
    };
    // Told to the owner on every channel, once a purchase is (or may be) on
    // the chain: a large one must never go unseen. Best effort.
    const tell = async (
      title: (symbol: string) => string,
      level: "info" | "warning",
      details: string[],
      operation: string,
    ) => {
      if (!d.notify) return;
      try {
        // The symbol is a courtesy: a slow lookup never holds the answer.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const symbol =
          (await Promise.race([
            d.symbol?.(mint).catch(() => undefined),
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), SYMBOL_WAIT_MS);
            }),
          ]).finally(() => clearTimeout(timer))) ||
          `${mint.slice(0, 4)}…${mint.slice(-4)}`;
        d.notify({
          type: "buy-token",
          level,
          wallet,
          title: title(symbol),
          details,
          subject: `buy-token:${operation}`,
        });
      } catch {
        // The purchase's outcome never depends on the notice.
      }
    };
    try {
      // A protective exit has the Jupiter quota and the line: a purchase waits.
      if ((d.usage().protectiveExits ?? 0) > 0)
        return refuse(
          "Há uma saída de proteção vendendo agora. Tente de novo quando ela terminar.",
        );
      if (!sweepQuotaAllows(d.usage()))
        return refuse(sweepQuotaText(d.usage(), 2));
      const settings = await d.settings();
      if (!settings)
        return refuse(
          "Ajustes (taxa de prioridade) indisponíveis: nada foi comprado.",
        );
      let info: BuyMintInfo;
      try {
        info = await d.mintInfo(mint);
      } catch (error) {
        return refuse(
          `Token não suportado neste terminal: ${text(error)} Nada foi comprado.`,
        );
      }
      const mintRefusal = buyMintRefusal(mint, info);
      if (mintRefusal) return refuse(mintRefusal);
      if (info.transferFee)
        warnings.push(
          "O token cobra taxa de transferência (TransferFeeConfig): o recebido pode ser menor que a cotação.",
        );
      if (info.freezeAuthority)
        warnings.push(
          "O mint tem freeze authority: o emissor pode congelar a conta do token na sua carteira.",
        );
      const [{ holdings }, lamports] = await Promise.all([
        d.tokens(wallet),
        d.solLamports(wallet),
      ]);
      const usdcHolding = holdings.find((row) => row.mint === USDC_MINT);
      const usdcBalance = usdcHolding?.amountAtomic
        ? BigInt(usdcHolding.amountAtomic)
        : 0n;
      if (usdcBalance < amountAtomic)
        return refuse(
          `Saldo de USDC insuficiente: a carteira tem ${atomicToDecimal(usdcBalance.toString(), 6)} USDC e a compra pede ${request.usdc}. Peça no máximo o saldo. Nada foi comprado.`,
        );
      if (usdcHolding?.frozen)
        return refuse("A conta de USDC está congelada: nada foi comprado.");
      const held = holdings.find((row) => row.mint === mint);
      const hasTokenAccount = !!held;
      const rent = await d
        .accountRent()
        .then((value) =>
          Number.isFinite(value) && value > 0 ? value : RENT_FALLBACK_LAMPORTS,
        )
        .catch(() => RENT_FALLBACK_LAMPORTS);
      const needed = buySolNeeded({
        hasTokenAccount,
        rentLamports: rent,
        priorityFeeLamports: settings.priorityFeeLamports,
      });
      if (lamports < needed)
        return refuse(
          `SOL insuficiente: depois das taxas${hasTokenAccount ? "" : " e do aluguel da conta do token"} a carteira precisa manter ${usdcSolReserveLamports / 1e9} SOL de reserva. Tem ${(lamports / 1e9).toFixed(4)} SOL e a compra exige ${(needed / 1e9).toFixed(4)} SOL. Nada foi comprado.`,
        );
      if (held?.frozen)
        warnings.push("A conta desse token na carteira está congelada.");
      const toBalances = (
        rows: SweepHolding[],
        solLamports: number,
      ): BuyBalances => {
        const usdcRow = rows.find((row) => row.mint === USDC_MINT);
        const tokenRow = rows.find((row) => row.mint === mint);
        const tokenAtomic = tokenRow?.amountAtomic ?? "0";
        return {
          usdc: Number(usdcRow?.amountAtomic ?? "0") / 1e6,
          sol: solLamports / 1e9,
          tokenAtomic,
          token: Number(atomicToDecimal(tokenAtomic, info.decimals)),
        };
      };
      const before = toBalances(holdings, lamports);
      // A purchase is just a purchase, in either world: only said out loud.
      if (d.tokenWorlds) {
        const worlds = await d.tokenWorlds(wallet).catch(() => undefined);
        if (worlds?.sol.has(mint))
          warnings.push(
            "Esse token é de pool do mundo SOL: a compra é só uma compra, mas ele não foi para 🔒 Não vender e a varredura automática pode vendê-lo. Nada foi marcado.",
          );
        if (worlds?.dollar.has(mint))
          warnings.push(
            "Esse token é de uma posição/regra do mundo em dólar: a compra é só uma compra e nenhuma regra foi tocada.",
          );
        // A token of no known pool: the automatic sweep into SOL takes it as
        // a leftover (wallet-sweep.ts), and the dollars leave the dollar world.
        if (worlds && !worlds.sol.has(mint) && !worlds.dollar.has(mint))
          warnings.push(
            "Esse token não é de nenhuma pool sua: com a varredura automática ligada, ela pode vendê-lo em SOL. Para guardá-lo, ponha em 🔒 Não vender.",
          );
        if (!worlds)
          warnings.push(
            "Não foi possível verificar de que mundo (SOL ou dólar) é o token: a compra segue, nada foi marcado.",
          );
      }
      // The last gates, with no await between them and the plan.
      if (d.stopping?.()) return refuse("O engine está encerrando.");
      const current = d.vault();
      if (!current || current.wallet !== wallet)
        return refuse("Cofre travado: destrave antes de comprar.");
      const id = d.id();
      const op = await d.plan(
        {
          action: "swap",
          inputMint: USDC_MINT,
          outputMint: mint,
          swapAmount: request.usdc,
          slippageBps: BUY_TOKEN_SLIPPAGE_BPS,
          priorityFeeLamports: settings.priorityFeeLamports,
          // quoteSwap enforces this on the very quote that is signed.
          zapMaxPriceImpactBps: request.maxImpactBps,
        },
        wallet,
        grant,
        `engine-control-buy-${id}`,
        { jupiterOrigin: "sweep", sweepId: `engine-control-buy-${id}` },
      );
      planned = op;
      // Before anything is signed: the plan is exactly what was asked, the
      // impact is under the limit and the minimum out is the quote's own
      // (expected less the small slippage). quoteSwap and the swap guard
      // enforce the same again; this is the command's own second look.
      const details = op.details as Record<string, unknown>;
      const decimals = info.decimals;
      const expected = BigInt(
        toAtomic(String(details.outAmount ?? "0"), decimals),
      );
      const minimum = /^\d+$/.test(String(details.minimumOutputAtomic))
        ? BigInt(String(details.minimumOutputAtomic))
        : 0n;
      const impactPercent = Number(details.priceImpactPercent);
      const floor = buyFloorAtomic(expected, BUY_TOKEN_SLIPPAGE_BPS);
      // The real purchase against its simulation: the new quote may not pay
      // less than the reviewed one minus the slippage, and its minimum may
      // not be under the minimum the owner reviewed (the purchase never
      // settles below what the simulation showed).
      const reviewedFloor = reviewed
        ? buyFloorAtomic(
            BigInt(reviewed.expectedOutputAtomic),
            BUY_TOKEN_SLIPPAGE_BPS,
          )
        : undefined;
      const problem =
        op.input.inputMint !== USDC_MINT ||
        op.input.outputMint !== mint ||
        String(details.inAmountAtomic) !== amountAtomic.toString()
          ? "o plano não é a compra pedida"
          : expected <= 0n
            ? "a cotação não informou saída"
            : !Number.isFinite(impactPercent)
              ? "impacto de preço indisponível"
              : Math.round(impactPercent * 100) > request.maxImpactBps
                ? `impacto de preço ${impactPercent}% acima do limite de ${request.maxImpactBps / 100}%`
                : minimum <= 0n || minimum < floor
                  ? "a saída mínima da cotação está abaixo do piso"
                  : reviewedFloor !== undefined && expected < reviewedFloor
                    ? `a cotação andou além do slippage desde a simulação (recebia cerca de ${atomicToDecimal(reviewed!.expectedOutputAtomic, info.decimals)}, agora ${atomicToDecimal(expected.toString(), info.decimals)}); simule de novo (sem --send)`
                    : reviewed && minimum < BigInt(reviewed.minimumOutputAtomic)
                      ? `a saída mínima ficou abaixo da que a simulação mostrou (${atomicToDecimal(reviewed.minimumOutputAtomic, info.decimals)}, agora ${atomicToDecimal(minimum.toString(), info.decimals)}); simule de novo (sem --send)`
                      : undefined;
      const estimate = {
        expectedOutputAtomic: expected.toString(),
        minimumOutputAtomic: minimum.toString(),
        floorAtomic: floor.toString(),
        priceImpactPercent: impactPercent,
      };
      if (problem) {
        await d.cancel(op.id, wallet).catch(() => undefined);
        planned = undefined;
        await record(`recusada antes de assinar: ${problem}`, "warning", {
          operation: op.id,
          ...estimate,
        });
        return refuse(`Nada foi comprado: ${problem}.`, { operation: op.id });
      }
      const review = [
        `Comprar ${request.usdc} USDC de ${mint}`,
        `Recebe cerca de ${atomicToDecimal(expected.toString(), decimals)} (mínimo ${atomicToDecimal(minimum.toString(), decimals)}, piso ${atomicToDecimal(floor.toString(), decimals)})`,
        `Impacto de preço ${impactPercent}% (limite ${request.maxImpactBps / 100}%) · slippage ${BUY_TOKEN_SLIPPAGE_BPS / 100}%`,
        `Taxa de prioridade até ${settings.priorityFeeLamports / 1e9} SOL${hasTokenAccount ? "" : " · aluguel da conta do token ~" + (rent / 1e9).toFixed(4) + " SOL"}`,
        ...(world.maxBuyUsd !== undefined
          ? [`Seu limite por compra: $${world.maxBuyUsd}`]
          : []),
        "Não mexe em 🔒 Não vender nem em nenhuma regra.",
      ];
      await record("plano criado", "info", {
        operation: op.id,
        dryRun: request.dryRun,
        ...estimate,
        slippageBps: BUY_TOKEN_SLIPPAGE_BPS,
        priorityFeeLamports: settings.priorityFeeLamports,
        maxImpactBps: request.maxImpactBps,
      });
      if (request.dryRun) {
        await d.cancel(op.id, wallet).catch(() => undefined);
        planned = undefined;
        // The code the real purchase needs: this purchase only, once, for
        // BUY_TOKEN_CONFIRM_MS. Expired ones go; the newest are kept.
        const now = d.now();
        for (const [code, entry] of pending)
          if (now >= entry.expiresAt) pending.delete(code);
        while (pending.size >= CONFIRM_KEPT)
          pending.delete(pending.keys().next().value!);
        const code = d.confirmCode();
        const expiresAt = now + BUY_TOKEN_CONFIRM_MS;
        pending.set(code, {
          wallet,
          mint,
          amountAtomic: amountAtomic.toString(),
          maxImpactBps: request.maxImpactBps,
          expectedOutputAtomic: expected.toString(),
          minimumOutputAtomic: minimum.toString(),
          expiresAt,
        });
        return {
          ok: true,
          dryRun: true,
          operation: op.id,
          mint,
          review,
          warnings,
          balancesBefore: before,
          confirmCode: code,
          confirmExpiresAt: new Date(expiresAt).toISOString(),
          message: `Simulação: o plano foi montado e simulado, depois cancelado. Nada foi assinado nem enviado. Para comprar de verdade, repita o comando em até ${BUY_TOKEN_CONFIRM_MS / 1000} s com --send --confirm ${code}.`,
        };
      }
      let settled = await d.execute(op.id, wallet, grant, d.reviewHash(op));
      const started = d.now();
      while (!isSettled(settled) && d.now() - started < BUY_TOKEN_WAIT_MS) {
        await d.sleep(POLL_MS);
        settled =
          (await d.getOperation(op.id, wallet).catch(() => null)) ?? settled;
      }
      const signature = signatureOf(settled);
      const common = {
        operation: op.id,
        mint,
        ...(signature ? { signature } : {}),
        review,
        warnings,
        balancesBefore: before,
      };
      if (!isSettled(settled)) {
        await record("ainda em andamento", "warning", {
          operation: op.id,
          signature,
          ...estimate,
          maxImpactBps: request.maxImpactBps,
        });
        await tell(
          (symbol) =>
            `Compra de ${symbol} com $${request.usdc} pelo canal de controle ainda em andamento`,
          "warning",
          [
            "Não reenvie: acompanhe em Operações.",
            ...(signature ? [`Assinatura ${signature}`] : []),
          ],
          op.id,
        );
        return refuse(
          "A compra ainda está em andamento. Não reenvie: acompanhe em Operações.",
          { pending: true, ...common },
        );
      }
      if (settled.status !== "completed") {
        const reason =
          settled.steps.find((step) => step.error)?.error ||
          settled.recovery?.message ||
          settled.status;
        await record("compra falhou", "warning", {
          operation: op.id,
          signature,
          reason: text(reason),
          ...estimate,
          maxImpactBps: request.maxImpactBps,
        });
        if (signature)
          await tell(
            (symbol) =>
              `Compra de ${symbol} com $${request.usdc} pelo canal de controle falhou depois do envio`,
            "warning",
            [
              "Confira em Operações antes de repetir: algo pode ter sido enviado.",
              `Assinatura ${signature}`,
            ],
            op.id,
          );
        return refuse(
          `A compra falhou: ${sweepRefusal(text(reason)) ?? text(reason)}.${signature ? " Confira em Operações antes de repetir: algo pode ter sido enviado." : ""}`,
          { ...common, ...(signature ? { pending: true as const } : {}) },
        );
      }
      // The receipt is read by the reconciliation: a short wait for it.
      let receipt = settled;
      const spentOf = (o: Operation) => {
        const delta = tokenDeltaAtomic(o, USDC_MINT);
        return delta === undefined ? undefined : -delta;
      };
      let got = tokenDeltaAtomic(receipt, mint);
      for (let i = 0; got === undefined && i < 4; i++) {
        await d.sleep(POLL_MS);
        receipt =
          (await d.getOperation(op.id, wallet).catch(() => null)) ?? receipt;
        got = tokenDeltaAtomic(receipt, mint);
      }
      const spent = spentOf(receipt);
      const after = await Promise.all([d.tokens(wallet), d.solLamports(wallet)])
        .then(([tokens, sol]) => toBalances(tokens.holdings, sol))
        .catch(() => undefined);
      // No receipt: the balances' difference says it (and is labelled so).
      let received = got;
      let source = "recibo";
      if (received === undefined && after) {
        received = BigInt(after.tokenAtomic) - BigInt(before.tokenAtomic);
        source = "diferença de saldos";
      }
      await record("comprado", "info", {
        operation: op.id,
        signature,
        tokenReceivedAtomic: received?.toString(),
        usdcSpentAtomic: spent?.toString(),
        source,
        ...estimate,
        maxImpactBps: request.maxImpactBps,
      });
      const receivedText =
        received !== undefined
          ? atomicToDecimal(received < 0n ? "0" : received.toString(), decimals)
          : undefined;
      await tell(
        (symbol) =>
          `Compra de ${receivedText ?? "?"} ${symbol} com $${request.usdc} pelo canal de controle`,
        "info",
        [
          `Impacto de preço ${impactPercent}% (limite ${request.maxImpactBps / 100}%)`,
          ...(signature ? [`Assinatura ${signature}`] : []),
        ],
        op.id,
      );
      return {
        ok: true,
        ...common,
        usdcSpent: Number(
          atomicToDecimal((spent ?? amountAtomic).toString(), 6),
        ),
        ...(received !== undefined
          ? {
              tokenReceivedAtomic: received.toString(),
              tokenReceived: atomicToDecimal(
                received < 0n ? "0" : received.toString(),
                decimals,
              ),
            }
          : {}),
        ...(after ? { balancesAfter: after } : {}),
        message:
          received !== undefined
            ? `Comprado: ${atomicToDecimal(received < 0n ? "0" : received.toString(), decimals)} (${source}). O token não foi para 🔒 Não vender. Para vender de volta: sell-token ${mint} --to usdc`
            : "Comprado (recibo ainda não lido).",
      };
    } catch (error) {
      const message = text(error);
      let landed = false;
      if (planned) {
        // A swap planned but not sent must not stay executable; one whose
        // signature may have left is only reported.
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
            `Falha com a compra possivelmente em andamento (${why}). Não reenvie: confira em Operações.`,
            { pending: true, ...(planned ? { operation: planned.id } : {}) },
          )
        : refuse(`Nada foi comprado: ${why}`, {
            ...(planned ? { operation: planned.id } : {}),
          });
    } finally {
      runtime.buyTokenInFlight = false;
    }
  }
  return { buy };
}

/** The control route: parse the body, then buy. `make` builds the purchase
 * with the engine's real dependencies once, at the first call. */
let shared: ReturnType<typeof createBuyToken> | undefined;
export async function handleBuyToken(
  raw: unknown,
  make: () => Promise<ReturnType<typeof createBuyToken>>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = parseBuyTokenBody(raw);
  if (!parsed.ok)
    return { status: 400, body: { ok: false, message: parsed.message } };
  shared ??= await make();
  const result = await shared.buy(parsed.request);
  return {
    status: result.ok ? 200 : result.pending ? 202 : 409,
    body: { ...result },
  };
}
