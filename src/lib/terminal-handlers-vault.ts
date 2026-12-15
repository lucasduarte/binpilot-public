/** The panel API's vault routes (POST /api/terminal/vault/*), split out of
 * handlePOST in terminal-handlers.ts. */
import { NextRequest } from "next/server";
import { cookies } from "@/lib/request-context";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import {
  session,
  createSession,
  sessionDigest,
  sessionMode,
  sessionGrant,
  revokeSession,
  assertElevated,
  elevateSession,
  trustCurrentDevice,
  revokeTrustedDevices,
  createLocalSession,
  ReauthRequiredError,
  requireBrowserKey,
  SESSION_COOKIE,
} from "@/lib/auth";
import { ForbiddenError, NotFoundError } from "@/lib/http-errors";
import {
  vaultStatus,
  requireLoopback,
  openVault,
  lockVault,
  assertVaultUnlocked,
  engineVaultGrant,
  decryptVaultSecret,
} from "@/lib/server-wallet";
import {
  AutoUnlockLeftoverError,
  disableAutoUnlock,
  sealAutoUnlock,
  serialized,
  autoUnlockTicket,
  bumpAutoUnlockGeneration,
} from "@/lib/auto-unlock";
import { appendSystemEvent, removeWalletRecords } from "@/lib/store";
import { notify } from "@/lib/notify";
import { json, vaultView } from "./terminal-handlers-common";
import {
  newGrantId,
  verifyPassword,
  unlockAttempt,
  passwordAttempt,
  setupAutoUnlock,
  EMERGENCY_LOCK_NOT_DURABLE,
  persistEmergencyLock,
  clearEmergencyLock,
} from "./terminal-handlers-vault-helpers";

/** POST /vault/*: lock, local session, reauth, auto-unlock, trusted
 * browsers, unlock and import. Needs no session up front. */
export async function postVault(
  request: NextRequest,
  path: string[],
  body: unknown,
) {
  requireLoopback(request.url, request.headers.get("host"));
  // Sessions, trust and password attempts are bound to the browser key;
  // locking needs none (it only reduces access).
  if (path[1] !== "lock") await requireBrowserKey();
  if (path[1] === "lock") return postVaultLock(body);
  if (path[1] === "local-session") {
    z.object({}).strict().parse(body);
    await createLocalSession();
    return json(await vaultView());
  }
  if (path[1] === "reauth") {
    const { password } = z
      .object({ password: z.string().min(8).max(256) })
      .strict()
      .parse(body);
    const wallet = await session();
    if ((await sessionMode()) === "external")
      throw new ForbiddenError("Desbloqueie o cofre local para executar.");
    const confirmed = await passwordAttempt(() => verifyPassword(password));
    if (confirmed.address !== wallet)
      throw new ForbiddenError("Esta sessão pertence a outra carteira.");
    await elevateSession(wallet);
    await trustCurrentDevice(wallet);
    return json(await vaultView());
  }
  if (path[1] === "auto-unlock") return postVaultAutoUnlock(body);
  if (path[1] === "devices" && path[2] === "revoke") {
    z.object({}).strict().parse(body);
    const wallet = await session();
    if ((await sessionMode()) === "external")
      throw new ForbiddenError("Desbloqueie o cofre local para executar.");
    // Ends every other browser's access: needs a recent password here,
    // and this browser (where it was typed) stays trusted.
    await assertElevated(wallet);
    await revokeTrustedDevices(wallet);
    await trustCurrentDevice(wallet);
    await appendSystemEvent({
      wallet,
      category: "system",
      level: "warning",
      message: "Navegadores confiáveis revogados no painel.",
    });
    return json(await vaultView());
  }
  if (["unlock", "import"].includes(path[1]))
    return postVaultUnlock(path, body);
  throw new NotFoundError("Rota do cofre não encontrada.");
}
/** POST /vault/lock: ends this session; a vault/local session also locks
 * the engine, durably. */
