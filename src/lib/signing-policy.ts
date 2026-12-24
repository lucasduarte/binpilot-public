import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  type AccountInfo,
  type Connection,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  ACCOUNT_SIZE,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { accountRent, type RentReader } from "./account-rent";
import { IDL } from "@meteora-ag/dlmm";
import { decodeTransaction } from "./transaction-codec";
import type { AtomicZapRoute } from "./atomic-zap";
import { DLMM_AMOUNT_IN_OFFSET, dlmmSalePayloadShape } from "./dlmm-sale-guard";

export const SIGNING_POLICY_MESSAGE =
  "Transação fora da política de assinatura do cofre: nada foi assinado.";
export class SigningPolicyError extends Error {
  /** `cause`: the read that failed, when the refusal is for want of it and
   * not of what the transaction holds. Nothing is signed either way, but a
   * provider failing for a while is asked again (transient-failure.ts walks
   * the cause) instead of pausing a stop loss already under way. */
  constructor(
    readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(`${SIGNING_POLICY_MESSAGE} (${reason})`, options);
    this.name = "SigningPolicyError";
  }
}

export const MEMO_PROGRAMS = [
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
];
export const JUPITER_V6 = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
export const METEORA_ZAP = "zapvX9M3uf5pvy4wRPAbQgdQsM1xmuiFnkfHKPvwMiz";
/** The Zap program's zap_out (its Anchor discriminator, as the Zap SDK's
 * IDL lists it): accounts user_token_in_account, then amm_program, the
 * program the sale is forwarded to, then the route's own accounts. */
export const ZAP_OUT_DISCRIMINATOR = Buffer.from([
  155, 108, 185, 112, 104, 210, 161, 64,
]);
const ZAP_OUT_TARGET_INDEX = 1;
/** zap_out's own accounts (user_token_in_account, amm_program): the ones
 * it forwards to the target program follow them. */
const ZAP_OUT_ACCOUNTS = 2;
/** ZapOutParameters after the discriminator, as the pinned Zap SDK's IDL
 * lays them out: percentage u8 (8), offset_amount_in u16 (9),
 * pre_user_token_balance u64 (11), max_swap_amount u64 (19), then
 * payload_data as Borsh bytes, its u32 length (27) and the payload (31). */
const ZAP_OUT_OFFSET_AMOUNT_IN = 9;
const ZAP_OUT_PAYLOAD_LENGTH = 27;
const ZAP_OUT_PAYLOAD = 31;
const TOKEN_PROGRAMS = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];

export type PolicyContext = {
  wallet: string;
  /** The Meteora DLMM program of this network. */
  dlmmProgram: string;
  /** Known tip accounts (Jito, Helius Sender, Nozomi, Jupiter). */
  tipAccounts: ReadonlySet<string>;
  /** The position the batch signs for (a key the vault derives): the
   * wallet's own account. */
  position?: string;
  /** The caller checked this transaction with a Jupiter guard or the DLMM
   * route guard (the atomic Zap Out's Meteora route): Jupiter v6 and
   * Meteora Zap instructions may run in it. */
  swap?: boolean;
  zapRoute?: AtomicZapRoute;
  /** The dust burn's guard checked this transaction: Burn may run in it. */
  burn?: boolean;
  /** The venda na rede's guard checked this transaction (limit-order-
   * guard.ts): the DLMM limit-order instructions may run in it, for the
   * order account in `position` and with the wallet as their owner. */
  limitOrder?: boolean;
};
/** Accounts the check could not place from the transaction alone: the
 * caller reads them on chain (ownTokenAccounts) and checks again.
 * `poolAccounts`: the bin arrays and bitmap extension a DLMM initialization
 * here names, each of which must already exist (assertInstructionsPolicy
 * reads them): the owner's rule is never to create one. */
export type PolicyVerdict = {
  unresolved: PublicKey[];
  poolAccounts: PublicKey[];
};
/** Why a transaction that would create a bin array (or the bitmap
 * extension) is refused. */
export const NEW_POOL_ACCOUNT_REASON =
  "criaria uma parte nova da pool (bin array), cujo aluguel não volta";

