import { appendAudit, get, list, replace } from "./store";
import { changeKeepList } from "./keep-list";
import { keepSymbol, keepToken, releaseToken } from "./wallet-sweep";
import { SOL } from "./tokens";
import { gridLive, gridName } from "./auto-grid-policy";
import { logSwallowed } from "./diagnostic-log";
import {
  QUOTE_DECIMALS,
  USDC_MINT,
  assertStoredQuoteMatches,
  fromQuoteAtomic,
  quoteAtomic,
  quoteOfPool,
  quoteStrictOfPool,
  type QuotePoolLike,
  ruleQuote,
  toQuoteAtomic,
  type Quote,
} from "./quote";
import { assertLimitsMatchQuote } from "./range-follow-budget";
import {
  assertUsdcDualAllowed,
  assertUsdcDualBlockAllowed,
  dualOpensWithoutQuote,
} from "./auto-grid-dual-guard";
import { RefusalError } from "./refusal";
import {
  assertUsdcWorldEnabled,
  usdcWorldState,
  type EnvSource,
  type UsdcWorldState,
} from "./usdc-flag";
import { assertUsdcOpenAmount, assertUsdcTotal } from "./usdc-limits";
import type {
  Operation,
  OperationInput,
  PositionExitRule,
  RangeFollowRule,
} from "./types";

export const AUTO_GRID_WITHDRAW_ONLY =
  "Posição em Auto Grid: sair é só sacar (o token vai para a carteira e fica). Zap Out, TP/SL e vendas automáticas não valem para ela.";
export const AUTO_GRID_OWNS_RANGE =
  "Posição em Auto Grid: o próprio Auto Grid redistribui e refaz a faixa. Encerre o Auto Grid antes de mexer na faixa manualmente.";
export const AUTO_GRID_NO_OTHER_RULE =
  "Posição em Auto Grid: TP/SL, acompanhamento e taxas ao sair por cima não valem para ela.";
export const noOtherRuleMessage = (_grid?: Parameters<typeof gridName>[0]) =>
  AUTO_GRID_NO_OTHER_RULE;

/** The Auto Grid of this position, unless it was archived with it. A paused
 * one still owns the position: only ending it lets go (the owner's
 * decision). */
export async function autoGridOf(wallet: string, position: string) {
  const rule = await get<RangeFollowRule>(
    "range-follow",
    `${wallet}:${position}`,
    wallet,
  );
  return rule?.grid && !rule.endedAt ? rule : null;
}

/** Refuses what an Auto Grid position does not allow, for every planner
 * (the panel, the bot, the TP/SL trigger): any exit that sells, and a
 * manual move or redistribution of its range. Its own rebalances and
 * rebuilds (linked to its rule) pass. */
export async function assertAutoGridAllows(
  input: OperationInput,
  wallet: string,
) {
  if (!input.position || input.followRuleId) return;
  if (input.action === "open") return;
  const grid = await autoGridOf(wallet, input.position);
  if (!grid) return;
  const refusal = autoGridRefusal(input);
  if (refusal) throw new Error(refusal);
}
export function autoGridRefusal(input: OperationInput): string | undefined {
  if (input.followRuleId || input.action === "open") return undefined;
  if (input.zapOut || input.exitRuleId) return AUTO_GRID_WITHDRAW_ONLY;
  if (input.action === "reshape" || input.action === "reposition")
    return AUTO_GRID_OWNS_RANGE;
  return undefined;
}

export async function endAutoGrid(
  wallet: string,
  network: string,
  position: string,
  release: boolean,
) {
  const rule = await get<RangeFollowRule>(
    "range-follow",
    `${wallet}:${position}`,
    wallet,
  );
  if (!rule?.grid) throw new Error("Esta posição não tem Auto Grid.");
  // Before anything ends: a list that cannot be written leaves the grid as
  // it was, still holding its token.
  if (!release && rule.mintX) await keepGridToken(wallet, network, rule.mintX);
  const { pauseRangeFollower } = await import("./range-follow");
  const { removeAutomationRule } = await import("./rule-closure");
  if (!rule.endedAt) {
    const paused = await pauseRangeFollower(
      wallet,
      position,
      `${gridName(rule.grid)} encerrado por você.`,
    );
    // Written once before the removal (a removal reaches no history hook):
    // the position's Auto Grid leaves the history's "Abertas".
    if (paused?.grid && !paused.grid.endedAt)
      await replace("range-follow", paused.id, wallet, paused, {
        ...paused,
        grid: { ...paused.grid, endedAt: new Date().toISOString() },
        updatedAt: new Date().toISOString(),
      });
  }
  const removed = await removeAutomationRule(wallet, "range-follow", position);
  // Ended: the opening that armed it (still waiting for it) no longer
  // decides for the token.
  if (rule.openingOperation)
    await takeKeptByOpening(rule.openingOperation, wallet);
  const mint = rule.mintX;
  if (!release || !mint) return { ...removed, released: false };
  return {
    ...removed,
    // The token whose release was asked: "Fechar e vender" sells this
    // position's part of it even when another grid keeps it listed.
    mint,
    ...(await releaseUnlessHeld(wallet, network, mint, position, () =>
      releaseAutoGridToken(wallet, network, mint, rule.grid),
    )),
  };
}

