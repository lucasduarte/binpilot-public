import { PublicKey } from "@solana/web3.js";
import type { AutoGridSettings } from "./auto-grid-policy";
import { looksLikeOpenLink } from "./telegram-open-link";
import type { DualShapeChoice } from "./telegram-dual";
import type { Strategy } from "./types";
import { parseLevelValue } from "./exit-levels";
import { TP_LADDER_MAX_STEPS } from "./tp-ladder";

/** Telegram command parser: text → typed command or a pt-BR usage error.
 * Pure: no store, no network. */

export type PositionRef =
  /** A number of the last list: "d3" (or "u3") is the dollar world's 3rd
   * position, "s3" the SOL world's 3rd (each world numbers from 1). Plain "3"
   * is the SOL one too, unless the list has a 3rd in both worlds: then it is
   * refused and the owner asked which (`world` absent). */
  | { kind: "index"; index: number; world?: "USDC" | "SOL" }
  | { kind: "address"; value: string };
export type TelegramCommand =
  /** `payload`: the deep link's text after /start (t.me/<bot>?start=…),
   * untrusted; parsed by telegram-open-link.ts. */
  | { name: "start"; payload?: string }
  | { name: "menu" }
  | { name: "pools" }
  | { name: "status" }
  /** "📊 Desempenho": the realized PnL of the last 90 days in one message. */
  | { name: "desempenho" }
  | { name: "ajuda" }
  | { name: "cancelar" }
  | { name: "panico" }
  | { name: "ajustes" }
  | {
      name: "abrir";
      pool: string;
      /** SOL, as typed. For a dollar-world opening (`amountUsd` set) it is
       * "0" and never read. */
      amountSol: string;
      amountUsd?: string;
      widthPercent: number;
      strategy: Strategy;
      follow: boolean;
      /** TP/SL armed with the opening (menu chip). */
      tpsl?: {
        takeProfitPercent?: number;
        stopLossPercent?: number;
        /** Judge the rule by the realizable PnL (Ajustes default). */
        realizablePnl?: boolean;
        /** Trailing take profit (Ajustes default). */
        trailing?: {
          activationPercent: number;
          givebackPercent: number;
          minLockPercent?: number;
        } | null;
      };
      /** "Taxas ao sair por cima" armed with the opening (menu toggle). */
      feesAbove?: boolean;
      /** Room above the price in percent (menu toggle; headroom.ts). */
      abovePercent?: number;
      /** An Auto Grid opening ("Abrir no Telegram" of the
       * Classificação): its settings as the link asked (the width is capped
       * by the pool's bin step when planned). `strategy` and `follow` are
       * then the grid's own (Bid-Ask, follower on). */
      grid?: AutoGridSettings;
      notRecommended?: true;
      legacyAcumula?: true;
      /** The follower's trigger chosen for this opening (menu chips);
       * absent: the Ajustes defaults. */
      followTrigger?: {
        thresholdPercent: number;
        outMinutes: number;
        glued: boolean;
      };
    }
  | {
      name: "reshape";
      position: PositionRef;
      strategy?: Strategy;
      /** `/reshape <n> borda [bins] [meio] [borda]`: the troca de forma na
       * borda (edge-flip.ts), each part absent = its default; "off"
       * switches it off. No reshape now: the rule does it. */
      edgeFlip?:
        | { edgeBins?: number; center?: Strategy; edge?: Strategy }
        | "off";
    }
  /** Add SOL to an open position, in its range; `strategy` absent = the
   * distribution on record for the position. */
  | {
      name: "adicionar";
      position: PositionRef;
      amountSol: string;
      strategy?: Strategy;
      amountUsd?: string;
    }
  | {
      name: "seguir";
      position: PositionRef;
      enable?: boolean;
      /** Off already confirmed (menu "✅ Desligar" while farming). */
      confirmed?: true;
      /** Turning it on from the follower's screen: exactly what its card
       * showed. Absent: followStartSettings. */
      trigger?: { thresholdPercent: number; outMinutes: number; gap: number };
    }
  | {
      name: "tpsl";
      position: PositionRef;
      off: boolean;
      /** `/tpsl <n> mc <tp|-> <sl|->`: the take profit and stop loss by
       * level, as typed ("2M"; absent = none), or "off" to drop both. The
       * rest of the rule stays as it is. */
      /** `/tpsl <n> mc <tp> <sl>`: a value sets the side, "-" keeps it as
       * saved, "off" removes it (`drop`). */
      levels?:
        | {
            takeProfit?: string;
            stopLoss?: string;
            drop?: { takeProfit?: true; stopLoss?: true };
          }
        | "off";
      /** `/tpsl <n> escada 2M:50 3M:25`: the TP em escada (tp-ladder.ts),
       * each step a level as typed and the % of the position to sell
       * there; "off" clears it. */
      ladder?: { steps: { value: string; percent: number }[] } | "off";
      takeProfitPercent?: number;
      stopLossPercent?: number;
      /** Menu toggle; absent (typed command) = keep what the rule has. */
      realizablePnl?: boolean;
      /** The TP/SL screen's trailing: its numbers, or null for off;
       * absent (typed command) = keep what the rule has. */
      trailing?: {
        activationPercent: number;
        givebackPercent: number;
        minLockPercent?: number;
      } | null;
      /** The TP/SL screen's exits by time: out of the range for N minutes
       * and the position's maximum age, each its numbers or null for off;
       * absent (typed command) = keep what the rule has. */
      outOfRange?: { minutes: number; downsideOnly: boolean } | null;
      maxAgeHours?: number | null;
      /** The TP/SL screen asked and the owner confirmed a stop loss at or
       * under the exit cost. */
      stopBelowCostConfirmed?: boolean;
    }
  | { name: "fechar"; position: PositionRef }
  | { name: "zapout"; position: PositionRef }
  /** "Rebalancear agora" of an Auto Grid position (the menu's
   * button): a review with the preview, then the engine's own rebalance. */
  | {
      name: "rebalancear";
      position: PositionRef;
      /** An Auto Grid dual only (the menu's shape screen; never typed): the
       * shape of the redeposit. Absent: the one the position opened with. */
      shape?: DualShapeChoice;
    }
  /** "Fechar e vender" of an Auto Grid position (the menu's
   * button): a review with the preview, then the rule ends, the pool closes
   * and the token is sold. */
  | { name: "fecharvender"; position: PositionRef }
  /** "➖ Tirar metade" of a card's "⚙️ Mais", or `/retirar <n> [%]`: that
   * part of the position's liquidity goes to the wallet (nothing is sold)
   * and the position stays open with the rest. Always a review. */
  | { name: "retirar"; position: PositionRef; percent: number }
  /** "↕️ Mover faixa" of a card's "⚙️ Mais", or `/mover <n>`: the owner's
   * manual move of a position the price left above (it holds only the
   * quote) to right under the price now, the same position and width.
   * Always a review. */
  | { name: "mover"; position: PositionRef }
  /** Claim fees/rewards; `sell`: and sell the collected tokens for SOL. */
  | { name: "coletar"; position: PositionRef; sell: boolean };
