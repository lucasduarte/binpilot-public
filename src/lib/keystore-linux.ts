import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { dataDirectory } from "./engine-control";
import { KeystoreError, type Keystore, type KeystoreWarning } from "./keystore";
import { logSwallowed } from "./diagnostic-log";

/** Linux keystore for the vault auto-unlock: a sealed key file.
 *
 * There is no DPAPI here, and what could stand in for it is not dependable
 * where this app runs (WSL2 without a desktop session: no kernel keyring that
 * survives a reboot, no secret service, often no systemd). So the wrapping key
 * is a random 32-byte file, mode 0600, owned by the user, in a 0700 directory
 * under `$XDG_STATE_HOME/binpilot-community` (default `~/.local/state/binpilot-community`), away
 * from the vault, data and project folders that may be copied, synced or
 * backed up. `protect` writes a NEW random key under a temporary name and
 * returns AES-256-GCM(key, data) bound to the caller's entropy; once the
 * caller has saved that beside the vault, `settle` promotes the key (zeroing
 * the previous one). A crash in between is repaired at the next read.
 *
 * What it protects against: other OS users, and the vault/data folder being
 * copied alone. What it does NOT protect against: any program running as this
 * user, root, or whoever has the disk (on WSL2 the Linux disk is a file the
 * Windows user can read, and a program of the Windows user is effectively
 * root inside WSL). The panel and the README say so before enabling.
 *
 * No child process is involved: nothing secret can reach a command line or
 * an environment variable. A key file or directory with the wrong owner or
 * mode, a symbolic link or a hard link is refused, with the reason; so is a
 * folder above the key that other users could swap. Every refusal carries a
 * `short` text without paths for what leaves this computer. */
export const LINUX_KEYSTORE_ID = "linux-user-keyfile";
const MAGIC = Buffer.from("BPLK1", "ascii");
const KEY_BYTES = 32;
const aad = (entropy: Buffer) =>
  Buffer.concat([Buffer.from("BinPilot linux keystore v1\0", "utf8"), entropy]);
const octal = (mode: number) => (mode & 0o7777).toString(8).padStart(3, "0");
const refusal = (message: string, short: string) =>
  new KeystoreError(message, "failed", short);
export const LINUX_KEY_BYTES = KEY_BYTES;
const invalidBlob = () =>
  new KeystoreError(
    "A chave deste computador não abre o arquivo da abertura automática (ele foi alterado ou veio de outro computador). Abra o cofre com a senha e ative de novo.",
    "invalid-output",
    "a chave deste computador não abre o arquivo salvo",
  );
/** The shape of what `protect` returns: MAGIC || iv(12) || data || tag(16). */
export const isLinuxKeystoreBlob = (blob: Buffer) =>
  blob.length > MAGIC.length + 12 + 16 &&
  blob.subarray(0, MAGIC.length).equals(MAGIC);
export function openLinuxKeystoreBlob(
  key: Buffer,
  blob: Buffer,
  entropy: Buffer,
): Buffer {
  const parts: Buffer[] = [];
  try {
    if (key.length !== KEY_BYTES || !isLinuxKeystoreBlob(blob))
      throw new Error();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      blob.subarray(MAGIC.length, MAGIC.length + 12),
    );
    decipher.setAAD(aad(entropy));
    decipher.setAuthTag(blob.subarray(-16));
    parts.push(decipher.update(blob.subarray(MAGIC.length + 12, -16)));
    parts.push(decipher.final());
    return Buffer.concat(parts);
  } catch {
    throw invalidBlob();
  } finally {
    for (const part of parts) part.fill(0);
    key.fill(0);
  }
}

/** `$BINPILOT_STATE_DIR`, else `$XDG_STATE_HOME/binpilot-community` (absolute only, as
 * the XDG specification demands), else `~/.local/state/binpilot-community`. */
