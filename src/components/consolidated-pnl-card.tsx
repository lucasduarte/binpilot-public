"use client";
import { uiText, uiLocale } from "@/lib/i18n";
import { terminalFetch } from "@/lib/browser-key";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { TokenLabel, CurrencyMark, loadTokenMetadata } from "./token-avatar";
import type { TokenMetadata } from "@/lib/token-images";
import { DownloadSimple, X } from "@phosphor-icons/react";
import {
  consolidatedMembers,
  groupPnlPositions,
  pnlTokenIdentity,
  pnlTokenSymbol,
  GROUP_TIME_ZONE,
} from "@/lib/consolidated-pnl";
import { cardAmount } from "@/lib/card-format";
import { countOf } from "@/lib/plural";
import type {
  Position,
  WalletClosedPosition,
  WalletHistoryPage,
  WalletHistoryPool,
} from "@/lib/types";
import type { PnlShareModel } from "@/lib/pnl-share-card";
import { NO_OPS, PnlShareDialog } from "./pnl-share-dialog";
import { quoteSigned } from "./usdc-ui";

const short = (s: string) => `${s.slice(0, 5)}…${s.slice(-5)}`;
const when = (s: string) =>
  new Date(s).toLocaleTimeString(uiLocale(), {
    timeZone: GROUP_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
  });
const poolToken = (p: WalletHistoryPool) =>
  pnlTokenIdentity(
    { mint: p.tokenX, symbol: p.symbolX },
    { mint: p.tokenY, symbol: p.symbolY },
  );
async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  const r = await terminalFetch(`/api/terminal/${path}`, { signal });
  const data = await r.json();
  if (!r.ok || data.error)
    throw new Error(data.error || "Não foi possível consultar o histórico.");
  return data;
}

