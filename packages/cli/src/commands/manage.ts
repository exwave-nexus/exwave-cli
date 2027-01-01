import { type Deployment, FunctionsApi } from "../api.js";
import { type Config, requireRemote } from "../config.js";
import { CliError } from "../errors.js";
import { type Output, printJson, table } from "../output.js";
import { assertFunctionName } from "../validate.js";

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
  const version = dep.version ?? chosen.version;
  // Going back makes a new version with the old code.
  out.out(version === chosen.version ? `${name}: version ${version} is live.` : `${name}: back to version ${chosen.version}, live as version ${version}.`);
}

export async function remove(config: Config, name: string, yes: boolean, out: Output, fetchImpl?: typeof fetch): Promise<void> {
  assertFunctionName(name);
  if (!yes) throw new CliError(`This deletes ${name} and all its deployments. Run again with --yes to confirm.`);
  await api(config, fetchImpl).deleteFunction(name);
  if (out.json) return printJson(out, { ok: true, deleted: name });
  out.out(`Deleted ${name}.`);
}

/** `exwave functions redeploy <name…>`: the same versions, with the variables their sheets have now. */
export async function redeploy(config: Config, names: string[], out: Output, fetchImpl?: typeof fetch): Promise<void> {
  names.forEach(assertFunctionName);
  const client = api(config, fetchImpl);
  for (const name of names) await client.redeploy(name);
  if (out.json) return printJson(out, { ok: true, redeployed: names });
  out.out(`Redeployed ${names.join(", ")} with the latest variables.`);
}
