import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "./http-errors";
import { createLinuxKeystore } from "./keystore-linux";

/** OS-bound secret protection for the vault auto-unlock.
 *
 * Windows: DPAPI (CurrentUser scope) through Windows PowerShell 5.1. Only the
 * same Windows user on the same machine can unprotect the blob; any program
 * running as that user can, which is the accepted trade-off of auto-unlock.
 * Linux: a sealed key file of the user (keystore-linux.ts). Other platforms:
 * unavailable (tests inject a fake). */
export type KeystoreId = "dpapi-currentuser" | "linux-user-keyfile";
export interface Keystore {
  /** Recorded in the auto-unlock file; absent means "dpapi-currentuser". */
  readonly id?: KeystoreId;
  readonly name: string;
  /** "explicit": the auto-unlock is only ever turned on by the owner in the
   * panel (with the warning), never by itself after a password unlock. */
  readonly consent?: "explicit";
  available(): boolean;
  /** `scope` names the vault file the secret belongs to. DPAPI ignores it; a
   * keystore that keeps its own key material uses it to tell vaults apart. */
  protect(data: Buffer, entropy: Buffer, scope?: string): Promise<Buffer>;
  unprotect(blob: Buffer, entropy: Buffer, scope?: string): Promise<Buffer>;
  /** Keystores that keep key material of their own on disk. `protect` leaves
   * the new key under a temporary name; the caller saves its blob and then
   * settles: `saved` promotes the new key (zeroing the previous one), not
   * saved wipes it. So a failed or interrupted enable leaves the previous
   * working pair, or nothing — never a key that does not match the blob. */
  settle?(scope: string, saved: boolean): void;
  /** `unprotect` that changes nothing on disk and runs synchronously: for a
   * self-check whose caller discards the result at once. */
  inspect?(blob: Buffer, entropy: Buffer, scope: string): Buffer;
  /** What does not stop it from opening but the owner should fix (a folder
   * above the key that other users can change). Never throws. */
  warnings?(scope: string): KeystoreWarning[];
  /** Zero and delete what belongs to `scope`. `gone: false` names the file
   * left behind; `otherLink`: the key had a second name (hard link), which
   * still exists, now holding zeros. */
  forget?(
    scope: string,
  ): { gone: true; otherLink?: boolean } | { gone: false; file: string };
}
/** `message` may name local paths (panel, local log); `short` never does
 * (Telegram, Discord, webhook). */
export type KeystoreWarning = { message: string; short: string };

export class KeystoreError extends Error {
  constructor(
    message: string,
    readonly reason: "unavailable" | "timeout" | "failed" | "invalid-output",
    /** The same reason without local paths or user names: what may leave
     * this computer in a notification. Absent: nothing specific to say. */
    readonly short?: string,
  ) {
    super(message);
    this.name = "KeystoreError";
  }
}