export type WriteCommand = Extract<
  TelegramCommand,
  {
    name:
      | "abrir"
      | "reshape"
      | "adicionar"
      | "seguir"
      | "tpsl"
      | "fechar"
      | "zapout"
      | "rebalancear"
      | "fecharvender"
      | "retirar"
      | "mover"
      | "coletar";
  }
>;
export type ParseResult =
  | { ok: true; command: TelegramCommand }
  | { ok: false; error: string };

export const WRITE_COMMANDS = new Set([
  "abrir",
  "reshape",
  "adicionar",
  "seguir",
  "tpsl",
  "fechar",
  "zapout",
  "rebalancear",
  "fecharvender",
  "retirar",
  "mover",
  "coletar",
]);
export const isWriteCommand = (
  command: TelegramCommand,
): command is WriteCommand => WRITE_COMMANDS.has(command.name);

/** The dollar world's form of `/adicionar` (kept out of `usage`, which is the
 * /ajuda list and the SOL world's text): said where a dollar position or a
 * unit is involved. */
export const usageDollarAdd =
  "/adicionar <n> <valor> usdc [estratégia] — adicionar USDC (em USD) na faixa de uma posição em dólar";
export const usage = {
  menu: "/menu — menu com botões",
  pools: "/pools — posições com faixa, valor e regras",
  abrir:
    "/abrir <pool> <sol> [largura%] [estratégia] [acompanhar] — Zap In abaixo do preço",
  reshape:
    "/reshape <n> [estratégia] · /reshape <n> borda [bins] [meio] [borda] — troca de forma na borda (ex.: borda 6 curve bidask-spot; borda off tira)",
  adicionar:
    "/adicionar <n> <sol> [estratégia] — adicionar SOL na faixa da posição",
  seguir: "/acompanhar <n> [on|off] — acompanhar faixa",
  tpsl: "/tpsl <n> <tp%|-> <sl%|-> · /tpsl <n> mc <tp> <sl> (ex.: mc 2M 400K; - mantém, off tira) · /tpsl <n> escada 2M:50 3M:25 (MC:% a vender; escada off tira) · /tpsl <n> off",
  fechar: "/encerrar <n>",
  zapout: "/zapout <n> — encerrar e converter para SOL",
  rebalancear:
    "/rebalancear <n> — rebalancear agora um Auto Grid (mostra a prévia antes)",
  fecharvender:
    "/fecharvender <n> — Auto Grid: encerrar a regra, fechar a pool e vender o token (mostra a prévia antes)",
  retirar:
    "/retirar <n> [%] — tirar parte da liquidez para a carteira, sem vender e sem fechar (padrão 50; mostra a revisão antes)",
  mover:
    "/mover <n> — mover a faixa para logo abaixo do preço (posição que ficou só em SOL; mostra a revisão antes)",
  coletar: "/coletar <n> [manter] — coletar taxas e vender para SOL",
  panico: "/panico — pausa as automações",
  ajustes: "/ajustes — tolerância de preço, padrões e avisos",
  status: "/status — engine, cofre e envio",
  desempenho:
    "/desempenho — PnL das fechadas em 90 dias e onde ganhou e perdeu",
  cancelar: "/cancelar — descarta a revisão pendente",
  ajuda: "/ajuda — esta lista",
} as const;
/** Bot API setMyCommands list (names: a-z, 0-9, _): the ones the owner
 * needs at hand. The others work when typed, and /ajuda lists them. */
