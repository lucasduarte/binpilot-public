import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type AccountInfo,
} from "@solana/web3.js";
import {
  ExtensionType,
  createBurnCheckedInstruction,
  createCloseAccountInstruction,
  getAssociatedTokenAddressSync,
  getExtensionTypes,
  getPausableConfig,
  getTransferFeeAmount,
  unpackAccount,
  unpackMint,
} from "@solana/spl-token";
import {
  BURN_GUARD_MAX_ITEMS,
  burnProgramId,
  type BurnLimitItem,
  type BurnProgram,
} from "./dust-burn-guard";
import { isSweepMint, sweepAlwaysProtected } from "./keep-mints";
import {
  SWEEP_DUST_LAMPORTS,
  SWEEP_KEPT_TEXT,
  type SweepEntry,
  type SweepHolding,
  type SweepQuoteResult,
} from "./wallet-sweep";


/** Accounts one review offers and one transaction burns and closes. Each
 * costs two account keys and two instructions (about 90 bytes of the 1232 a
 * transaction has, so eleven would fit); eight leaves room for both token
 * programs and keeps the bot's screen readable. The rest waits for another
 * review. */
export const DUST_BURN_MAX = BURN_GUARD_MAX_ITEMS;
/** Compute units asked for: Token-2022 with extensions burns and closes
 * well under this per account. */
export const DUST_BURN_UNITS_BASE = 5_000;
export const DUST_BURN_UNITS_PER_ITEM = 40_000;
/** A burn plan is signed right after it is built or not at all. */
export const DUST_BURN_TTL_MS = 60_000;

/** What the review offers to burn: a dust row of the sweep's plan. */
export type BurnCandidate = {
  mint: string;
  account: string;
  program: BurnProgram;
  amountAtomic: string;
  decimals: number;
  /** Estimated SOL value at the review (lamports), below the dust limit. */
  valueLamports: string;
  /** Where that value comes from: a fresh price, or a sale quote of the
   * whole balance (a token the price source does not price). */
  valueSource: "price" | "quote";
  /** Lamports the account holds: what closing it returns. */
  rentLamports?: number;
};
const ATOMIC = /^\d+$/;
/** The dust rows of a reviewed plan that may be offered, in the plan's
 * order, up to the limit; `later`: how many more wait for another review;
 * `unpriced`: how many are left out for having neither a recent price nor
 * a quote (the review says so: they would otherwise just not be there).
 * Only "dust" is ever offered: a protected, marked, in-use, frozen,
 * routeless or unquoted token has another status and never gets here. */
export function burnCandidates(
  entries: readonly SweepEntry[],
  holdings: readonly SweepHolding[],
  limits: {
    /** Price-impact limit of the sweep's sales: a quote past it does not
     * prove a value. */
    maxPriceImpactBps: number;
    /** Mint → SOL value (lamports) from prices proven recent; a token
     * called dust by a price that is not here is not offered. */
    freshEstimates: Readonly<Record<string, string | undefined>>;
    /** Base, quote and reward mints of the wallet's open positions. */
    positionMints?: ReadonlySet<string>;
    max?: number;
  },
) {
  const byMint = new Map(holdings.map((holding) => [holding.mint, holding]));
  const offered: BurnCandidate[] = [];
  let later = 0;
  let unpriced = 0;
  for (const entry of entries) {
    if (entry.status !== "dust") continue;
    const holding = byMint.get(entry.mint);
    if (
      !holding ||
      holding.account !== entry.account ||
      holding.amountAtomic !== entry.amountAtomic ||
      holding.frozen ||
      sweepAlwaysProtected(entry.mint) ||
      limits.positionMints?.has(entry.mint)
    )
      continue;
    // The same proof of value the burn itself asks for (burnValue).
    const value = burnValue({
      estimateLamports: limits.freshEstimates[entry.mint],
      ...(entry.valueSource === "quote" &&
      entry.valueLamports !== undefined &&
      entry.priceImpactPercent !== undefined
        ? {
            quote: {
              ok: true,
              expectedOutputAtomic: entry.valueLamports,
              minimumOutputAtomic: entry.minimumLamports ?? "0",
              priceImpactPercent: entry.priceImpactPercent,
            },
          }
        : {}),
      maxPriceImpactBps: limits.maxPriceImpactBps,
    });
    if (!value.ok) {
      if (value.reason === BURN_NO_VALUE_REASON) unpriced++;
      continue;
    }
    if (
      offered.length >= Math.min(limits.max ?? DUST_BURN_MAX, DUST_BURN_MAX)
    ) {
      later++;
      continue;
    }
    offered.push({
      mint: entry.mint,
      account: entry.account,
      program: holding.program,
      amountAtomic: entry.amountAtomic,
      decimals: entry.decimals,
      valueLamports: value.valueLamports,
      valueSource: value.source,
      ...(holding.rentLamports !== undefined
        ? { rentLamports: holding.rentLamports }
        : {}),
    });
  }
  return { offered, later, unpriced };
}

