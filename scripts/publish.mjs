#!/usr/bin/env node
// Publishes the packed npm packages: `node scripts/publish.mjs <folder of .tgz files>`.
// Only release.yml runs it. npm accepts it without a token, because each package trusts
// that workflow (README, Releasing). The order matters: @exwave-nexus/functions (only if
// its version is new), @exwave-nexus/cli, then exwave, which depends on that exact cli
// version. Versions already on npm are skipped, so a failed run can be rerun.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkVersions, fail, isPublished, REGISTRY } from "./npm-packages.mjs";

const dryRun = process.argv.includes("--dry-run");
const folder = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
if (!folder) fail("usage: node scripts/publish.mjs <folder of .tgz files> [--dry-run]");

async function waitUntilPublished({ name, version }) {
  // npm can take several minutes to show a new version ("Your package is being processed").
  console.log(`\nWaiting for ${name}@${version} to show on ${REGISTRY} (up to 10 min)…`);
  for (let i = 0; i < 120; i++) {
    if (await isPublished(name, version)) return;
    await new Promise((r) => setTimeout(r, 5000));
  }
  fail(`${name}@${version} is not visible on ${REGISTRY} after 10 min, so exwave was NOT published. Rerun this job once it shows.`);
}

async function publish({ name, version }) {
  if (await isPublished(name, version)) {
    console.log(`\n${name}@${version} is already on npm: skipped.`);
    return;
  }
  // The file name `pnpm pack` gives: @scope/name becomes scope-name.
  const tarball = join(resolve(folder), `${name.replace("@", "").replace("/", "-")}-${version}.tgz`);
  if (!existsSync(tarball)) fail(`${tarball} is missing.`);
  const args = ["publish", tarball, "--access", "public", `--registry=${REGISTRY}`, `--@exwave-nexus:registry=${REGISTRY}`];
  if (dryRun) args.push("--dry-run");
  console.log(`\n$ npm ${args.join(" ")}`);
  execFileSync("npm", args, { stdio: "inherit" });
}

const { functions, cli, exwave } = checkVersions();
await publish(functions);
await publish(cli);
if (!dryRun) await waitUntilPublished(cli);
await publish(exwave);
