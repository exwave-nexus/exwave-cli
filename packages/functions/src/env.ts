import { MissingEnvError } from "./errors.js";
import type { Env } from "./types.js";

export type EnvSource = (key: string) => string | undefined;

declare const Deno: { env: { get(key: string): string | undefined } } | undefined;

/** Deno.env in the runtime, process.env elsewhere (tests, Node). */
export const defaultEnvSource: EnvSource = (key) => {
  try {
    if (typeof Deno !== "undefined") return Deno.env.get(key);
  } catch {
    // Reading a key outside allow_env throws in Deno: treat it as unset.
    return undefined;
  }
  const proc = (globalThis as { process?: { env: Record<string, string | undefined> } }).process;
  return proc?.env[key];
};

export function createEnv(source: EnvSource = defaultEnvSource): Env {
  return {
    get: (key) => {
      const value = source(key);
      return value === "" ? undefined : value;
    },
    require: (key) => {
      const value = source(key);
      if (value === undefined || value === "") {
        throw new MissingEnvError(key, "Add it on the Variables page in Nexus, then redeploy the function.");
      }
      return value;
    },
  };
}
