import { AsyncLocalStorage } from "node:async_hooks";
const state = globalThis as unknown as {
  terminalAuditContext?: AsyncLocalStorage<{ requestId: string }>;
};
export const auditContext = (state.terminalAuditContext ??=
  new AsyncLocalStorage<{ requestId: string }>());