export const BOT_COMMANDS = [
  { command: "menu", description: "Suas posições e o menu" },
  { command: "pools", description: "O mesmo que /menu" },
  { command: "abrir", description: "Abrir uma posição em SOL" },
  {
    command: "desempenho",
    description: "Resultado das fechadas em 90 dias",
  },
  { command: "ajustes", description: "Tolerância, TP/SL e avisos" },
  { command: "panico", description: "Pausar as automações" },
  { command: "ajuda", description: "Ajuda e comandos" },
];
const ALIASES: Record<string, TelegramCommand["name"]> = {
  start: "start",
  menu: "menu",
  pools: "pools",
  posicoes: "pools",
  posições: "pools",
  abrir: "abrir",
  reshape: "reshape",
  adicionar: "adicionar",
  add: "adicionar",
  seguir: "seguir",
  acompanhar: "seguir",
  tpsl: "tpsl",
  fechar: "fechar",
  encerrar: "fechar",
  zapout: "zapout",
  rebalancear: "rebalancear",
  fecharvender: "fecharvender",
  fecharevender: "fecharvender",
  retirar: "retirar",
  tirar: "retirar",
  mover: "mover",
  coletar: "coletar",
  panico: "panico",
  pânico: "panico",
  ajustes: "ajustes",
  status: "status",
  desempenho: "desempenho",
  performance: "desempenho",
  ajuda: "ajuda",
  help: "ajuda",
  cancelar: "cancelar",
};
const STRATEGIES: Record<string, Strategy> = {
  spot: "spot",
  curve: "curve",
  bidask: "bidask",
  "bid-ask": "bidask",
  "bidask-spot": "bidask-spot",
  "bid-ask-spot": "bidask-spot",
};
export const parseStrategy = (token: string) =>
  STRATEGIES[token.toLowerCase()] as Strategy | undefined;

