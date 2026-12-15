"use client";
import { uiText } from "@/lib/i18n";
import { TokenLabel } from "./token-avatar";

import { useMemo, useState } from "react";
import Decimal from "decimal.js";
import type { Operation } from "@/lib/types";

const Precise = Decimal.clone({ precision: 80 });
const PAGE_SIZE = 35;
type Side = "X" | "Y";
type BinState = "confirmed" | "pending" | "not-selected";
const stateLabels: Record<BinState, string> = {
  confirmed: "Confirmado",
  pending: "Selecionado",
  "not-selected": "Não selecionado",
};

export function reshapeRawAmount(raw: string, decimals: number) {
  const digits = raw.replace(/^0+(?=\d)/, "").padStart(decimals + 1, "0");
  if (!decimals) return digits;
  const fractional = digits.slice(-decimals).replace(/0+$/, "");
  return `${digits.slice(0, -decimals)}${fractional ? `.${fractional}` : ""}`;
}

export function reshapePreviewModel(operation: Operation, side: Side) {
  const preview = operation.reshapePreview;
  const { decimalsX, decimalsY, binStep } = operation.details;
  const minimum = operation.input.minBin;
  const maximum = operation.input.maxBin;
  if (
    !preview ||
    !Number.isSafeInteger(preview.active) ||
    !Array.isArray(preview.bins) ||
    !preview.bins.length ||
    preview.bins.length > 1400 ||
    !Number.isSafeInteger(minimum) ||
    !Number.isSafeInteger(maximum) ||
    maximum! - minimum! + 1 !== preview.bins.length ||
    typeof decimalsX !== "number" ||
    typeof decimalsY !== "number" ||
    !Number.isSafeInteger(decimalsX) ||
    !Number.isSafeInteger(decimalsY) ||
    decimalsX < 0 ||
    decimalsY < 0 ||
    decimalsX > 255 ||
    decimalsY > 255
  )
    return null;
  const decimals = side === "X" ? decimalsX : decimalsY;
  const confirmed = [
    ...(operation.reshapeContinuation?.completedRanges || []),
    ...(operation.steps || []).flatMap((step) =>
      step.status === "confirmed" && step.reshapeBlock?.kind === "liquidity"
        ? [step.reshapeBlock]
        : [],
    ),
  ];
  const pricesAvailable =
    typeof binStep === "number" && Number.isFinite(binStep) && binStep > 0;
  const ratio = pricesAvailable
    ? new Precise(1).plus(new Precise(binStep).div(10000))
    : null;
  let price = ratio
    ? ratio.pow(minimum!).mul(new Precise(10).pow(decimalsX - decimalsY))
    : null;
  const rows = [];
  for (const [index, bin] of preview.bins.entries()) {
    if (
      bin.binId !== minimum! + index ||
      typeof bin.selected !== "boolean" ||
      [bin.beforeXRaw, bin.beforeYRaw, bin.afterXRaw, bin.afterYRaw].some(
        (raw) => typeof raw !== "string" || !/^\d{1,80}$/.test(raw),
      ) ||
      (bin.state !== undefined && !Object.hasOwn(stateLabels, bin.state)) ||
      (!bin.selected &&
        (bin.beforeXRaw !== bin.afterXRaw || bin.beforeYRaw !== bin.afterYRaw))
    )
      return null;
    const state: BinState = confirmed.some(
      (block) => bin.binId >= block.minBin && bin.binId <= block.maxBin,
    )
      ? "confirmed"
      : (bin.state ?? (bin.selected ? "pending" : "not-selected"));
    rows.push({
      binId: bin.binId,
      state,
      selected: bin.selected,
      before: reshapeRawAmount(
        side === "X" ? bin.beforeXRaw : bin.beforeYRaw,
        decimals,
      ),
      after: reshapeRawAmount(
        side === "X" ? bin.afterXRaw : bin.afterYRaw,
        decimals,
      ),
      beforeX: reshapeRawAmount(bin.beforeXRaw, decimalsX),
      afterX: reshapeRawAmount(bin.afterXRaw, decimalsX),
      beforeY: reshapeRawAmount(bin.beforeYRaw, decimalsY),
      afterY: reshapeRawAmount(bin.afterYRaw, decimalsY),
      price:
        price?.isFinite() && price.gt(0)
          ? price.toSignificantDigits(8).toString()
          : null,
    });
    if (price && ratio) price = price.mul(ratio);
  }
  const groupSize = Math.max(1, Math.ceil(rows.length / 100));
  const groups = [];
  let peak = new Precise(0),
    beforeTotal = new Precise(0),
    afterTotal = new Precise(0);
  for (let i = 0; i < rows.length; i += groupSize) {
    const bins = rows.slice(i, i + groupSize);
    const before = Precise.sum(...bins.map((bin) => bin.before));
    const after = Precise.sum(...bins.map((bin) => bin.after));
    beforeTotal = beforeTotal.plus(before);
    afterTotal = afterTotal.plus(after);
    peak = Precise.max(peak, before, after);
    const states = new Set(bins.map((bin) => bin.state));
    groups.push({
      minBin: bins[0].binId,
      maxBin: bins.at(-1)!.binId,
      before: before.toFixed(),
      after: after.toFixed(),
      state: states.size === 1 ? bins[0].state : "mixed",
      active:
        preview.active >= bins[0].binId && preview.active <= bins.at(-1)!.binId,
    });
  }
  return {
    rows,
    groups: groups.map((group) => ({
      ...group,
      beforeHeight: peak.isZero()
        ? 0
        : new Precise(group.before).div(peak).mul(100).toNumber(),
      afterHeight: peak.isZero()
        ? 0
        : new Precise(group.after).div(peak).mul(100).toNumber(),
    })),
    groupSize,
    peak: peak.toFixed(),
    beforeTotal: beforeTotal.toFixed(),
    afterTotal: afterTotal.toFixed(),
  };
}