const has = (keys: readonly PublicKey[], key: PublicKey | undefined) =>
  !!key && keys.some((candidate) => candidate.equals(key));

export const DLMM_ALLOWED = [
  /^add_liquidity/,
  /^remove_(all_)?liquidity/,
  /^rebalance_liquidity$/,
  /^claim_(fee|reward)/,
  /^close_position/,
  /^initialize_position(2|_pda)?$/,
  /^initialize_bin_array(_bitmap_extension)?$/,
  /^(increase|decrease)_position_length/,
  /^update_fees_and_reward/,
];
/** The DLMM limit-order instructions: only with `limitOrder`. */
const DLMM_LIMIT_ORDER = new Set([
  "place_limit_order",
  "cancel_limit_order",
  "close_limit_order_if_empty",
]);
/** The accounts of a DLMM instruction (IDL names) that pay or receive the
 * wallet's tokens, with the accounts naming their possible mints, and the
 * one a closed account's rent goes to. */
const DLMM_WALLET_ACCOUNTS: Record<string, readonly string[]> = {
  user_token_x: ["token_x_mint"],
  user_token_y: ["token_y_mint"],
  user_token: ["token_mint"],
  user_token_account: ["reward_mint"],
  owner_token_x: ["token_x_mint"],
  owner_token_y: ["token_y_mint"],
  rent_receiver: [],
};
type IdlAccounts = readonly { name: string; accounts?: IdlAccounts }[];
type DlmmLayout = { name: string; accounts: string[] };
let dlmmLayouts: Map<string, DlmmLayout> | undefined;
/** The name and account names, in order, of the DLMM instruction these
 * bytes call (by its 8-byte discriminator, as the program dispatches), or
 * undefined when the IDL does not list it. */
function dlmmLayout(data: Buffer) {
  const flat = (accounts: IdlAccounts): string[] =>
    accounts.flatMap((a) => (a.accounts ? flat(a.accounts) : [a.name]));
  dlmmLayouts ??= new Map(
    (
      IDL as unknown as {
        instructions: {
          name: string;
          discriminator: number[];
          accounts: IdlAccounts;
        }[];
      }
    ).instructions.map((ix) => [
      Buffer.from(ix.discriminator).toString("hex"),
      { name: ix.name, accounts: flat(ix.accounts) },
    ]),
  );
  return data.length >= 8
    ? dlmmLayouts.get(data.subarray(0, 8).toString("hex"))
    : undefined;
}

// Absolute upper bound, even for a dishonest RPC. The live policy also
// checks the current rent for the exact size.
const rentCeiling = (space: bigint) => (space + 128n) * 6960n;
const TOKEN_ACCOUNT_SPACE = BigInt(ACCOUNT_SIZE);
/** Room above an SPL Token account (165 bytes) for a Token-2022 account's
 * own extensions. It bounds the rent an account that cannot be closed (a
 * mint that freezes new accounts) keeps. */
const MAX_TOKEN_2022_ACCOUNT_SPACE = 512n;

type Creation = {
  account: PublicKey;
  lamports: bigint;
  space: bigint;
  owner: PublicKey;
  /** CreateAccountWithSeed only. */
  base?: PublicKey;
};
/** A System CreateAccount (0) or CreateAccountWithSeed (3), decoded as the
 * program reads it, or undefined when it is not exactly one. */
function creation(ix: TransactionInstruction): Creation | undefined {
  const data = Buffer.from(ix.data);
  const account = ix.keys[1]?.pubkey;
  if (!account || data.length < 4) return undefined;
  const kind = data.readUInt32LE(0);
  if (kind === 0) {
    // lamports, space, owner
    if (data.length !== 52) return undefined;
    return {
      account,
      lamports: data.readBigUInt64LE(4),
      space: data.readBigUInt64LE(12),
      owner: new PublicKey(data.subarray(20, 52)),
    };
  }
  // base, seed (u64 length and its bytes, at most 32), lamports, space, owner
  if (kind !== 3 || data.length < 44) return undefined;
  const length = data.readBigUInt64LE(36);
  if (length > 32n || data.length !== 44 + Number(length) + 48)
    return undefined;
  const at = 44 + Number(length);
  return {
    account,
    base: new PublicKey(data.subarray(4, 36)),
    lamports: data.readBigUInt64LE(at),
    space: data.readBigUInt64LE(at + 8),
    owner: new PublicKey(data.subarray(at + 16, at + 48)),
  };
}