const BASE58 = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;
function validAddress(value: string) {
  try {
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
}
/** A bare address, or the last address-looking path segment of a link
 * (app.meteora.ag/dlmm/<pool>, dexscreener.com/solana/<pair>, …). */
export function extractPoolAddress(token: string) {
  const value = token.trim().replace(/^<|>$/g, "");
  if (validAddress(value)) return value;
  let source = value;
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      source = `${url.pathname} ${url.search}`;
    } catch {
      return undefined;
    }
  }
  const candidates = (source.match(BASE58) || []).filter(validAddress);
  return candidates.at(-1);
}
export function parsePositionRef(token: string | undefined) {
  if (!token) return undefined;
  if (/^\d{1,3}$/.test(token)) {
    const index = Number(token);
    return index >= 1 ? ({ kind: "index", index } as const) : undefined;
  }
  const dollar = /^[dDuU](\d{1,3})$/.exec(token);
  if (dollar && Number(dollar[1]) >= 1)
    return {
      kind: "index",
      index: Number(dollar[1]),
      world: "USDC",
    } as const;
  const sol = /^[sS](\d{1,3})$/.exec(token);
  if (sol && Number(sol[1]) >= 1)
    return { kind: "index", index: Number(sol[1]), world: "SOL" } as const;
  return /^[1-9A-HJ-NP-Za-km-z]{6,44}$/.test(token)
    ? ({ kind: "address", value: token } as const)
    : undefined;
}
const SOL_AMOUNT = /^\d+(\.\d{1,9})?$/;
const USDC_AMOUNT = /^\d+(\.\d{1,6})?$/;
export function parseSolAmount(token: string | undefined) {
  if (!token) return undefined;
  const value = token.replace(",", ".");
  return SOL_AMOUNT.test(value) && Number(value) > 0 ? value : undefined;
}
/** The unit tokens of a typed dollar-world amount (`/abrir <pool> 10 usdc`). */
const USDC_UNITS = new Set(["usdc", "usd", "us$"]);
/** "2.000" or "2,000" as typed: 2 or 2 thousand dollars, never guessed (the
 * rule of the Entrada, position-entry.ts). */
export const usdAmbiguous = (token: string | undefined) =>
  !!token && /^[1-9]\d{0,2}[.,]\d{3}$/.test(token);
export const USD_AMBIGUOUS =
  "Valor ambíguo: pode ser 2 ou 2 mil. Envie sem ponto nem vírgula de milhar, ex.: 2000 ou 2000,50.";
/** US$ of a plan or a link ("10", "25.5"), at most 6 decimals (USDC's),
 * greater than 0. What the owner types goes through typedUsdAmount. */
export function parseUsdAmount(token: string | undefined) {
  if (!token) return undefined;
  const value = token.replace(",", ".");
  return USDC_AMOUNT.test(value) && Number(value) > 0 ? value : undefined;
}
/** US$ as typed: refused when it may be thousands. */
export const typedUsdAmount = (token: string | undefined) =>
  usdAmbiguous(token) ? undefined : parseUsdAmount(token);
