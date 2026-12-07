#!/usr/bin/env node
// One-command release: `pnpm release` or `bun run release`.
// Builds, checks versions, then publishes to the public npm registry in order:
// @exwave-nexus/functions (only if its version is new), @exwave-nexus/cli, then exwave,
// which depends on that exact cli version. Every publish forces registry.npmjs.org,
// including for the @exwave-nexus scope, so a ~/.npmrc that sends the scope elsewhere
// (e.g. GitHub Packages) can't split a release. Pass --dry-run to try it.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REGISTRY = "https://registry.npmjs.org/";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dryRun = process.argv.includes("--dry-run");

const pkg = (dir) => JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8"));
const fail = (msg) => {
  console.error(`\nrelease: ${msg}`);
  process.exit(1);
};
const run = (cmd, args, cwd = root) => {
  console.log(`\n$ ${cmd} ${args.join(" ")}${cwd === root ? "" : `   (in ${cwd.slice(root.length + 1)})`}`);
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
};

async function published(name, version) {
  const res = await fetch(`${REGISTRY}${name.replace("/", "%2f")}`, { headers: { accept: "application/json" } });
  if (res.status === 404) return false;
  if (!res.ok) fail(`could not read ${name} from ${REGISTRY} (${res.status}).`);
  const body = await res.json();
  return Boolean(body.versions?.[version]);
}

async function waitUntilPublished(name, version) {
  for (let i = 0; i < 30; i++) {
    if (await published(name, version)) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  fail(`${name}@${version} is not visible on ${REGISTRY} after 60 s, so exwave was NOT published. Check where it went (npm view ${name} --registry=${REGISTRY}).`);
}

function publish(dir) {
  // Run inside the package folder: `pnpm -C <dir> publish` fails with EUSAGE on npm 12.
  run(
    "pnpm",
    [
      "publish",
      "--access",
      "public",
      "--no-git-checks",
      `--registry=${REGISTRY}`,
      `--@exwave-nexus:registry=${REGISTRY}`,
      ...(dryRun ? ["--dry-run"] : []),
    ],
    join(root, "packages", dir),
  );
}

const cli = pkg("cli");
const wrapper = pkg("exwave");
const functions = pkg("functions");
const dep = wrapper.dependencies?.["@exwave-nexus/cli"] ?? "";

if (cli.version !== wrapper.version) {
  fail(`packages/cli is ${cli.version} but packages/exwave is ${wrapper.version}. Bump both to the same version.`);
}
if (dep !== `workspace:${cli.version}`) {
  fail(`packages/exwave depends on "@exwave-nexus/cli": "${dep}"; it must be "workspace:${cli.version}".`);
}
const status = execFileSync("git", ["status", "--porcelain"], { cwd: root }).toString().trim();
if (status && !dryRun) fail(`the working tree has uncommitted changes:\n${status}`);

const cliDone = await published(cli.name, cli.version);
const wrapperDone = await published(wrapper.name, wrapper.version);
const functionsDone = await published(functions.name, functions.version);
if (cliDone && wrapperDone && functionsDone) fail(`${cli.version} is already on npm for every package. Bump the versions first.`);

run("pnpm", ["install", "--frozen-lockfile"]);
run("pnpm", ["typecheck"]);
run("pnpm", ["test"]);
run("pnpm", ["build"]);

if (!functionsDone) publish("functions");
else console.log(`\n${functions.name}@${functions.version} is already on npm: skipped.`);

if (!cliDone) publish("cli");
else console.log(`\n${cli.name}@${cli.version} is already on npm: skipped.`);

if (dryRun) {
  console.log(`\nDry run: would check ${cli.name}@${cli.version} on ${REGISTRY}, then publish ${wrapper.name}@${wrapper.version}.`);
  publish("exwave");
  process.exit(0);
}

await waitUntilPublished(cli.name, cli.version);
if (!wrapperDone) publish("exwave");
else console.log(`\n${wrapper.name}@${wrapper.version} is already on npm: skipped.`);

console.log(`\nReleased ${cli.version}: npx exwave@${cli.version} --version`);
