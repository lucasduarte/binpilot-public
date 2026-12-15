import type { Pool, Token, TokenExtensions } from "./types";
import type { TokenInsight } from "./token-market";
import { MAJOR_MINTS, SOL, USDC, USDT, isMintPrefixSymbol } from "./tokens";
import { compactNumber, formatNumber } from "./display-format";
import { poolTvlPeak, recordPoolTvl, resetPoolTvlHistory } from "./pool-tvl";

/** Scanner quality gates. Everything is derived from the Meteora data API
 * fields the scanner already receives (TVL, base fee, 24h volume and fees)
 * plus TVL observed on earlier scanner reads of this server. */
export const POOL_QUALITY = {
  /** 24h volume above this multiple of TVL: high turnover. Alone it is only
   * said (concentrated liquidity can turn over many times its TVL); it is
   * suspect wash trading with an independent sign of fake volume (fees
   * below the base fee, a low organic score). */
  washVolumeTvlRatio: 10,
  /** Fees/volume below this share of the base fee: volume is not paying the
   * fee it should (inflated or fee-free volume). */
  minFeeShareOfBase: 0.5,
  /** DLMM total fee is capped near 10%; a higher effective rate means the
   * reported fees and volume do not describe the same trades. */
  maxEffectiveFeePercent: 10.5,
  /** Below this 24h volume the fee/volume ratio is too noisy to judge. */
  minVolumeForFeeCheck: 1_000,
  /** Usual base-fee band for DLMM pools, in percent. */
  feeBandPercent: [0.01, 5] as const,
  /** Pools under this TVL get a low-liquidity warning. */
  lowTvlUsd: 10_000,
  /** TVL drop from the observed peak that marks a drain. */
  tvlDrainPercent: 50,
  /** Window and minimum span for the observed TVL peak. */
  tvlWindowMs: 6 * 60 * 60_000,
  tvlMinSpanMs: 10 * 60_000,
  /** Top holders above this share of supply get a concentration warning. */
  topHoldersPercent: 50,
  /** Last-hour volume pace vs the 24h average that marks a trend. */
  heatingPace: 1.5,
  coolingPace: 0.5,
  /** Below this 24h volume the hourly pace is noise. */
  minVolumeForPace: 1_000,
} as const;

export type PoolQualityFlag = {
  id:
    | "wash-volume"
    | "fee-mismatch"
    | "fee-band"
    | "low-tvl"
    | "tvl-drain"
    | "freeze-authority"
    | "permanent-delegate"
    | "pausable"
    | "transfer-hook"
    | "default-frozen"
    | "non-transferable"
    | "mint-authority"
    | "inorganic-volume"
    | "holder-concentration"
    | "unverified-token"
    | "fake-major";
  /** "suspect" flags are hidden by "Ocultar pools suspeitas" and cut the
   * score; "caution" flags cost score points; "info" flags (a fact to weigh,
   * not evidence) and "unknown" ones (a check that could not be made) are
   * only said: no score effect, never hidden. */
  level: "suspect" | "caution" | "info" | "unknown";
  label: string;
  detail: string;
};

/** Independent signs of fake volume read outside the pool record: symbols
 * of the pair's tokens with a low Jupiter organic score. */
export type WashEvidence = { lowOrganic?: string[] };
/** A token whose Jupiter organic score is low (majors are not judged). */
export const lowOrganicToken = (
  token: Pick<Token, "mint">,
  insight: TokenInsight | undefined,
) => !MAJOR_MINTS.includes(token.mint) && insight?.organicScoreLabel === "low";
const listText = (items: string[]) =>
  items.length > 1
    ? `${items.slice(0, -1).join(", ")} e ${items[items.length - 1]}`
    : (items[0] ?? "");

const finite = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n);
const pct = (value: number, digits = 2) =>
  formatNumber(value, { maximumFractionDigits: digits });
const usd = (value: number) => `$${compactNumber(value, 1)}`;