/** "30", "30%", "+30", "-15", "−15" → absolute percent; "-" → skip. */
function parsePercent(token: string) {
  const value = token
    .replace("−", "-")
    .replace(",", ".")
    .replace(/%$/, "")
    .replace(/^[+-]/, "");
  if (!/^\d+(\.\d+)?$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}
const fail = (error: string): ParseResult => ({ ok: false, error });
const usageError = (name: keyof typeof usage) => fail(`Uso: ${usage[name]}`);

/** null: not a command (plain text). */
export function parseCommand(text: string | undefined): ParseResult | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const [head, ...args] = trimmed.split(/\s+/);
  const name = ALIASES[head.slice(1).replace(/@\w+$/, "").toLowerCase()];
  if (!name) return fail("Comando desconhecido. Envie /ajuda.");
  // A deep link (/start <payload>) that looks like an opening link is kept
  // as one string, for the strict parser to judge. Any other text after
  // /start is a plain /start (the menu), as it always was.
  if (name === "start")
    return {
      ok: true,
      command: looksLikeOpenLink(args[0])
        ? { name, payload: args.join(" ") }
        : { name },
    };
  if (
    name === "menu" ||
    name === "pools" ||
    name === "status" ||
    name === "desempenho" ||
    name === "ajuda" ||
    name === "cancelar" ||
    name === "panico" ||
    name === "ajustes"
  )
    return { ok: true, command: { name } };
  if (name === "abrir") {
    const pool = args[0] ? extractPoolAddress(args[0]) : undefined;
    // An amount that names its unit ("10 usdc", "10 US$") is a dollar-world
    // opening; without the unit it is SOL, as it always was.
    const unit = USDC_UNITS.has(args[2]?.toLowerCase() ?? "");
    if (unit && usdAmbiguous(args[1])) return fail(USD_AMBIGUOUS);
    const amountUsd = unit ? typedUsdAmount(args[1]) : undefined;
    const amountSol = unit
      ? amountUsd
        ? "0"
        : undefined
      : parseSolAmount(args[1]);
    if (!pool || !amountSol) return usageError("abrir");
    let widthPercent: number | undefined;
    let strategy: Strategy | undefined;
    let follow = false;
    for (const token of args.slice(unit ? 3 : 2)) {
      const lower = token.toLowerCase();
      if (lower === "seguir" || lower === "follow" || lower === "acompanhar") {
        if (follow) return usageError("abrir");
        follow = true;
        continue;
      }
      const parsedStrategy = parseStrategy(lower);
      if (parsedStrategy) {
        if (strategy) return usageError("abrir");
        strategy = parsedStrategy;
        continue;
      }
      const width = /^\d+(?:[.,]\d+)?%?$/.test(token)
        ? Number(token.replace(",", ".").replace("%", ""))
        : NaN;
      if (Number.isFinite(width) && widthPercent === undefined) {
        if (!(width > 0 && width < 100))
          return fail("Largura abaixo do preço entre 0 e 100%.");
        widthPercent = width;
        continue;
      }
      return usageError("abrir");
    }
    return {
      ok: true,
      command: {
        name,
        pool,
        amountSol,
        ...(amountUsd ? { amountUsd } : {}),
        widthPercent: widthPercent ?? 20,
        strategy: strategy ?? "bidask-spot",
        follow,
      },
    };
  }
  const position = parsePositionRef(args[0]);
  if (!position) return usageError(name);
  if (
    name === "fechar" ||
    name === "zapout" ||
    name === "rebalancear" ||
    name === "fecharvender"
  ) {
    if (args.length !== 1) return usageError(name);
    return { ok: true, command: { name, position } };
  }
  if (name === "mover") {
    if (args.length !== 1) return usageError(name);
    return { ok: true, command: { name, position } };
  }
  if (name === "retirar") {
    // A whole percent from 1 to 99 ("50", "50%"); everything is Encerrar.
    const typed = args[1]?.replace(/%$/, "");
    const percent = typed === undefined ? 50 : Number(typed);
    if (
      args.length > 2 ||
      !/^\d{1,2}$/.test(typed ?? "50") ||
      !(percent >= 1 && percent <= 99)
    )
      return usageError(name);
    return { ok: true, command: { name, position, percent } };
  }
  if (name === "coletar") {
    const mode = args[1]?.toLowerCase();
    if (args.length > 2 || (mode !== undefined && mode !== "manter"))
      return usageError(name);
    return { ok: true, command: { name, position, sell: mode !== "manter" } };
  }
  if (name === "adicionar") {
    // An amount that names its unit ("10 usdc", "10 US$") is a deposit into a
    // dollar-world position; without the unit it is SOL, as it always was.
    if (USDC_UNITS.has(args[2]?.toLowerCase() ?? "")) {
      if (usdAmbiguous(args[1])) return fail(USD_AMBIGUOUS);
      const amountUsd = typedUsdAmount(args[1]);
      if (!amountUsd || args.length > 4)
        return { ok: false, error: `Uso: ${usageDollarAdd}` };
      if (args[3] === undefined)
        return {
          ok: true,
          command: { name, position, amountSol: "0", amountUsd },
        };
      const dollarStrategy = parseStrategy(args[3]);
      if (!dollarStrategy)
        return { ok: false, error: `Uso: ${usageDollarAdd}` };
      return {
        ok: true,
        command: {
          name,
          position,
          amountSol: "0",
          amountUsd,
          strategy: dollarStrategy,
        },
      };
    }
    const amountSol = parseSolAmount(args[1]);
    if (!amountSol || args.length > 3) return usageError(name);
    if (args[2] === undefined)
      return { ok: true, command: { name, position, amountSol } };
    const strategy = parseStrategy(args[2]);
    if (!strategy) return usageError(name);
    return { ok: true, command: { name, position, amountSol, strategy } };
  }
  if (name === "reshape" && args[1]?.toLowerCase() === "borda") {
    const rest = args.slice(2);
    if (rest.length === 1 && rest[0].toLowerCase() === "off")
      return { ok: true, command: { name, position, edgeFlip: "off" } };
    if (rest.length > 3) return usageError(name);
    const flip: { edgeBins?: number; center?: Strategy; edge?: Strategy } = {};
    if (rest[0] !== undefined && /^\d{1,3}$/.test(rest[0]))
      flip.edgeBins = Number(rest.shift());
    if (rest.length === 1 || rest.length > 2) return usageError(name);
    if (rest.length === 2) {
      const [center, edge] = rest.map(parseStrategy);
      if (!center || !edge) return usageError(name);
      flip.center = center;
      flip.edge = edge;
    }
    return { ok: true, command: { name, position, edgeFlip: flip } };
  }
  if (name === "reshape") {
    if (args.length > 2) return usageError(name);
    if (args[1] === undefined) return { ok: true, command: { name, position } };
    const strategy = parseStrategy(args[1]);
    if (!strategy) return usageError(name);
    return { ok: true, command: { name, position, strategy } };
  }
  if (name === "seguir") {
    if (args.length > 2) return usageError(name);
    const mode = args[1]?.toLowerCase();
    if (mode === undefined) return { ok: true, command: { name, position } };
    if (["on", "ligar", "sim"].includes(mode))
      return { ok: true, command: { name, position, enable: true } };
    if (["off", "desligar", "nao", "não"].includes(mode))
      return { ok: true, command: { name, position, enable: false } };
    return usageError(name);
  }
  // tpsl
  if (args[1]?.toLowerCase() === "escada") {
    if (args.length === 3 && args[2].toLowerCase() === "off")
      return {
        ok: true,
        command: { name: "tpsl", position, off: false, ladder: "off" },
      };
    const steps = parseLadderArgs(args.slice(2));
    if (!steps.ok) return steps;
    return {
      ok: true,
      command: {
        name: "tpsl",
        position,
        off: false,
        ladder: { steps: steps.value },
      },
    };
  }
  if (args[1]?.toLowerCase() === "mc") {
    if (args.length === 3 && args[2].toLowerCase() === "off")
      return {
        ok: true,
        command: { name: "tpsl", position, off: false, levels: "off" },
      };
    if (args.length !== 4) return usageError("tpsl");
    const levels = parseLevelArgs(args[2], args[3]);
    if (!levels.ok) return levels;
    return {
      ok: true,
      command: { name: "tpsl", position, off: false, levels: levels.value },
    };
  }
  if (args.length === 2 && args[1].toLowerCase() === "off")
    return { ok: true, command: { name: "tpsl", position, off: true } };
  if (args.length !== 3) return usageError("tpsl");
  const values = parseTpSlArgs(args[1], args[2]);
  if (!values.ok) return values;
  return {
    ok: true,
    command: { name: "tpsl", position, off: false, ...values.value },
  };
}