/** Whether a live Auto Grid of the wallet (gridLive, whichever
 * its mode or state, "arming" included), other than the one of `except`,
 * holds `mint`. */
async function gridHolds(wallet: string, mint: string, except?: string) {
  return (await list<RangeFollowRule>("range-follow", wallet)).some(
    (r) => gridLive(r) && r.position !== except && r.mintX === mint,
  );
}
/** `mint` leaves the wallet's 🔒 list (`release`), unless a live Auto Grid
 * still holds it: the token stays locked until the last of them ends. The one check of both ways out (endAutoGrid, and an opening that
 * never created its position), so they never disagree. */
async function releaseUnlessHeld(
  wallet: string,
  network: string,
  mint: string,
  except: string | undefined,
  release: () => Promise<{ released: boolean; symbol: string }>,
): Promise<{ released: boolean; keptForOtherGrid?: true }> {
  if (await gridHolds(wallet, mint, except))
    return { released: false, keptForOtherGrid: true };
  const released = await release();
  // An Auto Grid opening of the same token armed in the meantime (its rule
  // is written before it keeps its token, which it found still listed):
  // the token goes back on the list, never left for a sale.
  if (released.released && (await gridHolds(wallet, mint, except))) {
    await keepGridToken(wallet, network, mint, released.symbol);
    return { released: false, keptForOtherGrid: true };
  }
  return { released: released.released };
}

/** The token of an Auto Grid on the wallet's "🔒 Não vender"
 * list (atomic, as the opening's): put back for a grid that holds it, kept
 * when one ends without releasing it or is archived with its closed
 * position. Past the owner's limit of tokens too: a full list never leaves
 * it out. Already there: nothing is written. Throws when the list cannot
 * be read or written. */
export async function keepGridToken(
  wallet: string,
  network: string,
  mint: string,
  symbol?: string,
) {
  await changeKeepList(wallet, network, (list) => {
    if (list.some((token) => token.mint === mint)) return undefined;
    const change = keepToken(list, { mint, symbol });
    if (change.ok) return change.list;
    return change.reason === "full"
      ? [...list, { mint, symbol: keepSymbol(symbol, mint) }]
      : undefined;
  });
}

/** Ending an Auto Grid, the owner chose to let its token be sold again:
 * it leaves the wallet's "🔒 Não vender" list. Not there: nothing to do.
 * `said`: the audit of another way out (an opening that never created its
 * position). */
export async function releaseAutoGridToken(
  wallet: string,
  network: string,
  mint: string,
  grid?: Parameters<typeof gridName>[0],
  said?: {
    message: (symbol: string) => string;
    operation?: string;
    position?: string;
  },
) {
  let symbol = mint.slice(0, 4);
  const { written } = await changeKeepList(wallet, network, (tokens) => {
    const change = releaseToken(tokens, mint);
    if (!change.ok) return undefined;
    symbol = change.symbol;
    return change.list;
  });
  if (!written) return { released: false, symbol };
  await appendAudit({
    wallet,
    category: "automation",
    level: "info",
    ...(said?.operation ? { operation: said.operation } : {}),
    ...(said?.position ? { position: said.position } : {}),
    message: said
      ? said.message(symbol)
      : `${gridName(grid)} encerrado: ${symbol} liberado para venda (saiu da lista 🔒).`,
  }).catch(() => undefined);
  return { released: true, symbol };
}

/** The mark that this opening put its token on the 🔒 list
 * (`keptByOpening`), written on the stored operation (compare-and-swap).
 * False when it could not be written: the token then stays on the list
 * after an opening that fails, as before this mark (kept, never sold). */
async function markKeptByOpening(id: string, wallet: string, mint: string) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const op = await get<Operation>("operation", id, wallet);
    if (!op) return false;
    if (op.keptByOpening === mint) return true;
    if (
      await replace("operation", id, wallet, op, {
        ...op,
        keptByOpening: mint,
      })
    )
      return true;
  }
  return false;
}
/** An Auto Grid opening that ended without its position (the
 * caller's `proof`, checked again on the stored operation, once the
 * opening's own follower is gone): the token it put on the 🔒 list leaves
 * it, unless a live Auto Grid of the wallet holds it: then that
 * one's end decides, as for any other (endAutoGrid). Only a token this
 * opening added (`keptByOpening`): one the owner had marked before it is
 * never touched. The mark is taken off the operation first, by
 * compare-and-swap: one call decides, a second finds nothing, and a stop in
 * between leaves the token kept (never sold), not released twice. */
export async function releaseOpeningKeptToken(
  id: string,
  wallet: string,
  proof: (op: Operation) => boolean,
) {
  const taken = await takeKeptByOpening(id, wallet, proof);
  if (!taken) return { released: false };
  const { op, mint } = taken;
  const name = gridName(
    op.input.autoGrid ? { settings: op.input.autoGrid } : undefined,
  );
  return releaseUnlessHeld(wallet, op.network, mint, undefined, () =>
    releaseAutoGridToken(wallet, op.network, mint, undefined, {
      message: (symbol) =>
        `${name}: a abertura não criou a posição e ${symbol} saiu da lista 🔒 (foi ela que o marcou).`,
      operation: op.id,
      position: op.input.position,
    }),
  );
}
/** The `keptByOpening` mark taken off the stored operation (compare-and-
 * swap) while `proof` holds on it: the operation as it was and the mint the
 * mark named; undefined when there is none (or the proof fails). */
