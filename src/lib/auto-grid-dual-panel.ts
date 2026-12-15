import Decimal from "decimal.js";
import { HttpError } from "./http-errors";
import { engineVaultGrant } from "./server-wallet";
import {
  AUTO_GRID_DUAL_OFF_TEXT,
  autoGridDualEnabled,
} from "./auto-grid-dual-flag";
import type { DualControlBody } from "./auto-grid-dual-control";
import type { Pool } from "./types";

/** The panel's way to the Auto Grid dual (parts 1 and 2 of the plan): three
 * routes of the terminal API, which runs INSIDE the engine process, so they
 * call the same handlers as `/engine/control/open-dual` and
 * `/engine/control/auto-grid-dual` without a second hop:
 *
 *  - `GET  auto-grid-dual-world[?pool=]` : is it on (the panel shows nothing
 *    of the dual while it is off) and, for a pool, the wallet's balances of its
 *    two tokens (the "máx" of the opening);
 *  - `POST auto-grid-dual`               : the control actions (list,
 *    defaults, direction, settings, pause, resume, end, rebalance-preview,
 *    rebalance);
 *  - `POST open-dual`                    : the opening (with `dryRun`, the
 *    preview: built and simulated, never stored; the opening itself carries
 *    that preview back and is sent only for it).
 *
 * The guards are the panel's own, on top of the engine's: loopback, a session
 * of the OWNER, and for everything that signs or changes a rule the unlocked
 * vault of that very wallet (the engine's vault grant must be the session's
 * wallet: the engine would otherwise act for another wallet). Nothing here
 * signs, sends or reads a secret. All I/O comes in through `DualPanelDeps`. */

