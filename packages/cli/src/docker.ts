import { spawn } from "node:child_process";
import type { Context } from "./context.js";
import { CliError, EXIT } from "./errors.js";

export interface DockerOptions {
  cwd?: string;
  /** Written to its standard input. */
  input?: string;
  /**
   * `show` prints its output as it comes (on stderr, so stdout stays clean), `quiet` only
   * collects it, `terminal` hands it this terminal, to ask for something itself.
   */
  mode: "show" | "quiet" | "terminal";
}

export type DockerRunner = (args: string[], opts: DockerOptions) => Promise<{ code: number; output: string }>;

const MISSING = "Docker is required to build and push game server images. Install it (Docker Desktop on Windows and macOS), then try again.";

export function docker(ctx: Context): DockerRunner {
  return (
    ctx.docker ??
    ((args, opts) =>
      new Promise((resolve, reject) => {
        const child = spawn("docker", args, {
          cwd: opts.cwd,
          // Plain images only: attestations would turn each push into an index of several.
          env: { ...ctx.env, BUILDX_NO_DEFAULT_ATTESTATIONS: "1" },
          stdio: opts.mode === "terminal" ? "inherit" : [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        });
        let output = "";
        for (const stream of [child.stdout, child.stderr]) {
          stream?.on("data", (d: Buffer) => {
            output += d.toString();
            if (opts.mode === "show") process.stderr.write(d);
          });
        }
        child.stdin?.on("error", () => {});
        child.stdin?.end(opts.input);
        child.on("error", (e: NodeJS.ErrnoException) => reject(e.code === "ENOENT" ? new CliError(MISSING) : e));
        child.on("close", (code, signal) => resolve({ code: code ?? (signal ? 130 : 1), output }));
      }))
  );
}

/** Fails early, with what to do, when Docker is missing or not started. */
export async function requireDocker(ctx: Context): Promise<DockerRunner> {
  const run = docker(ctx);
  const { code, output } = await run(["version", "--format", "{{.Server.Version}}"], { mode: "quiet" });
  if (code !== 0) throw new CliError(`Docker is not running, or not for this user. Start it, then try again.\n${output.trim()}`, EXIT.error);
  return run;
}