/** Pure check of the decoded instructions. Throws SigningPolicyError on the
 * first one outside the policy. A destination that is not the wallet, a
 * tip, an account created here or the wallet's ATA is "unresolved" unless
 * `own` (token accounts read on chain whose owner is the wallet) has it. */
export function assertPolicyInstructions(
  instructions: readonly TransactionInstruction[],
  context: PolicyContext,
  own: readonly PublicKey[] = [],
  rents?: ReadonlyMap<number, number>,
): PolicyVerdict {
  const wallet = new PublicKey(context.wallet);
  const reject = (reason: string): never => {
    throw new SigningPolicyError(reason);
  };
  const created: PublicKey[] = [];
  /** Of `created`, the accounts the System program creates here: new for
   * certain (CreateAccount fails on an existing one, while an idempotent
   * ATA creation may name an account the wallet already uses). */
  const fresh: PublicKey[] = [];
  const unresolved: PublicKey[] = [];
  const poolAccounts: PublicKey[] = [];
  const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, wallet, true);
  const position = context.position
    ? new PublicKey(context.position)
    : undefined;
  /** The wallet itself, an account of this transaction or one of its own
   * (the wallet's associated account of one of `mints`). */
  const ownAccount = (
    key: PublicKey | undefined,
    ...mints: (PublicKey | undefined)[]
  ) => {
    if (!key) return reject("conta ausente");
    if (key.equals(wallet) || key.equals(wsol) || has(created, key)) return;
    if (position && key.equals(position)) return;
    if (has(own, key)) return;
    if (
      mints.some(
        (mint) =>
          mint &&
          TOKEN_PROGRAMS.some((program) =>
            key.equals(
              getAssociatedTokenAddressSync(mint, wallet, true, program),
            ),
          ),
      )
    )
      return;
    if (!has(unresolved, key)) unresolved.push(key);
  };
  // What the token programs do to each account here: initialized (by which
  // program, of which mint, for which owner), synced or closed to the wallet.
  const initialized: {
    account: PublicKey;
    program: PublicKey;
    mint?: PublicKey;
    owner?: PublicKey;
  }[] = [];
  const settled: PublicKey[] = [];
  for (const ix of instructions) {
    if (!has(TOKEN_PROGRAMS, ix.programId)) continue;
    const data = Buffer.from(ix.data);
    const account = ix.keys[0]?.pubkey;
    if (!account) continue;
    if (data[0] === 1)
      initialized.push({
        account,
        program: ix.programId,
        mint: ix.keys[1]?.pubkey,
        owner: ix.keys[2]?.pubkey,
      });
    else if ((data[0] === 16 || data[0] === 18) && data.length >= 33)
      initialized.push({
        account,
        program: ix.programId,
        mint: ix.keys[1]?.pubkey,
        owner: new PublicKey(data.subarray(1, 33)),
      });
    else if (
      data[0] === 17 ||
      (data[0] === 9 && ix.keys[1]?.pubkey.equals(wallet))
    )
      settled.push(account);
  }
  /** The account a System CreateAccount / CreateAccountWithSeed creates,
   * when it is one the app's builders create: a token account of the
   * wallet, never an account another program (or someone else) controls. */
  const createdTokenAccount = (ix: TransactionInstruction) => {
    const made = creation(ix) ?? reject("criação de conta ilegível");
    if (!ix.keys[0]?.pubkey.equals(wallet))
      reject("conta criada por outra conta");
    if (made.base && !made.base.equals(wallet))
      reject("conta derivada de outra base");
    const program =
      TOKEN_PROGRAMS.find((p) => p.equals(made.owner)) ??
      reject("conta criada para outro programa");
    if (
      made.space < TOKEN_ACCOUNT_SPACE ||
      made.space >
        (program.equals(TOKEN_PROGRAM_ID)
          ? TOKEN_ACCOUNT_SPACE
          : MAX_TOKEN_2022_ACCOUNT_SPACE)
    )
      reject("conta criada com tamanho fora do padrão");
    // Initialized here, under its program, for the wallet: left
    // uninitialized, anyone could initialize it for themselves.
    const init = initialized.find(
      (i) => i.account.equals(made.account) && i.program.equals(program),
    );
    if (!init) reject("conta criada sem ser conta de token da carteira");
    if (!init!.owner?.equals(wallet)) reject("conta de token de outro dono");
    // Above its rent only WSOL the transaction syncs (the wallet's wrapped
    // SOL) or closes back to the wallet.
    if (
      (made.lamports > rentCeiling(made.space) ||
        (rents &&
          made.lamports > BigInt(rents.get(Number(made.space)) ?? 0))) &&
      (!program.equals(TOKEN_PROGRAM_ID) ||
        !init!.mint?.equals(NATIVE_MINT) ||
        !has(settled, made.account))
    )
      reject("conta criada com SOL além do aluguel");
    return made.account;
  };
  // Accounts created anywhere in the transaction count for every
  // instruction (a temporary account may be funded before it is created),
  // but only those created as the wallet's token accounts.
  for (const ix of instructions) {
    const data = Buffer.from(ix.data);
    if (ix.programId.equals(SystemProgram.programId) && data.length >= 4) {
      const kind = data.readUInt32LE(0);
      if (kind === 0 || kind === 3) {
        const account = createdTokenAccount(ix);
        created.push(account);
        fresh.push(account);
      }
    }
    if (
      ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) &&
      ix.keys[1] &&
      ix.keys[2]?.pubkey.equals(wallet)
    )
      created.push(ix.keys[1].pubkey);
  }
  for (const ix of instructions) {
    const program = ix.programId;
    const data = Buffer.from(ix.data);
    const key = (index: number) => ix.keys[index]?.pubkey;
    if (program.equals(ComputeBudgetProgram.programId)) {
      // Heap frame, unit limit, unit price, loaded data size.
      if (![1, 2, 3, 4].includes(data[0])) reject("compute budget");
      continue;
    }
    if (MEMO_PROGRAMS.includes(program.toBase58())) continue;
    if (program.toBase58() === context.dlmmProgram) {
      // Only what the app builds: the SDK and its IDL come from the same
      // pinned package, so it never builds one the IDL does not list.
      const layout = dlmmLayout(data) ?? reject("instrução DLMM desconhecida");
      const limitOrder = DLMM_LIMIT_ORDER.has(layout.name);
      if (
        !limitOrder &&
        !DLMM_ALLOWED.some((family) => family.test(layout.name))
      )
        reject(`DLMM ${layout.name}`);
      // The wallet's side of the instruction: its tokens leave from and
      // arrive in its own accounts only, a closed position's rent too.
      const at = (name: string) => {
        const index = layout.accounts.indexOf(name);
        return index < 0 ? undefined : key(index);
      };
      if (/^initialize_bin_array/.test(layout.name)) {
        if (context.limitOrder) reject(`DLMM ${layout.name}`);
        const created =
          at("bin_array") ??
          at("bin_array_bitmap_extension") ??
          reject("conta ausente");
        if (!has(poolAccounts, created)) poolAccounts.push(created);
      }
      if (limitOrder) {
        // The order is the wallet's: placed by it and for it (the program
        // does not ask the owner to sign a placement), on the account the
        // batch signs for, and only after the venda na rede's guard.
        // Outside it, refused like any instruction the app does not build.
        if (!context.limitOrder) reject(`DLMM ${layout.name}`);
        if (!at("owner")?.equals(wallet)) reject("ordem de outro dono");
        if (!position || !at("limit_order")?.equals(position))
          reject("ordem fora da conta planejada");
        for (const name of ["payer", "sender"])
          if (layout.accounts.includes(name) && !at(name)?.equals(wallet))
            reject("ordem paga por outra conta");
      }
      for (const [name, mints] of Object.entries(DLMM_WALLET_ACCOUNTS)) {
        const account = at(name);
        if (account) ownAccount(account, ...mints.map(at));
      }
      continue;
    }
    // Only where the caller's Jupiter guard or DLMM route guard ran (the
    // atomic Zap Out's swap leg is the Zap program's, whichever route).
    if (
      program.toBase58() === JUPITER_V6 ||
      program.toBase58() === METEORA_ZAP
    ) {
      if (!context.swap)
        reject(
          `${program.toBase58() === JUPITER_V6 ? "Jupiter" : "Zap"} fora de uma troca conferida`,
        );
      if (program.toBase58() === METEORA_ZAP) {
        // The guard that ran is the one of the route recorded at build:
        // the Zap forwards the sale to that route's program and no other
        // (a pool route the owner never chose, or any other program, would
        // run under checks made for something else).
        if (
          data.length < 8 ||
          !data.subarray(0, 8).equals(ZAP_OUT_DISCRIMINATOR)
        )
          reject("instrução do Zap desconhecida");
        const target = key(ZAP_OUT_TARGET_INDEX);
        const expected =
          context.zapRoute === "meteora" ? context.dlmmProgram : JUPITER_V6;
        if (target?.toBase58() !== expected)
          reject(`Zap para ${target?.toBase58() ?? "programa ausente"}`);
        // The Zap sells the balance of user_token_in_account: on every route
        // the isolated account this transaction creates for the token sold
        // (atomic-zap.ts composeAtomicZap), never an account of the wallet's
        // that may hold anything else.
        if (!has(fresh, key(0)))
          reject("Zap vende de uma conta que não foi criada nesta transação");
        if (context.zapRoute === "meteora") {
          // What the Zap hands DLMM, with the wallet's signature passed
          // through, is the sale and nothing else: any other DLMM
          // instruction, or a swap paid into someone else's account, would
          // be signed through it while refused at top level.
          const length =
            data.length >= ZAP_OUT_PAYLOAD
              ? data.readUInt32LE(ZAP_OUT_PAYLOAD_LENGTH)
              : -1;
          if (length < 0 || data.length !== ZAP_OUT_PAYLOAD + length)
            reject("parâmetros do Zap ilegíveis");
          const payload = data.subarray(ZAP_OUT_PAYLOAD);
          const layout = dlmmLayout(payload);
          if (layout?.name !== "swap2")
            reject(
              `Zap repassa ${layout ? `DLMM ${layout.name}` : "instrução DLMM desconhecida"}`,
            );
          if (!dlmmSalePayloadShape(payload))
            reject("Zap repassa swap2 fora do formato da venda");
          if (
            data.readUInt16LE(ZAP_OUT_OFFSET_AMOUNT_IN) !==
            DLMM_AMOUNT_IN_OFFSET
          )
            reject("Zap escreve o valor fora do amount_in");
          const forwarded = ix.keys.slice(ZAP_OUT_ACCOUNTS);
          const slot = (name: string) => layout!.accounts.indexOf(name);
          const source = forwarded[slot("user_token_in")]?.pubkey;
          const destination = forwarded[slot("user_token_out")]?.pubkey;
          if (
            !source?.equals(key(0)!) ||
            !has(fresh, destination) ||
            destination!.equals(source)
          )
            reject("Zap troca fora das contas isoladas");
          const user = slot("user");
          if (
            !forwarded[user]?.pubkey.equals(wallet) ||
            forwarded.some(
              (account, index) =>
                index !== user && account.pubkey.equals(wallet),
            )
          )
            reject("carteira fora do lugar no Zap");
        }
      }
      continue;
    }
    if (program.equals(SystemProgram.programId)) {
      if (data.length < 4) reject("instrução do System");
      const kind = data.readUInt32LE(0);
      if (kind === 2) {
        // Transfer: from the wallet, to the wallet's own, a new account or
        // a tip.
        if (!key(0)?.equals(wallet)) reject("transferência de outra conta");
        const to = key(1);
        if (to && context.tipAccounts.has(to.toBase58())) continue;
        ownAccount(to);
        continue;
      }
      // CreateAccount / CreateAccountWithSeed: judged above, with the rest
      // of the transaction.
      if (kind === 0 || kind === 3) continue;
      reject(`System ${kind}`);
    }
    if (program.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      // create / createIdempotent of an account the wallet owns.
      if (data.length > 1 || (data.length === 1 && ![0, 1].includes(data[0])))
        reject("instrução de ATA");
      if (!key(0)?.equals(wallet) || !key(2)?.equals(wallet))
        reject("ATA de outro dono");
      continue;
    }
    if (has(TOKEN_PROGRAMS, program)) {
      const tag = data[0];
      switch (tag) {
        case 17: // SyncNative
        case 5: // Revoke
        case 22: // InitializeImmutableOwner
          continue;
        case 1: // InitializeAccount (owner in the keys)
          if (!key(2)?.equals(wallet)) reject("conta de token de outro dono");
          continue;
        case 16: // InitializeAccount2 / 3 (owner in the data)
        case 18:
          if (
            data.length < 33 ||
            !new PublicKey(data.subarray(1, 33)).equals(wallet)
          )
            reject("conta de token de outro dono");
          continue;
        case 8: // Burn / BurnChecked of the wallet's own tokens, only in
        case 15: // the dust burn (its guard checked what and how much)
          if (!context.burn) reject("queima fora da queima de poeira");
          if (!key(2)?.equals(wallet)) reject("queima por outra autoridade");
          continue;
        case 9: // CloseAccount: the rent back to the wallet
          if (!key(1)?.equals(wallet)) reject("aluguel para outra conta");
          if (!key(2)?.equals(wallet)) reject("fechamento por outra conta");
          continue;
        case 3: // Transfer
          if (!key(2)?.equals(wallet)) reject("transferência de outra conta");
          ownAccount(key(1));
          continue;
        case 12: // TransferChecked (the mint gives the wallet's ATA)
          if (!key(3)?.equals(wallet)) reject("transferência de outra conta");
          ownAccount(key(2), key(1));
          continue;
        default:
          // Approve, SetAuthority, MintTo, the Token-2022 extensions...
          reject(`Token ${tag}`);
      }
    }
    reject(`programa ${program.toBase58()}`);
  }
  return { unresolved, poolAccounts };
}