export const BURN_NO_VALUE_REASON =
  "sem preço nem cotação agora: não dá para afirmar que é poeira";
const solText = (lamports: bigint) => {
  const digits = lamports.toString().padStart(10, "0");
  const fraction = digits.slice(-9).replace(/0+$/, "");
  return `${digits.slice(0, -9)}${fraction ? `.${fraction.slice(0, 6)}` : ""}`;
};
export const BURN_POSITION_REASON = "é token de uma posição aberta";
/** Base, quote and reward mints of open positions: a balance of one of
 * them in the wallet may be what a position is about to use or just paid,
 * whatever it is worth this minute. */
export function openPositionMints(
  positions: readonly {
    pool: { x: { mint: string }; y: { mint: string } };
    rewards?: readonly { mint: string }[];
  }[],
) {
  const mints = new Set<string>();
  for (const position of positions) {
    mints.add(position.pool.x.mint);
    mints.add(position.pool.y.mint);
    for (const reward of position.rewards ?? []) mints.add(reward.mint);
  }
  return mints;
}
export const BURN_POSITIONS_UNREAD_REASON =
  "não foi possível ler as posições abertas";
/** Is this balance dust NOW? The price source decides when it has a RECENT
 * price (the caller passes only prices proven recent: an old one is no
 * price); without one, a sale quote of the whole balance does, and only
 * within the sweep's price-impact limit (past it the quote says what a thin
 * route pays, not what the token is worth). With neither (no price and no
 * route, or the quote did not arrive) nothing says what the token is worth,
 * so it is NOT dust for burning: a token nobody prices may be worthless or
 * may only be unlisted, and burning cannot be undone. */
export function burnValue(input: {
  /** Estimate from a recent price (lamports); absent = no usable price. */
  estimateLamports?: string;
  /** Fresh quote, asked only when there is no price. */
  quote?: SweepQuoteResult;
  maxPriceImpactBps: number;
}):
  | { ok: true; valueLamports: string; source: "price" | "quote" }
  | { ok: false; reason: string } {
  const worth = (value: bigint) =>
    `deixou de ser poeira: vale ~${solText(value)} SOL agora`;
  const estimate = input.estimateLamports;
  if (estimate !== undefined && ATOMIC.test(estimate)) {
    const value = BigInt(estimate);
    if (value >= SWEEP_DUST_LAMPORTS)
      return { ok: false, reason: worth(value) };
    return { ok: true, valueLamports: value.toString(), source: "price" };
  }
  const quote = input.quote;
  if (quote?.ok && ATOMIC.test(quote.expectedOutputAtomic)) {
    const value = BigInt(quote.expectedOutputAtomic);
    if (value >= SWEEP_DUST_LAMPORTS)
      return { ok: false, reason: worth(value) };
    const impact = quote.priceImpactPercent;
    if (
      !Number.isFinite(impact) ||
      !Number.isFinite(input.maxPriceImpactBps) ||
      Math.abs(impact) * 100 > input.maxPriceImpactBps
    )
      return {
        ok: false,
        reason: Number.isFinite(impact)
          ? `sem preço, e a cotação tem impacto de ${Math.abs(impact)
              .toFixed(2)
              .replace(
                /\.?0+$/,
                "",
              )}% (acima do limite): o valor pode estar subestimado`
          : "sem preço, e a cotação não informou o impacto: o valor pode estar subestimado",
      };
    return { ok: true, valueLamports: value.toString(), source: "quote" };
  }
  return { ok: false, reason: BURN_NO_VALUE_REASON };
}