async function takeKeptByOpening(
  id: string,
  wallet: string,
  proof: (op: Operation) => boolean = () => true,
) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const op = await get<Operation>("operation", id, wallet);
    const mint = op?.keptByOpening;
    if (!op || !mint || !proof(op)) return undefined;
    const rest = { ...op };
    delete rest.keptByOpening;
    if (await replace("operation", id, wallet, op, rest)) return { op, mint };
  }
  return undefined;
}

/** 3.7: before the opening of an Auto Grid is sent, its token joins the
 * wallet's "🔒 Não vender" list, which the sweep, the Zap Out and the sale
 * after a claim respect. A list that cannot be read, or is full, refuses
 * the opening: never an Auto Grid whose token another routine could sell.
 * When this opening is the one that added it (it was not listed), the
 * operation says so (`keptByOpening`), still before the send: an opening
 * that ends without its position takes it out again
 * (releaseOpeningKeptToken). */
export async function keepAutoGridToken(op: Operation) {
  if (op.input.action !== "open" || !op.input.autoGrid) return;
  const name = gridName({ settings: op.input.autoGrid });
  const mintX = String(op.details.tokenX ?? ""),
    mintY = String(op.details.tokenY ?? "");
  const dollar = op.quote === "USDC" || op.input.quote === "USDC";
  const solFirst = !dollar && mintX === SOL && mintY !== SOL;
  const tokenX = solFirst ? mintY : mintX,
    tokenY = solFirst ? mintX : mintY;
  if (tokenY !== (dollar ? USDC_MINT : SOL) || !tokenX)
    throw new Error(
      `O ${name} exige uma pool TOKEN-${dollar ? "USDC" : "SOL"}${dollar ? "" : " ou SOL-TOKEN"}.`,
    );
  const { written, symbol } = await addGridToken(
    op.wallet,
    op.network,
    tokenX,
    solFirst ? op.details.symbolY : op.details.symbolX,
    `abrir o ${name}`,
    "Nada foi enviado.",
  );
  if (!written) return;
  // Not written (the store refused it four times): the token stays listed
  // whatever the opening does, as it always did.
  const marked =
    (await markKeptByOpening(op.id, op.wallet, tokenX).catch((error) =>
      logSwallowed("auto-grid-guard:keepAutoGridToken", error),
    )) === true;
  await appendAudit({
    wallet: op.wallet,
    category: "automation",
    level: "info",
    position: op.input.position,
    operation: op.id,
    message: `${name}: ${symbol} marcado para não vender (🔒) antes da abertura.`,
    ...(marked ? {} : { data: { keptByOpening: false } }),
  }).catch(() => undefined);
}
/** The grid's token onto the wallet's 🔒 list, atomically (changeKeepList):
 * another opening or a tap in the bot at the same moment never drops this
 * token, nor this one theirs. Already listed, or an always-protected mint (a
 * stablecoin, never sold by the bot): nothing written. Throws when the list
 * is full (`doing`: what the owner must free a token for) or cannot be
 * written (`nothing`: what was not done). */
async function addGridToken(
  wallet: string,
  network: string,
  mint: string,
  symbolHint: unknown,
  doing: string,
  nothing: string,
) {
  let refused: string | undefined;
  let symbol = mint.slice(0, 4);
  const { written } = await changeKeepList(wallet, network, (list) => {
    refused = undefined;
    if (list.some((token) => token.mint === mint)) return undefined;
    const change = keepToken(list, { mint, symbol: symbolHint });
    if (!change.ok) {
      if (change.reason !== "protected") refused = change.reason;
      return undefined;
    }
    symbol = change.symbol;
    return change.list;
  });
  if (refused)
    throw new Error(
      refused === "full"
        ? `A lista 🔒 Não vender está cheia (30 tokens). Libere um token no bot (⚙️ Ajustes → 🧹 Varredura automática) antes de ${doing}.`
        : `Não foi possível marcar o token para não vender. ${nothing}`,
    );
  return { written, symbol };
}

/** "Ativar Auto Grid" on a position that already exists (range-follow
 * enableAutoGrid): its token joins the 🔒 list exactly as an opening's
 * (keepAutoGridToken), before the rule is written, so no sweep, Zap Out or
 * sale after a claim ever sells it under the grid. True when this activation
 * added it (it was not listed): a rule that is then not written takes it
 * out again (releaseActivationToken). Throws, with nothing written, when the
 * list is full or cannot be written. */
export async function keepActivationToken(
  wallet: string,
  network: string,
  mint: string,
  position: string,
  symbol?: string,
) {
  const kept = await addGridToken(
    wallet,
    network,
    mint,
    symbol,
    "ativar o Auto Grid",
    "Nada foi ativado.",
  );
  if (kept.written)
    await appendAudit({
      wallet,
      category: "automation",
      level: "info",
      position,
      message: `Auto Grid: ${kept.symbol} marcado para não vender (🔒) antes da ativação.`,
    }).catch(() => undefined);
  return kept.written;
}
/** The activation that put `mint` on the 🔒 list did not write its rule: the
 * token leaves the list again, unless a live Auto Grid of the wallet holds it
 * (this position's own included: a concurrent activation that won). */