/** Of `keys`, the token accounts on chain whose owner (the token account's
 * own field, not the program) is `wallet`. */
export function ownTokenAccounts(
  keys: readonly PublicKey[],
  infos: readonly (AccountInfo<Buffer> | null)[],
  wallet: string,
) {
  const owner = new PublicKey(wallet);
  return keys.filter((_, index) => {
    const info = infos[index];
    return (
      !!info &&
      TOKEN_PROGRAMS.some((program) => info.owner.equals(program)) &&
      info.data.length >= 64 &&
      new PublicKey(info.data.subarray(32, 64)).equals(owner)
    );
  });
}

/** The full check of a transaction about to be signed: its lookup tables
 * resolved, then the pure check; a destination it could not place is read
 * on chain (one read for all) and must be a token account of the wallet. */
export async function assertSigningPolicy(
  encoded: string,
  context: PolicyContext,
  connection: Connection,
) {
  await assertBatchSigningPolicy([encoded], context, connection);
}

/** The same full check over every transaction of a batch, before any of it
 * is signed: what they need from the chain is read together. A wide opening
 * names a bin array in each of its parts, and one read per part (the RPC
 * queue spaces them) took most of its signing time. */
export async function assertBatchSigningPolicy(
  encoded: readonly string[],
  context: PolicyContext,
  connection: Connection,
) {
  const batch: TransactionInstruction[][] = [];
  for (const raw of encoded)
    try {
      batch.push((await decodeTransaction(raw, connection)).instructions);
    } catch (cause) {
      throw new SigningPolicyError("não foi possível ler a transação inteira", {
        cause,
      });
    }
  await assertBatchInstructionsPolicy(batch, context, connection);
}

