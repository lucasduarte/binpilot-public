import { isExitActive, isFollowActive } from "./rule-state";
import { withHistoryOrigin } from "./history-capture";
import { logSwallowed } from "./diagnostic-log";
import {
  marketCapToken,
  poolValueScale,
  type TokenValue,
  type ValueScale,
} from "./market-cap-scale";
import type { TelegramOwner } from "./telegram-auth";
import type { PositionRef } from "./telegram-commands";
import { gridLive } from "./auto-grid-policy";
import {
  errorText,
  escapeHtml,
  pairName,
  quote,
  shortAddress,
  stopLossOn,
  tokenName,
} from "./telegram-format";
import { readKeepList, readSellKeepList } from "./keep-list";
import { readVolumeAlert } from "./volume-alert";
import { type KeepShown, prefsScreen, transportLabel } from "./telegram-menu";
import type { TelegramPrefs } from "./telegram-prefs";
import {
  readListing,
  readPrefs,
  readRefSecret,
  sameRef,
  savePrefs,
  TELEGRAM_LISTING_TTL_MS,
  telegramRef,
} from "./telegram-store";
import {
  openingCheckLines,
  openingNeedsReview,
  openingRiskLines,
  type OpeningSettings,
} from "./opening-checks";
import { isMintPrefixSymbol, SOL } from "./tokens";
import { worldOf } from "./portfolio-world";
import { isPoolNote } from "./pool-quality";
import type {
  JupiterOrigin,
  Operation,
  OperationInput,
  Pool,
  Position,
} from "./types";
import { type Located, UserError } from "./telegram-bot-types";
import { FOLLOW_NAME, TPSL_FEE_GLOBAL_PAUSE } from "./telegram-bot-texts";
import {
  hookText,
  ladderParts,
  ticker,
  tpslFeeAppliedText,
} from "./telegram-bot-lines";
import {
  outSinceOf,
  RANGE_ALERT_KIND,
  type RangeAlertState,
} from "./range-alerts";
import { outForShort } from "./range-out";
import type { BotContext } from "./telegram-bot-context";

/** What the Telegram bot's screens read (telegram-bot.ts): refs, the owner's
 * preferences, tickers and market caps, the numbered list a typed "n"
 * refers to, positions and their rules, and the lines of a review. */

const mintLike = (token: { mint: string; symbol: string }) =>
  isMintPrefixSymbol(token.mint, token.symbol);

