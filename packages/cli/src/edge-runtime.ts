import { spawn, type SpawnOptions } from "node:child_process";
import { EDGE_RUNTIME_IMAGE } from "./constants.js";
import { CliError } from "./errors.js";

/**
 * Runs the pinned edge-runtime: a local binary when EXWAVE_EDGE_RUNTIME_BIN is set
 * (it must be the same version), otherwise the official Docker image.
 */
export interface Runner {
  command: string;
  args: string[];
}

export interface Mount {
  host: string;
  container: string;
  readOnly?: boolean;
}

export function edgeRuntimeCommand(
  args: string[],
  opts: { env: NodeJS.ProcessEnv; mounts?: Mount[]; workdir?: string; ports?: string[]; envVars?: Record<string, string>; interactive?: boolean; dockerArgs?: string[] },
): Runner {
  const bin = opts.env.EXWAVE_EDGE_RUNTIME_BIN;
  if (bin) return { command: bin, args };
  const docker = ["run", "--rm"];
  if (opts.interactive) docker.push("-it");
  if (opts.env.EXWAVE_DOCKER_USER !== "root" && typeof process.getuid === "function") {
    docker.push("--user", `${process.getuid()}:${process.getgid?.() ?? process.getuid()}`, "-e", "DENO_DIR=/tmp/deno");
  }
  for (const m of opts.mounts ?? []) docker.push("-v", `${m.host}:${m.container}${m.readOnly ? ":ro" : ""}`);
  if (opts.workdir) docker.push("-w", opts.workdir);
  for (const p of opts.ports ?? []) docker.push("-p", p);
  for (const [k, v] of Object.entries(opts.envVars ?? {})) docker.push("-e", `${k}=${v}`);
  docker.push(...(opts.dockerArgs ?? []));
  docker.push(EDGE_RUNTIME_IMAGE, ...args);
  return { command: "docker", args: docker };
}

/** Like `run`, but keeps what the program prints instead of showing it. */
export async function capture(runner: Runner, options: SpawnOptions = {}): Promise<{ code: number; output: string }> {
  const chunks: Buffer[] = [];
  const code = await run(runner, { ...options, stdio: ["ignore", "pipe", "pipe"] }, (chunk) => chunks.push(chunk));
  return { code, output: Buffer.concat(chunks).toString("utf8") };
}

export function run(runner: Runner, options: SpawnOptions = {}, onOutput?: (chunk: Buffer) => void): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(runner.command, runner.args, { stdio: "inherit", ...options });
    if (onOutput) {
      child.stdout?.on("data", onOutput);
      child.stderr?.on("data", onOutput);
    }
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        reject(
          new CliError(
            runner.command === "docker"
              ? "Docker is required to bundle and serve functions (or set EXWAVE_EDGE_RUNTIME_BIN to an edge-runtime binary)."
              : `${runner.command} not found.`,
          ),
        );
      } else reject(err);
    });
    // "close" waits for the last output, "exit" does not.
    child.on(onOutput ? "close" : "exit", (code, signal) => resolvePromise(code ?? (signal ? 130 : 1)));
  });
}
