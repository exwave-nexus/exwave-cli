import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { dockerfileText, imageTag, parsePorts, server } from "../src/commands/server.js";
import type { Context } from "../src/context.js";
import type { DockerOptions } from "../src/docker.js";
import { API, apiError, fakeFetch, P1, scriptedPrompt, tempDir, testContext } from "./helpers.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const REGISTRY = { host: "registry.test", project: "studio-1" };

function fleet(over: Record<string, unknown> = {}) {
  return {
    id: "fl_1", name: "main", state: "running", revision: "r1", readiness_strategy: "port_probe", compute_units: 2,
    ports: [{ container_port: 7777, protocol: "UDP" }], settings: { enabled: true }, servers: { ready: 1, allocated: 0, total: 1 }, ...over,
  };
}

/** The game-servers API and Docker together: an image is listed once it is pushed. */
function setup(opts: { fleets?: ReturnType<typeof fleet>[]; registry?: unknown; signedIn?: boolean; rollout?: () => Response; over?: Partial<Context>; toml?: string } = {}) {
  const fleets = opts.fleets ?? [fleet()];
  const pushed: string[] = [];
  let signedIn = opts.signedIn ?? true;
  const commands: { line: string; opts: DockerOptions }[] = [];
  const docker = async (args: string[], o: DockerOptions) => {
    commands.push({ line: args.join(" "), opts: o });
    if (args[0] === "login") signedIn = true;
    if (args[0] === "push") {
      if (!signedIn) return { code: 1, output: "unauthorized: unauthorized to access repository" };
      pushed.push(args[1]!);
      return { code: 0, output: `v1: digest: ${DIGEST} size: 1234\n` };
    }
    if (args.includes("{{json .Config.ExposedPorts}}")) return { code: 0, output: `{"7777/udp":{}}\n` };
    return { code: 0, output: "" };
  };
  const { fetch, calls } = fakeFetch((c) => {
    const url = new URL(c.url);
    if (url.origin !== API) throw new Error(`unexpected ${c.url}`);
    const route = `${c.method} ${url.pathname.replace(`/v1/platforms/${P1}`, "")}`;
    switch (route) {
      case "GET /images":
        return Response.json({
          registry: opts.registry === undefined ? REGISTRY : opts.registry,
          data: pushed.map((ref) => {
            const [, repository, tag] = /^registry\.test\/studio-1\/(.+):(.+)$/.exec(ref)!;
            return { id: "img_1", repository, tag, digest: DIGEST };
          }),
          next_cursor: null,
        });
      case "GET /v1/platforms":
        return Response.json({ data: [{ id: P1, slug: "sky-forge", name: "Sky Forge" }], next_cursor: null });
      case "GET /v1/me":
        return Response.json({ kind: "api_key", organization: { id: "o", slug: "studio", name: "Studio" }, permissions: {} });
      case "GET /fleets":
        return Response.json({ data: fleets, next_cursor: null });
      case "GET /fleets/fl_1":
        return Response.json({ fleet: { ...fleets[0], revision: "r2" } });
      case "GET /fleets/fl_1/rollouts":
        return Response.json({ data: [{ id: "ro_0", status: "rolling_out" }], next_cursor: null });
      case "POST /fleets/fl_1/rollouts":
        return opts.rollout?.() ?? Response.json({ rollout: { id: "ro_1", status: "rolling_out" } }, { status: 201 });
      case "POST /fleets":
        return Response.json({ fleet: { ...fleet(), id: "fl_new", ...(c.body as object) } }, { status: 201 });
      case "PUT /fleets/fl_1":
        return Response.json({ fleet: { ...fleets[0], ...(c.body as object) } });
      default:
        return apiError(404, "not_found", `No route ${route}`);
    }
  });
  const ctx = testContext({ env: { EXWAVE_API_KEY: "exn_ci" }, fetch, docker, ...opts.over });
  writeFileSync(join(ctx.cwd, "exwave.toml"), opts.toml ?? `game = "${P1}"\n[server]\nbuild = "Builds/Server"\ndockerfile = "Server.Dockerfile"\nfleet = "main"\n`);
  writeFileSync(join(ctx.cwd, "Server.Dockerfile"), "FROM scratch\n");
  mkdirSync(join(ctx.cwd, "Builds/Server"), { recursive: true });
  const body = (method: string, end: string) => calls.find((c) => c.method === method && c.url.endsWith(end))?.body as Record<string, unknown> | undefined;
  return { ctx, calls, commands, pushed, lines: () => commands.map((c) => c.line), body };
}