export function dpapiScript(operation: "Protect" | "Unprotect") {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "Add-Type -AssemblyName System.Security",
    "$lines = [Console]::In.ReadToEnd() -split '\\r?\\n'",
    "$data = $null; $entropy = $null; $result = $null",
    "try {",
    "  $data = [Convert]::FromBase64String($lines[0].Trim())",
    "  $entropy = [Convert]::FromBase64String($lines[1].Trim())",
    `  $result = [System.Security.Cryptography.ProtectedData]::${operation}($data, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    "  [Console]::Out.Write([Convert]::ToBase64String($result))",
    "} finally {",
    "  foreach ($bytes in @($data, $result)) { if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) } }",
    "}",
  ].join("\n");
}
/** First readable line of a Windows PowerShell stderr. With redirected
 * streams and -EncodedCommand, powershell.exe 5.1 may write errors as
 * serialized CLIXML ("#< CLIXML" + <S S="Error">…</S> records with
 * _x000D__x000A_ escapes) instead of plain text. */
export function powershellErrorLine(stderr: string) {
  let text = stderr;
  if (/^\s*#< CLIXML/.test(text)) {
    const records = [...text.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)].map(
      (match) => match[1],
    );
    text = records
      .join("")
      .replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      )
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&");
  }
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) || ""
  );
}
export const encodePowerShell = (script: string) =>
  Buffer.from(script, "utf16le").toString("base64");
export function powershellArgs(script: string) {
  return [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    encodePowerShell(script),
  ];
}
/** Absolute path (no PATH lookup) to Windows PowerShell 5.1. */
export function windowsPowerShellPath(env: NodeJS.ProcessEnv = process.env) {
  return join(
    env.SystemRoot || env.windir || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

type Spawn = (
  command: string,
  args: string[],
  options: { windowsHide: boolean; stdio: ["pipe", "pipe", "pipe"] },
) => ChildProcess;
export type DpapiOptions = {
  platform?: NodeJS.Platform;
  spawn?: Spawn;
  powershell?: string;
  timeoutMs?: number;
  exists?: (path: string) => boolean;
};
const MAX_OUTPUT = 64 * 1024;

/** Runs one PowerShell DPAPI call. Exported for tests (fake spawn). */
export function runDpapi(
  operation: "Protect" | "Unprotect",
  input: Buffer,
  entropy: Buffer,
  options: DpapiOptions = {},
): Promise<Buffer> {
  const spawn = options.spawn ?? (nodeSpawn as unknown as Spawn);
  const command = options.powershell ?? windowsPowerShellPath();
  const timeoutMs = options.timeoutMs ?? 20_000;
  return new Promise<Buffer>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(
        /* turbopackIgnore: true */ command,
        powershellArgs(dpapiScript(operation)),
        {
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
    } catch {
      reject(
        new KeystoreError(
          "Não foi possível iniciar o Windows PowerShell para o DPAPI.",
          "failed",
        ),
      );
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error?: Error, value?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const chunk of stdout) chunk.fill(0);
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new KeystoreError("O DPAPI não respondeu a tempo.", "timeout"));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) {
        child.kill();
        finish(
          new KeystoreError(
            "Resposta do DPAPI muito grande.",
            "invalid-output",
          ),
        );
        return;
      }
      stdout.push(Buffer.from(chunk));
      chunk.fill(0);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.reduce((n, c) => n + c.length, 0) < 4096) stderr.push(chunk);
    });
    child.once("error", () =>
      finish(
        new KeystoreError(
          "Não foi possível executar o Windows PowerShell para o DPAPI.",
          "failed",
        ),
      ),
    );
    child.once("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        // stderr may mention paths; never the payload (it is not echoed).
        const detail = redactSecrets(
          powershellErrorLine(Buffer.concat(stderr).toString("utf8")),
        ).slice(0, 200);
        finish(
          new KeystoreError(
            `DPAPI recusou a operação${detail ? `: ${detail}` : ""}.`,
            "failed",
          ),
        );
        return;
      }
      const text = Buffer.concat(stdout);
      try {
        const value = text.toString("ascii").trim();
        if (!value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error();
        finish(undefined, Buffer.from(value, "base64"));
      } catch {
        finish(
          new KeystoreError("Resposta inválida do DPAPI.", "invalid-output"),
        );
      } finally {
        text.fill(0);
      }
    });
    // Payload on STDIN only — never argv or environment.
    const payload = Buffer.from(
      `${input.toString("base64")}\n${entropy.toString("base64")}\n`,
      "ascii",
    );
    child.stdin?.on("error", () => {
      /* reported through close/error */
    });
    child.stdin?.end(payload, () => payload.fill(0));
  });
}

export function createDpapiKeystore(options: DpapiOptions = {}): Keystore {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const powershell = options.powershell ?? windowsPowerShellPath();
  return {
    name: "Windows DPAPI (CurrentUser)",
    consent: "explicit",
    available: () =>
      platform === "win32" && exists(/* turbopackIgnore: true */ powershell),
    protect(data, entropy) {
      if (!this.available())
        return Promise.reject(
          new KeystoreError("DPAPI indisponível neste sistema.", "unavailable"),
        );
      return runDpapi("Protect", data, entropy, { ...options, powershell });
    },
    unprotect(blob, entropy) {
      if (!this.available())
        return Promise.reject(
          new KeystoreError("DPAPI indisponível neste sistema.", "unavailable"),
        );
      return runDpapi("Unprotect", blob, entropy, { ...options, powershell });
    },
  };
}

const runtime = globalThis as unknown as { binpilotKeystore?: Keystore };
/** Windows: DPAPI, exactly as before. Linux: the user's sealed key file.
 * Anything else: DPAPI's "unavailable". */
export function createPlatformKeystore(
  platform: NodeJS.Platform = process.platform,
): Keystore {
  return platform === "linux"
    ? createLinuxKeystore({ platform })
    : createDpapiKeystore({ platform });
}
export const getKeystore = () =>
  (runtime.binpilotKeystore ??= createPlatformKeystore());
/** Tests (and only tests) replace the keystore with a fake. */
export function setKeystore(keystore: Keystore | undefined) {
  runtime.binpilotKeystore = keystore;
}
