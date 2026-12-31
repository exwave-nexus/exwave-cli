import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApiClient } from "../client.js";
import { type Config, ENGINES, loadConfig, PROJECT_FILE } from "../config.js";
import type { Context } from "../context.js";
import { requireDocker } from "../docker.js";
import { UUID } from "../constants.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { gitDescribe } from "../git.js";
import { printJson } from "../output.js";
import { bindRemote, findPlatform } from "../remote.js";
import { ui } from "../ui/print.js";
import { targetName, type TaskFlags } from "./target.js";

export const SERVER_HELP = `exwave server: your game server, from a Linux build to a running fleet

  server init                      Write a Dockerfile for your engine's Linux server build,
                                   and [server] in ${PROJECT_FILE}
  server build                     Build the image with Docker
  server deploy                    Build the image, push it to Exwave and roll it out to the fleet

Flags:
  --tag <tag>                      The image's tag (default: from git describe --tags)
  --image <image>                  deploy: push this local image instead of building one
  --fleet <name>                   The fleet (default: [server] fleet in ${PROJECT_FILE}, else main)
  --create                         deploy: create the fleet when it does not exist
  --port 7777/udp[,7778/tcp]       init: what the server listens on; deploy: a new fleet's ports
                                   (udp, tcp or wss; default: the Dockerfile's EXPOSE)
  --immediate                      deploy: stop running sessions now, instead of replacing each
                                   server when its session ends
  --yes                            Do not ask before the rollout
  --build <folder>, --dockerfile <file>, --engine <engine>, --force
                                   init: the build folder, the file to write, and replacing it

Pushing needs an image credential from Nexus (Image credentials), once per machine. In CI,
set EXWAVE_REGISTRY_USERNAME and EXWAVE_REGISTRY_PASSWORD.
One command per API operation (fleets, rollouts, instances): exwave api game-servers --help`;

export interface ServerFlags extends TaskFlags {
  tag?: string;
  image?: string;
  fleet?: string;
  create?: boolean;
  port?: string;
  immediate?: boolean;
  yes?: boolean;
  build?: string;
  dockerfile?: string;
  engine?: string;
  force?: boolean;
}

interface Port {
  container_port: number;
  protocol: "TCP" | "UDP" | "WSS";
}

const DEFAULT_DOCKERFILE = "Server.Dockerfile";
const DEFAULT_FLEET = "main";
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/** "7777/udp,7778/tcp" (UDP when no protocol is given). */
export function parsePorts(text: string): Port[] {
  return text.split(",").map((part) => {
    const m = /^(\d{1,5})(?:\/(udp|tcp|wss))?$/i.exec(part.trim());
    const port = Number(m?.[1]);
    if (!m || port < 1 || port > 65535) throw new UsageError(`"${part.trim()}" is not a port. Write it like 7777/udp (udp, tcp or wss).`);
    return { container_port: port, protocol: (m[2] ?? "udp").toUpperCase() as Port["protocol"] };
  });
}

const showPorts = (ports: Port[]) => ports.map((p) => `${p.container_port}/${p.protocol.toLowerCase()}`).join(", ");

// init -------------------------------------------------------------------------

interface EngineServer {
  build: string;
  packages: string[];
  /** Finds the server's executable among the build folder's files. */
  find(names: string[]): string | undefined;
  fallback: string;
  args(port: Port): string[];
  hint: string;
}

const x86 = (names: string[]) => names.find((n) => n.endsWith(".x86_64"));