describe("exwave server init", () => {
  it("writes a Dockerfile for the engine's build, and [server]", async () => {
    const { ctx } = setup({ toml: `game = "${P1}"\nengine = "unity"\n` });
    writeFileSync(join(ctx.cwd, "Builds/Server/SkyForge.x86_64"), "");
    await expect(server(ctx, ["init"], {})).rejects.toThrow(/already exists. Pass --force/);
    await server(ctx, ["init"], { force: true, port: "7777/udp,8080/wss" });
    const text = readFileSync(join(ctx.cwd, "Server.Dockerfile"), "utf8");
    expect(text).toMatch(/COPY --chown=game:game \["Builds\/Server\/", "\.\/"\]/);
    expect(text).toMatch(/EXPOSE 7777\/udp 8080\/tcp/);
    expect(text).toMatch(/ENTRYPOINT \["\.\/SkyForge\.x86_64", "-batchmode", "-nographics", "-logFile", "-"\]/);
    expect(readFileSync(join(ctx.cwd, "exwave.toml"), "utf8")).toMatch(/\[server\]\nbuild = "Builds\/Server"\ndockerfile = "Server\.Dockerfile"\nfleet = "main"\n$/);
  });

  it("keeps the build folder inside the project", async () => {
    const { ctx } = setup({ toml: `game = "${P1}"\n` });
    for (const build of ["../out", "/srv/build", "C:\\build"]) await expect(server(ctx, ["init"], { force: true, build })).rejects.toThrow(/must be inside/);
  });

  it("quotes names with spaces", () => {
    const text = dockerfileText({ engine: "godot", build: "My Builds", executable: "My Game.x86_64", ports: parsePorts("9000") });
    expect(text).toContain(`COPY --chown=game:game ["My Builds/", "./"]`);
    expect(text).toContain(`RUN ["chmod", "+x", "./My Game.x86_64"]`);
    expect(text).toContain(`ENTRYPOINT ["./My Game.x86_64", "--headless"]`);
  });
});

describe("ports and tags", () => {
  it("reads ports", () => {
    expect(parsePorts("7777, 7778/TCP")).toEqual([{ container_port: 7777, protocol: "UDP" }, { container_port: 7778, protocol: "TCP" }]);
    for (const bad of ["", "0", "70000", "7777/sctp", "x"]) expect(() => parsePorts(bad), bad).toThrow(/is not a port/);
  });

  it("names images after the time outside Git, and checks --tag", () => {
    expect(imageTag(tempDir(), undefined, new Date("2026-12-22T09:08:07Z"))).toBe("20261222-090807");
    expect(imageTag(tempDir(), "v1.4")).toBe("v1.4");
    expect(() => imageTag(tempDir(), "a b")).toThrow(/cannot be an image tag/);
  });
});