export function PositionReshapePreview({
  operation,
  hidden = false,
}: {
  operation: Operation;
  hidden?: boolean;
}) {
  const [side, setSide] = useState<Side>("X");
  const [selectedBin, setSelectedBin] = useState<number | null>(null);
  const [page, setPage] = useState(0);
  const model = useMemo(
    () => (hidden ? null : reshapePreviewModel(operation, side)),
    [operation, side, hidden],
  );
  if (hidden) return <div className="notice">{uiText("Saldos ocultos.")}</div>;
  if (!model)
    return (
      <div className="notice">{uiText("Preview por bin indisponível.")}</div>
    );
  const symbolX = String(operation.details.symbolX || "Ativo X");
  const symbolY = String(operation.details.symbolY || "Ativo Y");
  const symbol = side === "X" ? symbolX : symbolY;
  const lastPage = Math.ceil(model.rows.length / PAGE_SIZE) - 1;
  const currentPage = Math.min(page, lastPage);
  const rows = model.rows.slice(
    currentPage * PAGE_SIZE,
    (currentPage + 1) * PAGE_SIZE,
  );
  const current =
    model.rows.find((row) => row.binId === selectedBin) || rows[0];
  const inspect = (bin: number) => {
    setSelectedBin(bin);
    const index = model.rows.findIndex((row) => row.binId === bin);
    if (index >= 0) setPage(Math.floor(index / PAGE_SIZE));
  };
  return (
    <section
      className="reshape-bin-preview"
      aria-label={uiText("Distribuição real por bin")}
    >
      <div className="reshape-preview-heading">
        <h3>{uiText("Distribuição por bin")}</h3>
        <div
          className="segmented"
          role="group"
          aria-label={uiText("Ativo do gráfico")}
        >
          {(["X", "Y"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={side === value}
              className={side === value ? "active" : ""}
              onClick={() => setSide(value)}
            >
              <TokenLabel
                token={{
                  mint: String(operation.details[`token${value}`] || ""),
                  symbol: value === "X" ? symbolX : symbolY,
                }}
              />{" "}
              · {value}
            </button>
          ))}
        </div>
      </div>
      <div className="reshape-preview-legend">
        <span>
          <i className="before" />
          {uiText("Antes")}
        </span>
        <span>
          <i className="after" />
          {uiText("Depois")}
        </span>
        <span className="confirmed">{uiText("● Confirmado")}</span>
        <span className="selected">{uiText("◌ Selecionado")}</span>
        <span>{uiText("— Não selecionado")}</span>
      </div>
      <p className="reshape-chart-scale">
        {model.groupSize > 1
          ? uiText(`Cada coluna soma até ${model.groupSize} bins contíguos.`)
          : uiText("Cada coluna representa um bin.")}{" "}
        {uiText("Escala linear comum: 0 a")} {uiText(model.peak)} {symbol}.
      </p>
      <div className="reshape-chart-scroll">
        <div
          className="reshape-bin-chart"
          role="group"
          aria-label={uiText(`Antes e depois em ${symbol}`)}
        >
          {model.groups.map((group) => (
            <button
              type="button"
              key={group.minBin}
              className={`reshape-bin-column ${group.state}${group.active ? " active-bin" : ""}`}
              aria-label={uiText(
                `Bins ${group.minBin} a ${group.maxBin}: antes ${group.before}, depois ${group.after} ${symbol}; ${group.state === "mixed" ? "estados mistos" : stateLabels[group.state as BinState]}`,
              )}
              title={uiText(
                `Bins ${group.minBin} a ${group.maxBin} · Antes ${group.before} · Depois ${group.after} ${symbol}`,
              )}
              onClick={() => inspect(group.minBin)}
            >
              <span
                className="before"
                style={{ height: `${group.beforeHeight}%` }}
              />
              <span
                className="after"
                style={{ height: `${group.afterHeight}%` }}
              />
            </button>
          ))}
        </div>
        <div className="reshape-chart-axis">
          <span>
            {uiText("Bin")} {uiText(model.rows[0].binId)}
          </span>
          <span>
            {uiText("Bin ativo na revisão:")}{" "}
            {uiText(operation.reshapePreview!.active)}
          </span>
          <span>
            {uiText("Bin")} {uiText(model.rows.at(-1)!.binId)}
          </span>
        </div>
      </div>
      <div className="reshape-preview-totals">
        <span>
          {uiText("Total antes")}{" "}
          <strong>
            {uiText(model.beforeTotal)} {symbol}
          </strong>
        </span>
        <span>
          {uiText("Total depois")}{" "}
          <strong>
            {uiText(model.afterTotal)} {symbol}
          </strong>
        </span>
      </div>
      <label className="reshape-bin-inspect">
        {uiText("Inspecionar um bin")}
        <select
          value={current.binId}
          onChange={(event) => inspect(Number(event.target.value))}
        >
          {model.rows.map((row) => (
            <option value={row.binId} key={row.binId}>
              {uiText("Bin")} {row.binId} · {uiText(stateLabels[row.state])}
            </option>
          ))}
        </select>
      </label>
      <p className="muted">
        {uiText("Bin")} {current.binId}: {uiText(stateLabels[current.state])}
        {uiText(". Preço do bin:")}{" "}
        {current.price
          ? uiText(`${current.price} ${symbolY} por ${symbolX}`)
          : uiText("indisponível")}
        {uiText(
          ". Preço arredondado a 8 algarismos significativos; quantidades abaixo sem arredondamento.",
        )}
      </p>
      <div className="reshape-bin-table-scroll">
        <table className="reshape-bin-table">
          <caption>
            {uiText("Quantidades por bin ·")} {symbolX} {uiText("e")} {symbolY}{" "}
            {uiText("separados")}
          </caption>
          <thead>
            <tr>
              <th>{uiText("Bin")}</th>
              <th>{uiText("Estado")}</th>
              <th>
                {uiText("Antes")} {symbolX}
              </th>
              <th>
                {uiText("Depois")} {symbolX}
              </th>
              <th>
                {uiText("Antes")} {symbolY}
              </th>
              <th>
                {uiText("Depois")} {symbolY}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={row.binId}
                className={row.binId === current.binId ? "inspected" : ""}
              >
                <th>
                  <button
                    type="button"
                    onClick={() => inspect(row.binId)}
                    aria-pressed={row.binId === current.binId}
                  >
                    {row.binId}
                  </button>
                </th>
                <td>{uiText(stateLabels[row.state])}</td>
                <td>{uiText(row.beforeX)}</td>
                <td>{uiText(row.afterX)}</td>
                <td>{uiText(row.beforeY)}</td>
                <td>{uiText(row.afterY)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {lastPage > 0 && (
        <div className="reshape-preview-pagination">
          <button
            type="button"
            className="button"
            disabled={currentPage === 0}
            onClick={() => {
              setPage(currentPage - 1);
              setSelectedBin(null);
            }}
          >
            {uiText("Anterior")}
          </button>
          <span>
            {uiText(currentPage + 1)} {uiText("de")} {uiText(lastPage + 1)}{" "}
            {uiText("· até")} {uiText(PAGE_SIZE)} {uiText("bins por página")}
          </span>
          <button
            type="button"
            className="button"
            disabled={currentPage === lastPage}
            onClick={() => {
              setPage(currentPage + 1);
              setSelectedBin(null);
            }}
          >
            {uiText("Próxima")}
          </button>
        </div>
      )}
    </section>
  );
}