const ENGINE_SERVERS: Record<(typeof ENGINES)[number], EngineServer> = {
  unity: {
    build: "Builds/Server",
    packages: ["ca-certificates", "libatomic1", "libstdc++6"],
    find: x86,
    fallback: "Server.x86_64",
    args: () => ["-batchmode", "-nographics", "-logFile", "-"],
    hint: "In Unity: Build Profiles, Linux Server, x86_64",
  },
  unreal: {
    build: "Builds/LinuxServer",
    packages: ["ca-certificates"],
    find: (names) => names.find((n) => n.endsWith("Server.sh")) ?? names.find((n) => n.endsWith(".sh")),
    fallback: "MyGameServer.sh",
    args: (port) => ["-log", `-port=${port.container_port}`],
    hint: "In Unreal: package the Server target for Linux",
  },
  godot: {
    build: "Builds/Server",
    packages: ["ca-certificates", "libfontconfig1"],
    find: x86,
    fallback: "server.x86_64",
    args: () => ["--headless"],
    hint: "In Godot: export for Linux x86_64 as a dedicated server",
  },
  other: {
    build: "Builds/Server",
    packages: ["ca-certificates", "libstdc++6"],
    find: (names) => x86(names) ?? names.find((n) => /^server(\.sh)?$/i.test(n)),
    fallback: "server",
    args: () => [],
    hint: "A Linux x86_64 build of your server, with everything it needs",
  },
};

export function dockerfileText(p: { engine: (typeof ENGINES)[number]; build: string; executable: string; ports: Port[] }): string {
  const e = ENGINE_SERVERS[p.engine];
  const list = (items: string[]) => `[${items.map((i) => JSON.stringify(i)).join(", ")}]`;
  const expose = p.ports.map((x) => `${x.container_port}/${x.protocol === "UDP" ? "udp" : "tcp"}`).join(" ");
  return `# The game server image, built by exwave server build and exwave server deploy.
# ${e.hint}, into ${p.build}.
FROM ubuntu:24.04

# Libraries the server needs at run time. Add yours here.
RUN apt-get update \\
 && apt-get install -y --no-install-recommends ${e.packages.join(" ")} \\
 && rm -rf /var/lib/apt/lists/*

# Runs as an ordinary user, not root.
RUN useradd --create-home --uid 10001 game
WORKDIR /game
COPY --chown=game:game ${list([`${p.build}/`, "./"])}
RUN ${list(["chmod", "+x", `./${p.executable}`])}
USER 10001

# What players connect to.
EXPOSE ${expose}

# Everything the server prints shows up in its logs.
ENTRYPOINT ${list([`./${p.executable}`, ...e.args(p.ports[0]!)])}
`;
}