describe("exwave server deploy", () => {
  it("builds, pushes under the game's slug, and rolls out when sessions end", async () => {
    const { ctx, lines, pushed, body } = setup();
    await server(ctx, ["deploy"], { tag: "v1", yes: true });
    expect(lines()).toContain("build --platform linux/amd64 --file Server.Dockerfile --tag sky-forge:v1 .");
    expect(pushed).toEqual(["registry.test/studio-1/sky-forge:v1"]);
    expect(body("POST", "/rollouts")).toEqual({ oci_image_id: "img_1", strategy: "sessions_end", expected_revision: "r2", expected_active_rollout_id: "ro_0" });
  });

  it("asks before anything is built, and says who is playing", async () => {
    const playing = [fleet({ servers: { ready: 0, allocated: 3, total: 3 } })];
    const without = setup({ fleets: playing });
    await expect(server(without.ctx, ["deploy"], { tag: "v1" })).rejects.toThrow(/3 servers have a session on main .* Pass --yes/);
    const prompt = scriptedPrompt([], [false]);
    const asked = setup({ fleets: playing, over: { prompt } });
    await expect(server(asked.ctx, ["deploy"], { tag: "v1", immediate: true })).rejects.toThrow(/Cancelled: nothing was built/);
    expect(prompt.asked[0]).toMatch(/all of them stop at once/);
    for (const s of [without, asked]) expect(s.lines().some((l) => /^(build|push)/.test(l))).toBe(false);
  });

  it("creates the fleet with --create, with the image's ports", async () => {
    const refused = setup({ fleets: [] });
    await expect(server(refused.ctx, ["deploy"], { tag: "v1", yes: true })).rejects.toThrow(/no fleet main. Pass --create/);
    const { ctx, body } = setup({ fleets: [] });
    await server(ctx, ["deploy"], { tag: "v1", yes: true, create: true });
    expect(body("POST", "/fleets")).toEqual({
      name: "main", oci_image_id: "img_1", readiness_strategy: "port_probe", compute_units: 1,
      ports: [{ container_port: 7777, protocol: "UDP" }], settings: { enabled: true, min_ready: 1, max_replicas: 5 },
    });
  });

  it("starts a draft fleet, keeping its settings", async () => {
    const { ctx, body } = setup({ fleets: [fleet({ state: "draft", settings: { enabled: false, max_replicas: 9 } })] });
    await server(ctx, ["deploy"], { tag: "v1", yes: true });
    expect(body("PUT", "/fleets/fl_1")).toMatchObject({ compute_units: 2, expected_revision: "r1", settings: { enabled: true, max_replicas: 9 } });
  });

  it("says when the fleet already runs the image", async () => {
    const { ctx } = setup({ rollout: () => apiError(409, "unchanged") });
    ctx.out.json = true;
    await server(ctx, ["deploy"], { tag: "v1", yes: true });
    expect(JSON.parse(ctx.out.lines.join("\n"))).toMatchObject({ unchanged: true, rollout_id: null, digest: DIGEST });
  });

  it("signs Docker in from the environment, with the password on standard input only", async () => {
    const { ctx, commands, pushed } = setup({ signedIn: false });
    ctx.env = { ...ctx.env, EXWAVE_REGISTRY_USERNAME: "robot", EXWAVE_REGISTRY_PASSWORD: "hunter2" };
    await server(ctx, ["deploy"], { tag: "v1", yes: true });
    const login = commands.find((c) => c.line.startsWith("login"))!;
    expect(login).toMatchObject({ line: "login registry.test --username robot --password-stdin", opts: { input: "hunter2" } });
    expect(pushed).toHaveLength(1);
    expect([...ctx.out.lines, ...ctx.out.errors, ...commands.map((c) => c.line)].join("\n")).not.toContain("hunter2");
  });

  it("says how to sign in, or opens Nexus and lets Docker ask", async () => {
    const ci = setup({ signedIn: false });
    await expect(server(ci.ctx, ["deploy"], { tag: "v1", yes: true })).rejects.toThrow(/Create an image credential at https:\/\/nexus\.test\/app\/org\/studio\/image-credentials/);
    const { ctx, commands, pushed } = setup({ signedIn: false, over: { prompt: scriptedPrompt([], [true]) } });
    await server(ctx, ["deploy"], { tag: "v1", yes: true });
    expect(ctx.opened).toEqual(["https://nexus.test/app/org/studio/image-credentials"]);
    expect(commands.find((c) => c.line === "login registry.test")?.opts.mode).toBe("terminal");
    expect(pushed).toHaveLength(1);
  });

  it("pushes a local image instead of building, under its tag", async () => {
    const { ctx, lines, pushed } = setup();
    await server(ctx, ["deploy"], { image: "mine:v7", yes: true });
    expect(lines().some((l) => l.startsWith("build"))).toBe(false);
    expect(lines()).toContain("tag mine:v7 registry.test/studio-1/sky-forge:v7");
    expect(pushed).toHaveLength(1);
  });

  it("asks for the organization's first image credential, which creates its registry", async () => {
    const none = { host: "registry.test", project: null };
    const ci = setup({ registry: none });
    await expect(server(ci.ctx, ["deploy"], { yes: true })).rejects.toThrow(/no image credential yet.* Create one at https:\/\/nexus\.test\/app\/org\/studio\/image-credentials/);
    const opts: Parameters<typeof setup>[0] = { registry: none, signedIn: false, over: { prompt: scriptedPrompt([], [true]) } };
    const { ctx, lines, pushed } = setup(opts);
    // The registry appears a moment after Docker signs in.
    ctx.sleep = async () => {
      opts!.registry = REGISTRY;
    };
    await server(ctx, ["deploy"], { tag: "v1", yes: true });
    expect(ctx.opened).toEqual(["https://nexus.test/app/org/studio/image-credentials"]);
    expect(lines().filter((l) => l.startsWith("login"))).toEqual(["login registry.test"]);
    expect(pushed).toEqual(["registry.test/studio-1/sky-forge:v1"]);
  });
});

describe("the command line", () => {
  it("passes the flags through, and prints the help", async () => {
    const { ctx, pushed } = setup();
    expect(await main(["server", "deploy", "--tag", "v2", "--fleet", "main", "--yes"], ctx.cwd, ctx.env, ctx.out, ctx)).toBe(0);
    expect(pushed).toEqual(["registry.test/studio-1/sky-forge:v2"]);
    expect(await main(["server"], ctx.cwd, ctx.env, ctx.out, ctx)).toBe(0);
    expect(ctx.out.lines.join("\n")).toMatch(/exwave server: your game server/);
    expect(await main(["assets", "--help"], ctx.cwd, ctx.env, ctx.out, ctx)).toBe(0);
    expect(ctx.out.lines.join("\n")).toMatch(/exwave assets: game files in versions/);
  });

  it("deploys the server part from the command line, and changes nothing without --yes", async () => {
    const { ctx, calls } = setup({ toml: `game = "${P1}"\n[server]\nfleet = "main"\n` });
    ctx.out.json = true;
    expect(await main(["deploy", "server", "--tag", "v3", "--yes", "--json"], ctx.cwd, ctx.env, ctx.out, ctx)).toBe(0);
    expect(JSON.parse(ctx.out.lines.join("\n"))).toMatchObject({ rollout_id: "ro_1" });
    calls.length = 0;
    expect(await main(["deploy", "--tag", "v3"], ctx.cwd, ctx.env, ctx.out, ctx)).toBe(2);
    expect(calls.some((c) => c.method !== "GET")).toBe(false);
  });
});