export function createBotReads(bot: BotContext) {
  const { d } = bot;
  // ---- refs and preferences ---------------------------------------------------
  const refSecret = () => readRefSecret(d.store);
  const positionRef = async (chatId: number, address: string) =>
    telegramRef(await refSecret(), chatId, address);
  const commandRef = async (chatId: number, id: string) => {
    const ref = telegramRef(await refSecret(), chatId, `op:${id}`);
    bot.drawnRefs.delete(`${chatId}:${ref}`);
    bot.drawnRefs.set(`${chatId}:${ref}`, id);
    while (bot.drawnRefs.size > 1000)
      bot.drawnRefs.delete(bot.drawnRefs.keys().next().value!);
    return ref;
  };
  async function prefsOf(): Promise<TelegramPrefs> {
    return readPrefs(bot.currentOwner!.userId, d.store);
  }
  const savePrefsOf = (prefs: TelegramPrefs) =>
    savePrefs(bot.currentOwner!.userId, prefs, d.store);
  /** "⚙️ Ajustes", saying what this engine's protective priority does. */
  const prefsView = (
    prefs: TelegramPrefs,
    section?: Parameters<typeof prefsScreen>[1],
    keep?: Parameters<typeof prefsScreen>[2],
    volume?: Parameters<typeof prefsScreen>[3],
    opening?: Parameters<typeof prefsScreen>[4],
  ) =>
    prefsScreen(prefs, section, keep, volume, opening, {
      protectivePriority: !!d.protectivePriority?.(),
    });
  /** "🔁 Aplicar às regras abertas": the Ajustes fee to every TP/SL of the
   * wallet that is on, each through the engine's configure as a
   * compare-and-swap on the configuration read here, which changes that
   * number and nothing else. A rule exiting (or with a trigger) is left as
   * it is, and so is a paused or switched-off one (not on). */
  async function applyTpslFee(wallet: string, grant: string, fee: number) {
    // Under the owner's global pause nothing is changed (the engine refuses
    // every write of a TP/SL meanwhile): said as such, never "nothing is
    // on". One tripped by itself leaves the TP/SL armed and writable.
    const status = await Promise.resolve()
      .then(() => d.status())
      .catch(
        (error) => (
          logSwallowed("telegram-bot:applyTpslFee", error),
          undefined
        ),
      );
    if (status?.exitsPaused ?? status?.automationPaused)
      return TPSL_FEE_GLOBAL_PAUSE;
    const counts = {
      changed: 0,
      same: 0,
      exiting: 0,
      failed: 0,
      paused: 0,
      off: 0,
    };
    for (const rule of await d.exits.list(wallet)) {
      if (rule.endedAt || rule.state === "completed") continue;
      if (rule.state === "paused") {
        counts.paused++;
        continue;
      }
      if (rule.state === "disabled") {
        counts.off++;
        continue;
      }
      if (!isExitActive(rule)) continue;
      if (rule.state === "exiting" || rule.pendingOperation || rule.trigger) {
        counts.exiting++;
        continue;
      }
      if (rule.config.priorityFeeLamports === fee) {
        counts.same++;
        continue;
      }
      try {
        await withHistoryOrigin("apply_to_open", () =>
          d.exits.configure(
            wallet,
            grant,
            rule.pool,
            rule.position,
            { ...structuredClone(rule.config), priorityFeeLamports: fee },
            { expected: rule.config },
          ),
        );
        counts.changed++;
      } catch (error) {
        if (/saída já foi disparada/.test(errorText(error, [bot.currentToken])))
          counts.exiting++;
        else {
          counts.failed++;
          d.log(
            `[telegram] Taxa do TP/SL não aplicada em ${rule.position}: ${errorText(error, [bot.currentToken])}`,
          );
        }
      }
    }
    void bot.audit(
      `Telegram: taxa das saídas do TP/SL ${fee} lamports aplicada às regras abertas`,
      { ...counts, fee },
      "info",
      wallet,
    );
    return tpslFeeAppliedText(fee, counts).slice(0, 190);
  }
  /** The wallet's "🔒 Não vender" list, from its own record (keep-list.ts):
   * it throws when it cannot be read, and then nothing is sold. */
  const keepOf = (wallet: string) => readKeepList(wallet, d.network(), d.store);
  /** The list as every sale reads it (keep-list.ts readSellKeepList): with
   * the token of each live Auto Grid of the wallet, listed or
   * not. It throws when either cannot be read, and then nothing is sold. */
  const sellKeepOf = (wallet: string) =>
    readSellKeepList(wallet, d.network(), d.store, {
      grids: d.followers.list,
    });
  /** The live Auto Grid of this wallet whose token is `mint`:
   * that token stays on the list until it ends. */
  const gridHolding = async (wallet: string, mint: string) =>
    (await d.followers.list(wallet)).find(
      (rule) =>
        gridLive(rule) &&
        rule.mintX === mint &&
        (!rule.network || rule.network === d.network()),
    );
  /** The same for a screen: null when unreadable, "locked" with no
   * wallet (vault locked). */
  const keepShown = async (): Promise<KeepShown> => {
    const wallet = d.wallet();
    return wallet
      ? keepOf(wallet).catch(
          (error) => (logSwallowed("telegram-bot:keepShown", error), null),
        )
      : "locked";
  };
  /** The wallet's volume alert (volume-alert.ts) for Ajustes; off with no
   * wallet. */
  const volumeShown = async () => {
    const wallet = d.wallet();
    return wallet ? readVolumeAlert(wallet, d.store) : undefined;
  };
  /** The wallet's opening checks, for "➕ Abertura" (their own record):
   * unreadable or not wired, those rows are left out. */
  const openingShown = async (): Promise<OpeningSettings | undefined> => {
    const wallet = d.wallet();
    return wallet && d.openingSettings
      ? d.openingSettings
          .get(wallet)
          .catch(
            (error) => (
              logSwallowed("telegram-bot:openingShown", error),
              undefined
            ),
          )
      : undefined;
  };
  /** ⚡ Modo rápido of this wallet (its opening settings); unreadable or
   * not wired: off. */
  const fastOpenOn = async (wallet: string) =>
    !!(
      await d.openingSettings
        ?.get(wallet)
        .catch(
          (error) => (
            logSwallowed("telegram-bot:fastOpenOn", error),
            undefined
          ),
        )
    )?.fastOpen;
  /** The same for the line of a review that sells nothing. */
  const stayPrefs = async (prefs: TelegramPrefs, wallet: string) => ({
    autoSweepMinutes: prefs.autoSweepMinutes,
    keepTokens: await sellKeepOf(wallet).catch(
      (error) => (logSwallowed("telegram-bot:stayPrefs", error), []),
    ),
  });
  // Tickers resolved from token metadata (per process; tickers are cosmetic).
  const symbols = new Map<string, string>();
  async function withSymbols<T extends Pick<Pool, "x" | "y">>(pools: T[]) {
    const tokens = pools.flatMap((pool) => [pool.x, pool.y]).filter(mintLike);
    const missing = [
      ...new Set(tokens.map((t) => t.mint).filter((m) => !symbols.has(m))),
    ];
    for (let i = 0; i < missing.length; i += 30) {
      const found = await d
        .tokenSymbols(missing.slice(i, i + 30))
        .catch(
          (error) => (
            logSwallowed("telegram-bot:withSymbols", error),
            {} as Record<string, string>
          ),
        );
      for (const [mint, symbol] of Object.entries(found))
        if (ticker(symbol) && !isMintPrefixSymbol(mint, symbol))
          symbols.set(mint, ticker(symbol));
    }
    for (const token of tokens) {
      const symbol = symbols.get(token.mint);
      if (symbol) token.symbol = symbol;
    }
    while (symbols.size > 2000) symbols.delete(symbols.keys().next().value!);
    return pools;
  }
  const poolInfo = async (address: string) =>
    (await withSymbols([await d.poolInfo(address)]))[0];
  /** Real tickers of these mints (reward tokens), from the same cache;
   * unknown ones are left out (the formatter shows the short mint). */
  async function tickers(mints: string[]) {
    const unique = [...new Set(mints)].filter((mint) => mint !== SOL);
    const missing = unique.filter((mint) => !symbols.has(mint)).slice(0, 30);
    if (missing.length) {
      const found = await d
        .tokenSymbols(missing)
        .catch(
          (error) => (
            logSwallowed("telegram-bot:tickers", error),
            {} as Record<string, string>
          ),
        );
      for (const [mint, symbol] of Object.entries(found))
        if (ticker(symbol) && !isMintPrefixSymbol(mint, symbol))
          symbols.set(mint, ticker(symbol));
    }
    return Object.fromEntries(
      unique.flatMap((mint) =>
        symbols.has(mint) ? [[mint, symbols.get(mint)!]] : [],
      ),
    );
  }
  /** Informational only: a failure shows no warning and never blocks. */
  const warningsFor = (address: string) =>
    (d.poolWarnings?.(address) ?? Promise.resolve([])).catch(
      (error) => (
        logSwallowed("telegram-bot:warningsFor", error),
        [] as string[]
      ),
    );
  /** The market caps (USD) of a screen's tokens, in one bounded read, or
   * their prices in US$ when Ajustes reads the cards in US$ (TokenValue,
   * market-cap-scale.ts); a failure leaves them unknown (the screen shows
   * the pool's prices). */
  async function capsOf(
    pools: { x: { mint: string }; y: { mint: string } }[],
    /** Forces a scale (the token card shows its market cap beside its
     * price either way); absent = Ajustes'. */
    scale?: ValueScale,
  ): Promise<Record<string, TokenValue>> {
    const mints = [
      ...new Set(
        pools
          .map((pool) => marketCapToken(pool)?.mint)
          .filter((mint): mint is string => !!mint),
      ),
    ];
    if (!mints.length) return {};
    const usd =
      d.usdPrices &&
      (scale
        ? scale === "usd"
        : await prefsOf().then(
            (prefs) => prefs.valueScale === "usd",
            () => false,
          ));
    if (usd)
      return d.usdPrices!(mints).then(
        (prices) =>
          Object.fromEntries(
            Object.entries(prices).map(([mint, usdPrice]) => [
              mint,
              { usdPrice },
            ]),
          ),
        (error) => (logSwallowed("telegram-bot:capsOf", error), {}),
      );
    return d
      .marketCaps(mints)
      .catch(
        (error) => (
          logSwallowed("telegram-bot:capsOf", error),
          {} as Record<string, number>
        ),
      );
  }
  async function capOf(pool: { x: { mint: string }; y: { mint: string } }) {
    const token = marketCapToken(pool);
    const scale = poolValueScale(pool, "mc") === "usd" ? "usd" : undefined;
    return token && (await capsOf([pool], scale))[token.mint];
  }
  /** The addresses of the last list this chat was shown, in its order;
   * undefined without one still valid (none, older than its validity, or
   * dated in the future: a clock that went back proves no age). */
  async function listingStateOf(chatId: number) {
    let listing = bot.listings.get(chatId);
    if (!listing) {
      listing = await readListing(chatId, d.store).catch(
        (error) => (logSwallowed("telegram-bot:listingOf", error), undefined),
      );
      if (listing) bot.listings.set(chatId, listing);
    }
    if (!listing) return undefined;
    const age = d.now() - listing.at;
    return age >= 0 && age <= TELEGRAM_LISTING_TTL_MS ? listing : undefined;
  }
  /** A position's number in that list (its own world's, each from 1), the one
   * "/fechar n" follows; 0 when it is not on it. A dollar position in a list
   * saved before the numbering split has none: it would be read as a SOL
   * one. */
  const listedNumber = (
    listing: Awaited<ReturnType<typeof listingStateOf>>,
    position: Position,
  ) => {
    const place = (listing?.addresses ?? []).indexOf(position.address);
    return place < 0
      ? 0
      : worldOf(position) === "USDC"
        ? listing?.sol === undefined
          ? 0
          : place + 1 - listing.sol
        : place + 1;
  };
  /** A position ref (HMAC for this chat) against the current positions.
   * `index`: its number in the last list the chat was shown, the one
   * "/fechar n" follows; absent when it is not on a valid one (a card
   * never shows a number that a command would take for another position). */
  async function locate(
    chatId: number,
    ref: string,
  ): Promise<Located | undefined> {
    const wallet = d.wallet();
    if (!wallet) return undefined;
    const [positions, secret] = await Promise.all([
      bot.readPositions(wallet),
      refSecret(),
    ]);
    const index = positions.findIndex((p) =>
      sameRef(ref, telegramRef(secret, chatId, p.address)),
    );
    if (index < 0) return undefined;
    const position = positions[index];
    const listed = listedNumber(await listingStateOf(chatId), position);
    // "◀ GAMA" and "BETA ▶" of its card: the home's own order.
    const parts = ladderParts(await runningLadders(wallet));
    const loose = positions.filter((p) => !parts.has(p.address));
    const at = loose.indexOf(position);
    const beside = (step: number) => {
      const other = loose[(at + step + loose.length) % loose.length];
      return {
        ref: telegramRef(secret, chatId, other.address),
        name: tokenName(other),
      };
    };
    return {
      wallet,
      position,
      ...(listed > 0 ? { index: listed } : {}),
      ...(at >= 0 && loose.length > 1
        ? { around: { previous: beside(-1), next: beside(1) } }
        : {}),
    };
  }
  /** The ladders not ended yet; an unreadable list has none (their parts are
   * then listed as loose positions). */
  async function runningLadders(wallet: string) {
    const ladders = await d.ladders?.list(wallet).catch((error) => {
      logSwallowed("telegram-bot:runningLadders", error);
    });
    return (ladders ?? []).filter((rule) => rule.state !== "ended");
  }
  /** How long each position has been out of its range ("há 2 dias"), as the
   * range monitor saw it leave (range-alerts.ts); a position whose leaving it
   * did not see is not there. Never fails: the screens only say less. */
  async function outOf(wallet: string) {
    const state = await d.store
      .get<RangeAlertState>(RANGE_ALERT_KIND, wallet)
      .catch((error) => (logSwallowed("telegram-bot:outOf", error), null));
    return new Map(
      [...outSinceOf(state)].flatMap(([address, since]) => {
        const ms = d.now() - since;
        return ms >= 60_000 ? [[address, outForShort(ms)] as const] : [];
      }),
    );
  }
  /** The positions that could have a stop loss and have none in effect, by
   * address: for the home's "sem stop loss". An Auto Grid's position (the
   * grid's follower, the dual) is never one of them: its strategy buys the
   * fall and the bot offers it no TP/SL. Undefined when a list of rules
   * could not be read: an unread rule is not a missing one, so nothing is
   * said. */
  async function noStopOf(wallet: string, positions: readonly Position[]) {
    if (!positions.length) return new Set<string>();
    const rules = await Promise.all([
      d.exits.list(wallet),
      d.followers.list(wallet),
      d.duals ? d.duals.list(wallet) : [],
    ]).catch((error) => (logSwallowed("telegram-bot:noStopOf", error), null));
    if (!rules) return undefined;
    const [exits, followers, duals] = rules;
    const automatic = new Set([
      ...followers
        .filter((rule) => rule.grid && !rule.endedAt)
        .map((rule) => rule.position),
      ...duals.filter((rule) => !rule.endedAt).map((rule) => rule.position),
    ]);
    return new Set(
      positions
        .filter(
          (position) =>
            !automatic.has(position.address) && !stopLossOn(position, exits),
        )
        .map((position) => position.address),
    );
  }
  async function resolvePosition(
    chatId: number,
    wallet: string,
    ref: PositionRef,
    /** The command exists only in the SOL world (the dollar one refuses
     * it): a plain number is the SOL position, never asked. */
    solOnly = false,
  ) {
    const positions = await bot.readPositions(wallet);
    if (ref.kind === "index") {
      // A number is only good against a list the owner was shown: without
      // one (or with an old one) the current order could point "n" at
      // another position than the one read on the screen.
      const state = await listingStateOf(chatId);
      if (!state)
        throw new UserError(
          "Sem uma lista recente neste chat. Envie /pools e use o número da lista.",
        );
      const listing = state.addresses;
      // Each world numbers from 1: "3" is the 3rd SOL position, "d3" the 3rd
      // dollar one. (A list saved before the split numbers SOL as before and
      // cannot be read by "d".)
      const sols = state.sol ?? listing.length;
      if (ref.world === "USDC" && state.sol === undefined)
        throw new UserError(
          "Lista antiga. Envie /pools e use o número da lista.",
        );
      const address =
        ref.world === "USDC"
          ? listing[sols + ref.index - 1]
          : ref.index <= sols
            ? listing[ref.index - 1]
            : undefined;
      // A plain number of the dollar world's list ("💵 d3"), read as the
      // SOL one: the dollar position, if it is there, is said by its name
      // (nothing is done on it).
      const dollarTwin =
        ref.world === undefined && state.sol !== undefined && !solOnly
          ? listing[sols + ref.index - 1]
          : undefined;
      const pairOf = (wanted: string) => {
        const found = positions.find((p) => p.address === wanted);
        return found ? ` (${pairName(found.pool)})` : "";
      };
      if (!address)
        throw new UserError(
          dollarTwin
            ? `Posição ${ref.index} não existe em SOL. Em dólar é d${ref.index}${pairOf(dollarTwin)}: repita o comando com d${ref.index}.`
            : `Posição ${ref.world === "USDC" ? "d" : ref.world === "SOL" ? "s" : ""}${ref.index} não existe. Envie /pools para a lista atual.`,
        );
      // A plain number that the list shows in both worlds (◎ 3 and 💵 d3):
      // never guessed, the owner says which. A TP/SL typed for the dollar one
      // would otherwise switch the SOL one's stop loss off at once.
      if (dollarTwin)
        throw new UserError(
          `O ${ref.index} existe nos dois mundos: ◎ ${ref.index}${pairOf(address)} e 💵 d${ref.index}${pairOf(dollarTwin)}. Repita o comando com s${ref.index} (SOL) ou d${ref.index} (dólar).`,
        );
      const position = positions.find((p) => p.address === address);
      if (!position)
        throw new UserError(
          "Posição não encontrada (pode ter sido fechada). Envie /pools.",
        );
      return position;
    }
    const matches = positions.filter((p) => p.address.startsWith(ref.value));
    if (!matches.length)
      throw new UserError("Posição não encontrada. Envie /pools.");
    if (matches.length > 1)
      throw new UserError("Prefixo ambíguo: informe mais caracteres.");
    return matches[0];
  }
  /** Executing this position (or a bulk run holding it): its busy text. */
  function busyFor(position: string | undefined) {
    const entry = position ? bot.running.get(position) : undefined;
    if (!entry) return undefined;
    const seconds = Math.max(0, Math.round((d.now() - entry.startedAt) / 1000));
    return `⏳ ${entry.label} em execução (${seconds} s). Outras posições estão liberadas.`;
  }
  const pendingOf = (chatId: number) =>
    [...bot.pending.values()].find((p) => p.chatId === chatId);
  // ---- status -------------------------------------------------------------------
  async function rulesFor(wallet: string) {
    const [followers, exits, feesAbove] = await Promise.all([
      d.followers
        .list(wallet)
        .catch((error) => (logSwallowed("telegram-bot:rulesFor#1", error), [])),
      d.exits
        .list(wallet)
        .catch((error) => (logSwallowed("telegram-bot:rulesFor#2", error), [])),
      d.feesAbove
        ?.list(wallet)
        .catch(
          (error) => (logSwallowed("telegram-bot:rulesFor#3", error), []),
        ) ?? [],
    ]);
    // The Auto Grid dual's rules, only when the strategy is on and the wallet
    // has one: otherwise the rules are exactly what they always were.
    const duals = d.duals
      ? await d.duals
          .list(wallet)
          .catch(
            (error) => (logSwallowed("telegram-bot:rulesFor#4", error), []),
          )
      : [];
    const live = duals.filter((rule) => !rule.endedAt);
    return {
      followers,
      exits,
      feesAbove,
      ...(live.length ? { duals: live } : {}),
    };
  }
  async function statusText(chatId: number, owner: TelegramOwner) {
    const s = await d.status();
    const reviews = pendingOf(chatId) ? 1 : 0;
    const wallet = d.wallet();
    const rules = wallet ? await rulesFor(wallet) : undefined;
    const following = rules?.followers.filter((r) => isFollowActive(r)).length;
    const exits = rules?.exits.filter((r) => isExitActive(r)).length;
    return [
      "<b>🩺 Status</b>",
      quote([
        `🟢 Engine online${s.version ? ` · v${escapeHtml(s.version)}` : ""}`,
        s.vault.unlocked
          ? `🔐 Cofre aberto${s.vault.source === "auto" ? " (automático)" : ""}`
          : "🔒 Cofre travado",
        s.vault.unlocked && s.vault.wallet
          ? `💳 <code>${escapeHtml(shortAddress(s.vault.wallet))}</code>`
          : "",
        `🤖 Comandos ativos${owner.username ? ` · @${escapeHtml(owner.username)}` : ""}`,
        `🚀 Envio ${escapeHtml(transportLabel(s.transport, s.tip))}`,
        `⏳ Enviando/confirmando: ${s.activeOperations}${reviews ? ` · revisões: ${reviews}` : ""}`,
        rules
          ? `🧭 Automações: ${following || exits ? `${following} acompanhando · ${exits} TP/SL` : "nenhuma ativa"}`
          : "",
      ]),
      ...(s.automationPaused ? ["⚠️ Pausa global das automações ativa."] : []),
    ].join("\n");
  }
  /** What the opening's plan says about its pool and token: price against
   * the market, a recent exit, and its risk notes (fast pool, several
   * transactions, target below the stop) (opening-checks.ts). */
  const checkLines = (op: Operation) =>
    [
      ...openingCheckLines(op.details ?? {}, d.now()),
      ...openingRiskLines({ ...op, details: op.details ?? {} }),
    ]
      .map((line) => line.text)
      .filter((text) => text !== hookText(op));
  /** A plan that puts SOL in a pool with a warning on its review: the
   * ⚡ Modo rápido stops there. A note (the index could not be read) does
   * not stop it, as an entry limit that could not be checked does not. */
  const attentionOf = (op: Operation, poolWarnings: string[]) =>
    poolWarnings.some((warning) => !isPoolNote(warning)) ||
    openingNeedsReview(op.details ?? {}, d.now());
  /** The automations acting on a position now (a manual plan pauses them
   * and gives them back, as for the panel). */
  const automationsOn = (
    rules: Awaited<ReturnType<typeof rulesFor>>,
    position: string,
  ) => [
    ...(isFollowActive(rules.followers.find((r) => r.position === position))
      ? [FOLLOW_NAME]
      : []),
    ...(isExitActive(rules.exits.find((r) => r.position === position))
      ? ["🎯 TP/SL"]
      : []),
  ];
  async function planOperation(
    input: OperationInput,
    wallet: string,
    grant: string,
    id: string,
    options?: {
      jupiterOrigin?: JupiterOrigin;
      sweepId?: string;
      replan?: boolean;
    },
  ) {
    const op = await d.plan(
      d.validate(input),
      wallet,
      grant,
      `telegram:${id}`,
      ...(options ? [options] : []),
    );
    return { op, reviewHash: d.reviewHash(op) };
  }
  async function balance() {
    const wallet = d.wallet();
    if (!wallet) return undefined;
    const snapshot = await d
      .portfolio(wallet)
      .catch(
        (error) => (logSwallowed("telegram-bot:balance", error), undefined),
      );
    return typeof snapshot?.sol === "number" && Number.isFinite(snapshot.sol)
      ? snapshot.sol
      : undefined;
  }
  return {
    refSecret,
    positionRef,
    commandRef,
    prefsOf,
    savePrefsOf,
    prefsView,
    applyTpslFee,
    keepOf,
    sellKeepOf,
    gridHolding,
    keepShown,
    volumeShown,
    openingShown,
    fastOpenOn,
    stayPrefs,
    withSymbols,
    poolInfo,
    tickers,
    warningsFor,
    capsOf,
    capOf,
    listingStateOf,
    listedNumber,
    locate,
    runningLadders,
    outOf,
    noStopOf,
    resolvePosition,
    busyFor,
    pendingOf,
    rulesFor,
    statusText,
    checkLines,
    attentionOf,
    automationsOn,
    planOperation,
    balance,
  };
}