/** `exwave server init`. */
async function serverInit(ctx: Context, flags: ServerFlags): Promise<void> {
  const u = ui(ctx.out);
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  if (!config.project) throw new CliError(`No ${PROJECT_FILE} here. Run exwave init first: it links this folder to your game.`, EXIT.usage);
  const existing = config.project.server;
  const engine = (flags.engine ?? config.project.engine ?? "other") as (typeof ENGINES)[number];
  if (!ENGINES.includes(engine)) throw new UsageError(`--engine must be one of ${ENGINES.join(", ")}.`);
  const e = ENGINE_SERVERS[engine];
  if (existing?.build && flags.build && existing.build !== flags.build) throw new UsageError(`${PROJECT_FILE} already sets the build folder (${existing.build}). Change it there.`);
  if (existing?.dockerfile && flags.dockerfile && existing.dockerfile !== flags.dockerfile) throw new UsageError(`${PROJECT_FILE} already sets the Dockerfile (${existing.dockerfile}). Change it there.`);

  const dockerfile = existing?.dockerfile ?? flags.dockerfile ?? DEFAULT_DOCKERFILE;
  const file = join(config.root, dockerfile);
  if (existsSync(file) && !flags.force) throw new CliError(`${dockerfile} already exists. Pass --force to replace it.`, EXIT.conflict);

  const ask = ctx.prompt;
  const portProblem = (v: string) => {
    try {
      parsePorts(v);
      return undefined;
    } catch (err) {
      return (err as Error).message;
    }
  };
  const build = (existing?.build ?? flags.build ?? (ask ? await ask.text("Which folder does the Linux server build go to?", { initial: e.build, validate: (v) => (v.trim() ? undefined : "Name a folder.") }) : e.build))
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (build.startsWith("/") || /^[A-Za-z]:/.test(build) || build.split("/").includes("..")) throw new UsageError(`The build folder must be inside ${config.root}: "${build}" is not.`);
  const ports = parsePorts(flags.port ?? (ask ? await ask.text("Which port do players connect to?", { initial: "7777/udp", validate: portProblem }) : "7777/udp"));

  const folder = join(config.root, build);
  const names = existsSync(folder)
    ? readdirSync(folder, { withFileTypes: true })
        .filter((d) => d.isFile())
        .map((d) => d.name)
        .sort()
    : [];
  const found = e.find(names);
  writeFileSync(file, dockerfileText({ engine, build, executable: found ?? e.fallback, ports }));
  u.ok(`Wrote ${dockerfile}${found ? ` for ${build}/${found}` : ""}`);
  const fleet = existing?.fleet ?? flags.fleet ?? DEFAULT_FLEET;
  if (!existing) {
    const toml = join(config.root, PROJECT_FILE);
    const lines = ["[server]", `build = ${JSON.stringify(build)}`, `dockerfile = ${JSON.stringify(dockerfile)}`, `fleet = ${JSON.stringify(fleet)}`];
    writeFileSync(toml, `${readFileSync(toml, "utf8").trimEnd()}\n\n${lines.join("\n")}\n`);
    u.ok(`Added [server] to ${PROJECT_FILE}`);
  }
  if (!found) u.warn(`No server build in ${build} yet, so ${dockerfile} runs ${e.fallback}. If your build has another name, change it in the chmod and ENTRYPOINT lines.`);
  if (ctx.out.json) return printJson(ctx.out, { dockerfile: file, build, executable: found ?? null, ports: ports.map((p) => showPorts([p])), fleet });
  u.line();
  ctx.out.err("Next:");
  if (!found) u.line(e.hint);
  u.line(`${u.c.code("exwave server build")}     check that the image builds`);
  u.line(`${u.c.code("exwave server deploy")}    push it and roll it out`);
}

// build ------------------------------------------------------------------------

/** The image's tag: `--tag`, else from Git; with uncommitted changes or outside Git, with the time too, so a tag never changes content. */
export function imageTag(root: string, flag: string | undefined, now = new Date()): string {
  if (flag !== undefined) {
    if (!TAG.test(flag)) throw new UsageError(`"${flag}" cannot be an image tag: use letters, digits and . _ - (at most 128).`);
    return flag;
  }
  const time = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const git = gitDescribe(root);
  if (!git) return time;
  const name = git.name.replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^[.-]+/, "").slice(0, 100);
  return git.dirty ? `${name}-${time}` : name;
}

/** The image's name, from the game's slug. */
function repositoryName(game: string): string {
  return game.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "game-server";
}

/** The game's slug, looked up when exwave.toml or --game names it by UUID, so every machine pushes to the same repository. */
async function gameSlug(client: ApiClient, config: Config): Promise<string> {
  const known = config.bound?.game.slug;
  if (known && !UUID.test(known)) return known;
  const games = await client.all<{ id: string; slug: string }>("cli.platforms.list", {}, "Reading the game's name");
  return games.find((g) => g.id.toLowerCase() === config.platform)?.slug ?? config.game!;
}

async function buildImage(ctx: Context, config: Config, image: string): Promise<void> {
  const u = ui(ctx.out);
  const dockerfile = config.project?.server?.dockerfile ?? DEFAULT_DOCKERFILE;
  if (!existsSync(join(config.root, dockerfile))) throw new CliError(`There is no ${dockerfile} here. Write one with: exwave server init`, EXIT.usage);
  const build = config.project?.server?.build;
  if (build && !existsSync(join(config.root, build))) throw new CliError(`There is no server build in ${build}. Build your game's Linux server there first.`, EXIT.usage);
  const run = await requireDocker(ctx);
  u.info(`Building ${image}`);
  const { code } = await run(["build", "--platform", "linux/amd64", "--file", dockerfile, "--tag", image, "."], { cwd: config.root, mode: "show" });
  if (code !== 0) throw new CliError(`Building the image failed (docker build exited with ${code}). Its output is above.`);
  u.ok(`Built ${image}`);
}