async function postVaultLock(body: unknown) {
  z.object({}).strict().parse(body);
  let mode: string | undefined;
  try {
    await session();
    mode = await sessionMode();
  } catch {
    /* no session: nothing to lock beyond this cookie */
  }
  const engine = engineVaultGrant();
  // A vault/local session locks the ENGINE: automations stop signing
  // until the next password unlock, also across engine restarts (the
  // auto-unlock skips while the lock is recorded). External-wallet
  // sessions only end themselves.
  let durable: boolean | undefined;
  let leftover: string | undefined;
  if (engine && (mode === "vault" || mode === "local")) {
    // Ordering (see bumpAutoUnlockGeneration): first the generation,
    // so that no enable already in flight writes anything from now on;
    // then the key leaves memory and, in persistEmergencyLock, the lock
    // is recorded and the files on disk are wiped, all without waiting
    // for an enable in the queue.
    bumpAutoUnlockGeneration();
    lockVault();
    ({ durable, leftover } = await persistEmergencyLock(engine.wallet));
    await appendSystemEvent({
      wallet: engine.wallet,
      category: "system",
      level: "info",
      message: "Cofre bloqueado pelo usuário no painel.",
    });
    notify({
      type: "vault-locked",
      level: durable ? "warning" : "error",
      wallet: engine.wallet,
      title: "Cofre bloqueado pelo usuário",
      details: [
        durable
          ? "As automações não assinam até abrir o cofre com a senha, mesmo após reiniciar o engine."
          : `As automações não assinam até abrir o cofre com a senha. ${EMERGENCY_LOCK_NOT_DURABLE}`,
        // Never a local path here: the panel and the engine log say
        // which file.
        ...(leftover
          ? [
              "Algo da abertura automática não pôde ser apagado deste computador: o painel e o log do engine dizem o quê.",
            ]
          : []),
        `Em ${new Date().toISOString()}`,
      ],
    });
  }
  await revokeSession(await sessionDigest());
  (await cookies()).delete(SESSION_COOKIE);
  // The panel's emergency lock checks this: a stale/absent session ends
  // only itself and must not be reported as an engine lock. `durable`
  // (this lock only): false when it does not survive a restart.
  return json({
    ok: true,
    engineLocked: !engineVaultGrant(),
    ...(durable !== undefined ? { durable } : {}),
    ...(leftover ? { leftover } : {}),
  });
}
/** POST /vault/auto-unlock: turns the vault's opening by itself on or off. */
async function postVaultAutoUnlock(body: unknown) {
  const input = z
    .object({
      enabled: z.boolean(),
      password: z.string().min(8).max(256).optional(),
    })
    .strict()
    .parse(body);
  const wallet = await session();
  if ((await sessionMode()) === "external")
    throw new ForbiddenError("Desbloqueie o cofre local para executar.");
  if (!input.enabled) {
    // At once, before waiting: an enable in flight writes nothing
    // after this. Then in the same queue as the enables, so one that
    // was already writing finishes first and is wiped here.
    bumpAutoUnlockGeneration();
    try {
      await serialized(async () => disableAutoUnlock({ byUser: true }));
    } catch (error) {
      // Off, with a file left behind: recorded, then told to the owner.
      if (error instanceof AutoUnlockLeftoverError)
        await appendSystemEvent({
          wallet,
          category: "system",
          level: "warning",
          message: error.message,
        });
      throw error;
    }
    await appendSystemEvent({
      wallet,
      category: "system",
      level: "info",
      message: "Abertura automática do cofre desativada.",
    });
    return json(await vaultView());
  }
  assertVaultUnlocked(await sessionGrant(), wallet);
  if (!input.password)
    throw new ReauthRequiredError(
      "Digite a senha do cofre para ativar a abertura automática.",
    );
  // The state this enable starts from: a lock, a disable or a change of
  // choice from now until the write cancels it (nothing is written).
  const ticket = autoUnlockTicket();
  const password = Buffer.from(input.password, "utf8");
  try {
    const vault = await passwordAttempt(() => decryptVaultSecret(password));
    try {
      if (vault.address !== wallet)
        throw new ForbiddenError("Esta sessão pertence a outra carteira.");
      await sealAutoUnlock(vault, ticket);
    } finally {
      vault.secret.fill(0);
    }
  } finally {
    password.fill(0);
  }
  await elevateSession(wallet);
  await trustCurrentDevice(wallet);
  await appendSystemEvent({
    wallet,
    category: "system",
    level: "warning",
    message: "Abertura automática do cofre ativada neste computador.",
  });
  return json(await vaultView());
}
/** POST /vault/unlock and /vault/import: the password opens the vault (or
 * attaches this browser to the engine's grant) and starts a session. */