export const BURN_KEEP_UNREADABLE_REASON =
  "lista de tokens marcados ilegível, nada é queimado";
/** Why a marked token is not burned now, from what the wallet, the running
 * operations, the owner's list and the market say at this instant; a value
 * means "burn the whole balance read now". The same locks that keep a token
 * out of the sweep's sales keep it out of the burn. */
export function burnDecision(input: {
  mint: string;
  /** The wallet's balance of this mint as read now; absent = none. */
  holding: SweepHolding | undefined;
  /** Mint → why a running operation holds it (lockedMints). */
  locked: ReadonlyMap<string, string>;
  /** The owner's "🔒 Não vender" mints; null = the list is unreadable. */
  keep: ReadonlySet<string> | null;
  /** Base, quote and reward mints of the wallet's open positions; null =
   * the positions could not be read. */
  positionMints: ReadonlySet<string> | null;
  estimateLamports?: string;
  quote?: SweepQuoteResult;
  maxPriceImpactBps: number;
}):
  | {
      ok: true;
      holding: SweepHolding;
      valueLamports: string;
      source: "price" | "quote";
    }
  | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!isSweepMint(input.mint)) return no("mint inválido");
  if (sweepAlwaysProtected(input.mint))
    return no("protegido (SOL, USDC e USDT nunca são queimados)");
  if (input.keep === null) return no(BURN_KEEP_UNREADABLE_REASON);
  if (input.keep.has(input.mint)) return no(SWEEP_KEPT_TEXT);
  const lock = input.locked.get(input.mint);
  if (lock) return no(`em uso (${lock})`);
  if (input.positionMints === null) return no(BURN_POSITIONS_UNREAD_REASON);
  if (input.positionMints.has(input.mint)) return no(BURN_POSITION_REASON);
  const holding = input.holding;
  if (
    !holding ||
    holding.mint !== input.mint ||
    !ATOMIC.test(holding.amountAtomic) ||
    BigInt(holding.amountAtomic) <= 0n
  )
    return no("saldo não encontrado na carteira");
  if (holding.frozen) return no("conta congelada");
  if (holding.decimals === 0 && BigInt(holding.amountAtomic) === 1n)
    return no("parece um NFT (1 unidade, sem decimais)");
  const value = burnValue(input);
  if (!value.ok) return value;
  return {
    ok: true,
    holding,
    valueLamports: value.valueLamports,
    source: value.source,
  };
}

/** One account the transaction burns and closes, as read on chain. */
export type BurnItem = BurnLimitItem & {
  account: string;
  /** Lamports the account held: what its close returns to the wallet. */
  rentLamports: number;
};
/** Token-2022 account extensions that neither stop a burn nor a close. Any
 * other one (confidential balances, an extension newer than this list) is
 * refused: nothing here proves the account can be closed with it. */
const CLOSABLE_ACCOUNT_EXTENSIONS: ReadonlySet<number> = new Set([
  ExtensionType.ImmutableOwner,
  // Checked below: closable only with no withheld fee.
  ExtensionType.TransferFeeAmount,
  ExtensionType.MemoTransfer,
  ExtensionType.CpiGuard,
  ExtensionType.NonTransferableAccount,
  ExtensionType.TransferHookAccount,
  ExtensionType.PausableAccount,
]);
/** Token-2022 mint extensions this code knows: the ones that stop a burn
 * or make the value wrong are refused by name below, the others neither
 * stop a burn nor a close. Any other one (an extension newer than this
 * list) is refused, like an account's: nothing here says what it does. */