export function ConsolidatedPnlCard({
  wallet,
  network,
  positions,
  observedAt,
  hidden,
  loading: portfolioLoading = false,
}: {
  wallet: string;
  network: string;
  positions: Position[];
  observedAt: string;
  hidden: boolean;
  loading?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [metadata, setMetadata] = useState<Map<string, TokenMetadata>>(
    new Map(),
  );
  const [snapshot, setSnapshot] = useState<{
    positions: Position[];
    observedAt: string;
  }>({ positions: [], observedAt: "" });
  const [model, setModel] = useState<PnlShareModel | null>(null);
  const [includeClosed, setIncludeClosed] = useState(true);
  const [pools, setPools] = useState<WalletHistoryPool[]>([]);
  const [closed, setClosed] = useState<WalletClosedPosition[]>([]);
  const metadataMints = [
    ...new Set([
      ...snapshot.positions.flatMap((p) => [p.pool.x.mint, p.pool.y.mint]),
      ...pools.flatMap((p) => [p.tokenX, p.tokenY]),
      ...closed.flatMap((p) => [p.pool.tokenX, p.pool.tokenY]),
    ]),
  ]
    .sort()
    .join(",");
  useEffect(() => {
    if (!open || !metadataMints) return;
    let active = true;
    void Promise.all(metadataMints.split(",").map(loadTokenMetadata)).then(
      (tokens) => {
        if (active) setMetadata(new Map(tokens.map((t) => [t.mint, t])));
      },
    );
    return () => {
      active = false;
    };
  }, [open, metadataMints, network]);
  const [historyBusy, setHistoryBusy] = useState(false),
    [closedBusy, setClosedBusy] = useState(false);
  const [historyError, setHistoryError] = useState(""),
    [closedError, setClosedError] = useState("");
  const [historyReady, setHistoryReady] = useState(false);
  const [token, setToken] = useState(""),
    [day, setDay] = useState(""),
    [minutes, setMinutes] = useState(60);
  const [revision, setRevision] = useState(0),
    [progress, setProgress] = useState("");
  const dialog = useRef<HTMLElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    setModel(null);
  }, []);
  useEffect(() => {
    close();
    setPools([]);
    setClosed([]);
    setToken("");
    setDay("");
  }, [wallet, network, close]);
  function start() {
    if (!token && positions[0])
      setToken(
        pnlTokenIdentity(positions[0].pool.x, positions[0].pool.y).token,
      );
    setSnapshot({
      positions,
      observedAt: observedAt || new Date().toISOString(),
    });
    setModel(null);
    setDay("");
    setOpen(true);
  }
  useEffect(() => {
    if (!open || model) return;
    const previous = document.activeElement as HTMLElement | null;
    const main = document.querySelector("main"),
      header = document.querySelector("header");
    main?.setAttribute("inert", "");
    header?.setAttribute("inert", "");
    dialog.current?.querySelector<HTMLElement>("button")?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      if (e.key !== "Tab") return;
      const nodes = Array.from(
        dialog.current?.querySelectorAll<HTMLElement>(
          "button:not(:disabled),input,select,a[href]",
        ) || [],
      );
      if (e.shiftKey && document.activeElement === nodes[0]) {
        e.preventDefault();
        nodes.at(-1)?.focus();
      } else if (!e.shiftKey && document.activeElement === nodes.at(-1)) {
        e.preventDefault();
        nodes[0]?.focus();
      }
    };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      main?.removeAttribute("inert");
      header?.removeAttribute("inert");
      previous?.focus();
    };
  }, [open, model, close]);
  useEffect(() => {
    if (!open || !includeClosed) return;
    const controller = new AbortController();
    setHistoryBusy(true);
    setHistoryReady(false);
    setHistoryError("");
    setPools([]);
    void (async () => {
      try {
        if (network !== "mainnet-beta")
          throw new Error(
            "Histórico consolidado disponível na Mainnet. Você pode usar apenas as posições abertas.",
          );
        const found = new Map<string, WalletHistoryPool>();
        for (let page = 1; ; page++) {
          if (controller.signal.aborted) return;
          const data = await read<WalletHistoryPage>(
            `wallet/${wallet}/history?page=${page}`,
            controller.signal,
          );
          for (const p of data.pools) found.set(p.address, p);
          if (!data.hasNext) break;
          if (!data.pools.length || page >= 10000)
            throw new Error(
              "Histórico incompleto. Tente atualizar a consulta.",
            );
        }
        if (controller.signal.aborted) return;
        setPools([...found.values()]);
        setHistoryReady(true);
      } catch (e) {
        if (!controller.signal.aborted)
          setHistoryError(
            e instanceof Error ? e.message : "Falha no histórico.",
          );
      } finally {
        if (!controller.signal.aborted) setHistoryBusy(false);
      }
    })();
    return () => controller.abort();
  }, [open, includeClosed, wallet, network, revision]);

  const options = useMemo(() => {
    const tokens = new Map<string, string>();
    for (const p of snapshot.positions) {
      const t = pnlTokenIdentity(
        {
          ...p.pool.x,
          symbol: pnlTokenSymbol(p.pool.x.mint, p.pool.x.symbol, metadata),
        },
        {
          ...p.pool.y,
          symbol: pnlTokenSymbol(p.pool.y.mint, p.pool.y.symbol, metadata),
        },
      );
      tokens.set(t.token, t.symbol);
    }
    if (includeClosed)
      for (const p of pools) {
        const t = poolToken({
          ...p,
          symbolX: pnlTokenSymbol(p.tokenX, p.symbolX, metadata),
          symbolY: pnlTokenSymbol(p.tokenY, p.symbolY, metadata),
        });
        if (!tokens.has(t.token)) tokens.set(t.token, t.symbol);
      }
    return [...tokens]
      .map(([mint, symbol]) => ({ mint, symbol }))
      .sort((a, b) => a.symbol.localeCompare(b.symbol));
  }, [snapshot, includeClosed, pools, metadata]);
  const selected = options.some((o) => o.mint === token)
    ? token
    : options[0]?.mint || "";

  useEffect(() => {
    setClosed([]);
    setClosedError("");
    setProgress("");
    if (!open || !includeClosed || !historyReady || !selected) {
      setClosedBusy(false);
      return;
    }
    const controller = new AbortController();
    const relevant = pools.filter((p) => poolToken(p).token === selected);
    setClosedBusy(true);
    void (async () => {
      const rows: WalletClosedPosition[] = [];
      let next = 0,
        done = 0;
      try {
        await Promise.all(
          Array.from({ length: Math.min(3, relevant.length) }, async () => {
            while (next < relevant.length && !controller.signal.aborted) {
              const p = relevant[next++];
              const data = await read<{ positions: WalletClosedPosition[] }>(
                `wallet/${wallet}/history/${p.address}`,
                controller.signal,
              );
              if (controller.signal.aborted) return;
              rows.push(...data.positions);
              setProgress(`${++done}/${relevant.length} pools consultadas`);
            }
          }),
        );
        if (!controller.signal.aborted) setClosed(rows);
      } catch (e) {
        if (!controller.signal.aborted) {
          setClosedError(
            e instanceof Error ? e.message : "Falha ao consultar as pools.",
          );
          controller.abort();
          setClosedBusy(false);
        }
      } finally {
        if (!controller.signal.aborted) setClosedBusy(false);
      }
    })();
    return () => controller.abort();
  }, [open, includeClosed, historyReady, selected, pools, wallet, revision]);

  const candidates = useMemo(
    () =>
      consolidatedMembers(
        snapshot.positions,
        includeClosed ? closed : [],
        snapshot.observedAt,
        metadata,
      ),
    [snapshot, closed, includeClosed, metadata],
  );
  const members = candidates.members.filter((m) => m.token === selected);
  const groups = groupPnlPositions(members, snapshot.observedAt, minutes);
  const days = [...new Set(groups.map((g) => g.day))].sort().reverse();
  const selectedDay = days.includes(day) ? day : days[0] || "";
  const loading =
    includeClosed &&
    (historyBusy || closedBusy || (!historyReady && !historyError));
  const error = includeClosed && (historyError || closedError);
  const shown = groups.filter((g) => g.day === selectedDay);

  return (
    <>
      <button
        className="button small"
        disabled={!wallet || portfolioLoading}
        onClick={start}
      >
        <DownloadSimple size={17} /> {uiText("Card geral")}
      </button>
      {open &&
        createPortal(
          model ? (
            <PnlShareDialog
              shareModel={model}
              operations={NO_OPS}
              hidden={hidden}
              onClose={() => setModel(null)}
            />
          ) : (
            <div className="modal-backdrop" onClick={close}>
              <section
                ref={dialog}
                className="dialog consolidated-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="consolidated-title"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="dialog-heading">
                  <div>
                    <span className="eyebrow">
                      {uiText("PNL CONSOLIDADO ·")} {short(wallet)}
                    </span>
                    <h2 id="consolidated-title">
                      {uiText("Card geral por token")}
                    </h2>
                  </div>
                  <button
                    className="icon-button"
                    aria-label={uiText("Fechar card geral")}
                    onClick={close}
                  >
                    <X size={22} />
                  </button>
                </div>
                <div className="consolidated-controls">
                  <label>
                    {uiText("Token")}
                    <select
                      value={selected}
                      onChange={(e) => {
                        setToken(e.target.value);
                        setDay("");
                      }}
                    >
                      {!options.length && (
                        <option value="">
                          {uiText("Nenhum token disponível")}
                        </option>
                      )}
                      {options.map((o) => (
                        <option key={o.mint} value={o.mint}>
                          {o.symbol} · {short(o.mint)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {uiText("Dia de abertura")}
                    <select
                      value={selectedDay}
                      onChange={(e) => setDay(e.target.value)}
                    >
                      {!days.length && (
                        <option value="">
                          {uiText("Sem aberturas indexadas")}
                        </option>
                      )}
                      {days.map((d) => (
                        <option key={d} value={d}>
                          {uiText(d.split("-").reverse().join("/"))}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {uiText("Intervalo entre aberturas")}
                    <select
                      value={minutes}
                      onChange={(e) => setMinutes(Number(e.target.value))}
                    >
                      {[15, 30, 60, 120, 240, 1440].map((m) => (
                        <option key={m} value={m}>
                          {m === 1440
                            ? uiText("Mesmo dia inteiro")
                            : m < 60
                              ? uiText(`${m} minutos`)
                              : uiText(`${m / 60} hora${m > 60 ? "s" : ""}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={includeClosed}
                    onChange={(e) => setIncludeClosed(e.target.checked)}
                  />
                  {uiText("Incluir encerradas · 365 dias")}
                </label>
                {loading && (
                  <p role="status">
                    {uiText("Consultando histórico real…")} {uiText(progress)}
                  </p>
                )}
                {error && (
                  <p className="error-banner" role="alert">
                    {uiText(error)}
                  </p>
                )}
                {!loading && (
                  <button
                    className="text-button"
                    onClick={() => setRevision((n) => n + 1)}
                  >
                    {uiText("Atualizar histórico")}
                  </button>
                )}
                {!!candidates.missingOpening && (
                  <p className="muted">
                    {uiText(
                      `${countOf(candidates.missingOpening, "posição", "posições")} sem data de abertura.`,
                    )}
                  </p>
                )}
                {!loading && !error && !shown.length && (
                  <p className="muted">{uiText("Sem posições.")}</p>
                )}
                {!loading && !error && (
                  <div className="consolidated-groups">
                    {shown.map((g) => (
                      <article
                        className="panel consolidated-group"
                        key={g.id}
                        aria-label={uiText(
                          `Grupo ${g.symbol} ${when(g.members[0].openedAt)}`,
                        )}
                      >
                        <div className="section-heading">
                          <div>
                            <h3>
                              <TokenLabel
                                token={{ mint: g.token, symbol: g.symbol }}
                              />{" "}
                              · {when(g.members[0].openedAt)}
                              {when(g.members.at(-1)!.openedAt) !==
                                when(g.members[0].openedAt) &&
                                `–${when(g.members.at(-1)!.openedAt)}`}
                            </h3>
                            <p>
                              {uiText(
                                `${countOf(g.members.length, "posição", "posições")} · ${countOf(g.model.consolidated!.pools, "pool", "pools")} · ${countOf(g.model.consolidated!.open, "aberta", "abertas")} / ${countOf(g.model.consolidated!.closed, "encerrada", "encerradas")}`,
                              )}
                            </p>
                          </div>
                          <button
                            className="button primary small"
                            onClick={() => setModel(g.model)}
                          >
                            {uiText("Gerar card geral")}
                          </button>
                        </div>
                        <div className="consolidated-values">
                          {g.members.every((m) => m.world === "USDC") ? (
                            <strong>
                              <CurrencyMark currency="usd" />
                              {hidden
                                ? "••••••"
                                : uiText(quoteSigned("USDC", g.model.usd))}
                            </strong>
                          ) : (
                            <>
                              <strong>
                                <CurrencyMark currency="usd" />
                                {hidden
                                  ? "••••••"
                                  : cardAmount(g.model.usd, "usd", true)}
                              </strong>
                              <strong>
                                <CurrencyMark currency="sol" />
                                {hidden
                                  ? "••••••"
                                  : cardAmount(g.model.sol, "sol", true)}
                              </strong>
                            </>
                          )}
                          {g.model.pnlStatus !== "ready" && (
                            <span className="badge">
                              {uiText("PnL parcial")}
                            </span>
                          )}
                        </div>
                        {g.model.reason && (
                          <p className="muted">{uiText(g.model.reason)}</p>
                        )}
                        <ul className="consolidated-members">
                          {g.members.map((m) => (
                            <li key={m.address}>
                              <span>
                                {m.model.name} · {uiText(when(m.openedAt))} ·{" "}
                                {m.model.state === "open"
                                  ? uiText("Aberta")
                                  : uiText("Encerrada")}
                              </span>
                              <span className="mono">
                                {short(m.address)} {uiText("· pool")}{" "}
                                {short(m.pool)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </article>
                    ))}
                  </div>
                )}
              </section>
            </div>
          ),
          document.body,
        )}
    </>
  );
}