export type DualPanelDeps = {
  enabled: () => boolean;
  /** The wallet whose vault the engine holds open, or null. */
  vaultWallet: () => string | null;
  control: (
    body: unknown,
    wallet: string,
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
  open: (
    body: unknown,
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
  balances: (
    wallet: string,
    pool: string,
  ) => Promise<{ x: string; y: string; sol: string } | null>;
};

const LOCKED =
  "Cofre travado: destrave o cofre local para usar o Auto Grid dual.";

function requireOwnVault(deps: DualPanelDeps, wallet: string) {
  if (deps.vaultWallet() !== wallet) throw new HttpError(409, LOCKED);
}

/** `GET auto-grid-dual-world`: off = `{ enabled: false }` and nothing else is
 * read. On: `{ enabled: true }` and, with a pool and a wallet, its balances
 * (`null` when they cannot be read). Read-only. */
export async function dualPanelWorld(
  deps: DualPanelDeps,
  wallet: string | undefined,
  pool: string | undefined,
  options: { rules?: boolean } = {},
) {
  if (!deps.enabled()) return { enabled: false as const };
  // `rules`: the panel's poll reads the listing here, with a GET (a read that
  // worked is not logged), and never with a periodic POST.
  const rules =
    options.rules && wallet
      ? deps.vaultWallet() === wallet
        ? (((await deps.control({ action: "list" }, wallet)).body.rules as
            | unknown[]
            | undefined) ?? [])
        : []
      : undefined;
  if (!pool || !wallet)
    return { enabled: true as const, ...(rules ? { rules } : {}) };
  const balances = await deps.balances(wallet, pool).catch(() => null);
  return { enabled: true as const, balances, ...(rules ? { rules } : {}) };
}

/** `POST auto-grid-dual`: the control body as the engine route takes it. */
export async function dualPanelControl(
  deps: DualPanelDeps,
  wallet: string,
  raw: unknown,
) {
  const action = (raw as { action?: unknown } | null)?.action;
  // A panel that has the dual off never sees a rule: the listing is empty and
  // every other action says it is off.
  if (!deps.enabled()) {
    if (action === "list") return { ok: true, rules: [], enabled: false };
    throw new HttpError(409, AUTO_GRID_DUAL_OFF_TEXT);
  }
  // Every action answers for the vault the engine holds: it has to be this
  // session's wallet. Only the listing is soft about it (a locked vault has
  // no rules to show; the panel polls it).
  if (deps.vaultWallet() !== wallet) {
    if (action === "list") return { ok: true, rules: [], enabled: true };
    throw new HttpError(409, LOCKED);
  }
  const result = await deps.control(raw as DualControlBody, wallet);
  if (result.status === 200) return result.body;
  throw new HttpError(
    result.status === 400 ? 400 : 409,
    String(result.body.message ?? "Não foi possível concluir."),
  );
}

export const DUAL_OPEN_NEEDS_PREVIEW =
  "O painel só abre o Auto Grid dual a partir de uma prévia recente. Nada foi aberto; veja a prévia de novo.";

/** `POST open-dual`. A refusal is an error with the engine's words; an
 * opening that may still land (`pending`) is a normal answer with
 * `ok: false, pending: true` so the screen never offers to send it again.
 * The panel's opening is always the preview the owner read: a real opening
 * without the preview's `previewActive` and `previewAt` is refused here, and
 * the engine holds the price and the terms to that preview. */
export async function dualPanelOpen(
  deps: DualPanelDeps,
  wallet: string,
  raw: unknown,
) {
  if (!deps.enabled()) throw new HttpError(409, AUTO_GRID_DUAL_OFF_TEXT);
  requireOwnVault(deps, wallet);
  const body = raw as Record<string, unknown> | null;
  if (
    body &&
    typeof body === "object" &&
    body.dryRun !== true &&
    (body.previewActive === undefined || body.previewAt === undefined)
  )
    throw new HttpError(409, DUAL_OPEN_NEEDS_PREVIEW);
  const result = await deps.open(raw);
  if (result.status === 200 || result.body.pending === true) return result.body;
  throw new HttpError(
    result.status === 400 ? 400 : 409,
    String(result.body.message ?? "Não foi possível abrir."),
  );
}

/** The wallet's units of both tokens of a pool and its SOL, from the token
 * holdings and lamports already read (pure, for the "máx" and the balance
 * next to each field). SOL counts as the lamports, never as a token account. */
export function dualBalancesOf(
  pool: Pick<Pool, "x" | "y">,
  holdings: { mint: string; amountAtomic: string; decimals: number }[],
  lamports: number,
  solMint: string,
) {
  // Exact decimal strings: the atomic amounts are summed as BigInt and
  // divided as Decimal, so nothing is lost past 2^53 units.
  const held = (mint: string, decimals: number) =>
    mint === solMint
      ? new Decimal(lamports).div(1e9).toFixed()
      : new Decimal(
          holdings
            .filter((holding) => holding.mint === mint)
            .reduce((sum, holding) => sum + BigInt(holding.amountAtomic), 0n)
            .toString(),
        )
          .div(new Decimal(10).pow(decimals))
          .toFixed();
  return {
    x: held(pool.x.mint, pool.x.decimals),
    y: held(pool.y.mint, pool.y.decimals),
    sol: new Decimal(lamports).div(1e9).toFixed(),
  };
}

/** The engine's real dependencies; the dual's modules load only here, which
 * the routes reach only with the dual switched on. */
export function enginePanelDeps(): DualPanelDeps {
  return {
    enabled: () => autoGridDualEnabled(),
    vaultWallet: () => engineVaultGrant()?.wallet ?? null,
    control: async (body, wallet) => {
      const { handleDualControl } = await import("./auto-grid-dual-control");
      return handleDualControl(
        body,
        () => wallet,
        async () =>
          (await import("./auto-grid-dual-engine")).engineDualControl(),
      );
    },
    open: async (body) => {
      const { handleOpenDual } = await import("./engine-open-dual");
      return handleOpenDual(body, async () =>
        (await import("./auto-grid-dual-engine")).engineOpenDual(),
      );
    },
    balances: async (wallet, address) => {
      const [{ PublicKey }, meteora, tokens, quote] = await Promise.all([
        import("@solana/web3.js"),
        import("./meteora"),
        import("./wallet-sweep-io"),
        import("./quote"),
      ]);
      const pool = await meteora.poolInfo(address);
      const [read, lamports] = await Promise.all([
        tokens.readWalletTokens(wallet),
        meteora.rpc().getBalance(new PublicKey(wallet), "confirmed"),
      ]);
      return dualBalancesOf(pool, read.holdings, lamports, quote.SOL_MINT);
    },
  };
}
