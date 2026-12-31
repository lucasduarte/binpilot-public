"use client";

import { uiText, uiLocale } from "@/lib/i18n";
import { useEffect, useMemo, useState } from "react";
import { Flask, MagicWand, PlusCircle } from "@phosphor-icons/react";
import { api } from "@/lib/terminal-api";
import { parseSimulatorLink } from "@/lib/opening-bridge";
import { SavedStrategiesPicker } from "./saved-strategies-picker";
import { DecimalField } from "./decimal-field";
import { PoolChoice } from "./pool-choice";
import { BusyButton } from "./busy-button";
import { DataAge, useAgeKind } from "./data-age";
import type { ReadState } from "@/lib/data-age";
import { usePoolSearch } from "./use-pool-search";
import { strategies, strategyLabels } from "@/lib/strategies";
import {
  SIM_DAYS,
  SIM_DEFAULT,
  maxDrawdown,
  validateOptimization,
  planBins,
  poolPlan,
  simToken,
  simUnit,
  simulateAll,
  strategyProblem,
  type SimDays,
  type SimInput,
  type SimRanked,
  type SimRebalance,
  type SimResult,
  type SimSide,
  type SimStrategy,
} from "@/lib/simulator";
import type { Strategy } from "@/lib/types";
import {
  CompositionChart,
  EquityChart,
  LiquidityReplay,
  PriceRangeChart,
  simAmount,
  simPct,
  simTone,
} from "./simulator-charts";

/** The Simulador page:
 * a pool, a period and a strategy; "Simular" replays it over the
 * pool's 5-minute candles (simulator.ts) against the same range left alone
 * and against holding the tokens; "Otimizar" tries the ranges, shapes and
 * rebalance rules of the same side and ranks them. The data is read once per
 * pool and period (simulator-data.ts); every run after that is local. An
 * estimate: nothing here opens or signs anything. */

const REBALANCE_LABELS: Record<SimRebalance, string> = {
  none: "Não",
  follow: "Seguir o preço",
  "follow-up": "Só se subir",
};
const WAITS = [0, 5, 15, 30, 60];
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** Pools of a search listed under the field. */
const FOUND_POOLS = 8;
const DAY_LABELS: Record<SimDays, string> = {
  1: "1 dia",
  3: "3 dias",
  7: "7 dias",
};

type Data = {
  key: string;
  input?: SimInput;
  error?: string;
  /** When it was read (ms). */ at?: number;
};

/** "Só SOL · 30% abaixo · Bid-Ask · seguir o preço (15 min) · 111 bins". */
export function strategyText(
  strategy: SimStrategy,
  names: { quote: string; token: string },
  bins?: number,
) {
  const side =
    strategy.side === "both"
      ? "Os dois tokens"
      : strategy.side === "quote"
        ? `Só ${names.quote}`
        : `Só ${names.token}`;
  const range =
    strategy.side === "quote"
      ? `${strategy.below}% abaixo`
      : strategy.side === "token"
        ? `${strategy.above}% acima`
        : `${strategy.below}% abaixo / ${strategy.above}% acima`;
  const rebalance =
    strategy.rebalance === "none"
      ? "sem rebalancear"
      : strategy.triggerPercent === 5
        ? "Só se subir 5%"
        : `${REBALANCE_LABELS[strategy.rebalance].toLowerCase()} (${strategy.waitMinutes} min)`;
  return [
    side,
    range,
    strategyLabels[strategy.shape],
    rebalance,
    ...(bins ? [`${bins} bins`] : []),
  ].join(" · ");
}

const SIM_STALE_MS = 5 * 60_000;