/** The pure check, then the on-chain read of what it could not place: the
 * full check over decoded instructions (assertSigningPolicy's, and the
 * vault's dry run at build, server-wallet.ts). */
export async function assertInstructionsPolicy(
  instructions: readonly TransactionInstruction[],
  context: PolicyContext,
  connection: PolicyReader,
) {
  await assertBatchInstructionsPolicy([instructions], context, connection);
}

type PolicyReader = Pick<Connection, "getMultipleAccountsInfo"> &
  Partial<RentReader>;
/** The most accounts one getMultipleAccounts request takes. */
const ACCOUNTS_PER_READ = 100;

async function assertBatchInstructionsPolicy(
  batch: readonly (readonly TransactionInstruction[])[],
  context: PolicyContext,
  connection: PolicyReader,
) {
  const verdicts: PolicyVerdict[] = [];
  for (const instructions of batch)
    verdicts.push(await assertBeforeReads(instructions, context, connection));
  // One read for all: the pool accounts must all exist, the destinations
  // must be the wallet's token accounts.
  const keys = new Map<string, PublicKey>();
  for (const { poolAccounts, unresolved } of verdicts)
    for (const key of [...poolAccounts, ...unresolved])
      keys.set(key.toBase58(), key);
  const wanted = [...keys.values()];
  const read = new Map<string, AccountInfo<Buffer> | null>();
  for (let offset = 0; offset < wanted.length; offset += ACCOUNTS_PER_READ) {
    const part = wanted.slice(offset, offset + ACCOUNTS_PER_READ);
    const infos = await connection.getMultipleAccountsInfo(part, {
      commitment: "confirmed",
    });
    if (infos.length !== part.length)
      throw new SigningPolicyError("leitura incompleta das contas");
    part.forEach((key, index) => read.set(key.toBase58(), infos[index]));
  }
  // Each transaction is judged by its own accounts, never by another's.
  verdicts.forEach((verdict, index) =>
    assertAfterReads(batch[index], context, verdict, read),
  );
}

