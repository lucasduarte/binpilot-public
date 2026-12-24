export const v1Actions = ["open", "add", "reshape", "zap-out"] as const;
export type V1Action = (typeof v1Actions)[number];
export const v1Outcomes = ["simulated", "failed", "skipped"] as const;
export type V1Outcome = (typeof v1Outcomes)[number];
export const decisionLabels = {
  "fee-unknown": "Custo indisponível",
  "no-savings": "Sem economia",
  "compute-margin": "Margem de computação insuficiente",
  "data-margin": "Margem de dados insuficiente",
  expired: "Janela de validade curta",
  timeout: "Tempo de avaliação esgotado",
  policy: "Limite da política de execução",
} as const;
export type V1DecisionReason = keyof typeof decisionLabels;
export type V1Reason =
  | "interval"
  | "busy"
  | "congested"
  | "slot"
  | "unsupported"
  | "rpc"
  | "timeout"
  | "limit"
  | "rejected"
  | "invalid"
  | "other";

/** Diagnostics only. No instructions, addresses, endpoint or raw RPC error. */
export type V1Record = {
  id: string;
  at: number;
  action: V1Action;
  pair: string;
  mode: "sample" | "on";
  outcome: V1Outcome;
  reason?: V1Reason;
  code?: string;
  steps: number;
  /** Successful previews saved before adaptive planning always used one transaction. */
  previewSteps?: number;
  planBytes: number;
  previewBytes?: number;
  planUnits?: number;
  previewUnits?: number;
  /** Estimated network fees in lamports, including priority and tips. */
  planFee?: number;
  previewFee?: number;
  /** Plan selection in the vault, never a confirmation of execution. */
  selected?: boolean;
  planId?: string;
  decisionReason?: V1DecisionReason;
  run?: V1Run;
  /** A sample of one group of steps, excluded from whole-plan metrics. */
  partial?: boolean;
  elapsedMs?: number;
  accounts?: number;
  engine?: string;
};

export type V1Run = {
  submitted: boolean;
  confirmed: boolean;
  paid?: number;
  reference?: number;
  savedSteps: number;
  confirmationMs?: number;
};