export function linuxKeystoreDirectory(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
) {
  const explicit = env.BINPILOT_STATE_DIR;
  if (explicit) {
    if (!isAbsolute(explicit))
      throw refusal(
        "BINPILOT_STATE_DIR precisa ser um caminho absoluto.",
        "BINPILOT_STATE_DIR não é um caminho absoluto",
      );
    return resolve(explicit);
  }
  const xdg = env.XDG_STATE_HOME;
  return join(
    xdg && isAbsolute(xdg) ? xdg : join(home, ".local", "state"),
    "binpilot-community",
  );
}
/** One key file per vault file on this machine (the name reveals nothing). */
export const linuxKeyFileName = (scope: string) =>
  `autounlock-${createHash("sha256").update(`BinPilot keystore scope:${scope}`).digest("hex").slice(0, 32)}.key`;
/** The same file however it is reached: symbolic links resolved, also when
 * the last components do not exist yet. An engine started by hand and one
 * started by the logon task (whose launcher uses `pwd -P`) must name the
 * same vault and the same folders. */
export function physicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(/* turbopackIgnore: true */ absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute
      ? absolute
      : join(
          /* turbopackIgnore: true */ physicalPath(parent),
          basename(absolute),
        );
  }
}

export type LinuxKeystoreOptions = {
  platform?: NodeJS.Platform;
  /** Directory of the key files (tests inject a temporary one). */
  directory?: () => string;
  /** Folders the key must stay out of, besides the vault's own folder. */
  forbidden?: () => string[];
  uid?: () => number;
  home?: () => string;
};

const inside = (parent: string, child: string) => {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
};
const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

type AncestorIssue = KeystoreWarning & {
  /** Only too open (group/others can write): refused when enabling, where
   * the owner is present to fix it; a warning at start, so a reboot still
   * opens the vault. A link or another owner is refused always. */
  soft: boolean;
};