export async function releaseActivationToken(
  wallet: string,
  network: string,
  mint: string,
  position: string,
) {
  return releaseUnlessHeld(wallet, network, mint, undefined, () =>
    releaseAutoGridToken(wallet, network, mint, undefined, {
      message: (symbol) =>
        `Auto Grid: a ativação não foi gravada e ${symbol} saiu da lista 🔒 (foi ela que o marcou).`,
      position,
    }),
  );
}


const USDC_ONLY_GRID =
  "Nas pools em dólar (USDC) só valem abrir Auto Grid ou posição comum, adicionar USDC a uma posição e sacar ou fechar a posição.";
/** Every refusal of the dollar world, by reason (pt-BR). */
export const USDC_REFUSALS = {
  swap: `Swap não vale para pools em dólar (USDC). ${USDC_ONLY_GRID}`,
  createPool: `Criar pool não vale para pools em dólar (USDC). ${USDC_ONLY_GRID}`,
  burn: `Queima de poeira não vale para pools em dólar (USDC). ${USDC_ONLY_GRID}`,
  sale: `Vender o token (Zap Out, coletar e vender) das pools em dólar (USDC) está desligado: ligue a venda em USDC nas configurações (fica em teste: começar com 5 a 10 dólares). ${USDC_ONLY_GRID}`,
  exitRule: `A saída de um TP/SL nas pools em dólar (USDC) é só o fechamento completo da posição com a venda em USDC. Nada foi feito. ${USDC_ONLY_GRID}`,
  exitLinked: `Esta saída não pertence a um TP/SL ativo desta posição em dólar (USDC). Nada foi alterado.`,
  feesAbove: `Taxas ao sair por cima não valem para pools em dólar (USDC). ${USDC_ONLY_GRID}`,
  add: `Nas pools em dólar (USDC) adicionar liquidez é só um depósito de USDC na faixa da própria posição, feito por você (não pelo Auto Grid). ${USDC_ONLY_GRID}`,
  plainOpen: `A posição comum nas pools em dólar (USDC) abre só com os tokens da carteira, sem acompanhar a faixa. ${USDC_ONLY_GRID}`,
  ownerRange: `Mover ou redistribuir a faixa à mão não vale para pools em dólar (USDC): só o próprio Auto Grid refaz a faixa. ${USDC_ONLY_GRID}`,
  follower: `O acompanhamento comum da faixa não vale para pools em dólar (USDC). ${USDC_ONLY_GRID}`,
  linked: `Esta operação não pertence a um Auto Grid ativo desta posição em dólar (USDC). Nada foi alterado.`,
  strategy: `Esta estratégia não está liberada para as pools em dólar (USDC). Ajuste as estratégias liberadas nas configurações.`,
  tokenX: `Nas pools em dólar (USDC) o Auto Grid e o adicionar são só em USDC, abaixo do preço atual. Deixe o token em zero.`,
  tokenValue: `Não consegui avaliar em dólar (USDC) o token desta pool para conferir o seu limite. Nada foi aberto.`,
  decimals: `A pool em dólar (USDC) não tem 6 casas decimais no ativo de cotação. Nada foi aberto.`,
  other: `Esta operação não vale para pools em dólar (USDC). ${USDC_ONLY_GRID}`,
  tpslArm: `TP/SL em posição em dólar (USDC) está desligado: ligue a venda em USDC nas configurações (fica em teste: começar com 5 a 10 dólares). Nada foi armado.`,
  tpslOpening: `Nas pools em dólar (USDC) o TP/SL não é armado na abertura: abra a posição e arme o TP/SL depois, na própria posição. Nada foi aberto.`,
  stablePrice: `O token desta pool está cotado perto de US$ 1 (entre US$ 0.97 e US$ 1.03): parece uma moeda estável, e o mundo em dólar (USDC) não abre novas posições assim. Nada foi aberto.`,
} as const;
const refuse = (message: string): never => {
  throw new RefusalError("limit", message);
};

/** The world of an operation INPUT from its own mints (`tokenX`/`tokenY`):
 * `undefined` when it carries no pair (the pool is read later) or the pair
 * belongs to no world. */
export const inputQuote = (
  input: Pick<OperationInput, "tokenX" | "tokenY">,
): Quote | undefined =>
  input.tokenX && input.tokenY ? quoteStrictOfPool(input) : undefined;

/** A pure withdrawal asked by the owner: nothing but taking the liquidity
 * out (the token goes to the wallet and stays there). Never held back by the
 * dollar-world switches: a position that exists must always be able to leave
 * (token out of the wallet's reach is the worst outcome). */
function isOwnerWithdrawal(input: OperationInput) {
  return (
    ["close", "remove", "claim"].includes(input.action) && !input.followRuleId
  );
}