async function postVaultUnlock(path: string[], body: unknown) {
  const input = z
    .object({
      password: z.string().min(8).max(256),
      sourcePath: z.string().max(1024).optional(),
    })
    .strict()
    .parse(body);
  if (path[1] === "unlock" && input.sourcePath)
    throw new Error("Solicitação de desbloqueio inválida.");
  if (path[1] === "import" && !input.sourcePath)
    throw new Error("Informe o caminho do arquivo da chave.");
  const attempt = await unlockAttempt();
  let authorized: { grant: string; wallet: string } | undefined;
  const previousVault = vaultStatus();
  if (previousVault.configured && path[1] === "import") {
    authorized = {
      grant: await sessionGrant(),
      wallet: await session(),
    };
    // Replacing the key is sensitive: a recent password entry is needed
    // even from a passwordless local session.
    assertVaultUnlocked(authorized.grant, authorized.wallet);
    await assertElevated(authorized.wallet);
  }
  const token = randomBytes(32).toString("hex");
  const engine = engineVaultGrant();
  if (path[1] === "unlock" && engine) {
    // The engine already holds the key (auto-unlock or another browser):
    // confirm the password and attach this browser to that grant
    // without replacing it.
    const confirmed = await passwordAttempt(
      () => verifyPassword(input.password),
      attempt,
    );
    if (confirmed.address !== engine.wallet)
      throw new Error("O cofre mudou. Atualize a página.");
    await createSession(engine.wallet, token, [], undefined, {
      grant: engine.grant,
      elevated: true,
    });
    await trustCurrentDevice(engine.wallet);
    await clearEmergencyLock(engine.wallet);
    const autoUnlockSetup = await setupAutoUnlock(
      engine.wallet,
      input.password,
    );
    return json({ ...(await vaultView()), autoUnlockSetup });
  }
  const grant = newGrantId();
  try {
    const status = await passwordAttempt(
      () =>
        openVault(
          input.password,
          grant,
          path[1] === "import" && input.sourcePath
            ? { sourcePath: input.sourcePath }
            : undefined,
          authorized,
          { source: "password" },
        ),
      attempt,
    );
    if (path[1] === "import") {
      // New ciphertext: the saved auto-unlock blob and every browser
      // trusted for the previous vault are retired.
      try {
        disableAutoUnlock({ because: "import" });
      } catch (error) {
        // Already off; say what stayed in the local log.
        if (!(error instanceof AutoUnlockLeftoverError)) throw error;
        console.error(`[cofre] ${error.message}`);
      }
      for (const address of new Set(
        [previousVault.address, status.address].filter(
          (address): address is string => !!address,
        ),
      ))
        await removeWalletRecords("trusted-device", address);
    }
    await createSession(
      status.address!,
      token,
      [
        ...new Set(
          [previousVault.address, status.address].filter(
            (address): address is string => !!address,
          ),
        ),
      ],
      undefined,
      { grant, elevated: true },
    );
    await trustCurrentDevice(status.address!);
    await clearEmergencyLock(status.address!);
    const autoUnlockSetup = await setupAutoUnlock(
      status.address!,
      input.password,
    );
    return json({ ...(await vaultView()), autoUnlockSetup });
  } catch (e) {
    lockVault(grant);
    throw e;
  }
}
