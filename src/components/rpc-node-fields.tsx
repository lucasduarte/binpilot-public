"use client";

import { uiText } from "@/lib/i18n";
import { useState, type ReactNode } from "react";
import type { RpcNode } from "@/lib/rpc-nodes";
import { maskRpcNode } from "@/lib/rpc-url-mask";

const ROLE: Record<RpcNode["role"], string> = {
  primary: "Principal",
  backup: "Reserva",
  bundle: "Bundle",
  draft: "Não salvo",
};

/** The saved nodes as the screen lists them, always with the keys hidden
 * ("***"); `locked`: the server sent them masked (no recent password), so
 * the fields cannot be filled until "Editar" asks for it. */
export type RpcNodesView = { list: RpcNode[]; locked: boolean };

/** Form state from GET rpc-nodes. Masked URLs are never put in the fields
 * (saving them would replace the real ones); `primary` undefined keeps the
 * field as is (RPC from .env or the public default). `list`: the nodes to
 * show, masked either way. */
export function rpcNodeForm(
  response: { nodes: RpcNode[]; masked?: boolean },
  rpcSource: "application" | "environment" | "default",
) {
  if (response.masked)
    return {
      masked: response.nodes,
      list: response.nodes,
      primary: "",
      backups: [""],
      bundle: "",
    };
  const primary = response.nodes.find((n) => n.role === "primary");
  const backups = response.nodes
    .filter((n) => n.role === "backup")
    .map((n) => n.url);
  return {
    masked: null,
    list: response.nodes.map(maskRpcNode),
    primary: primary && rpcSource === "application" ? primary.url : undefined,
    backups: backups.length ? backups : [""],
    bundle: response.nodes.find((n) => n.role === "bundle")?.url ?? "",
  };
}

/** The saved nodes, one per row, keys hidden. */
export function RpcNodeList({ nodes }: { nodes: RpcNode[] }) {
  return (
    <ul className="node-list">
      {nodes.map((node, index) => (
        <li key={index}>
          <span className={`node-role node-role-${node.role}`}>
            {uiText(ROLE[node.role])}
          </span>
          <code>{node.url}</code>
        </li>
      ))}
    </ul>
  );
}

/** The saved RPC nodes, always listed with their keys hidden, and the
 * fields to change them behind "Editar": the full URLs (they carry the
 * provider keys) only load after a recent password, and stay out of sight
 * until asked for. */
export function RpcNodeFields({
  nodes,
  onReveal,
  children,
}: {
  /** null: not read (a session that does not see them): the fields show. */
  nodes: RpcNodesView | null;
  onReveal: () => void;
  children: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  if (!nodes) return <>{children}</>;
  const open = editing && !nodes.locked;
  return (
    <>
      <div className="node-list-head">
        <span>{uiText("Salvos")}</span>
        <button
          type="button"
          className="button small"
          aria-expanded={open}
          onClick={() => {
            if (open) return setEditing(false);
            setEditing(true);
            if (nodes.locked) onReveal();
          }}
        >
          {open ? uiText("Fechar edição") : uiText("Editar")}
        </button>
      </div>
      <RpcNodeList nodes={nodes.list} />
      {open && <div className="node-edit">{children}</div>}
    </>
  );
}
