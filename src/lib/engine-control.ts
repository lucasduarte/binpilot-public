import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { removePrivateFile, writePrivateFileAtomic } from "./secure-file";

/** Engine ↔ Next control channel.
 *
 * The engine writes `<data>/engine.json` (owner-only ACL / 0600) with its
 * loopback port and a random control token, rotated at every start. Next reads
 * it to proxy /api/terminal/* to the engine and sends the token in
 * CONTROL_HEADER; the engine refuses any request without it. Kept free of
 * heavy imports: the Next proxy route loads this module. */
export const CONTROL_HEADER = "x-binpilot-engine-token";
export const DEFAULT_ENGINE_PORT = 3477;
export const dataDirectory = () =>
  process.env.TERMINAL_DATA_DIR ||
  join(/* turbopackIgnore: true */ process.cwd(), "data");
export const engineControlFile = () =>
  join(/* turbopackIgnore: true */ dataDirectory(), "engine.json");

export type EngineControl = {
  version: 1;
  port: number;
  token: string;
  pid: number;
  instanceId: string;
  startedAt: string;
  launchedBy: EngineLauncher;
};
export type EngineLauncher = "task" | "manual" | "embedded";

export function engineListenPort(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.BINPILOT_ENGINE_PORT;
  if (!raw) return DEFAULT_ENGINE_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error(
      "BINPILOT_ENGINE_PORT inválida: use um número entre 1024 e 65535.",
    );
  return port;
}
export const newControlToken = () => randomBytes(32).toString("base64url");

export function writeEngineControl(control: EngineControl) {
  writePrivateFileAtomic(
    engineControlFile(),
    JSON.stringify(control),
    "Não foi possível gravar o arquivo de controle do engine com acesso restrito.",
  );
  cache = undefined;
}
/** Remove the control file only if it still belongs to this instance. */
export function removeEngineControl(instanceId: string) {
  const current = readEngineControl();
  if (current && current.instanceId !== instanceId) return;
  removePrivateFile(engineControlFile());
  cache = undefined;
}

let cache: { file: string; key: string; value: EngineControl } | undefined;
export function readEngineControl(): EngineControl | null {
  const file = engineControlFile();
  try {
    // Re-read the (small) file and compare its content: timestamps and size
    // can stay equal across a quick rewrite with a new token. Only the parse
    // is cached.
    const info = statSync(/* turbopackIgnore: true */ file);
    if (info.size > 4096) return null;
    const key = readFileSync(/* turbopackIgnore: true */ file, "utf8");
    if (key.length > 4096) return null;
    if (cache?.file === file && cache.key === key) return cache.value;
    const value = JSON.parse(key) as EngineControl;
    if (
      value?.version !== 1 ||
      !Number.isInteger(value.port) ||
      value.port < 1 ||
      value.port > 65535 ||
      typeof value.token !== "string" ||
      value.token.length < 32 ||
      value.token.length > 128
    )
      return null;
    cache = { file, key, value };
    return value;
  } catch {
    return null;
  }
}

/** Epoch ms of the current OS boot. */
export const osBootTime = () => Date.now() - uptime() * 1000;
/** Clock corrections after boot (NTP) must not turn a live engine offline. */
export const BOOT_TOLERANCE_MS = 5 * 60_000;
/** engine.json possibly from a previous OS session (power loss, hard kill
 * before a reboot): its PID and port may now belong to any other program.
 * Only a hint: the boot time is derived from the wall clock, so a clock jump
 * (WSL resuming from sleep/hibernate) can move it past a live engine's start.
 * The proxy then requires the token-free challenge on every request instead
 * of refusing outright (engine-proxy.ts). */
export function startedBeforeBoot(
  control: EngineControl,
  bootTime = osBootTime(),
) {
  const started = Date.parse(control.startedAt);
  return !Number.isFinite(started) || started < bootTime - BOOT_TOLERANCE_MS;
}

/** Token-free challenge: before the Next proxy hands an engine instance the
 * browser's cookies, binding key and the control token, the process on the
 * port proves it holds that instance's token without revealing it. */
export const CHALLENGE_PATH = "/engine/challenge";
export const CHALLENGE_HEADER = "x-binpilot-engine-challenge";
export const CHALLENGE_NONCE = /^[a-f0-9]{64}$/;
export const newChallengeNonce = () => randomBytes(32).toString("hex");
export const engineChallengeProof = (
  token: string,
  nonce: string,
  instanceId: string,
) =>
  createHmac("sha256", token)
    .update(`binpilot-engine-challenge\n${nonce}\n${instanceId}`)
    .digest("hex");
export function challengeProofMatches(
  control: Pick<EngineControl, "token" | "instanceId">,
  nonce: string,
  answer: { instanceId?: unknown; proof?: unknown } | null | undefined,
) {
  if (
    answer?.instanceId !== control.instanceId ||
    typeof answer.proof !== "string" ||
    !/^[a-f0-9]{64}$/.test(answer.proof)
  )
    return false;
  return timingSafeEqual(
    Buffer.from(answer.proof, "hex"),
    Buffer.from(
      engineChallengeProof(control.token, nonce, control.instanceId),
      "hex",
    ),
  );
}

/** True while a process with this PID exists (EPERM: it exists but belongs
 * to another user). Windows reuses PIDs, so this can only prove absence. */
export function isProcessAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Constant-time comparison of a presented token with the expected one. Both
 * are hashed first, so length differences do not leak through timing. */
export function controlTokenMatches(
  presented: string | null | undefined,
  expected: string,
) {
  const a = createHash("sha256")
    .update(presented ?? "")
    .digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b) && !!presented && presented.length > 0;
}