export function assertUsdcInputAllowed(
  input: OperationInput,
  source: EnvSource = process.env,
): void {
  // The Auto Grid dual has its own rules in this world (and its own switch):
  // auto-grid-dual-guard.ts. Nothing below changes for any other input.
  if (input.autoGridDual) return assertUsdcDualAllowed(input, source);
  // A block of the dual's own rebalance in blocks: the dual's rules too.
  if (input.reshapeBlock?.dualRule !== undefined)
    return assertUsdcDualBlockAllowed(input, source);
  // Shapes that are never allowed, whatever the switches say.
  if (
    input.action === "swap" ||
    input.inputMint ||
    input.outputMint ||
    input.swapAmount !== undefined
  )
    refuse(USDC_REFUSALS.swap);
  if (input.action === "create-pool") refuse(USDC_REFUSALS.createPool);
  if (input.action === "burn" || input.burnMints?.length)
    refuse(USDC_REFUSALS.burn);
  // A TP/SL rule's own exit: a full close with the sale, linked to its rule
  // (`assertUsdcExitLink`, which also needs the rule to exist). It does NOT
  // need the `sell` switch: arming the rule did, and a rule that is armed
  // keeps protecting its position even if the switch is turned off later (a
  // protective sale is never stopped by a setting changed after it was
  // armed). To stop one, the owner turns that rule off.
  const ruleExit =
    !!input.exitRuleId && input.action === "close" && !!input.zapOut;
  if (input.exitRuleId && !ruleExit) refuse(USDC_REFUSALS.exitRule);
  if (input.exitTrigger) refuse(USDC_REFUSALS.tpslOpening);
  if (input.zapOut) {
    // A sale rides only on a full close or on "Coletar + vender", never on a
    // follower's own operation; the `sell` switch, a TP/SL rule's own exit
    // or the owner's explicit emergency command decide the rest.
    if (!["close", "claim"].includes(input.action) || input.followRuleId)
      refuse(USDC_REFUSALS.sale);
    if (
      !ruleExit &&
      !(input.usdcEmergency === true && input.action === "close") &&
      !usdcWorldState(source).sell
    )
      refuse(USDC_REFUSALS.sale);
  }
  if (input.feesAbove) refuse(USDC_REFUSALS.feesAbove);
  // An add is the owner's own deposit of USDC (below the price) into the
  // position's range: never the follower's, never carrying a new strategy.
  if (input.action === "add" && (input.followRuleId || !input.position))
    refuse(USDC_REFUSALS.add);
  if (input.manualReposition) refuse(USDC_REFUSALS.ownerRange);
  if (
    (input.action === "reshape" || input.action === "reposition") &&
    !input.followRuleId
  )
    refuse(USDC_REFUSALS.ownerRange);
  if (input.action === "open") {
    if (input.followRuleId) refuse(USDC_REFUSALS.other);
    // A plain position with both tokens (owner 12/12): the owner's own
    // deposit, nothing automatic rides on it (no follower; a TP/SL is armed
    // later, on the position, like any dollar position).
    if (!input.autoGrid && (input.followRange || input.followLimits))
      refuse(USDC_REFUSALS.plainOpen);
    if (input.followTrigger) refuse(USDC_REFUSALS.follower);
  } else if (input.autoGrid || input.followRange || input.followTrigger) {
    refuse(USDC_REFUSALS.other);
  }
  if (isOwnerWithdrawal(input)) return;
  // A ceiling in SOL would be silently ignored in the dollar world.
  assertLimitsMatchQuote(input.followLimits, "USDC");
  if (
    !["open", "add", "reshape", "reposition", "close", "claim"].includes(
      input.action,
    )
  )
    refuse(USDC_REFUSALS.other);
  // The world and its grid switch (the owner's pt-BR texts).
  assertUsdcWorldEnabled("grid", source);
  if (input.action === "open" && input.autoGrid) {
    if (!usdcWorldState(source).strategies.includes("autogrid"))
      refuse(USDC_REFUSALS.strategy);
  }
  // An Auto Grid and an add take only USDC (below the price): the token side
  // stays zero. A plain position takes both tokens, from the wallet (swaps
  // stay refused above).
  if (
    ((input.action === "open" && input.autoGrid) || input.action === "add") &&
    input.amountX !== undefined &&
    !/^0*(\.0*)?$/.test(input.amountX)
  )
    refuse(USDC_REFUSALS.tokenX);
}

/** The follower's own linked operation (`followRuleId`) belongs to a live
 * Auto Grid rule of this wallet, in the dollar world, on this very
 * position and pool. Nothing else may carry the link. */
export async function assertUsdcFollowerLink(
  input: OperationInput,
  wallet: string,
): Promise<void> {
  if (!input.followRuleId) return;
  const rule = await get<RangeFollowRule>(
    "range-follow",
    input.followRuleId,
    wallet,
  );
  if (
    !rule?.grid ||
    rule.endedAt ||
    ruleQuote(rule) !== "USDC" ||
    (input.position && rule.position !== input.position) ||
    (input.pool && rule.pool !== input.pool)
  )
    refuse(USDC_REFUSALS.linked);
}

/** The exit of a TP/SL rule (`exitRuleId`) on a dollar-world pool belongs to a
 * rule of this wallet that exists, is a dollar rule (its mark, or its pool's
 * mints) and names this very position and pool. Nothing else may carry the
 * link. Not a switch check: see the comment in `assertUsdcInputAllowed`. */