const KNOWN_MINT_EXTENSIONS: ReadonlySet<number> = new Set([
  ExtensionType.TransferFeeConfig,
  ExtensionType.MintCloseAuthority,
  ExtensionType.ConfidentialTransferMint,
  ExtensionType.DefaultAccountState,
  ExtensionType.NonTransferable,
  ExtensionType.InterestBearingConfig,
  ExtensionType.PermanentDelegate,
  ExtensionType.TransferHook,
  ExtensionType.MetadataPointer,
  ExtensionType.TokenMetadata,
  ExtensionType.GroupPointer,
  ExtensionType.TokenGroup,
  ExtensionType.GroupMemberPointer,
  ExtensionType.TokenGroupMember,
  ExtensionType.ScaledUiAmountConfig,
  ExtensionType.PausableConfig,
  ExtensionType.PermissionedBurn,
]);
/** The account and its mint as the chain has them now: the item to burn
 * (its whole balance) or why it is refused. Nothing is "tried": an account
 * the wallet does not own or cannot close, a frozen one, an NFT, a balance
 * that is not the one the value was judged on, and a Token-2022 extension
 * that stops the close (or that this code does not know, on the account or
 * on the mint) are refused with their reason. */
export function burnAccountCheck(input: {
  wallet: string;
  mint: string;
  program: BurnProgram;
  /** The balance the owner's value check was made on. */
  expectedAmountAtomic: string;
  account: AccountInfo<Buffer> | null;
  mintAccount: AccountInfo<Buffer> | null;
}): { ok: true; item: BurnItem } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!isSweepMint(input.mint)) return no("mint inválido");
  if (sweepAlwaysProtected(input.mint))
    return no("protegido (SOL, USDC e USDT nunca são queimados)");
  const programId = burnProgramId(input.program);
  let wallet: PublicKey, mintKey: PublicKey, address: PublicKey;
  try {
    wallet = new PublicKey(input.wallet);
    mintKey = new PublicKey(input.mint);
    address = getAssociatedTokenAddressSync(mintKey, wallet, true, programId);
  } catch {
    return no("endereço inválido");
  }
  if (!input.account) return no("conta não encontrada na rede");
  if (!input.mintAccount) return no("mint não encontrado na rede");
  if (
    !input.account.owner.equals(programId) ||
    !input.mintAccount.owner.equals(programId)
  )
    return no("conta de outro programa de token");
  let account, mint;
  try {
    account = unpackAccount(address, input.account, programId);
    mint = unpackMint(mintKey, input.mintAccount, programId);
  } catch {
    return no("conta ilegível");
  }
  if (!account.isInitialized || !mint.isInitialized)
    return no("conta não inicializada");
  if (!account.mint.equals(mintKey)) return no("conta de outro token");
  if (!account.owner.equals(wallet))
    return no("a carteira não é dona da conta");
  if (account.isFrozen) return no("conta congelada");
  if (account.isNative) return no("protegido (SOL nunca é queimado)");
  if (account.closeAuthority && !account.closeAuthority.equals(wallet))
    return no("a carteira não tem autoridade para fechar a conta");
  if (account.amount <= 0n) return no("saldo zerado");
  if (mint.decimals === 0 && account.amount === 1n)
    return no("parece um NFT (1 unidade, sem decimais)");
  if (
    !ATOMIC.test(input.expectedAmountAtomic) ||
    account.amount !== BigInt(input.expectedAmountAtomic)
  )
    return no("o saldo mudou durante a conferência");
  if (input.program === "token-2022") {
    for (const extension of getExtensionTypes(account.tlvData)) {
      if (CLOSABLE_ACCOUNT_EXTENSIONS.has(extension)) continue;
      return no(
        `extensão do Token-2022 impede fechar a conta (${ExtensionType[extension] ?? extension})`,
      );
    }
    const fee = getTransferFeeAmount(account);
    if (fee && fee.withheldAmount !== 0n)
      return no(
        "há taxa de transferência retida na conta: ela não fecha antes de ser recolhida pelo emissor",
      );
    const mintExtensions = getExtensionTypes(mint.tlvData);
    for (const extension of mintExtensions)
      if (!KNOWN_MINT_EXTENSIONS.has(extension))
        return no(
          `extensão do Token-2022 desconhecida no mint (${ExtensionType[extension] ?? extension}): não dá para garantir a queima`,
        );
    // The balance on chain is not the quantity the market prices: the
    // value judged on the raw amount may be far too low.
    if (
      mintExtensions.includes(ExtensionType.InterestBearingConfig) ||
      mintExtensions.includes(ExtensionType.ScaledUiAmountConfig)
    )
      return no(
        "token com juros ou quantidade escalada (Token-2022): o valor estimado pode estar errado",
      );
    if (mintExtensions.includes(ExtensionType.PermissionedBurn))
      return no("o token só queima com autorização do emissor");
    if (mintExtensions.includes(ExtensionType.PausableConfig)) {
      let paused = true;
      try {
        paused = getPausableConfig(mint)?.paused !== false;
      } catch {
        // Unreadable: treated as paused.
      }
      if (paused) return no("token pausado pelo emissor");
    }
  } else if (account.tlvData.length || mint.tlvData.length)
    return no("conta ilegível");
  return {
    ok: true,
    item: {
      mint: input.mint,
      program: input.program,
      account: address.toBase58(),
      amountAtomic: account.amount.toString(),
      decimals: mint.decimals,
      rentLamports: input.account.lamports,
    },
  };
}

