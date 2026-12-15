import { request as httpRequest, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import {
  CHALLENGE_HEADER,
  CHALLENGE_PATH,
  CONTROL_HEADER,
  challengeProofMatches,
  isProcessAlive,
  newChallengeNonce,
  osBootTime,
  readEngineControl,
  startedBeforeBoot,
  type EngineControl,
} from "./engine-control";
import { isLoopbackHost, sha256Hex } from "./http-errors";
import { BROWSER_KEY_HEADER } from "./browser-key";
import { readBody } from "./body-limit";

/** Next.js side of /api/terminal/*: validate the browser's Host/Origin, then
 * forward the request to the engine on 127.0.0.1 with the control token.
 *
 * Next never executes the API or touches the vault. The browser's Host and
 * Origin are forwarded unchanged so the engine applies the exact same
 * same-origin/loopback checks (and builds the same URLs) as before; the engine
 * trusts a request only when it carries the control token, which only a
 * process able to read the owner-only data directory has. In the other
 * direction, the process on the port answers a token-free HMAC challenge
 * before it receives the token, cookies or browser key. */
export const ENGINE_OFFLINE_MESSAGE =
  "Engine offline — inicie com npm run engine ou pela tarefa do Windows";
export const PROXY_MAX_BODY = 256 * 1024;
const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "accept-language",
  "content-type",
  "cookie",
  "idempotency-key",
  "origin",
  "referer",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
  "user-agent",
  // Browser binding key of the session (see browser-key.ts).
  BROWSER_KEY_HEADER,
];
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
  "content-length",
]);
const json = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
export const offlineResponse = () =>
  json(503, { error: ENGINE_OFFLINE_MESSAGE, code: "engine-offline" });
const unverifiedResponse = () =>
  json(503, { error: "Engine não verificado.", code: "engine-unverified" });

/** Host/Origin validation done by Next before anything is forwarded. */
export function proxyPrecheck(request: Request) {
  const host = request.headers.get("host");
  if (!isLoopbackHost(host))
    return json(421, {
      error:
        "Host não autorizado. Acesse por http://127.0.0.1:<porta> ou http://localhost:<porta> neste computador.",
    });
  // Any method: a page of another site (or another localhost port, which is
  // "same-site") must not read or trigger the API through the browser, e.g.
  // with <img src>. Without the header the client is not a browser fetch
  // (local tools, scripts) and keeps working.
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none")
    return json(403, { error: "Origem da solicitação não autorizada." });
  if (request.method === "POST") {
    const origin = request.headers.get("origin");
    let originHost: string | undefined;
    try {
      originHost = origin ? new URL(origin).host : undefined;
    } catch {
      /* malformed Origin */
    }
    if (!originHost || originHost !== host || !isLoopbackHost(originHost))
      return json(403, { error: "Origem da solicitação não autorizada." });
  }
  return undefined;
}

type Upstream = (
  control: EngineControl,
  init: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body?: Buffer;
    timeoutMs?: number;
  },
) => Promise<IncomingMessage>;
export const nodeUpstream: Upstream = (control, init) =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: control.port,
        method: init.method,
        path: init.path,
        headers: init.headers,
        // Long operations (execute) may take minutes; the engine owns timeouts.
        timeout: init.timeoutMs ?? 15 * 60 * 1000,
      },
      resolve,
    );
    req.on("timeout", () => req.destroy(new Error("engine timeout")));
    req.on("error", reject);
    req.end(init.body);
  });

/** Engine instances that answered the challenge, by control file identity.
 * Short-lived and dropped on any sign the engine went away, so a program
 * that later takes over the port is challenged before it sees credentials. */
export const VERIFY_TTL_MS = 15_000;
// Generous: right after start the engine loads its modules synchronously.
const CHALLENGE_TIMEOUT_MS = 10_000;
let verified: { key: string; until: number } | undefined;
let verifying: { key: string; result: Promise<boolean> } | undefined;
const identity = (control: EngineControl) =>
  sha256Hex(
    `${control.instanceId}\n${control.port}\n${control.pid}\n${control.token}`,
  );