export async function assertUsdcExitLink(
  input: OperationInput,
  wallet: string,
): Promise<void> {
  if (!input.exitRuleId) return;
  const rule = await get<PositionExitRule>(
    "position-exit",
    input.exitRuleId,
    wallet,
  );
  if (
    !rule ||
    rule.endedAt ||
    rule.quote !== "USDC" ||
    rule.config?.unit !== "usd" ||
    (input.position && rule.position !== input.position) ||
    (input.pool && rule.pool !== input.pool)
  )
    refuse(USDC_REFUSALS.exitLinked);
}

export function assertNoUsdcExitArming(
  pool: QuotePoolLike,
  source: EnvSource = process.env,
): void {
  if (quoteOfPool(pool) === "USDC" && !usdcWorldState(source).sell)
    refuse(USDC_REFUSALS.tpslArm);
}

/** The same for an opening that carries an exit rule to arm: its stored mark
 * or its own pool mints (`details`, else the input's pair) say dollars. Always
 * refused (the `sell` switch does not change it): the dollar world opens only
 * Auto Grid, which carry no TP/SL; a TP/SL is armed later, on the
 * position (`assertNoUsdcExitArming`). */
export function assertNoUsdcExitArmingFor(op: {
  quote?: Quote;
  input: Pick<OperationInput, "tokenX" | "tokenY"> & { quote?: Quote };
  details?: Record<string, unknown>;
}): void {
  if (
    (op.quote ?? op.input.quote) === "USDC" ||
    derivedOperationQuote(op) === "USDC"
  )
    refuse(USDC_REFUSALS.tpslOpening);
}

export function assertUsdcAdmission(
  input: Pick<OperationInput, "action" | "quote">,
  pool: QuotePoolLike,
): void {
  if (input.action !== "open" || input.quote !== undefined) return;
  if (quoteStrictOfPool(pool, { admitting: true }) === undefined)
    refuse(USDC_REFUSALS.stablePrice);
}

/** Entry check of `createOperation`, BEFORE any pool is read: an input that
 * carries its pair and says it belongs to the dollar world gets the dollar
 * rules; a stored `quote` that its own pair contradicts is refused. Inputs
 * with no pair (close, claim... by pool address) are judged after the pool
 * is read (`assertUsdcOperationInput`). SOL-world and no-world inputs: no-op
 * (their behaviour is today's). */
export async function assertUsdcInputPreflight(
  input: OperationInput,
  wallet: string,
  source: EnvSource = process.env,
): Promise<void> {
  const derived = inputQuote(input);
  if (input.quote !== undefined && derived !== undefined)
    assertStoredQuoteMatches(input.quote, derived, "a operação");
  if (derived !== "USDC") return;
  assertUsdcInputAllowed(input, source);
  await assertUsdcFollowerLink(input, wallet);
}

/** What a best-effort read of the wallet's open positions gives back for the
 * total cap: the positions of the dollar world with their current value in
 * US$ (the position read's `valueUsd`). `undefined` = not available. */
export type UsdcPositionsReader = (wallet: string) => Promise<
  | readonly {
      address: string;
      quote?: Quote;
      pool?: QuotePoolLike;
      valueUsd?: number;
    }[]
  | undefined
>;
/** The wallet's portfolio (cached up to a minute), bounded to a few seconds:
 * `undefined` on a timeout. May throw (the caller handles it). */
async function boundedPortfolioPositions(wallet: string) {
  const { portfolio } = await import("./meteora");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      portfolio(wallet, true, { maxAgeMs: 60_000 }).then((p) => p.positions),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 4_000);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
/** The default reader: any failure or timeout is `undefined`, the cap then
 * rests on the deposited sums alone, and nothing here ever throws. */
export const readUsdcPositions: UsdcPositionsReader = async (wallet) => {
  let read: Awaited<ReturnType<UsdcPositionsReader>>;
  await boundedPortfolioPositions(wallet)
    .then((positions) => {
      read = positions;
    })
    .catch((error) => logSwallowed("auto-grid-guard:readUsdcPositions", error));
  return read;
};

/** The USDC opening's money checks, in US$ (USDC counts as US$ 1: no price
 * is read, the amount IS the dollar value): the amount is positive and, only
 * when the owner chose those OPTIONAL caps, within the per-opening cap and the
 * total cap (what is already committed in the dollar world plus this opening).
 * With no total cap the exposure is not even read. `exceptOperation`: the
 * opening being sent, whose own (already armed) rule is not counted twice.
 * `positions`: at SUBMIT time the open positions' current value joins the sum
 * (best effort, never throws; `readUsdcPositions`); at plan time the cheap
 * deposited sums are enough. */