async function serverBuild(ctx: Context, flags: ServerFlags): Promise<void> {
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  if (!config.game) throw new CliError(`No game. Run exwave init to link this folder to one, or pass --game <slug>.`, EXIT.usage);
  const image = `${repositoryName(config.game)}:${imageTag(config.root, flags.tag)}`;
  await buildImage(ctx, config, image);
  if (ctx.out.json) printJson(ctx.out, { image });
  else ui(ctx.out).line(`Try it: ${ui(ctx.out).c.code(`docker run --rm ${image}`)}`);
}

// deploy -----------------------------------------------------------------------

interface Fleet {
  id: string;
  name: string | null;
  state: "running" | "stopped" | "draft";
  revision: string;
  readiness_strategy: string;
  compute_units: number;
  ports: Port[];
  settings: Record<string, unknown>;
  servers: { ready: number; allocated: number; total: number };
}

interface Image {
  id: string;
  repository: string;
  tag: string;
  digest: string;
}

interface Rollout {
  id: string;
  status: string;
}

export interface ServerDeployment {
  run(): Promise<void>;
}

/**
 * Prepares `exwave server deploy`: checks everything that can be checked and asks, before
 * anything is built. `run` then builds, pushes and rolls out.
 */
export async function prepareServerDeploy(ctx: Context, flags: ServerFlags): Promise<ServerDeployment> {
  const u = ui(ctx.out);
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  await bindRemote(ctx, config, flags, { changes: true });
  if (!config.apiKey) throw new CliError("No API key. Run exwave login, or set EXWAVE_API_KEY (instance: write, registry: read).", EXIT.auth);
  const client = new ApiClient(ctx.apiUrl, config.apiKey, ctx.fetch, ctx.env.EXWAVE_API_KEY ? "Check EXWAVE_API_KEY." : "Run: exwave login");
  const path = { platform: config.platform! };
  const run = await requireDocker(ctx);
  if (flags.image && (await run(["image", "inspect", flags.image], { mode: "quiet" })).code !== 0) {
    throw new CliError(`There is no local image ${flags.image}. docker images lists them.`, EXIT.notFound);
  }

  const registry = await findRegistry(ctx, client, config, run);

  const name = flags.fleet ?? config.project?.envs?.[config.envName ?? ""]?.server?.fleet ?? config.project?.server?.fleet ?? DEFAULT_FLEET;
  const fleets = await client.all<Fleet>("platforms.fleets.list", { path }, "Listing fleets");
  const matches = fleets.filter((f) => f.id === name || f.name === name);
  if (matches.length > 1) throw new CliError(`This game has ${matches.length} fleets named ${name}. Use an ID as the fleet: ${matches.map((f) => f.id).join(", ")}.`, EXIT.conflict);
  const fleet = matches[0];
  const newPorts = flags.port ? parsePorts(flags.port) : undefined;
  if (fleet && newPorts && fleet.state !== "draft") throw new UsageError(`--port is for a new fleet: change ${name}'s ports in Nexus, or with exwave api game-servers fleets update.`);

  const tag = imageTag(config.root, flags.tag ?? (flags.image?.includes(":") ? flags.image.slice(flags.image.lastIndexOf(":") + 1) : undefined));
  const repository = repositoryName(await gameSlug(client, config));
  const reference = `${registry.host}/${registry.project}/${repository}:${tag}`;

  u.info(`Deploying ${repository}:${tag} to ${targetName(config)}, fleet ${name}`);
  if (!fleet && !flags.create && !ctx.prompt) {
    throw new CliError(`This game has no fleet ${name}${fleets.length > 0 ? ` (it has: ${fleets.map((f) => f.name ?? f.id).join(", ")})` : ""}. Pass --create to create it.`, EXIT.notFound);
  }
  if (!flags.yes) {
    const playing = fleet?.servers.allocated ?? 0;
    const sessions = `${playing} server${playing === 1 ? " has" : "s have"} a session`;
    const question = !fleet
      ? `This game has no fleet ${name}. Create it with 1 compute unit, 1 spare server and at most 5 servers? It starts using credits.`
      : fleet.state === "running" && playing > 0
        ? flags.immediate
          ? `${sessions} on ${name} right now, and all of them stop at once. Roll out?`
          : `${sessions} on ${name} right now: each is replaced when its session ends. Roll out?`
        : `Roll out to ${name}${fleet.state === "stopped" ? " (it is stopped: servers start once you start it)" : ` (${fleet.servers.total} server${fleet.servers.total === 1 ? "" : "s"} running, none with a session)`}?`;
    if (!ctx.prompt) throw new UsageError(`${question} Pass --yes to confirm.`);
    if (!(await ctx.prompt.confirm(question, true))) throw new CliError("Cancelled: nothing was built or deployed.", EXIT.error);
  }

  return {
    async run() {
      const local = flags.image ?? `${repository}:${tag}`;
      if (!flags.image) await buildImage(ctx, config, local);
      const ports = fleet && fleet.state !== "draft" ? fleet.ports : (newPorts ?? (fleet?.ports.length ? fleet.ports : await exposedPorts(run, local)));
      const digest = await pushImage(ctx, config, run, local, reference, registry.host);
      const image = await waitForImage(ctx, client, path, repository, tag, digest);

      let fleetId = fleet?.id;
      let rollout: Rollout | undefined;
      let unchanged = false;
      if (!fleet || fleet.state === "draft") {
        const body = {
          name: fleet?.name ?? name,
          oci_image_id: image.id,
          readiness_strategy: fleet?.readiness_strategy ?? "port_probe",
          compute_units: fleet?.compute_units ?? 1,
          ports,
          settings: fleet ? { ...fleet.settings, enabled: true } : { enabled: true, min_ready: 1, max_replicas: 5 },
        };
        const saved = fleet
          ? await client.json<{ fleet: Fleet }>("platforms.fleets.update", { path: { ...path, fleet_id: fleet.id }, body: { ...body, expected_revision: fleet.revision } }, `Starting fleet ${name}`)
          : await client.json<{ fleet: Fleet }>("platforms.fleets.create", { path, body }, `Creating fleet ${name}`);
        fleetId = saved.fleet.id;
        u.ok(`${fleet ? "Started" : "Created"} fleet ${name} (${showPorts(ports)}) with ${repository}:${tag}`);
      } else {
        const fleetPath = { ...path, fleet_id: fleet.id };
        // Building and pushing take minutes: read the fleet again, so only a change made just now conflicts.
        const [now, rollouts] = await Promise.all([
          client.json<{ fleet: Fleet }>("platforms.fleets.get", { path: fleetPath }, `Reading fleet ${name}`),
          client.all<Rollout>("platforms.fleets.rollouts.list", { path: fleetPath }, "Reading rollouts", 50),
        ]);
        const active = rollouts.find((r) => r.status === "rolling_out" || r.status === "paused");
        try {
          rollout = (
            await client.json<{ rollout: Rollout }>(
              "platforms.fleets.rollouts.create",
              {
                path: fleetPath,
                body: {
                  oci_image_id: image.id,
                  strategy: flags.immediate ? "immediate" : "sessions_end",
                  expected_revision: now.fleet.revision,
                  expected_active_rollout_id: active?.id ?? null,
                },
              },
              `Rolling out to ${name}`,
            )
          ).rollout;
          u.ok(`Rolling out ${repository}:${tag} to ${name}`);
        } catch (e) {
          if (!(e instanceof CliError) || e.apiError?.code !== "unchanged") throw e;
          unchanged = true;
          u.ok(`${name} already runs ${repository}:${tag}`);
        }
      }
      if (ctx.out.json) return printJson(ctx.out, { image: reference, digest: image.digest, oci_image_id: image.id, fleet: { id: fleetId, name, created: !fleet }, rollout_id: rollout?.id ?? null, unchanged });
      if (rollout) u.line(`Follow it in Nexus, or with: ${u.c.code(`exwave api game-servers fleets rollouts get ${fleetId} ${rollout.id}`)}`);
      else if (!unchanged) u.line(`Its servers are starting: ${u.c.code(`exwave api game-servers fleets get ${fleetId}`)}`);
    },
  };
}

