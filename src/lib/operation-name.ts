import { isClaimSale } from "./claim-sale";
import type { Operation } from "./types";

/** The name of each action, as the panel shows it (wizard, Histórico). */
export const actionNames: Record<string, string> = {
  open: "Abrir posição",
  add: "Adicionar liquidez",
  remove: "Retirar liquidez",
  claim: "Coletar taxas",
  close: "Encerrar posição",
  "create-pool": "Criar pool",
  swap: "Swap",
  burn: "Queimar poeira",
  reposition: "Mover faixa para o preço atual",
  reshape: "Redistribuir posição",
  "limit-order": "Venda na rede",
};
export const CLAIM_SALE_NAME = "Coletar + vender";
export const operationName = (op: Pick<Operation, "input">) =>
  isClaimSale(op) ? CLAIM_SALE_NAME : actionNames[op.input.action];