/** What needs no account read: the pure check, and the exact rent of the
 * accounts the transaction creates. */
async function assertBeforeReads(
  instructions: readonly TransactionInstruction[],
  context: PolicyContext,
  connection: PolicyReader,
) {
  const first = assertPolicyInstructions(instructions, context);
  // First pass bounds sizes and validates ownership before making RPC calls.
  const spaces = new Set<number>();
  for (const ix of instructions) {
    if (!ix.programId.equals(SystemProgram.programId)) continue;
    const made = creation(ix);
    if (made) spaces.add(Number(made.space));
  }
  if (spaces.size) {
    const rents = new Map<number, number>();
    try {
      if (!connection.getMinimumBalanceForRentExemption) throw new Error();
      await Promise.all(
        [...spaces].map(async (space) => {
          rents.set(space, await accountRent(connection as RentReader, space));
        }),
      );
    } catch (cause) {
      throw new SigningPolicyError(
        "não foi possível validar o aluguel das contas criadas",
        { cause },
      );
    }
    assertPolicyInstructions(instructions, context, [], rents);
  }
  return first;
}

function assertAfterReads(
  instructions: readonly TransactionInstruction[],
  context: PolicyContext,
  first: PolicyVerdict,
  read: ReadonlyMap<string, AccountInfo<Buffer> | null>,
) {
  const infoOf = (key: PublicKey) => read.get(key.toBase58()) ?? null;
  // Existing means the program's own account: one holding only lamports
  // someone sent there would still be created, with the wallet paying the
  // rest of its rent.
  if (
    first.poolAccounts.some(
      (key) => infoOf(key)?.owner.toBase58() !== context.dlmmProgram,
    )
  )
    throw new SigningPolicyError(NEW_POOL_ACCOUNT_REASON);
  if (!first.unresolved.length) return;
  const own = ownTokenAccounts(
    first.unresolved,
    first.unresolved.map(infoOf),
    context.wallet,
  );
  const second = assertPolicyInstructions(instructions, context, own);
  if (second.unresolved.length)
    throw new SigningPolicyError(
      `destino fora da carteira ${second.unresolved[0].toBase58()}`,
    );
}
