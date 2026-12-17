import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Output } from "./output.js";
import { standalone } from "./standalone.js";

/** One CLI key: created by `exwave login`, one per organization (plan section 5). */
export interface StoredOrganization {
  id: string;
  slug: string;
  name: string;
  role: string;
  keyId: string;
  key: string;
  expiresAt: string;
}

export interface StoredLogin {
  user: { id: string; email: string | null; name?: string | null };
  organizations: StoredOrganization[];
}

/** Where `exwave login` keeps its keys. Credentials only: never settings. */
export interface CredentialStore {
  load(): Promise<StoredLogin | null>;
  save(login: StoredLogin): Promise<void>;
  clear(): Promise<void>;
  /** Shown by `exwave whoami`. */
  describe(): string;
}

const SERVICE = "exwave-cli";

export function memoryCredentialStore(initial: StoredLogin | null = null): CredentialStore & { value: StoredLogin | null } {
  const store = {
    value: initial,
    async load() {
      return store.value;
    },
    async save(login: StoredLogin) {
      store.value = login;
    },
    async clear() {
      store.value = null;
    },
    describe: () => "memory",
  };
  return store;
}

export function credentialsFilePath(env: NodeJS.ProcessEnv): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "exwave", "credentials.json");
}

/** `~/.config/exwave/credentials.json`, mode 0600, keyed by Nexus URL. */
export function fileCredentialStore(path: string, nexusUrl: string): CredentialStore {
  const readAll = (): Record<string, StoredLogin> => {
    if (!existsSync(path)) return {};
    try {
      return JSON.parse(readFileSync(path, "utf8")) as Record<string, StoredLogin>;
    } catch {
      return {};
    }
  };
  const writeAll = (all: Record<string, StoredLogin>) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
  };
  return {
    async load() {
      return readAll()[nexusUrl] ?? null;
    },
    async save(login) {
      writeAll({ ...readAll(), [nexusUrl]: login });
    },
    async clear() {
      if (!existsSync(path)) return;
      const all = readAll();
      delete all[nexusUrl];
      writeAll(all);
    },
    describe: () => path,
  };
}

interface KeyringEntry {
  setPassword(password: string): void;
  getPassword(): string | null;
  deletePassword(): boolean;
}
type EntryClass = new (service: string, account: string) => KeyringEntry;

async function loadKeyring(): Promise<EntryClass | null> {
  try {
    const embedded = standalone();
    // The standalone binary embeds the native module of its own platform only.
    const mod = (embedded ? embedded.keyring() : await import("@napi-rs/keyring")) as unknown as { Entry: EntryClass };
    return mod.Entry;
  } catch {
    return null;
  }
}

/**
 * The OS keychain through @napi-rs/keyring: one entry per organization's key, plus
 * one entry listing the login (user and organizations, no keys).
 */
export function keychainCredentialStore(nexusUrl: string, Entry: EntryClass): CredentialStore {
  const host = new URL(nexusUrl).host;
  const entry = (account: string) => new Entry(SERVICE, `${host}/${account}`);
  const index = () => entry("login");
  return {
    async load() {
      const raw = index().getPassword();
      if (!raw) return null;
      const meta = JSON.parse(raw) as { user: StoredLogin["user"]; organizations: Omit<StoredOrganization, "key">[] };
      const organizations: StoredOrganization[] = [];
      for (const org of meta.organizations) {
        const key = entry(`org/${org.id}`).getPassword();
        if (key) organizations.push({ ...org, key });
      }
      return { user: meta.user, organizations };
    },
    async save(login) {
      const previous = index().getPassword();
      for (const org of login.organizations) entry(`org/${org.id}`).setPassword(org.key);
      index().setPassword(
        JSON.stringify({ user: login.user, organizations: login.organizations.map(({ key: _key, ...rest }) => rest) }),
      );
      // Drop keys of organizations the user left since the last login.
      if (previous) {
        const kept = new Set(login.organizations.map((o) => o.id));
        for (const old of (JSON.parse(previous) as { organizations: { id: string }[] }).organizations) {
          if (!kept.has(old.id)) entry(`org/${old.id}`).deletePassword();
        }
      }
    },
    async clear() {
      const raw = index().getPassword();
      if (raw) {
        for (const org of (JSON.parse(raw) as { organizations: { id: string }[] }).organizations) {
          entry(`org/${org.id}`).deletePassword();
        }
      }
      index().deletePassword();
    },
    describe: () => "the system keychain",
  };
}

/**
 * The keychain when there is one, else the 0600 file with a warning. Reads fall back
 * to the file, so a login made without a keychain keeps working.
 */
export function systemCredentialStore(env: NodeJS.ProcessEnv, nexusUrl: string, out: Output): CredentialStore {
  const file = fileCredentialStore(credentialsFilePath(env), nexusUrl);
  let keychain: Promise<CredentialStore | null> | undefined;
  const getKeychain = () => {
    keychain ??= env.EXWAVE_CREDENTIALS_STORE === "file"
      ? Promise.resolve(null)
      : loadKeyring().then((Entry) => (Entry ? keychainCredentialStore(nexusUrl, Entry) : null));
    return keychain;
  };
  let where = "the system keychain";
  return {
    async load() {
      const k = await getKeychain();
      if (k) {
        try {
          const login = await k.load();
          if (login) return login;
        } catch {
          // No usable keychain (headless Linux without a Secret Service): use the file.
        }
      }
      const login = await file.load();
      if (login) where = file.describe();
      return login;
    },
    async save(login) {
      const k = await getKeychain();
      if (k) {
        try {
          await k.save(login);
          await file.clear();
          where = k.describe();
          return;
        } catch {
          // Fall through to the file.
        }
      }
      await file.save(login);
      where = file.describe();
      out.err(`Warning: no system keychain available. The keys are stored in ${file.describe()} (mode 0600).`);
    },
    async clear() {
      const k = await getKeychain();
      if (k) {
        try {
          await k.clear();
        } catch {
          // Nothing stored there.
        }
      }
      await file.clear();
    },
    describe: () => where,
  };
}