/** "2M:50 3M:25" of the TP em escada: each step a level (a market cap or a
 * price, as the levels) and the whole % of the position to sell there. */
export function parseLadderArgs(
  tokens: string[],
):
  | { ok: true; value: { value: string; percent: number }[] }
  | { ok: false; error: string } {
  const example =
    "Ex.: /tpsl 1 escada 2M:50 3M:25 (vende 50% em MC 2M e 25% em MC 3M).";
  if (!tokens.length || tokens.length > TP_LADDER_MAX_STEPS)
    return {
      ok: false,
      error: `Informe de 1 a ${TP_LADDER_MAX_STEPS} degraus. ${example}`,
    };
  const value: { value: string; percent: number }[] = [];
  for (const token of tokens) {
    const match = /^([^:]+):(\d{1,2})%?$/.exec(token);
    if (!match || parseLevelValue(match[1]) === undefined)
      return { ok: false, error: `Degrau inválido: ${token}. ${example}` };
    value.push({ value: match[1], percent: Number(match[2]) });
  }
  return { ok: true, value };
}
/** "<tp> <sl>" of the levels: market caps ("2M", "400K") or prices; "-"
 * keeps the side as saved, "off" removes it. */
export function parseLevelArgs(
  tpToken: string,
  slToken: string,
):
  | {
      ok: true;
      value: {
        takeProfit?: string;
        stopLoss?: string;
        drop?: { takeProfit?: true; stopLoss?: true };
      };
    }
  | { ok: false; error: string } {
  const read = (token: string) => {
    const t = token.toLowerCase();
    if (t === "-") return { keep: true as const };
    if (t === "off") return { drop: true as const };
    return parseLevelValue(token) === undefined ? undefined : { value: token };
  };
  const tp = read(tpToken);
  const sl = read(slToken);
  if (!tp || !sl) return { ok: false, error: `Uso: ${usage.tpsl}` };
  if ("keep" in tp && "keep" in sl)
    return {
      ok: false,
      error:
        "Informe o MC do TP, o do SL ou ambos (- mantém o salvo, off tira).",
    };
  const drop = {
    ...("drop" in tp ? { takeProfit: true as const } : {}),
    ...("drop" in sl ? { stopLoss: true as const } : {}),
  };
  return {
    ok: true,
    value: {
      ...("value" in tp ? { takeProfit: tp.value } : {}),
      ...("value" in sl ? { stopLoss: sl.value } : {}),
      ...(Object.keys(drop).length ? { drop } : {}),
    },
  };
}
/** "<tp%|-> <sl%|->" (also the menu's typed answer, e.g. "30 15"). */
export function parseTpSlArgs(
  tpToken: string,
  slToken: string,
):
  | {
      ok: true;
      value: { takeProfitPercent?: number; stopLossPercent?: number };
    }
  | { ok: false; error: string } {
  const tp = tpToken === "-" ? undefined : parsePercent(tpToken);
  const sl = slToken === "-" ? undefined : parsePercent(slToken);
  if (
    (tpToken !== "-" && tp === undefined) ||
    (slToken !== "-" && sl === undefined)
  )
    return { ok: false, error: `Uso: ${usage.tpsl}` };
  if (tp === undefined && sl === undefined)
    return {
      ok: false,
      error: "Informe o TP, o SL ou ambos (use - para pular).",
    };
  if (tp !== undefined && tp > 1_000_000)
    return { ok: false, error: "TP muito alto." };
  if (sl !== undefined && sl > 100)
    return { ok: false, error: "O stop loss vai de 0 a 100%." };
  return {
    ok: true,
    value: {
      ...(tp !== undefined ? { takeProfitPercent: tp } : {}),
      ...(sl !== undefined ? { stopLossPercent: sl } : {}),
    },
  };
}
