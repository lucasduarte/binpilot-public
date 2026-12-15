type WsClient = {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  setReconnectInterval(ms: number): void;
  setAutoReconnect?(enabled: boolean): void;
  close?(code?: number, data?: string): void;
  /** The attempt already scheduled (rpc-websockets' own field). */
  reconnect_timer_id?: ReturnType<typeof setTimeout>;
};

function clientOf(connection: unknown): WsClient | undefined {
  const client = (connection as { _rpcWebSocket?: Partial<WsClient> } | null)
    ?._rpcWebSocket;
  return client &&
    typeof client.on === "function" &&
    typeof client.setReconnectInterval === "function"
    ? (client as WsClient)
    : undefined;
}

export const WS_RETRY_MIN_MS = 1_000;
export const WS_RETRY_MAX_MS = 5 * 60_000;
/** A socket up this long is a working one: the spacing goes back to 1 s. One
 * the provider drops sooner (it took the handshake and closed) counts as a
 * failure, or such a provider would bring the 1 s loop back. */
export const WS_STEADY_MS = 30_000;
/** The wait before the next attempt after `failures` failed ones in a row. */
export const wsRetryDelay = (failures: number) =>
  Math.min(
    WS_RETRY_MAX_MS,
    WS_RETRY_MIN_MS * 2 ** Math.min(20, Math.max(0, failures)),
  );

/** The notifications a subscription streams (web3.js' own events). */
const NOTIFICATIONS = [
  "accountNotification",
  "programNotification",
  "signatureNotification",
  "slotNotification",
  "slotsUpdatesNotification",
];
/** The envelope around the params of a notification
 * (`{"jsonrpc":"2.0","method":"accountNotification","params":…}`). */
const ENVELOPE_BYTES = 60;
/** The size of a notification as sent (Helius bills the uncompressed
 * message). The params arrive parsed: their JSON again is that size. */
export function notificationBytes(params: unknown) {
  try {
    return (JSON.stringify(params)?.length ?? 0) + ENVELOPE_BYTES;
  } catch {
    return ENVELOPE_BYTES;
  }
}

export type WebSocketUse = {
  /** A socket opened (a connection the provider counts). */
  connected?: () => void;
  /** A notification arrived: its size in bytes. */
  streamed?: (bytes: number) => void;
};

/** Space this Connection's reconnections and report its use. Never throws. */
export function tendWebSocket(connection: unknown, use: WebSocketUse = {}) {
  const client = clientOf(connection);
  if (!client) return false;
  try {
    let failures = 0;
    let openedAt: number | undefined;
    let steady: ReturnType<typeof setTimeout> | undefined;
    const failed = () => {
      failures++;
      client.setReconnectInterval(wsRetryDelay(failures));
    };
    client.on("error", failed);
    client.on("open", () => {
      openedAt = Date.now();
      clearTimeout(steady);
      steady = setTimeout(() => {
        failures = 0;
        client.setReconnectInterval(WS_RETRY_MIN_MS);
      }, WS_STEADY_MS);
      steady.unref?.();
      try {
        use.connected?.();
      } catch {
        /* counting never breaks the socket */
      }
    });
    // Emitted only for a socket that had opened. 1000 is a deliberate close
    // (web3.js with no subscription left, a retired socket): no retry.
    client.on("close", (code: unknown) => {
      clearTimeout(steady);
      const opened = openedAt;
      openedAt = undefined;
      if (code === 1000 || opened === undefined) return;
      if (Date.now() - opened < WS_STEADY_MS) failed();
    });
    if (use.streamed)
      for (const event of NOTIFICATIONS)
        client.on(event, (params: unknown) => {
          try {
            use.streamed!(notificationBytes(params));
          } catch {
            /* counting never breaks the socket */
          }
        });
    return true;
  } catch {
    return false;
  }
}

/** A Connection that was replaced: its socket stops for good (no attempt
 * scheduled, no more reconnections, closed if open). Never throws. */
export function retireWebSocket(connection: unknown) {
  const client = clientOf(connection);
  if (!client) return false;
  try {
    client.setAutoReconnect?.(false);
    if (client.reconnect_timer_id !== undefined)
      clearTimeout(client.reconnect_timer_id);
    client.close?.(1000, "rpc replaced");
    return true;
  } catch {
    return false;
  }
}