export function SimulatorPage({
  hidden,
  pools,
  onOpen,
}: {
  hidden: boolean;
  /** The pools of the open positions, offered as one-tap choices. */
  pools: { address: string; name: string }[];
  /** "Abrir com esta": the Nova posição of the pool, filled with the
   * strategy (opening-bridge.ts); the amount and the review stay there. */
  onOpen?: (address: string, strategy: SimStrategy) => unknown;
}) {
  // The chosen pool, and what the field says: a name being searched, the
  // name of the pool picked from the list, or an address pasted whole.
  const [address, setAddress] = useState("");
  const [text, setText] = useState("");
  const [searching, setSearching] = useState(false);
  const [days, setDays] = useState<SimDays>(3);
  const [deposit, setDeposit] = useState("10");
  const [strategy, setStrategy] = useState<SimStrategy>(SIM_DEFAULT);
  const [data, setData] = useState<Data>();
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SimResult>();
  const [ranked, setRanked] = useState<SimRanked[]>();
  const [cursor, setCursor] = useState(0);
  const [problem, setProblem] = useState("");
  // A link may name the pool (/simulador?pool=<address>) and a strategy to
  // run at once (the Nova posição's "Simular": simulatorHref).
  useEffect(() => {
    const link = parseSimulatorLink(window.location.search);
    if (link.address) {
      setAddress(link.address);
      setText(link.address);
    }
    if (link.strategy) setStrategy(link.strategy);
    if (link.run && link.address && link.strategy)
      void run("simulate", link.strategy, link.address);
    // Once, on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The Scanner's own search, without its filters: a pool the owner names
  // is found whatever its size.
  const term = text.trim();
  const listed = searching && term.length >= 2;
  const search = usePoolSearch(
    term,
    "volume_24h:desc",
    0,
    "{}",
    "degen",
    "",
    !hidden && listed,
  );
  function clearRuns() {
    setResult(undefined);
    setRanked(undefined);
  }
  function pick(pool: { address: string; name: string }) {
    setAddress(pool.address);
    setText(pool.name);
    setSearching(false);
    setProblem("");
    clearRuns();
  }
  const key = `${address}:${days}`;
  const input = data?.key === key ? data.input : undefined;
  const names = input
    ? { quote: simUnit(input.pool), token: simToken(input.pool).symbol }
    : { quote: "SOL", token: "token" };
  const quoteWord = names.quote === "USD" ? "dólar" : names.quote;
  const bins = useMemo(() => {
    if (!input || strategyProblem(strategy, input.pool)) return undefined;
    return planBins(poolPlan(strategy, input.pool));
  }, [input, strategy]);
  const set = (patch: Partial<SimStrategy>) => {
    setStrategy((old) => ({ ...old, ...patch }));
  };

  async function load(pool = address): Promise<SimInput | undefined> {
    if (!ADDRESS.test(pool)) {
      setProblem("Escolha uma pool da lista ou cole o endereço dela.");
      return undefined;
    }
    const key = `${pool}:${days}`;
    // Candles and depth of up to 5 min ago serve another strategy; older, the
    // answer would be about a market that is gone.
    const kept = data?.key === key ? data.input : undefined;
    if (kept && Date.now() - (data?.at ?? 0) <= SIM_STALE_MS) return kept;
    setLoading(true);
    try {
      const read = await api<SimInput>(
        `simulator?address=${encodeURIComponent(pool)}&days=${days}`,
      );
      setData({ key, input: read, at: Date.now() });
      setSearching(false);
      return read;
    } catch (error) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : "Dados da pool indisponíveis agora.";
      // A failed read again leaves the result on screen, with its time.
      if (!kept) setData({ key, error: message });
      setProblem(message);
      return undefined;
    } finally {
      setLoading(false);
    }
  }

  async function run(
    mode: "simulate" | "optimize",
    chosen = strategy,
    pool?: string,
  ) {
    setProblem("");
    const amount = Number(deposit.replace(",", "."));
    if (!(Number.isFinite(amount) && amount > 0)) {
      setProblem("Informe o depósito.");
      return;
    }
    const read = await load(pool);
    if (!read) return;
    const why = strategyProblem(chosen, read.pool);
    if (why) {
      setProblem(why);
      return;
    }
    try {
      // A plain run keeps the last ranking ("Usar" runs one of its rows).
      if (mode === "optimize")
        setRanked(validateOptimization(read, chosen, amount));
      const next = simulateAll(read, chosen, amount);
      setResult(next);
      setCursor(next.run.points.length - 1);
    } catch (error) {
      setProblem(
        error instanceof Error ? error.message : "Não foi possível simular.",
      );
    }
  }

  const resultInput = result && input;
  const unit = names.quote;
  return (
    <section
      className="simulator"
      hidden={hidden}
      aria-label={uiText("Simulador")}
    >
      <p className="sim-intro">
        {uiText(
          "Teste uma estratégia nas velas de 5 min dos últimos dias de uma pool e compare com deixar a mesma faixa parada e com só segurar os tokens.",
        )}
      </p>
      {/* Two columns on a wide screen once there is a result:
           the form stays at the left, beside it. */}
      <div
        className={`sim-columns${(resultInput && result) || (resultInput && ranked) ? " has-output" : ""}`}
      >
        <form
          className="sim-form"
          onSubmit={(event) => {
            event.preventDefault();
            void run("simulate");
          }}
        >
          <div className="sim-row">
            <label className="sim-field sim-pool">
              <span>{uiText("Pool")}</span>
              <input
                value={text}
                onChange={(e) => {
                  const next = e.target.value.trim();
                  setText(e.target.value);
                  setSearching(true);
                  setAddress(ADDRESS.test(next) ? next : "");
                  clearRuns();
                }}
                placeholder={uiText("Token, símbolo ou endereço da pool")}
                maxLength={100}
                spellCheck={false}
                autoComplete="off"
              />
            </label>
            <div className="sim-field">
              <span>{uiText("Período")}</span>
              <div
                className="segmented"
                role="group"
                aria-label={uiText("Período")}
              >
                {SIM_DAYS.map((d) => (
                  <button
                    key={d}
                    type="button"
                    className={d === days ? "active" : undefined}
                    aria-pressed={d === days}
                    onClick={() => {
                      setDays(d);
                      clearRuns();
                    }}
                  >
                    {uiText(DAY_LABELS[d])}
                  </button>
                ))}
              </div>
            </div>
            <label className="sim-field sim-amount">
              <span>
                {uiText("Depósito")}
                {input ? uiText(` (${unit})`) : ""}
              </span>
              <input
                inputMode="decimal"
                value={deposit}
                onChange={(e) => setDeposit(e.target.value)}
              />
            </label>
          </div>
          {listed && (
            <div
              className="pool-choices"
              aria-label={uiText("Pools encontradas")}
            >
              {search.loading ? (
                <small className="muted" role="status">
                  {uiText("Buscando pools…")}
                </small>
              ) : search.error ? (
                <p className="field-error" role="alert">
                  {uiText(search.error)}
                </p>
              ) : search.pools.length === 0 ? (
                <small className="muted" role="status">
                  {uiText("Nenhuma pool da Meteora para essa busca.")}
                </small>
              ) : (
                search.pools
                  .slice(0, FOUND_POOLS)
                  .map((p) => (
                    <PoolChoice
                      key={p.address}
                      pool={p}
                      selected={p.address === address}
                      onPick={() => pick(p)}
                    />
                  ))
              )}
            </div>
          )}
          {pools.length > 0 && (
            <div
              className="sim-picks"
              aria-label={uiText("Pools das suas posições")}
            >
              {pools.map((p) => (
                <button
                  key={p.address}
                  type="button"
                  className={`sim-pick${p.address === address ? " active" : ""}`}
                  onClick={() => pick(p)}
                >
                  {p.name}
                </button>
              ))}
            </div>
          )}
          <div className="sim-row">
            <div className="sim-field">
              <span>{uiText("Lado")}</span>
              <div
                className="segmented"
                role="group"
                aria-label={uiText("Lado")}
              >
                {(["quote", "both", "token"] as SimSide[]).map((side) => (
                  <button
                    key={side}
                    type="button"
                    className={side === strategy.side ? "active" : undefined}
                    aria-pressed={side === strategy.side}
                    onClick={() => set({ side })}
                  >
                    {side === "both"
                      ? uiText("Os dois")
                      : side === "quote"
                        ? uiText(`Só ${input ? quoteWord : "SOL / USD"}`)
                        : uiText(`Só ${names.token}`)}
                  </button>
                ))}
              </div>
            </div>
            <label className="sim-field sim-pct">
              <span>{uiText("% abaixo")}</span>
              {strategy.side === "token" ? (
                <input value="" disabled readOnly />
              ) : (
                <DecimalField
                  value={strategy.below}
                  fallback={SIM_DEFAULT.below}
                  onChange={(below) => set({ below })}
                />
              )}
            </label>
            <label className="sim-field sim-pct">
              <span>{uiText("% acima")}</span>
              {strategy.side === "quote" ? (
                <input value="" disabled readOnly />
              ) : (
                <DecimalField
                  value={strategy.above}
                  fallback={SIM_DEFAULT.above}
                  onChange={(above) => set({ above })}
                />
              )}
            </label>
            <label className="sim-field">
              <span>{uiText("Formato")}</span>
              <select
                value={strategy.shape}
                onChange={(e) => set({ shape: e.target.value as Strategy })}
              >
                {strategies.map((s) => (
                  <option key={s} value={s}>
                    {uiText(strategyLabels[s])}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="sim-row">
            <div className="sim-field">
              <span>{uiText("Rebalancear ao sair da faixa")}</span>
              <div
                className="segmented"
                role="group"
                aria-label={uiText("Rebalancear")}
              >
                {(["none", "follow", "follow-up"] as SimRebalance[]).map(
                  (r) => (
                    <button
                      key={r}
                      type="button"
                      className={
                        r === strategy.rebalance ? "active" : undefined
                      }
                      aria-pressed={r === strategy.rebalance}
                      onClick={() =>
                        set({ rebalance: r, triggerPercent: undefined })
                      }
                    >
                      {uiText(REBALANCE_LABELS[r])}
                    </button>
                  ),
                )}
              </div>
            </div>
            <label className="sim-field">
              <span>{uiText("Esperar fora")}</span>
              <select
                value={
                  strategy.triggerPercent === 5 ? "up5" : strategy.waitMinutes
                }
                disabled={strategy.rebalance === "none"}
                onChange={(e) =>
                  set(
                    e.target.value === "up5"
                      ? { waitMinutes: 0, triggerPercent: 5 }
                      : {
                          waitMinutes: Number(e.target.value),
                          triggerPercent: undefined,
                        },
                  )
                }
              >
                {strategy.rebalance === "follow-up" && (
                  <option value="up5">{uiText("5% acima da faixa")}</option>
                )}
                {WAITS.map((w) => (
                  <option key={w} value={w}>
                    {w ? uiText(`${w} min`) : uiText("Na hora")}
                  </option>
                ))}
              </select>
            </label>
            <div className="sim-actions">
              {bins !== undefined && (
                <span className="sim-bins">
                  {uiText(bins)} {uiText("bins")}
                </span>
              )}
              <button
                type="submit"
                className="button small primary"
                disabled={loading}
              >
                <Flask size={13} />
                {loading ? uiText("Lendo a pool…") : uiText("Simular")}
              </button>
              <button
                type="button"
                className="button small"
                disabled={loading}
                onClick={() => void run("optimize")}
                title={uiText(
                  "Testa as faixas, formatos e rebalanceamentos deste lado e ordena pelo resultado",
                )}
              >
                <MagicWand size={13} />
                {uiText("Otimizar")}
              </button>
            </div>
          </div>
          <SavedStrategiesPicker
            current={() =>
              Number.isFinite(strategy.below) && Number.isFinite(strategy.above)
                ? { strategy }
                : "Corrija a porcentagem da faixa antes de salvar."
            }
            describe={(entry) => strategyText(entry.strategy, names)}
            onPick={(entry) => {
              setStrategy(entry.strategy);
              setResult(undefined);
            }}
          />
          {problem && (
            <p className="field-error" role="alert">
              {uiText(problem)}
            </p>
          )}
        </form>

        <div className="sim-output">
          {resultInput && result && (
            <SimulatorResult
              input={resultInput}
              result={result}
              cursor={cursor}
              setCursor={setCursor}
              names={names}
              read={{ at: data?.at, busy: loading }}
              onRead={() => void run("simulate", result.run.strategy)}
              onOpen={
                onOpen && ((chosen) => onOpen(resultInput.pool.address, chosen))
              }
            />
          )}

          {resultInput && ranked && (
            <SimulatorRanked
              ranked={ranked}
              names={names}
              onUse={(chosen) => {
                setStrategy(chosen);
                void run("simulate", chosen);
              }}
              onOpen={
                onOpen && ((chosen) => onOpen(resultInput.pool.address, chosen))
              }
            />
          )}

          <p className="sim-note">
            {uiText(
              "Estimativa: as taxas saem do volume de cada vela, espalhado pelos bins por onde o preço passou, na sua parte da liquidez (a da pool de agora, na mesma distância do preço). Rebalancear paga 2 transações e a taxa da pool + 0.1% no que precisar trocar. Taxas contadas pelo valor na hora, sem reinvestir. Resultado passado não garante o futuro.",
            )}
          </p>
        </div>
      </div>
    </section>
  );
}

export function SimulatorResult({
  input,
  result,
  cursor,
  setCursor,
  names,
  read,
  onRead,
  onOpen,
}: {
  input: SimInput;
  result: SimResult;
  cursor: number;
  setCursor: (index: number) => void;
  names: { quote: string; token: string };
  /** When the candles and the depth were read (lib/data-age.ts). */
  read?: ReadState;
  /** The same strategy over a new read. */
  onRead?: () => void;
  onOpen?: (strategy: SimStrategy) => unknown;
}) {
  const aged = useAgeKind(read ?? {}, SIM_STALE_MS) === "old";
  const unit = names.quote;
  const same = result.run === result.idle;
  // The tiles in the quote token or in % of the deposit;
  // the fall from the peak is always in % of that peak in "%".
  const [inPercent, setInPercent] = useState(false);
  const share = (value: number) =>
    inPercent
      ? `${((value / result.deposit) * 100).toFixed(2)}%`
      : simAmount(value, unit);
  const fall = (values: number[]) => {
    const worst = maxDrawdown([result.deposit, ...values]);
    // Dust of the sums is no fall ("−0 SOL").
    return worst.pct >= 0.005
      ? inPercent
        ? `−${worst.pct.toFixed(2)}%`
        : `−${simAmount(worst.amount, unit)}`
      : "nenhuma";
  };
  const tiles = [
    {
      key: "run",
      title: same ? "Esta faixa" : "Estratégia",
      pnl: result.run.final.pnl,
      pct: result.run.final.pnlPct,
      lines: [
        ["Taxas", share(result.run.final.fees)],
        ["Custos", share(result.run.final.costs)],
        ["Queda máxima", fall(result.run.points.map((p) => p.value))],
        ["Rebalanceamentos", String(result.run.final.rebalances)],
        ["Na faixa", `${Math.round(result.run.final.inRange * 100)}%`],
      ],
    },
    ...(same
      ? []
      : [
          {
            key: "idle",
            title: "LP parado",
            pnl: result.idle.final.pnl,
            pct: result.idle.final.pnlPct,
            lines: [
              ["Taxas", share(result.idle.final.fees)],
              ["Queda máxima", fall(result.idle.points.map((p) => p.value))],
              ["Na faixa", `${Math.round(result.idle.final.inRange * 100)}%`],
            ],
          },
        ]),
    {
      key: "hodl",
      title: "HODL",
      pnl: result.hodlFinal.pnl,
      pct: result.hodlFinal.pnlPct,
      lines: [
        ["Queda máxima", fall(result.hodl.map((h) => h.value))],
        ["", "Segurar os tokens do depósito"],
      ],
    },
  ];
  const vsHodl = result.run.final.value - result.hodlFinal.value;
  const vsIdle = result.run.final.value - result.idle.final.value;
  const first = input.candles[0].t;
  const last = input.candles.at(-1)!.t;
  // A pool younger than the period: say how much history there was.
  const hours = Math.round((last - first + 300) / 3600);
  const short = hours < input.days * 24 - 1;
  return (
    <section
      className="sim-result"
      aria-label={uiText("Resultado da simulação")}
    >
      <p className="sim-summary">
        <strong>{input.pool.name}</strong> ·{" "}
        {uiText(strategyText(result.run.strategy, names, result.run.bins))} ·{" "}
        {uiText(simAmount(result.deposit, unit))} ·{" "}
        {new Date(first * 1000).toLocaleDateString(uiLocale())} {uiText("a")}{" "}
        {new Date(last * 1000).toLocaleDateString(uiLocale())}
        {short && uiText(` (${hours} h de histórico)`)} {uiText("· Cobertura")}{" "}
        {Math.min(
          100,
          (100 * input.candles.length) / (input.days * 288),
        ).toFixed(1)}
        {uiText(
          "% das velas de 5 min. Liquidez e taxas históricas aproximadas.",
        )}
        {result.run.strategy.rebalance !== "none" &&
          !result.run.strategy.triggerPercent &&
          uiText(
            " Regra exclusiva do simulador. O acompanhamento ficará desligado na abertura.",
          )}
      </p>
      <div
        className="segmented sim-units"
        role="group"
        aria-label={uiText("Mostrar os resultados em")}
      >
        {[false, true].map((percent) => (
          <button
            key={String(percent)}
            type="button"
            className={percent === inPercent ? "active" : undefined}
            aria-pressed={percent === inPercent}
            onClick={() => setInPercent(percent)}
          >
            {percent ? "%" : unit}
          </button>
        ))}
      </div>
      <div className="sim-tiles">
        {tiles.map((tile) => (
          <article key={tile.key} className={`sim-tile is-${tile.key}`}>
            <h3>
              {/* The colour of its line in the charts below. */}
              <i className={`sim-key is-${tile.key}`} aria-hidden="true" />
              {uiText(tile.title)}
            </h3>
            <strong className={simTone(tile.pnl)}>
              {inPercent
                ? uiText(simPct(tile.pct))
                : uiText(simAmount(tile.pnl, unit, true))}
            </strong>
            <span className={simTone(tile.pnl)}>
              {inPercent
                ? uiText(simAmount(tile.pnl, unit, true))
                : uiText(simPct(tile.pct))}
            </span>
            <dl>
              {tile.lines.map(([label, value]) =>
                label ? (
                  <div key={label}>
                    <dt>{uiText(label)}</dt>
                    <dd>{uiText(value)}</dd>
                  </div>
                ) : (
                  <div key={value}>
                    <dd className="muted">{uiText(value)}</dd>
                  </div>
                ),
              )}
            </dl>
          </article>
        ))}
      </div>
      <p className="sim-verdict">
        {same ? uiText("Esta faixa") : uiText("A estratégia")}{" "}
        {uiText("terminou")}{" "}
        <b className={simTone(vsHodl)}>
          {uiText(simAmount(vsHodl, unit, true))}
        </b>{" "}
        {uiText("contra segurar os tokens")}
        {!same && (
          <>
            {" "}
            {uiText("e")}{" "}
            <b className={simTone(vsIdle)}>
              {uiText(simAmount(vsIdle, unit, true))}
            </b>{" "}
            {uiText("contra deixar parado")}
          </>
        )}
        .
        {same &&
          result.run.strategy.rebalance !== "none" &&
          uiText(
            " Nenhum rebalanceamento foi preciso: o preço não saiu da faixa por tempo bastante.",
          )}
      </p>
      {onOpen && (
        <p className="sim-open">
          <BusyButton
            className="button small primary"
            busyText="Lendo a pool…"
            onPress={() => onOpen(result.run.strategy)}
            title={uiText(
              "Abre a Nova posição desta pool com o lado, a faixa e o formato desta estratégia; o valor e a revisão ficam com você",
            )}
          >
            <PlusCircle size={13} />
            {uiText("Abrir com esta")}
          </BusyButton>
        </p>
      )}
      {read?.at !== undefined && (
        <p className="sim-read">
          <DataAge
            read={read}
            staleMs={SIM_STALE_MS}
            label="Velas e liquidez lidas"
          />
          {aged && onRead && (
            <button
              type="button"
              className="text-button"
              disabled={read.busy}
              onClick={onRead}
            >
              {read.busy ? uiText("Lendo a pool…") : uiText("Ler de novo")}
            </button>
          )}
        </p>
      )}
      <EquityChart result={result} unit={unit} />
      <PriceRangeChart
        input={input}
        run={result.run}
        cursor={cursor}
        onCursor={setCursor}
        unit={unit}
      />
      <CompositionChart
        run={result.run}
        unit={unit}
        token={names.token}
        cursor={cursor}
        onCursor={setCursor}
      />
      <LiquidityReplay
        input={input}
        run={result.run}
        index={Math.min(cursor, result.run.points.length - 1)}
        setIndex={setCursor}
        unit={unit}
        token={names.token}
      />
    </section>
  );
}

/** "Otimizar": the 10 best of the strategies tried, each with "Usar". */
export function SimulatorRanked({
  ranked,
  names,
  onUse,
  onOpen,
}: {
  ranked: SimRanked[];
  names: { quote: string; token: string };
  onUse: (strategy: SimStrategy) => void;
  onOpen?: (strategy: SimStrategy) => void;
}) {
  const unit = names.quote;
  return (
    <section className="sim-ranked" aria-label={uiText("Otimizar")}>
      <h3>
        {uiText("Otimizar")}{" "}
        <small>
          {uiText(
            "Ordem pelo treino (70% inicial) · validação independente no trecho final (30%) ·",
          )}{" "}
          {uiText(ranked.length)} {uiText("estratégias testadas · as")}{" "}
          {Math.min(10, ranked.length)} {uiText("melhores")}
        </small>
      </h3>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>{uiText("Estratégia")}</th>
              <th>{uiText("Treino")}</th>
              <th>{uiText("Validação")}</th>
              <th>{uiText("Taxas")}</th>
              <th>{uiText("Rebal.")}</th>
              <th>{uiText("Na faixa")}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {ranked.slice(0, 10).map((r, i) => (
              <tr key={i}>
                <td>{uiText(i + 1)}</td>
                <td className="sim-ranked-strategy">
                  {uiText(strategyText(r.strategy, names, r.bins))}
                </td>
                <td className={simTone(r.final.pnl)}>
                  {uiText(simAmount(r.final.pnl, unit, true))}{" "}
                  <small>{uiText(simPct(r.final.pnlPct))}</small>
                </td>
                <td className={simTone(r.validation?.pnl ?? 0)}>
                  {r.validation ? uiText(simPct(r.validation.pnlPct)) : "—"}
                </td>
                <td>{uiText(simAmount(r.final.fees, unit))}</td>
                <td>{uiText(r.final.rebalances)}</td>
                <td>{Math.round(r.final.inRange * 100)}%</td>
                <td>
                  <span className="sim-row-actions">
                    <button
                      type="button"
                      className="button small"
                      onClick={() => onUse(r.strategy)}
                    >
                      {uiText("Usar")}
                    </button>
                    {onOpen && (
                      <button
                        type="button"
                        className="button small"
                        onClick={() => onOpen(r.strategy)}
                        title={uiText(
                          "Abre a Nova posição com esta estratégia",
                        )}
                      >
                        {uiText("Abrir")}
                      </button>
                    )}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