type Run = Awaited<ReturnType<typeof requireDocker>>;

/** The ports the image's Dockerfile EXPOSEs, for a new fleet. */
async function exposedPorts(run: Run, image: string): Promise<Port[]> {
  const { code, output } = await run(["image", "inspect", "--format", "{{json .Config.ExposedPorts}}", image], { mode: "quiet" });
  let ports: string[] = [];
  try {
    if (code === 0) ports = Object.keys((JSON.parse(output) as Record<string, unknown> | null) ?? {});
  } catch {
    // No ports, then.
  }
  if (ports.length === 0) throw new UsageError("The image exposes no port, so the new fleet would have none. Pass --port 7777/udp, or add EXPOSE 7777/udp to the Dockerfile.");
  return parsePorts(ports.join(","));
}

interface Registry {
  host: string;
  project: string;
}

/** The organization's registry. It is created with the organization's first image credential, so without one this asks for it. */
async function findRegistry(ctx: Context, client: ApiClient, config: Config, run: Run): Promise<Registry> {
  const read = async () => {
    const { registry } = await client.json<{ registry?: { host: string; project: string | null } }>("platforms.images.list", { path: { platform: config.platform! }, query: { limit: "1" } }, "Reading the image registry");
    if (!registry) throw new CliError("Exwave did not name the image registry. Try again later.", EXIT.unavailable);
    return registry;
  };
  const ready = (r: { host: string; project: string | null }): r is Registry => r.project !== null;
  let registry = await read();
  if (ready(registry)) return registry;
  const url = await credentialsUrl(ctx, config);
  const why = "Your organization has no image credential yet, and pushing an image needs one.";
  if (!ctx.prompt) throw new CliError(`${why} Create one at ${url}, then try again.`, EXIT.auth);
  if (!(await ctx.prompt.confirm(`${why} Open Nexus to create one, then sign in here?`, true))) throw new CliError(`Create one at ${url}, then try again.`, EXIT.auth);
  await signIn(ctx, run, registry.host, url);
  for (let i = 0; i < 15; i++) {
    registry = await read();
    if (ready(registry)) return registry;
    await ctx.sleep(2000);
  }
  throw new CliError("Your organization's image registry is still being created. Try again in a minute.", EXIT.unavailable);
}

