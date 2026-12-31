"use client";
import { uiText } from "@/lib/i18n";
import { useMemo } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, Columns, X } from "@phosphor-icons/react";
import { volumeWindowLabel } from "@/lib/pool-volume";
import { COMPARE_MAX, COMPARE_MIN } from "@/lib/scanner-compare";
import type { Pool } from "@/lib/types";
import { Modal } from "./modal";
import { compareLines } from "./scanner-compare-rows";
import type { ScannerPoolData } from "./scanner-pool-sections";
import { scannerRows } from "./scanner-table";
import { TokenPair } from "./token-avatar";

/** Under the results bar while pools are being chosen: how many are missing,
 * who is in, and the way to see them. */
export function CompareBar({
  chosen,
  onRemove,
  onOpen,
  onCancel,
}: {
  chosen: readonly Pool[];
  onRemove: (pool: Pool) => void;
  onOpen: () => void;
  onCancel: () => void;
}) {
  const ready = chosen.length >= COMPARE_MIN;
  return (
    <div className="scan-compare-bar">
      <span role="status">
        {uiText(
          chosen.length
            ? `${chosen.length} de ${COMPARE_MAX} para comparar`
            : `Marque de ${COMPARE_MIN} a ${COMPARE_MAX} pools para comparar`,
        )}
      </span>
      {chosen.map((pool) => (
        <button
          key={pool.address}
          type="button"
          className="scan-clear"
          aria-label={uiText(`Tirar ${pool.name} da comparação`)}
          onClick={() => onRemove(pool)}
        >
          {pool.name} · {pool.binStep} <X size={13} aria-hidden="true" />
        </button>
      ))}
      <span className="scan-compare-actions">
        <button
          type="button"
          className="button small"
          disabled={!ready}
          title={
            ready ? undefined : uiText(`Marque pelo menos ${COMPARE_MIN} pools`)
          }
          onClick={onOpen}
        >
          <Columns size={15} aria-hidden="true" /> {uiText("Ver lado a lado")}
        </button>
        <button
          type="button"
          className="button secondary small"
          onClick={onCancel}
        >
          {uiText("Sair da comparação")}
        </button>
      </span>
    </div>
  );
}

/** The chosen pools side by side: a line per figure, the best of each in
 * bold with its own mark, and the opening of each one tap away. */
export function ScannerCompare({
  pools,
  data,
  onRemove,
  onClose,
}: {
  pools: Pool[];
  data: ScannerPoolData;
  onRemove: (pool: Pool) => void;
  onClose: () => void;
}) {
  const period = volumeWindowLabel(data.volumeWindow);
  const lines = useMemo(
    () =>
      compareLines(
        scannerRows(pools, data.marketCaps, data.volumeWindow, Date.now()),
        data,
        period,
      ),
    [pools, data, period],
  );
  const dialog = (
    <Modal
      className="scan-compare-dialog"
      labelledBy="scan-compare-title"
      onClose={onClose}
    >
      <div className="dialog-heading">
        <div>
          <span className="eyebrow">{uiText("Scanner")}</span>
          <h2 id="scan-compare-title">{uiText("Pools lado a lado")}</h2>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label={uiText("Fechar")}
          data-autofocus
          onClick={onClose}
        >
          <X size={22} />
        </button>
      </div>
      <div className="scan-compare-scroll">
        <table className="scan-compare-table">
          <thead>
            <tr>
              <td />
              {pools.map((pool) => (
                <th key={pool.address} scope="col">
                  <span className="scan-compare-pool">
                    <TokenPair pool={pool} />
                    <strong title={pool.address}>{pool.name}</strong>
                    {pools.length > COMPARE_MIN && (
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={uiText(`Tirar ${pool.name} da comparação`)}
                        onClick={() => onRemove(pool)}
                      >
                        <X size={14} />
                      </button>
                    )}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => (
              <tr key={line.key}>
                <th scope="row" title={uiText(line.title)}>
                  {uiText(line.label)}
                </th>
                {line.cells.map((cell, i) => (
                  <td
                    key={pools[i].address}
                    className={cell.best ? "is-best" : undefined}
                  >
                    {uiText(cell.text)}
                    {cell.best && (
                      <span className="sr-only"> {uiText("(melhor)")}</span>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td />
              {pools.map((pool) => (
                <td key={pool.address}>
                  <button
                    type="button"
                    className="button small"
                    onClick={() => {
                      onClose();
                      data.onOpen(pool);
                    }}
                  >
                    {uiText("Abrir posição")}{" "}
                    <ArrowUpRight size={14} aria-hidden="true" />
                  </button>
                </td>
              ))}
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="scan-compare-note">
        {uiText(
          "Em destaque, o melhor valor da linha. É a pool inteira, não a sua faixa.",
        )}
      </p>
    </Modal>
  );
  return typeof document === "undefined"
    ? dialog
    : createPortal(dialog, document.body);
}