export const burnUnits = (items: number) =>
  DUST_BURN_UNITS_BASE + DUST_BURN_UNITS_PER_ITEM * items;
/** The unsigned transaction: for each item, BurnChecked of its whole balance
 * then CloseAccount with the rent to the wallet itself. No tip and no
 * lookup table: the guard (dust-burn-guard.ts) accepts neither. */
export function buildBurnTransaction(input: {
  wallet: string;
  items: readonly BurnItem[];
  priorityFeeLamports: number;
  blockhash: string;
}) {
  if (!input.items.length || input.items.length > DUST_BURN_MAX)
    throw new Error("Quantidade de contas para queimar fora do limite.");
  const wallet = new PublicKey(input.wallet);
  const units = burnUnits(input.items.length);
  // Floored: the fee charged never passes the approved priority.
  const microLamports =
    (BigInt(Math.max(0, input.priorityFeeLamports)) * 1_000_000n) /
    BigInt(units);
  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units }),
    ...(microLamports > 0n
      ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports })]
      : []),
  ];
  for (const item of input.items) {
    const programId = burnProgramId(item.program);
    const account = new PublicKey(item.account);
    instructions.push(
      createBurnCheckedInstruction(
        account,
        new PublicKey(item.mint),
        wallet,
        BigInt(item.amountAtomic),
        item.decimals,
        [],
        programId,
      ),
      createCloseAccountInstruction(account, wallet, wallet, [], programId),
    );
  }
  const tx = new VersionedTransaction(
    new TransactionMessage({
      payerKey: wallet,
      recentBlockhash: input.blockhash,
      instructions,
    }).compileToV0Message(),
  );
  if (tx.serialize().length > 1232)
    throw new Error("A transação de queima excede 1232 bytes.");
  return tx;
}

/** `details.burnItems` of a burn operation (details hold scalars only). */
export const storeBurnItems = (items: readonly BurnItem[]) =>
  JSON.stringify(
    items.map((item) => ({
      mint: item.mint,
      account: item.account,
      program: item.program,
      amountAtomic: item.amountAtomic,
      decimals: item.decimals,
      rentLamports: item.rentLamports,
    })),
  );
/** The items a stored burn operation approved (`details.burnItems`, covered
 * by its review hash), read strictly: anything that is not exactly what the
 * planner writes is no approval at all. */
export function storedBurnItems(details: unknown): BurnItem[] | undefined {
  const text = (details as { burnItems?: unknown } | null | undefined)
    ?.burnItems;
  if (typeof text !== "string" || text.length > 4000) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(raw) || !raw.length || raw.length > DUST_BURN_MAX)
    return undefined;
  const items: BurnItem[] = [];
  for (const entry of raw) {
    const item = entry as Partial<BurnItem> | null;
    if (
      !item ||
      typeof item !== "object" ||
      !isSweepMint(item.mint) ||
      !isSweepMint(item.account) ||
      (item.program !== "spl-token" && item.program !== "token-2022") ||
      typeof item.amountAtomic !== "string" ||
      !ATOMIC.test(item.amountAtomic) ||
      !Number.isInteger(item.decimals) ||
      !Number.isSafeInteger(item.rentLamports) ||
      items.some((other) => other.mint === item.mint)
    )
      return undefined;
    items.push({
      mint: item.mint,
      account: item.account,
      program: item.program,
      amountAtomic: item.amountAtomic,
      decimals: item.decimals!,
      rentLamports: item.rentLamports!,
    });
  }
  return items;
}