/** Opens the page that creates image credentials, then lets Docker ask for one. */
async function signIn(ctx: Context, run: Run, host: string, url: string): Promise<void> {
  ctx.openUrl(url);
  ui(ctx.out).line(url);
  if ((await run(["login", host], { mode: "terminal" })).code !== 0) throw new CliError(`Docker did not sign in to ${host}. Run docker login ${host}, then try again.`, EXIT.auth);
}

const NOT_SIGNED_IN = /unauthorized|authentication required|no basic auth|denied|not authorized|insufficient_scope/i;

/** Tags and pushes the image, signing Docker in to the registry when needed. Returns the pushed digest. */
async function pushImage(ctx: Context, config: Config, run: Run, local: string, reference: string, host: string): Promise<string | undefined> {
  const u = ui(ctx.out);
  const tagged = await run(["tag", local, reference], { mode: "quiet" });
  if (tagged.code !== 0) throw new CliError(`Tagging ${local} failed: ${tagged.output.trim()}`);
  const username = ctx.env.EXWAVE_REGISTRY_USERNAME;
  const password = ctx.env.EXWAVE_REGISTRY_PASSWORD;
  if (username && password) {
    const r = await run(["login", host, "--username", username, "--password-stdin"], { mode: "quiet", input: password });
    if (r.code !== 0) throw new CliError(`Signing Docker in to ${host} failed. Check EXWAVE_REGISTRY_USERNAME and EXWAVE_REGISTRY_PASSWORD.\n${r.output.trim()}`, EXIT.auth);
  }
  u.info(`Pushing to ${host}`);
  let pushed = await run(["push", reference], { mode: "show" });
  if (pushed.code !== 0 && NOT_SIGNED_IN.test(pushed.output)) {
    const url = await credentialsUrl(ctx, config);
    if (!ctx.prompt || (username && password)) {
      throw new CliError(`Docker cannot push to ${host}. Create an image credential at ${url}, then run docker login ${host}, or set EXWAVE_REGISTRY_USERNAME and EXWAVE_REGISTRY_PASSWORD.`, EXIT.auth);
    }
    u.warn(`Docker is not signed in to ${host} with a credential that can push here.`);
    if (!(await ctx.prompt.confirm("Open Nexus to create an image credential, then sign in here?", true))) throw new CliError(`Create one at ${url}, run docker login ${host}, then try again.`, EXIT.auth);
    await signIn(ctx, run, host, url);
    pushed = await run(["push", reference], { mode: "show" });
  }
  if (pushed.code !== 0) throw new CliError(`Pushing the image failed (docker push exited with ${pushed.code}). Its output is above.`);
  u.ok(`Pushed ${reference}`);
  return /digest: (sha256:[0-9a-f]{64})/.exec(pushed.output)?.[1];
}