export async function assertUsdcOpenLimits(
  amountY: string | undefined,
  wallet: string,
  exceptOperation?: string,
  state: UsdcWorldState = usdcWorldState(),
  options: {
    positions?: UsdcPositionsReader;
    /** An add to a position: the same amount rules and optional caps (the
     * position's own rule is already in the exposure). Absent: an opening. */
    action?: "open" | "add";
    /** A plain position's token side and the pool price (USDC per token)
     * it is valued at: it counts in the amount and the caps too. */
    token?: { amountX?: string; price?: number };
  } = {},
): Promise<void> {
  const amountUsd =
    Number(fromQuoteAtomic("USDC", toQuoteAtomic("USDC", amountY || "0"))) +
    tokenSideUsd(options.token?.amountX, options.token?.price);
  assertUsdcOpenAmount(amountUsd, state.maxOpenUsd, options.action);
  if (state.maxTotalUsd === undefined) return;
  assertUsdcTotal(
    await usdcExposureUsd(wallet, exceptOperation, options.positions),
    amountUsd,
    state.maxTotalUsd,
  );
}

/** A plain position in a dollar pool (owner 12/12): an opening that is
 * neither an Auto Grid nor an Auto Grid dual. Only it deposits the token
 * as the owner's own, valued at the pool price for the optional caps. */
export const isPlainDollarOpen = (
  input: Pick<OperationInput, "action" | "autoGrid" | "autoGridDual">,
) => input.action === "open" && !input.autoGrid && !input.autoGridDual;

/** A plain dollar position's token side in US$ at the pool price (USDC per
 * token): 0 with no token; refused when there is a token but no usable price
 * (the caps could not be judged). */
export function tokenSideUsd(amountX?: string, price?: number): number {
  const amount = Number(amountX?.trim() || 0);
  // A malformed amount is never counted as US$ 0.
  if (!Number.isFinite(amount)) refuse(USDC_REFUSALS.tokenValue);
  if (!(amount > 0)) return 0;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0)
    refuse(USDC_REFUSALS.tokenValue);
  return amount * price!;
}

/** The OPTIONAL total cap at REVIEW time (the Telegram opening review): the
 * same deposited-sum exposure the engine plan uses (no positions read). No cap
 * configured (`undefined`): nothing to check, nothing read. Over the cap:
 * refuses ("limit"). The exposure cannot be read: fail-soft, a warning line to
 * show instead of blocking (the engine still enforces at the plan and at the
 * submit). */
export async function usdcTotalAtReview(
  amountUsd: number,
  wallet: string,
  maxTotalUsd: number | undefined,
  exposure: typeof usdcExposureUsd = usdcExposureUsd,
): Promise<{ warning?: string }> {
  if (maxTotalUsd === undefined) return {};
  const existing = await exposure(wallet).catch((error) =>
    logSwallowed("auto-grid-guard:usdcTotalAtReview", error),
  );
  if (existing === undefined)
    return {
      warning:
        "⚠️ Não consegui conferir o limite total em dólar agora; o motor confere de novo ao planejar.",
    };
  assertUsdcTotal(existing, amountUsd, maxTotalUsd);
  return {};
}

/** The recheck of a dollar-world opening at SUBMIT / arming time (the plan was
 * made earlier, maybe with the switches or the cap different, and other plans
 * may have been made before this one was armed, all seeing the same empty
 * book): the world and its grid switch are still on, the strategy is allowed,
 * the opening is within the optional per-opening cap and total cap (when the
 * owner chose them), counting what the other openings and grids hold NOW. Only for an opening whose first
 * transaction has not been signed: one already underway is only followed
 * (reconciled), never blocked here. SOL openings and every other action:
 * a no-op. */
export async function assertUsdcOpeningAtSubmit(
  op: Pick<Operation, "id" | "quote" | "input" | "steps" | "details">,
  wallet: string,
  source: EnvSource = process.env,
  positions: UsdcPositionsReader = readUsdcPositions,
): Promise<void> {
  if (op.input.action !== "open" && op.input.action !== "add") return;
  if ((op.quote ?? op.input.quote) !== "USDC") return;
  if (op.steps.some((step) => step.signature)) return;
  assertUsdcInputAllowed(op.input, source);
  // A dual of a single token with no USDC: no dollars to judge.
  if (dualOpensWithoutQuote(op.input)) return;
  // An add is not counted twice nor skipped: the position's own rule is in
  // the exposure already (no `exceptOperation`, which would drop it).
  await assertUsdcOpenLimits(
    op.input.amountY,
    wallet,
    op.input.action === "open" ? op.id : undefined,
    usdcWorldState(source),
    {
      positions,
      action: op.input.action,
      // A plain position's token, at the price its plan was made with.
      ...(isPlainDollarOpen(op.input)
        ? {
            token: {
              amountX: op.input.amountX,
              price: Number(op.details?.price),
            },
          }
        : {}),
    },
  );
}

