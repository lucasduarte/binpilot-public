"use client";

import { uiText } from "@/lib/i18n";
import { useState } from "react";
import { ArrowClockwise, Pulse } from "@phosphor-icons/react";
import { api } from "@/lib/terminal-api";
import type { RpcNodeResult } from "@/lib/rpc-nodes";
import type { SortColumns } from "@/lib/table-sort";
import { SortHeader, useTableSort } from "./sort-header";

const ROLE: Record<RpcNodeResult["role"], string> = {
  primary: "Principal",
  backup: "Reserva",
  bundle: "Bundle",
  draft: "Não salvo",
};
const ms = (value?: number) => (value === undefined ? "—" : `${value} ms`);
const ROLE_ORDER: RpcNodeResult["role"][] = [
  "primary",
  "backup",
  "bundle",
  "draft",
];
/** Sortable columns of the node test (the fastest/healthiest first). */
const NODE_COLUMNS = {
  node: {
    value: (r: RpcNodeResult) => ROLE_ORDER.indexOf(r.role),
    first: "asc",
  },
  status: { value: (r: RpcNodeResult) => (r.ok ? 0 : 1), first: "asc" },
  latency: { value: (r: RpcNodeResult) => r.latencyMs, first: "asc" },
  lag: { value: (r: RpcNodeResult) => r.slotLag, first: "asc" },
  blockhash: { value: (r: RpcNodeResult) => r.blockhashMs, first: "asc" },
  version: { value: (r: RpcNodeResult) => r.version, first: "desc" },
  bundle: { value: (r: RpcNodeResult) => r.simulateBundle, first: "desc" },
} satisfies SortColumns<RpcNodeResult>;
const NODE_HEADERS: [keyof typeof NODE_COLUMNS, string][] = [
  ["node", "Nó"],
  ["status", "Status"],
  ["latency", "Latência"],
  ["lag", "Atraso"],
  ["blockhash", "Blockhash"],
  ["version", "Versão"],
  ["bundle", "Bundle"],
];

/** Probe every saved node plus the URLs typed in the form (not yet saved). */
export function RpcNodeTest({ drafts }: { drafts: string[] }) {
  const [results, setResults] = useState<RpcNodeResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const table = useTableSort("rpc-nodes", NODE_COLUMNS);
  const fastest = Math.min(
    ...results.filter((r) => r.ok).map((r) => r.latencyMs ?? Infinity),
  );
  async function run() {
    setBusy(true);
    setError("");
    try {
      const data = await api<{ results: RpcNodeResult[] }>("rpc-nodes/test", {
        urls: drafts.map((d) => d.trim()).filter(Boolean),
      });
      setResults(data.results);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Falha ao testar os nós.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="rpc-node-test">
      <button
        type="button"
        className="button small"
        disabled={busy}
        onClick={() => void run()}
      >
        {busy ? (
          <ArrowClockwise size={14} className="monitor-spinning" />
        ) : (
          <Pulse size={14} />
        )}{" "}
        {busy ? uiText("Testando…") : uiText("Testar nós")}
      </button>
      {error && (
        <p role="alert" className="amber-text">
          {uiText(error)}
        </p>
      )}
      {results.length > 0 && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                {NODE_HEADERS.map(([key, label]) => (
                  <SortHeader
                    key={key}
                    column={key}
                    sort={table.sort}
                    onSort={table.toggle}
                  >
                    {uiText(label)}
                  </SortHeader>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.apply(results).map((r) => (
                <tr key={`${r.role}-${r.url}`}>
                  <td>
                    <strong>{uiText(ROLE[r.role])}</strong>
                    <small className="rpc-node-url">{r.url}</small>
                  </td>
                  <td className={r.ok ? "up" : "down"}>
                    {r.ok ? uiText("OK") : uiText(r.error ?? "Erro")}
                  </td>
                  <td className={r.ok && r.latencyMs === fastest ? "up" : ""}>
                    {uiText(ms(r.latencyMs))}
                  </td>
                  <td className={(r.slotLag ?? 0) > 10 ? "down" : ""}>
                    {r.slotLag === undefined
                      ? "—"
                      : uiText(`${r.slotLag} slots`)}
                  </td>
                  <td>{uiText(ms(r.blockhashMs))}</td>
                  <td>{uiText(r.version ?? "—")}</td>
                  <td>
                    {r.simulateBundle === undefined
                      ? "—"
                      : r.simulateBundle
                        ? uiText("Sim")
                        : uiText("Não")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