export function createLinuxKeystore(
  options: LinuxKeystoreOptions = {},
): Keystore {
  const platform = options.platform ?? process.platform;
  const forbidden =
    options.forbidden ?? (() => [process.cwd(), dataDirectory()]);
  const uid = options.uid ?? (() => process.getuid!());
  const home = options.home ?? homedir;
  const usable = () => platform === "linux";
  const unavailable = () =>
    new KeystoreError(
      "A abertura automática por arquivo de chave só existe no Linux.",
      "unavailable",
    );
  /** The key folder, with the home directory part resolved (a home reached
   * through a link above it, like /home -> /var/home, is not the owner's
   * doing and is not what the checks below are about). */
  function directory() {
    const dir = (options.directory ?? (() => linuxKeystoreDirectory()))();
    const rawHome = resolve(home());
    return inside(rawHome, dir)
      ? join(
          /* turbopackIgnore: true */ physicalPath(rawHome),
          relative(rawHome, dir),
        )
      : dir;
  }

  /** Every folder above the key folder, from the home directory down (from
   * the root when the key is kept elsewhere): a symbolic link, or a folder
   * that group/others can write to without the sticky bit, lets someone else
   * put another folder in the key's place. */
  function ancestorIssues(dir: string): AncestorIssue[] {
    const realHome = physicalPath(home());
    const top = inside(realHome, dir) ? realHome : sep;
    const chain: string[] = [];
    for (let path = dirname(dir); ; path = dirname(path)) {
      chain.unshift(path);
      if (path === top || dirname(path) === path) break;
    }
    const issues: AncestorIssue[] = [];
    for (const path of chain) {
      let info: Stats;
      try {
        info = lstatSync(/* turbopackIgnore: true */ path);
      } catch {
        continue; // not there yet: created 0700 with the key folder
      }
      const nearHome = path === realHome || dirname(path) === realHome;
      if (info.isSymbolicLink())
        issues.push({
          soft: false,
          message: `A pasta ${path}, acima da pasta da chave, é um atalho (link simbólico). Use um caminho sem atalhos para a chave.`,
          short: "uma pasta acima da chave é um atalho (link simbólico)",
        });
      else if (info.uid !== uid() && info.uid !== 0)
        issues.push({
          soft: false,
          message: `A pasta ${path}, acima da pasta da chave, pertence a outro usuário do sistema.`,
          short: "uma pasta acima da chave pertence a outro usuário",
        });
      else if (info.mode & 0o022 && !(info.mode & 0o1000))
        issues.push({
          // Too open is common (umask 002 makes ~/.local/state 775): it
          // blocks enabling, never a start.
          soft: true,
          message: `A pasta ${path} pode ser alterada por outros usuários (permissão ${octal(info.mode)}), e a chave fica dentro dela. Corrija com: chmod ${path === realHome ? "755" : "700"} "${path}"`,
          short: `a pasta ${path === realHome ? "pessoal" : nearHome ? `${basename(path)} da pasta pessoal` : "acima da chave"} pode ser alterada por outros usuários (permissão ${octal(info.mode)})`,
        });
    }
    return issues;
  }
  /** The key file for `scope`, refusing a key folder that would travel with
   * the vault, the data or the project, and one that others could swap.
   * Enabling is strict (the owner is there to fix it); reading lets a
   * folder that is only too open pass as a warning, so a reboot still opens
   * the vault. */
  function locate(scope: string | undefined, enabling: boolean) {
    if (!scope)
      throw refusal(
        "Cofre não identificado para a chave.",
        "cofre não identificado",
      );
    const dir = directory();
    const physical = physicalPath(dir);
    for (const folder of [dirname(scope), ...forbidden()])
      if (inside(physicalPath(folder), physical))
        throw refusal(
          `A pasta da chave (${dir}) fica dentro de ${folder}. Ela precisa ficar fora da pasta do cofre, dos dados e do projeto, para não ser copiada junto.`,
          "a pasta da chave fica dentro da pasta do cofre, dos dados ou do projeto",
        );
    const blocking = ancestorIssues(dir).find(
      (issue) => enabling || !issue.soft,
    );
    if (blocking)
      throw refusal(
        enabling
          ? `${blocking.message} Depois ative de novo.`
          : `${blocking.message} Por segurança a chave não foi usada.`,
        blocking.short,
      );
    const file = join(dir, linuxKeyFileName(scope));
    return { dir, file, pending: `${file}.new` };
  }
  function assertDirectory(dir: string, info: Stats) {
    if (info.isSymbolicLink() || !info.isDirectory())
      throw refusal(
        `${dir} não é uma pasta comum (é um atalho ou outro tipo de arquivo). Por segurança ela não foi usada.`,
        "a pasta da chave não é uma pasta comum",
      );
    if (info.uid !== uid())
      throw refusal(
        `A pasta ${dir} pertence a outro usuário do sistema. Por segurança ela não foi usada.`,
        "a pasta da chave pertence a outro usuário",
      );
    if (info.mode & 0o077)
      throw refusal(
        `A pasta ${dir} está com permissão ${octal(info.mode)}; o esperado é 700 (só o seu usuário). Corrija com: chmod 700 "${dir}"`,
        `a pasta da chave está com permissão ${octal(info.mode)} (o esperado é 700)`,
      );
  }
  const missing = (what: string) =>
    refusal(
      `A chave da abertura automática não está neste computador (${what} ausente). Abra o cofre com a senha e ative de novo.`,
      "a chave não está neste computador",
    );
  /** The private directory, created 0700 when `create`. */
  function privateDirectory(dir: string, create: boolean) {
    let info: Stats;
    try {
      info = lstatSync(/* turbopackIgnore: true */ dir);
    } catch (error) {
      if (errno(error) !== "ENOENT")
        throw refusal(
          `Não foi possível ler a pasta ${dir}.`,
          "não foi possível ler a pasta da chave",
        );
      if (!create) throw missing(`pasta ${dir}`);
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        info = lstatSync(/* turbopackIgnore: true */ dir);
      } catch {
        throw refusal(
          `Não foi possível criar a pasta ${dir}.`,
          "não foi possível criar a pasta da chave",
        );
      }
    }
    assertDirectory(dir, info);
  }
  function assertKeyFile(file: string, info: Stats) {
    if (!info.isFile())
      throw refusal(
        `O arquivo da chave (${file}) não é um arquivo comum. Por segurança ele não foi usado.`,
        "o arquivo da chave não é um arquivo comum",
      );
    if (info.uid !== uid())
      throw refusal(
        `O arquivo da chave (${file}) pertence a outro usuário do sistema. Por segurança ele não foi usado.`,
        "o arquivo da chave pertence a outro usuário",
      );
    if (info.mode & 0o077)
      throw refusal(
        `O arquivo da chave (${file}) está com permissão ${octal(info.mode)}; o esperado é 600 (só o seu usuário). Por segurança ele não foi usado: abra o cofre com a senha e ative de novo.`,
        `o arquivo da chave está com permissão ${octal(info.mode)} (o esperado é 600)`,
      );
    if (info.nlink !== 1)
      throw refusal(
        `O arquivo da chave (${file}) tem outro nome apontando para ele (hard link). Por segurança ele não foi usado.`,
        "o arquivo da chave tem outro nome apontando para ele (hard link)",
      );
  }
  /** Reads a 32-byte key through one descriptor: opened without following a
   * symbolic link, checked (fstat) and only then read. */
  function readKey(file: string) {
    let fd: number;
    try {
      fd = openSync(
        /* turbopackIgnore: true */ file,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
    } catch (error) {
      throw errno(error) === "ENOENT"
        ? missing(file)
        : errno(error) === "ELOOP"
          ? refusal(
              `O arquivo da chave (${file}) é um atalho (link simbólico). Por segurança ele não foi usado.`,
              "o arquivo da chave é um atalho (link simbólico)",
            )
          : refusal(
              `Não foi possível abrir o arquivo da chave (${file}).`,
              "não foi possível abrir o arquivo da chave",
            );
    }
    const key = Buffer.alloc(KEY_BYTES);
    try {
      const info = fstatSync(fd);
      assertKeyFile(file, info);
      if (
        info.size !== KEY_BYTES ||
        readSync(fd, key, 0, KEY_BYTES, 0) !== KEY_BYTES
      )
        throw refusal(
          `O arquivo da chave (${file}) está corrompido. Abra o cofre com a senha e ative de novo.`,
          "o arquivo da chave está corrompido",
        );
      return key;
    } catch (error) {
      key.fill(0);
      throw error instanceof KeystoreError
        ? error
        : refusal(
            `Não foi possível ler o arquivo da chave (${file}).`,
            "não foi possível ler o arquivo da chave",
          );
    } finally {
      closeSync(fd);
    }
  }
  /** Zeroes a regular file of this user in place (never through a symbolic
   * link). A key with a second name (hard link) is zeroed as well: its
   * content is ours to destroy, and the other name must not keep it. Only a
   * file of exactly the key's size is touched then, so a link planted here
   * to some other file of the user cannot be used to wipe that file.
   * `otherLink`: such a second name existed. */
  function overwrite(file: string) {
    let fd: number | undefined;
    try {
      fd = openSync(
        /* turbopackIgnore: true */ file,
        constants.O_WRONLY | constants.O_NOFOLLOW,
      );
      const info = fstatSync(fd);
      if (!info.isFile() || info.uid !== uid()) return { otherLink: false };
      const otherLink = info.nlink > 1;
      if (otherLink && info.size !== KEY_BYTES) return { otherLink };
      writeSync(
        fd,
        Buffer.alloc(Math.min(info.size, 1 << 16)),
        0,
        undefined,
        0,
      );
      fsyncSync(fd);
      return { otherLink };
    } catch {
      /* absent, a link or unwritable: the caller still replaces/unlinks it */
      return { otherLink: false };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  function syncDirectory(dir: string) {
    try {
      const fd = openSync(/* turbopackIgnore: true */ dir, constants.O_RDONLY);
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      /* durability only */
    }
  }
  const exists = (file: string) => {
    try {
      lstatSync(/* turbopackIgnore: true */ file);
      return true;
    } catch {
      return false;
    }
  };
  /** Zero and unlink. True when nothing is left under that name. */
  function wipe(file: string) {
    const absent = () => {
      try {
        lstatSync(/* turbopackIgnore: true */ file);
        return false;
      } catch (error) {
        // ENOTDIR/ENOENT: nothing there. Anything else: cannot tell.
        return errno(error) === "ENOENT" || errno(error) === "ENOTDIR";
      }
    };
    if (absent()) return { gone: true, otherLink: false };
    const { otherLink } = overwrite(file);
    try {
      unlinkSync(file);
    } catch {
      /* decided below */
    }
    return { gone: absent(), otherLink };
  }
  /** New key under `target`, never visible with wider permissions: an
   * exclusive temporary is created 0600 (the umask can only narrow that),
   * receives the key, is flushed and renamed. */
  function writeKey(dir: string, target: string, key: Buffer) {
    privateDirectory(dir, true);
    const temporary = join(dir, `.${randomBytes(12).toString("hex")}.tmp`);
    let fd: number | undefined;
    try {
      fd = openSync(
        /* turbopackIgnore: true */
        temporary,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      fchmodSync(fd, 0o600);
      assertKeyFile(temporary, fstatSync(fd));
      writeSync(fd, key, 0, key.length, 0);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      overwrite(target);
      renameSync(temporary, target);
      syncDirectory(dir);
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      wipe(temporary);
      throw error instanceof KeystoreError
        ? error
        : refusal(
            `Não foi possível gravar o arquivo da chave em ${dir}.`,
            "não foi possível gravar o arquivo da chave",
          );
    }
  }
  /** The new key takes the place of the previous one, zeroed just before. */
  function promote(dir: string, file: string, pending: string) {
    overwrite(file);
    renameSync(pending, file);
    syncDirectory(dir);
  }
  const invalid = invalidBlob;
  const decrypt = openLinuxKeystoreBlob;
  /** Opens `blob` with this vault's key. An enable interrupted after its
   * blob was saved left the matching key under the temporary name: it is
   * used, and (`repair`) put in place. */
  function open(
    blob: Buffer,
    entropy: Buffer,
    scope: string | undefined,
    repair: boolean,
  ) {
    if (!usable()) throw unavailable();
    const { dir, file, pending } = locate(scope, false);
    if (!isLinuxKeystoreBlob(blob)) throw invalid();
    privateDirectory(dir, false);
    try {
      return decrypt(readKey(file), blob, entropy);
    } catch (error) {
      if (!exists(pending)) throw error;
      let data: Buffer;
      try {
        data = decrypt(readKey(pending), blob, entropy);
      } catch {
        throw error;
      }
      if (repair)
        try {
          promote(dir, file, pending);
        } catch (error) {
          logSwallowed("keystore-linux:open", error);
          /* still opens from the temporary name next time */
        }
      return data;
    }
  }

  return {
    id: LINUX_KEYSTORE_ID,
    name: "Arquivo de chave do usuário (Linux)",
    // The key sits readable on this user's disk: never turned on without an
    // explicit choice in the panel, where the warning is shown.
    consent: "explicit",
    available: usable,
    async protect(data, entropy, scope) {
      if (!usable()) throw unavailable();
      const { dir, pending } = locate(scope, true);
      const key = randomBytes(KEY_BYTES);
      try {
        writeKey(dir, pending, key);
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(aad(entropy));
        return Buffer.concat([
          MAGIC,
          iv,
          cipher.update(data),
          cipher.final(),
          cipher.getAuthTag(),
        ]);
      } finally {
        key.fill(0);
      }
    },
    settle(scope, saved) {
      if (!usable()) return;
      const dir = directory();
      const file = join(dir, linuxKeyFileName(scope));
      const pending = `${file}.new`;
      if (!saved) {
        wipe(pending);
        return;
      }
      try {
        promote(dir, file, pending);
      } catch {
        throw refusal(
          `Não foi possível concluir a gravação da chave em ${dir}.`,
          "não foi possível gravar o arquivo da chave",
        );
      }
    },
    async unprotect(blob, entropy, scope) {
      return open(blob, entropy, scope, true);
    },
    inspect: (blob, entropy, scope) => open(blob, entropy, scope, false),
    warnings(scope) {
      if (!usable() || !scope) return [];
      try {
        return ancestorIssues(directory())
          .filter((issue) => issue.soft)
          .map(({ message, short }) => ({ message, short }));
      } catch {
        return [];
      }
    },
    forget(scope) {
      if (!usable()) return { gone: true };
      let file: string;
      try {
        file = join(directory(), linuxKeyFileName(scope));
      } catch {
        return { gone: true };
      }
      const pending = wipe(`${file}.new`);
      const key = wipe(file);
      syncDirectory(dirname(file));
      if (!key.gone) return { gone: false, file };
      if (!pending.gone) return { gone: false, file: `${file}.new` };
      return key.otherLink || pending.otherLink
        ? { gone: true, otherLink: true }
        : { gone: true };
    },
  };
}