export async function usdcExposureUsd(
  wallet: string,
  exceptOperation?: string,
  positions?: UsdcPositionsReader,
): Promise<number> {
  const usdOf = (atomic: unknown) =>
    typeof atomic === "string" && /^\d+$/.test(atomic)
      ? Number(fromQuoteAtomic("USDC", quoteAtomic("USDC", atomic)))
      : 0;
  // A plain position's token counts at its plan's price (0 when unknown:
  // the position read below still values it).
  const depositOf = (op?: Operation | null) =>
    op && !op.cancelledAt && op.status !== "failed"
      ? (Number(op.input.amountY ?? 0) || 0) +
        (isPlainDollarOpen(op.input)
          ? (Number(op.input.amountX ?? 0) || 0) *
            (Number(op.details?.price) || 0)
          : 0)
      : 0;
  // Per position, so a position read below never counts it twice.
  const byPosition = new Map<string, number>();
  const counted = new Set<string>();
  const except = exceptOperation
    ? await get<Operation>("operation", exceptOperation, wallet)
    : null;
  const skipPositions = new Set<string>(
    except?.input.position ? [except.input.position] : [],
  );
  for (const rule of await list<RangeFollowRule>("range-follow", wallet)) {
    if (rule.endedAt || ruleQuote(rule) !== "USDC") continue;
    if (exceptOperation && rule.openingOperation === exceptOperation) {
      skipPositions.add(rule.position);
      continue;
    }
    if (rule.openingOperation) counted.add(rule.openingOperation);
    const opening = rule.openingOperation
      ? await get<Operation>("operation", rule.openingOperation, wallet)
      : null;
    const usd = Math.max(
      depositOf(opening),
      usdOf(rule.grid?.cycle?.startSol),
      // Neither known (an opening long gone): the recorded liquidity is all
      // there is to go by.
      0,
    );
    byPosition.set(rule.position, usd || usdOf(rule.amountY));
  }
  let total = 0;
  for (const operation of await list<Operation>("operation", wallet)) {
    if (
      operation.id === exceptOperation ||
      counted.has(operation.id) ||
      operation.input.action !== "open" ||
      (operation.quote ?? operation.input.quote) !== "USDC" ||
      operation.status !== "executing" ||
      operation.cancelledAt
    )
      continue;
    // Reserved: sent (or being), no rule carries it yet.
    total += depositOf(operation);
    if (operation.input.position) skipPositions.add(operation.input.position);
  }
  let read: Awaited<ReturnType<UsdcPositionsReader>>;
  if (positions)
    await Promise.resolve()
      .then(() => positions(wallet))
      .then((result) => {
        read = result;
      })
      .catch((error) => logSwallowed("auto-grid-guard:usdcExposureUsd", error));
  for (const position of read ?? []) {
    const dollar =
      position.quote === "USDC" ||
      (position.pool !== undefined && quoteOfPool(position.pool) === "USDC");
    const value = position.valueUsd;
    if (
      !dollar ||
      skipPositions.has(position.address) ||
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value <= 0
    )
      continue;
    byPosition.set(
      position.address,
      Math.max(byPosition.get(position.address) ?? 0, value),
    );
  }
  for (const usd of byPosition.values()) total += usd;
  return total;
}

/** The decimals of the pool's quote token (token_y) are the quote's: 6 for
 * USDC. Anything else is refused: the amounts would be read wrong. */
export function assertQuoteDecimals(quote: Quote, yDecimals: number): void {
  if (yDecimals !== QUOTE_DECIMALS[quote]) refuse(USDC_REFUSALS.decimals);
}

/** The world an operation's own mints say it belongs to: the pool's mints
 * read at build time (`details`), else the input's pair; with the symbol the
 * build saw, so the same record always derives the same world. NEVER the
 * price: the token's price moves across the stable band and the world of an
 * operation (and of its retries) must not follow it. */
export function derivedOperationQuote(op: {
  input: Pick<OperationInput, "tokenX" | "tokenY"> & {
    action?: string;
    quote?: Quote;
    outputMint?: string;
  };
  details?: Record<string, unknown>;
}): Quote {
  // A swap has no pool pair: it is a dollar-world sale exactly when the
  // server marked it AND it pays USDC (quoteSwap refuses the mark otherwise);
  // an unmarked swap, into USDC or anything else, is the SOL world's, as ever.
  if (op.input.action === "swap")
    return op.input.quote === "USDC" && op.input.outputMint === USDC_MINT
      ? "USDC"
      : "SOL";
  const d = op.details ?? {};
  const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return quoteOfPool({
    tokenX: text(d.tokenX) ?? op.input.tokenX,
    tokenY: text(d.tokenY) ?? op.input.tokenY,
    symbolX: text(d.symbolX),
  });
}

/** A dollar-world sale: a swap of the pool's token INTO USDC, marked by the
 * server (`quote` on the operation and on its input; the public schema has no
 * such field). It is the one swap the dollar world has: its guards are the
 * ones of the sale that made it (the `sell` switch at the callers that start
 * it, the engine's explicit command, the Zap Out's own checks) and the swap
 * guard of the transaction itself. */
export const isDollarSaleSwap = (op: {
  quote?: Quote;
  input: Pick<OperationInput, "action" | "quote" | "outputMint">;
}) =>
  op.input.action === "swap" &&
  op.quote === "USDC" &&
  op.input.quote === "USDC" &&
  op.input.outputMint === USDC_MINT;

export function assertOperationQuote(op: {
  quote?: Quote;
  input: Pick<OperationInput, "tokenX" | "tokenY"> & { quote?: Quote };
  details?: Record<string, unknown>;
}): void {
  if (
    op.quote !== undefined &&
    op.input.quote !== undefined &&
    op.quote !== op.input.quote
  )
    assertStoredQuoteMatches(op.quote, op.input.quote, "a operação");
  assertStoredQuoteMatches(
    op.quote ?? op.input.quote,
    derivedOperationQuote(op),
    "a operação",
  );
}