export function poolQualityFlags(
  pool: Pick<
    Pool,
    | "tvl"
    | "fee"
    | "volume24h"
    | "fees24h"
    | "volumeByWindow"
    | "feesByWindow"
    | "tvlPeak"
  > &
    Partial<Pick<Pool, "x" | "y">>,
  now = Date.now(),
  evidence: WashEvidence = {},
): PoolQualityFlag[] {
  const q = POOL_QUALITY;
  const flags: PoolQualityFlag[] = [];
  // Meteora token data: an active freeze authority can freeze any holder's
  // account, including the LP's wallet. Majors (USDC/USDT keep theirs by
  // design) are not judged.
  // Token-2022 extensions read from the mint account (when read): a
  // permanent delegate can take the token from any wallet, like a freeze.
  for (const token of riskTokens([pool.x, pool.y])) {
    const fake = fakeMajor(token);
    if (fake) flags.push(fake);
    if (token.freezeAuthorityDisabled === false)
      flags.push(freezeFlag(token.symbol));
    flags.push(...tokenExtensionFlags(token, token.mintRisk));
  }
  const tvl = finite(pool.tvl) && pool.tvl >= 0 ? pool.tvl : undefined;
  // Indexed windows win; a missing indexed window is unknown, not zero.
  const volume = pool.volumeByWindow
    ? pool.volumeByWindow["24h"]
    : pool.volume24h;
  const fees = pool.feesByWindow ? pool.feesByWindow["24h"] : pool.fees24h;
  // Judged before the turnover: fees below the base fee are what tells a
  // high turnover of fake volume from busy concentrated liquidity.
  let feeFlag: PoolQualityFlag | undefined;
  let underpaid = false;
  if (
    finite(volume) &&
    volume >= q.minVolumeForFeeCheck &&
    finite(fees) &&
    fees >= 0 &&
    finite(pool.fee) &&
    pool.fee > 0
  ) {
    const effective = (fees / volume) * 100;
    if (effective < pool.fee * q.minFeeShareOfBase) {
      underpaid = true;
      feeFlag = {
        id: "fee-mismatch",
        level: "suspect",
        label: "Taxas incoerentes",
        detail: `Taxas/volume de ${pct(effective, 3)}%, abaixo da taxa base de ${pct(pool.fee, 3)}%. O volume informado não gera as taxas esperadas.`,
      };
    } else if (effective > q.maxEffectiveFeePercent)
      feeFlag = {
        id: "fee-mismatch",
        level: "suspect",
        label: "Taxas incoerentes",
        detail: `Taxas/volume de ${pct(effective, 2)}%, acima do teto de taxa da DLMM. Volume e taxas informados não batem.`,
      };
  }
  if (tvl !== undefined && tvl > 0 && finite(volume) && volume > 0) {
    const turnover = volume / tvl;
    // Concentrated liquidity can legitimately turn over more than 10× its
    // TVL in a day: the turnover alone is only said. It is suspect when an
    // independent sign of fake volume backs it: trades that do not pay the
    // base fee, or a token whose trading Jupiter scores as low organic.
    // Fees above the DLMM cap are not one (they mean less volume than
    // reported, not more), nor is holder concentration (a dump risk).
    const signs = [
      ...(underpaid ? ["taxas abaixo do esperado para esse volume"] : []),
      ...(evidence.lowOrganic ?? []).map(
        (symbol) => `organic score baixo de ${symbol} na Jupiter`,
      ),
    ];
    if (turnover > q.washVolumeTvlRatio)
      flags.push(
        signs.length
          ? {
              id: "wash-volume",
              level: "suspect",
              label: "Volume suspeito",
              detail: `Volume 24h equivale a ${pct(turnover, 1)}× a liquidez, com ${listText(signs)}: indício de wash trading.`,
            }
          : {
              id: "wash-volume",
              level: "info",
              label: "Giro alto",
              detail: `Volume 24h equivale a ${pct(turnover, 1)}× a liquidez. Pode ser liquidez concentrada girando com eficiência ou wash trading: confira o organic score e os traders do token.`,
            },
      );
  }
  if (feeFlag) flags.push(feeFlag);
  if (
    finite(pool.fee) &&
    (pool.fee < q.feeBandPercent[0] || pool.fee > q.feeBandPercent[1])
  )
    flags.push({
      id: "fee-band",
      level: "caution",
      label: "Taxa atípica",
      detail: `Taxa base de ${pct(pool.fee, 3)}%, fora da faixa usual de ${pct(q.feeBandPercent[0])}% a ${pct(q.feeBandPercent[1])}%.`,
    });
  if (tvl !== undefined && tvl < q.lowTvlUsd)
    flags.push({
      id: "low-tvl",
      level: "caution",
      label: "Liquidez baixa",
      detail: `Liquidez de ${usd(tvl)}, abaixo de ${usd(q.lowTvlUsd)}. Métricas oscilam muito e a saída pode ter alto impacto.`,
    });
  const peak = pool.tvlPeak;
  const peakAt = peak ? Date.parse(peak.at) : NaN;
  if (
    peak &&
    tvl !== undefined &&
    finite(peak.usd) &&
    peak.usd > 0 &&
    Number.isFinite(peakAt) &&
    now - peakAt <= q.tvlWindowMs
  ) {
    const drop = ((peak.usd - tvl) / peak.usd) * 100;
    if (drop >= q.tvlDrainPercent) {
      const minutes = Math.max(1, Math.round((now - peakAt) / 60_000));
      flags.push({
        id: "tvl-drain",
        level: "suspect",
        label: "Liquidez drenada",
        detail: `Liquidez caiu ${pct(drop, 0)}% desde o pico observado há ${minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`} (${usd(peak.usd)} → ${usd(tvl)}).`,
      });
    }
  }
  return flags;
}

export const isSuspectPool = (pool: Parameters<typeof poolQualityFlags>[0]) =>
  poolQualityFlags(pool).some((f) => f.level === "suspect");

/** Below this TVL the open/add review warns (informational). */
export const LOW_TVL_WARNING_USD = 5_000;
/** Said in place of the warnings when the index could not be read: none of
 * them was checked (an empty list would read as a clean pool). A note, not
 * a warning: like an entry limit that could not be checked, it never stops
 * the ⚡ Modo rápido. */
export const INDEX_UNAVAILABLE_NOTE =
  "ℹ️ Índice da Meteora indisponível: sem avisos de qualidade";
/** A note among the warnings ("ℹ️"): said muted, it calls for no review. */
export const isPoolNote = (warning: string) => warning.startsWith("ℹ️");
/** Short warnings for reviews that put SOL into a pool (open, add). Never a
 * block: they only inform. `index` is the pool's Meteora index record, null
 * when the index does not list it, undefined when the index was unreachable
 * (nothing is claimed then but that note). */
export function poolRiskWarnings(
  index:
    | (Parameters<typeof poolQualityFlags>[0] & Pick<Pool, "blacklisted">)
    | null
    | undefined,
): string[] {
  if (index === undefined) return [INDEX_UNAVAILABLE_NOTE];
  if (index === null) return ["⚠️ Pool fora do índice da Meteora"];
  const warnings: string[] = [];
  if (index.blacklisted) warnings.push("⚠️ Pool na blacklist da Meteora");
  const suspect = poolQualityFlags(index).filter((f) => f.level === "suspect");
  if (suspect.length)
    warnings.push(
      `⚠️ Pool marcada como suspeita (${suspect.map((f) => f.label).join(", ")})`,
    );
  if (finite(index.tvl) && index.tvl >= 0 && index.tvl < LOW_TVL_WARNING_USD)
    warnings.push(`⚠️ TVL baixo ${usd(index.tvl)}`);
  return warnings;
}

function riskTokens(tokens: (Token | undefined)[]) {
  return tokens.filter(
    (t, i, all): t is Token =>
      !!t &&
      !MAJOR_MINTS.includes(t.mint) &&
      all.findIndex((o) => o?.mint === t.mint) === i,
  );
}
/** Tickers of the majors a scam token likes to wear: anybody can name a
 * token "SOL" or "USDC", only the canonical mint is the real one. */
const MAJOR_TICKERS: Record<string, string> = {
  SOL: SOL,
  WSOL: SOL,
  USDC: USDC,
  USDT: USDT,
};
/** A token named like SOL, USDC or USDT on a mint that is not that major's
 * (riskTokens already left the canonical mints out): a counterfeit. */
export function fakeMajor(
  token: Pick<Token, "mint" | "symbol">,
): PoolQualityFlag | undefined {
  const ticker = String(token.symbol ?? "")
    .trim()
    .replace(/^\$/, "")
    .toUpperCase();
  const real = MAJOR_TICKERS[ticker];
  // A placeholder ticker (a prefix of the token's own mint, as pool data
  // carries it before the metadata) is no name the token gave itself.
  if (
    !real ||
    token.mint === real ||
    isMintPrefixSymbol(token.mint, String(token.symbol ?? "").trim())
  )
    return undefined;
  return {
    id: "fake-major",
    level: "suspect",
    label: `${ticker} falso · ${token.mint.slice(0, 4)}…`,
    detail: `Este token se chama ${token.symbol}, mas o endereço dele não é o do ${ticker} verdadeiro (${real.slice(0, 4)}…${real.slice(-4)}). É uma imitação: não deposite nem compre achando que é ${ticker}.`,
  };
}
const freezeFlag = (symbol: string): PoolQualityFlag => ({
  id: "freeze-authority",
  level: "suspect",
  label: `Freeze ativo · ${symbol}`,
  detail: `O criador de ${symbol} ainda pode congelar contas desse token, inclusive a sua: você poderia ficar sem conseguir vender ou retirar.`,
});

/** Short names of the risky Token-2022 extensions of a token, for the
 * review's details ("delegate", "paused", "pausable", "hook", "frozen",
 * "non-transferable"). */
export function riskyExtensionKinds(extensions: TokenExtensions | undefined) {
  if (!extensions) return [];
  return [
    ...(extensions.permanentDelegate ? ["delegate"] : []),
    ...(extensions.paused
      ? ["paused"]
      : extensions.pauseAuthority
        ? ["pausable"]
        : []),
    ...(extensions.transferHookProgram ? ["hook"] : []),
    ...(extensions.defaultFrozen ? ["frozen"] : []),
    ...(extensions.nonTransferable ? ["non-transferable"] : []),
  ];
}
const shortAddress = (address: string) =>
  `${address.slice(0, 4)}…${address.slice(-4)}`;
/** Token-2022 extensions read from the mint account (token-extensions.ts).
 * A permanent delegate and a pause authority (or a paused mint) are suspect
 * like an active freeze (hidden by "Ocultar pools suspeitas"); a transfer
 * hook, active or one its authority can switch on (both refused at deposit,
 * meteora.ts assertMintSupported), accounts born frozen and a
 * non-transferable token cost score points. Majors are not judged; unknown
 * extensions (no mint read) say nothing here. */
export function tokenExtensionFlags(
  token: Pick<Token, "mint" | "symbol">,
  extensions: TokenExtensions | undefined,
): PoolQualityFlag[] {
  if (!extensions || MAJOR_MINTS.includes(token.mint)) return [];
  const flags: PoolQualityFlag[] = [];
  const s = token.symbol;
  if (extensions.permanentDelegate)
    flags.push({
      id: "permanent-delegate",
      level: "suspect",
      label: `Delegado permanente · ${s}`,
      detail: `O mint de ${s} (Token-2022) tem um delegado permanente (${shortAddress(extensions.permanentDelegate)}): ele pode mover ou queimar ${s} de qualquer conta, inclusive a sua carteira e a reserva da pool.`,
    });
  if (extensions.paused)
    flags.push({
      id: "pausable",
      level: "suspect",
      label: `Pausado · ${s}`,
      detail: `${s} (Token-2022) está pausado pelo emissor: nenhuma transferência passa, nem a retirada da pool nem a venda. Este terminal não deposita em token pausado.`,
    });
  else if (extensions.pauseAuthority)
    flags.push({
      id: "pausable",
      level: "suspect",
      label: `Pausável · ${s}`,
      detail: `O mint de ${s} (Token-2022) tem uma autoridade de pausa (${shortAddress(extensions.pauseAuthority)}): ela pode travar todas as transferências de ${s} a qualquer momento, inclusive a retirada da pool e a venda.`,
    });
  if (extensions.transferHookProgram)
    flags.push({
      id: "transfer-hook",
      level: "caution",
      label: `Transfer hook · ${s}`,
      detail: `Cada transferência de ${s} passa pelo programa ${shortAddress(extensions.transferHookProgram)}, que pode recusar a venda ou a retirada. Este terminal não deposita em token com hook ativo.`,
    });
  else if (extensions.transferHookMutable)
    flags.push({
      id: "transfer-hook",
      level: "caution",
      label: `Hook pode ser ativado · ${s}`,
      detail: `${s} não tem transfer hook agora, mas a autoridade do mint ainda pode ativar um programa que bloqueie transferências. Este terminal não deposita em token com hook ativável.`,
    });
  if (extensions.defaultFrozen)
    flags.push({
      id: "default-frozen",
      level: "caution",
      label: `Contas nascem congeladas · ${s}`,
      detail: `Novas contas de ${s} nascem congeladas (DefaultAccountState): só o emissor libera. Você pode receber o token e não conseguir movê-lo.`,
    });
  if (extensions.nonTransferable)
    flags.push({
      id: "non-transferable",
      level: "caution",
      label: `Intransferível · ${s}`,
      detail: `${s} é marcado como intransferível (NonTransferable): não pode ser vendido nem enviado.`,
    });
  return flags;
}

/** A live freeze authority: on chain when the pool client read the mint
 * account (it wins over Jupiter's audit, as in the 🛡 limits), else the
 * Jupiter audit's. */
const freezeLive = (token: Token, insight: TokenInsight | undefined) =>
  token.authorities
    ? token.authorities.freeze
    : insight?.freezeAuthorityDisabled === false;
/** Flags from the Jupiter token read (safety and trading quality) and the
 * mint account's authorities when read (Token.authorities). A freeze
 * already reported by the Meteora token data is not repeated. Without
 * either (no Jupiter key, a failed or pending read) or without its audit,
 * the authorities are unknown: an "unknown" flag says so, as no alert there
 * is no proof of a safe token. It never hides the pool. */
export function tokenInsightFlags(
  token: Token,
  insight: TokenInsight | undefined,
): PoolQualityFlag[] {
  if (MAJOR_MINTS.includes(token.mint)) return [];
  const flags = insight
    ? knownInsightFlags(token, insight)
    : freezeLive(token, undefined) && token.freezeAuthorityDisabled !== false
      ? [freezeFlag(token.symbol)]
      : [];
  const chain = token.authorities;
  const mintUnknown = !chain && insight?.mintAuthorityDisabled === undefined;
  const freezeUnknown =
    !chain &&
    insight?.freezeAuthorityDisabled === undefined &&
    token.freezeAuthorityDisabled === undefined;
  // One authority known to be on is already suspect: the other one unknown
  // adds nothing then (as in the entry limits).
  const authorityOn =
    insight?.mintAuthorityDisabled === false ||
    freezeLive(token, insight) ||
    token.freezeAuthorityDisabled === false;
  if ((mintUnknown || freezeUnknown) && !authorityOn) {
    const missing = listText([
      ...(mintUnknown ? ["mint authority"] : []),
      ...(freezeUnknown ? ["freeze authority"] : []),
      ...(insight ? [] : ["organic score", "concentração dos holders"]),
    ]);
    flags.push({
      id: "unverified-token",
      level: "unknown",
      label: `Riscos do token não verificados · ${token.symbol}`,
      detail: `${insight ? `A Jupiter não informou ${missing} de ${token.symbol}.` : `Sem dados da Jupiter para ${token.symbol}: ${missing} não verificados.`} A falta de alerta não quer dizer que o token é seguro, e "Ocultar pools suspeitas" não oculta a pool por falta de dado.`,
    });
  }
  return flags;
}
function knownInsightFlags(token: Token, insight: TokenInsight) {
  const q = POOL_QUALITY;
  const flags: PoolQualityFlag[] = [];
  // Revoked on chain: Jupiter's audit is stale. A live mint authority on
  // chain alone adds nothing (most LSTs and wrapped tokens keep one).
  if (
    insight.mintAuthorityDisabled === false &&
    token.authorities?.mint !== false
  )
    flags.push({
      id: "mint-authority",
      level: "suspect",
      label: `Mint ativo · ${token.symbol}`,
      detail: `O criador ainda pode emitir ${token.symbol} sem limite, diluindo o preço de quem detém o token.`,
    });
  if (freezeLive(token, insight) && token.freezeAuthorityDisabled !== false)
    flags.push(freezeFlag(token.symbol));
  if (lowOrganicToken(token, insight))
    flags.push({
      id: "inorganic-volume",
      level: "caution",
      label: `Volume pouco orgânico · ${token.symbol}`,
      detail: `Organic score ${insight.organicScore === undefined ? "baixo" : `${pct(insight.organicScore, 0)}/100`} na Jupiter: boa parte das negociações vem de bots ou de poucas carteiras.`,
    });
  if (
    insight.topHoldersPercent !== undefined &&
    insight.topHoldersPercent > q.topHoldersPercent
  )
    flags.push({
      id: "holder-concentration",
      level: "caution",
      label: `Concentração · ${token.symbol}`,
      detail: `Os maiores holders têm ${pct(insight.topHoldersPercent, 1)}% da oferta de ${token.symbol}; uma venda deles derruba o preço.`,
    });
  return flags;
}

/** Volume pace of the last hour against the 24h hourly average: "up" when
 * trading is accelerating, "down" when it is fading. */
export function poolMomentum(
  pool: Pick<Pool, "volume24h" | "volume1h" | "volumeByWindow" | "createdAt">,
  now = Date.now(),
): { pace: number; trend: "up" | "down" | "steady" } | undefined {
  const q = POOL_QUALITY;
  const hour = pool.volumeByWindow ? pool.volumeByWindow["1h"] : pool.volume1h;
  const day = pool.volumeByWindow ? pool.volumeByWindow["24h"] : pool.volume24h;
  if (!finite(hour) || hour < 0 || !finite(day) || day < q.minVolumeForPace)
    return undefined;
  // A pool younger than 24 h traded its "24h" volume in fewer hours: average
  // over its real age. Under one hour there is no earlier pace to compare.
  const created = pool.createdAt ? Date.parse(pool.createdAt) : NaN;
  const ageHours = Number.isFinite(created)
    ? Math.min(24, (now - created) / 3_600_000)
    : 24;
  if (ageHours <= 1) return undefined;
  const pace = hour / (day / ageHours);
  return {
    pace,
    trend:
      pace >= q.heatingPace ? "up" : pace <= q.coolingPace ? "down" : "steady",
  };
}

/** Buy share of the token's trading volume in percent (Jupiter stats). */
export function buyShare(
  insight: TokenInsight | undefined,
  window: "1h" | "24h",
) {
  const buy = window === "1h" ? insight?.buyVolume1h : insight?.buyVolume24h;
  const sell = window === "1h" ? insight?.sellVolume1h : insight?.sellVolume24h;
  if (buy === undefined || sell === undefined || buy + sell <= 0)
    return undefined;
  return (buy / (buy + sell)) * 100;
}

/** Current total fee (base + dynamic) when the dynamic part is material. */
const DLMM_MAX_FEE_PERCENT = 10;
export function currentFee(pool: Pick<Pool, "fee" | "dynamicFee">) {
  if (!finite(pool.fee) || !finite(pool.dynamicFee) || pool.dynamicFee <= 0)
    return undefined;
  // Ignore rounding-level dynamic fees (under 10% of the base fee). The DLMM
  // program caps the total fee at 10%.
  return pool.dynamicFee >= pool.fee * 0.1
    ? Math.min(DLMM_MAX_FEE_PERCENT, pool.fee + pool.dynamicFee)
    : undefined;
}

/** The pool with the Token-2022 extensions read for its tokens (by mint;
 * the scanner's token-extensions read). A token not in `read` keeps what it
 * had: unknown stays unknown. */
export function withTokenExtensions<T extends Pick<Pool, "x" | "y">>(
  pool: T,
  read: Record<string, TokenExtensions>,
): T {
  const x = read[pool.x.mint],
    y = read[pool.y.mint];
  if (!x && !y) return pool;
  return {
    ...pool,
    ...(x ? { x: { ...pool.x, mintRisk: x } } : {}),
    ...(y ? { y: { ...pool.y, mintRisk: y } } : {}),
  };
}

/** Dynamic part at or above this share of the base fee: "Surge". The DLMM
 * raises its variable fee with recent bin crossings, so a dynamic fee half
 * the base or more means the pool is moving fast right now (more fees, and
 * more price risk). The current fee shows from 10% of the base. */
export const SURGE_DYNAMIC_SHARE = 0.5;
/** The dynamic fee over the base fee when it marks a surge, else
 * undefined (unknown dynamic fee included). */
export function feeSurge(pool: Pick<Pool, "fee" | "dynamicFee">) {
  if (
    !finite(pool.fee) ||
    pool.fee <= 0 ||
    !finite(pool.dynamicFee) ||
    pool.dynamicFee < 0
  )
    return undefined;
  const share = pool.dynamicFee / pool.fee;
  return share >= SURGE_DYNAMIC_SHARE ? share : undefined;
}
export const surgeTitle = (share: number) =>
  `Surge: a taxa dinâmica está em ${formatNumber(share * 100, { maximumFractionDigits: 0 })}% da taxa base (a partir de ${formatNumber(SURGE_DYNAMIC_SHARE * 100)}%). A DLMM sobe a taxa quando o preço cruza bins rápido: paga mais ao LP agora, com mais risco de preço.`;

// --- Observed TVL peak (shared bounded tracker, see pool-tvl.ts) ----------
export function resetPoolTvlObservations() {
  resetPoolTvlHistory();
}

/** Record the TVL of pools just returned by the data API and attach the peak
 * of the earlier observations in the window when it is above the current
 * value. Same tracker as the automation auto-trip (pool-tvl.ts). */
export function observePoolTvl<
  T extends Pick<Pool, "address" | "tvl" | "tvlPeak">,
>(pools: T[], now = Date.now()): T[] {
  const q = POOL_QUALITY;
  return pools.map((pool) => {
    if (!finite(pool.tvl) || pool.tvl < 0) return pool;
    const peak = poolTvlPeak(pool.address, {
      since: now - q.tvlWindowMs,
      now,
      minAgeMs: q.tvlMinSpanMs,
    });
    recordPoolTvl(pool.address, pool.tvl, now);
    return peak && peak.tvl > pool.tvl
      ? {
          ...pool,
          tvlPeak: { usd: peak.tvl, at: new Date(peak.at).toISOString() },
        }
      : pool;
  });
}
