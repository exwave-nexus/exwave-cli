// The npm packages of a release, shared by release.mjs and publish.mjs.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REGISTRY = "https://registry.npmjs.org/";
export const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export const fail = (msg) => {
  console.error(`\nrelease: ${msg}`);
  process.exit(1);
};

const pkg = (dir) => JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8"));

/** Reads the three packages. exwave must have the CLI's version and depend on exactly it. */
export function checkVersions() {
  const packages = { functions: pkg("functions"), cli: pkg("cli"), exwave: pkg("exwave") };
  const { cli, exwave } = packages;
  if (cli.version !== exwave.version) {
    fail(`packages/cli is ${cli.version} but packages/exwave is ${exwave.version}. Bump both to the same version.`);
  }
  const dep = exwave.dependencies?.[cli.name];
  if (dep !== `workspace:${cli.version}`) {
    fail(`packages/exwave depends on "${cli.name}": "${dep}"; it must be "workspace:${cli.version}".`);
  }
  return packages;
}

export async function isPublished(name, version) {
  const res = await fetch(`${REGISTRY}${name.replace("/", "%2f")}`, { headers: { accept: "application/json" } });
  if (res.status === 404) return false;
  if (!res.ok) fail(`could not read ${name} from ${REGISTRY} (${res.status}).`);
  return Boolean((await res.json()).versions?.[version]);
}
