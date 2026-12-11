import { readFileSync } from "node:fs";
import { type Deployment, FunctionsApi } from "../api.js";
import { type Config, requireRemote } from "../config.js";
import { CliError } from "../errors.js";
import { type Output, printJson, table } from "../output.js";
import { assertFunctionName, assertSecretKey, assertSecretValue, parseDotenv } from "../validate.js";

function api(config: Config, fetchImpl?: typeof fetch): FunctionsApi {
  const { platform, apiKey } = requireRemote(config);
  return new FunctionsApi(config.apiUrl, apiKey, platform, fetchImpl);
}

function activeVersion(d: Deployment | string | null): string {
  if (!d) return "-";
  return typeof d === "string" ? d : `v${d.version}`;
}

export async function list(config: Config, out: Output, fetchImpl?: typeof fetch): Promise<void> {
  const fns = await api(config, fetchImpl).listFunctions();
  if (out.json) return printJson(out, { data: fns });
  if (fns.length === 0) return out.out("No functions deployed yet.");
  out.out(table([["NAME", "ACTIVE", "UPDATED", "URL"], ...fns.map((f) => [f.name, activeVersion(f.active_deployment), f.updated_at ?? "", f.url ?? `${config.invokeUrl}/${config.platform}/${f.name}`])]).join("\n"));
}

export async function deployments(config: Config, name: string, out: Output, fetchImpl?: typeof fetch): Promise<void> {
  assertFunctionName(name);
  const deps = await api(config, fetchImpl).listDeployments(name);
  if (out.json) return printJson(out, { data: deps });
  out.out(
    table([
      ["", "VERSION", "ID", "CREATED", "SOURCE", "DIGEST"],
      ...deps.map((d) => [d.active ? "*" : "", `v${d.version}`, d.id, d.created_at ?? "", d.source_version ?? "", d.digest.slice(0, 19)]),
    ]).join("\n"),
  );
}

/** `exwave functions rollback <name> [version|deployment id]`: the previous version by default. */
export async function rollback(config: Config, name: string, target: string | undefined, out: Output, fetchImpl?: typeof fetch): Promise<void> {
  assertFunctionName(name);
  const client = api(config, fetchImpl);
  const deps = await client.listDeployments(name);
  const active = deps.find((d) => d.active);
  let chosen: Deployment | undefined;
  if (!target) {
    chosen = deps.filter((d) => !d.active && (!active || d.version < active.version)).sort((a, b) => b.version - a.version)[0];
    if (!chosen) throw new CliError(`${name} has no earlier version to roll back to.`);
  } else {
    const v = /^v?(\d+)$/.exec(target);
    chosen = v ? deps.find((d) => d.version === Number(v[1])) : deps.find((d) => d.id === target);
    if (!chosen) throw new CliError(`${name} has no deployment ${target}. See: exwave functions deployments ${name}`);
  }
  const dep = await client.activate(name, chosen.id);
  if (out.json) return printJson(out, dep);
  out.out(`${name}: version ${dep.version ?? chosen.version} is live.`);
}

export async function remove(config: Config, name: string, yes: boolean, out: Output, fetchImpl?: typeof fetch): Promise<void> {
  assertFunctionName(name);
  if (!yes) throw new CliError(`This deletes ${name} and all its deployments. Run again with --yes to confirm.`);
  await api(config, fetchImpl).deleteFunction(name);
  if (out.json) return printJson(out, { ok: true, deleted: name });
  out.out(`Deleted ${name}.`);
}

export async function secretsList(config: Config, out: Output, fetchImpl?: typeof fetch): Promise<void> {
  const secrets = await api(config, fetchImpl).listSecrets();
  if (out.json) return printJson(out, { data: secrets });
  if (secrets.length === 0) return out.out("No secrets set.");
  out.out(table([["NAME", "UPDATED"], ...secrets.map((s) => [s.key ?? s.name ?? "", s.updated_at ?? ""])]).join("\n"));
}

/** `exwave functions secrets set KEY=VALUE… [--env-file .env.production]`. */
export async function secretsSet(config: Config, pairs: string[], envFile: string | undefined, out: Output, fetchImpl?: typeof fetch): Promise<void> {
  const values: Record<string, string> = {};
  if (envFile) Object.assign(values, parseDotenv(readFileSync(envFile, "utf8")));
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new CliError(`Expected KEY=VALUE, got "${pair}".`);
    values[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  const keys = Object.keys(values);
  if (keys.length === 0) throw new CliError("Nothing to set. Pass KEY=VALUE pairs or --env-file <file>.");
  for (const k of keys) {
    assertSecretKey(k);
    assertSecretValue(k, values[k]!);
  }
  const client = api(config, fetchImpl);
  for (const k of keys) await client.setSecret(k, values[k]!);
  if (out.json) return printJson(out, { ok: true, set: keys });
  out.out(`Set ${keys.join(", ")}. Running functions pick them up within a few seconds.`);
}

export async function secretsUnset(config: Config, keys: string[], out: Output, fetchImpl?: typeof fetch): Promise<void> {
  if (keys.length === 0) throw new CliError("Name the secrets to remove.");
  keys.forEach(assertSecretKey);
  const client = api(config, fetchImpl);
  for (const k of keys) await client.unsetSecret(k);
  if (out.json) return printJson(out, { ok: true, removed: keys });
  out.out(`Removed ${keys.join(", ")}.`);
}