const forget = () => {
  verified = undefined;
};
async function readSmall(response: IncomingMessage, limit = 4096) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += (chunk as Buffer).length;
    if (size > limit) {
      response.destroy();
      return undefined;
    }
    chunks.push(Buffer.from(chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}
/** Token-free challenge (no cookie, key or token is sent). False when the
 * answer does not prove this instance's token; connection errors throw. */
async function challenge(control: EngineControl, upstream: Upstream) {
  const nonce = newChallengeNonce();
  const response = await upstream(control, {
    method: "GET",
    path: CHALLENGE_PATH,
    headers: {
      host: `127.0.0.1:${control.port}`,
      [CHALLENGE_HEADER]: nonce,
    },
    timeoutMs: CHALLENGE_TIMEOUT_MS,
  });
  const text = await readSmall(response);
  if (response.statusCode !== 200 || text === undefined) return false;
  try {
    return challengeProofMatches(control, nonce, JSON.parse(text));
  } catch {
    return false;
  }
}
async function verifyEngine(
  control: EngineControl,
  upstream: Upstream,
  now: number,
  /** False: never reuse nor store a cached verification. */
  cache = true,
) {
  const key = identity(control);
  if (cache && verified?.key === key && verified.until > now) return true;
  // Concurrent requests share one challenge.
  if (verifying?.key === key) return verifying.result;
  const result = challenge(control, upstream).then((ok) => {
    if (ok && cache) verified = { key, until: now + VERIFY_TTL_MS };
    return ok;
  });
  verifying = { key, result };
  const clear = () => {
    if (verifying?.result === result) verifying = undefined;
  };
  result.then(clear, clear);
  return result;
}

/** The POST body, or null past PROXY_MAX_BODY: a body without Content-Length
 * (chunked) stops being read, and is cancelled, once it passes the limit. */
async function readLimited(request: Request) {
  try {
    return await readBody(
      // Node's web streams are async iterable (not typed by the DOM lib).
      request.body as unknown as
        | import("node:stream/web").ReadableStream<Uint8Array>
        | null,
      PROXY_MAX_BODY,
      request.headers.get("content-length"),
    );
  } catch (error) {
    if ((error as { status?: number }).status === 413) return null;
    throw error;
  }
}

export async function proxyToEngine(
  request: Request,
  options: {
    control?: () => EngineControl | null;
    upstream?: Upstream;
    /** PID liveness of the engine named in engine.json. */
    isAlive?: (pid: number) => boolean;
    /** Epoch ms of the current OS boot. */
    bootTime?: () => number;
    now?: () => number;
  } = {},
): Promise<Response> {
  const rejected = proxyPrecheck(request);
  if (rejected) return rejected;
  const readControl = options.control ?? readEngineControl;
  const upstream = options.upstream ?? nodeUpstream;
  const isAlive = options.isAlive ?? isProcessAlive;
  const bootTime = options.bootTime ?? osBootTime;
  const now = options.now ?? Date.now;
  const url = new URL(request.url);
  // Only the terminal API is ever forwarded (never the engine's own
  // /engine/control/* routes), whatever path normalisation happened before.
  if (
    !url.pathname.startsWith("/api/terminal/") ||
    url.pathname
      .split("/")
      .some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))
  )
    return json(404, { error: "Rota não encontrada." });
  let body: Buffer | undefined;
  if (request.method === "POST") {
    const read = await readLimited(request);
    if (!read) return json(413, { error: "Solicitação muito grande." });
    body = read;
  }
  const headers: Record<string, string> = {
    // The browser's authority, already validated above.
    host: request.headers.get("host")!,
  };
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  if (body) headers["content-length"] = String(body.length);
  const path = `${url.pathname}${url.search}`;
  // One retry: the engine may have restarted with a new token/port between
  // reading the control file and connecting (nothing ran on a 401).
  const retryPause = () => new Promise((resolve) => setTimeout(resolve, 150));
  for (let attempt = 0; attempt < 2; attempt++) {
    const control = readControl();
    // A stale engine.json (engine crashed, power loss) must not send the token
    // and the browser's cookies to whatever program now listens on that port.
    if (!control || !isAlive(control.pid)) {
      forget();
      return offlineResponse();
    }
    // Started "before boot" is only a hint, not a verdict: the OS boot time is
    // derived from the wall clock, and a clock jump (WSL resuming from
    // hibernate/sleep, NTP) moves it past a live engine's start. Such a file is
    // challenged afresh on every request (no cached trust) and a failing
    // answer means offline: a real leftover from a previous boot never proves
    // the token, while the live engine recovers by itself.
    const suspect = startedBeforeBoot(control, bootTime());
    if (suspect) forget();
    // PIDs are reused: the process on the port must prove it is this
    // instance before it receives any credential.
    let trusted: boolean;
    try {
      trusted = await verifyEngine(control, upstream, now(), !suspect);
    } catch (error) {
      forget();
      // The challenge carries no credential and changes nothing: safe to
      // repeat once (engine still binding, idle keep-alive socket closed).
      const code = (error as NodeJS.ErrnoException).code;
      if ((code === "ECONNREFUSED" || code === "ECONNRESET") && attempt === 0) {
        await retryPause();
        continue;
      }
      return offlineResponse();
    }
    if (!trusted) {
      // engine.json may have been rewritten by a new instance meanwhile.
      if (attempt === 0) {
        await retryPause();
        continue;
      }
      return suspect ? offlineResponse() : unverifiedResponse();
    }
    let response: IncomingMessage;
    try {
      response = await upstream(control, {
        method: request.method,
        path,
        headers: { ...headers, [CONTROL_HEADER]: control.token },
        body,
      });
    } catch (error) {
      forget();
      const code = (error as NodeJS.ErrnoException).code;
      // Nothing reached the engine: safe to retry once, then report offline.
      if (code === "ECONNREFUSED") {
        if (attempt === 0) {
          await retryPause();
          continue;
        }
        return offlineResponse();
      }
      // The engine may have started handling a POST: never replay it.
      return request.method === "POST"
        ? json(502, {
            error:
              "A conexão com o engine foi interrompida. Confira o histórico antes de repetir a operação.",
            code: "engine-interrupted",
          })
        : offlineResponse();
    }
    if (
      response.statusCode === 401 &&
      response.headers["x-binpilot-engine-auth"] === "rejected"
    ) {
      // Token rejected: nothing ran. Re-read the control file once.
      response.resume();
      forget();
      if (attempt === 1) return offlineResponse();
      await retryPause();
      continue;
    }
    const out = new Headers();
    for (const [key, value] of Object.entries(response.headers)) {
      if (value === undefined || HOP_BY_HOP.has(key)) continue;
      if (Array.isArray(value)) for (const v of value) out.append(key, v);
      else out.set(key, value);
    }
    const status = response.statusCode || 502;
    const empty = request.method === "HEAD" || status === 204 || status === 304;
    if (empty) response.resume();
    return new Response(
      empty
        ? null
        : (Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>),
      { status, headers: out },
    );
  }
  return offlineResponse();
}