async function credentialsUrl(ctx: Context, config: Config): Promise<string> {
  const account = config.bound?.account;
  const org = account ? (await account.organization()).slug : undefined;
  return `${ctx.nexusUrl}/app/${org ? `org/${org}` : "account"}/image-credentials`;
}

/** The registry tells Exwave about a push a moment later: waits until the image is in the list. */
async function waitForImage(ctx: Context, client: ApiClient, path: Record<string, string>, repository: string, tag: string, digest: string | undefined): Promise<Image> {
  const spin = ui(ctx.out).spinner("Waiting for Exwave to see the image");
  try {
    for (let i = 0; i < 45; i++) {
      // Newest push first.
      const { data } = await client.json<{ data: Image[] }>("platforms.images.list", { path, query: { limit: "50" } }, "Listing images");
      const image = data.find((x) => x.repository === repository && x.tag === tag && (!digest || x.digest === digest));
      if (image) return image;
      await ctx.sleep(2000);
    }
  } finally {
    spin.stop();
  }
  throw new CliError(`The image was pushed, but Exwave does not list it yet. Try again in a minute: the push will be quick.`, EXIT.unavailable);
}

/** `exwave server init|build|deploy`. */
export async function server(ctx: Context, argv: string[], flags: ServerFlags): Promise<void> {
  const [command, ...more] = argv;
  if (more.length > 0) throw new UsageError(`Too many arguments. See: exwave server --help`);
  switch (command) {
    case "init":
      return serverInit(ctx, flags);
    case "build":
      return serverBuild(ctx, flags);
    case "deploy":
      return (await prepareServerDeploy(ctx, flags)).run();
    default:
      throw new UsageError(`Unknown command "exwave server ${command ?? ""}". See: exwave server --help`);
  }
}
