import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { replaceTomlSection } from "../assets/toml.js";
import { ApiClient, whenAvailable } from "../client.js";
import { type Config, loadConfig, type ProjectEnv, type ProjectFile, PROJECT_FILE, SETTINGS_SECTIONS, type SettingsSection } from "../config.js";
import type { Context } from "../context.js";
import { isProduction } from "../environments.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { printJson } from "../output.js";
import { bindRemote } from "../remote.js";
import { ui } from "../ui/print.js";
import { hasSettings } from "./parts.js";
import { targetName, type TaskFlags } from "./target.js";

/** The sections of exwave.toml that are settings, as the file has them. Exwave checks what is in them. */
export type ProjectSettings = Partial<Record<SettingsSection, Record<string, unknown>>>;

/** What a deploy sends: Exwave puts what is different in this environment over the rest. */
export type SettingsFile = ProjectSettings & { overrides?: ProjectSettings };

interface SettingsItem {
  section: SettingsSection;
  text: string;
}

/** What Exwave answers about the settings: the sentences are its own. */
export interface SettingsReport {
  changes: SettingsItem[];
  notices: SettingsItem[];
  failures: SettingsItem[];
  waiting_for: "database" | null;
  /** The same request has to come again once the functions are deployed. */
  after_functions?: boolean;
}

export type SendSettings = (settings: SettingsFile, afterFunctions?: boolean) => Promise<SettingsReport>;

export const SETTINGS_HELP = `exwave settings: the settings that your game keeps in exwave.toml

  settings pull [section…]     Write what an environment has now to exwave.toml, for a game
                               that you set up in Nexus. All sections, or the ones you name:
                               ${SETTINGS_SECTIONS.join(", ")}

  --env <name>                 The environment to read. What is different from a section that
                               the file already has goes to [envs.<name>.…]
  --yes                        Do not ask before a section of the file is replaced

Then exwave deploy applies them. To see first what it would change:
exwave deploy settings --dry-run`;

/** How long a deploy waits for a new or restarted database: 10 minutes. */
const WAIT_SECONDS = 5;
const WAIT_TRIES = 120;

const sectionsIn = (part: ProjectFile | ProjectEnv | undefined): ProjectSettings => Object.fromEntries(SETTINGS_SECTIONS.flatMap((name) => (part?.[name] ? [[name, part[name]]] : [])));

/** The settings of the file, and what [envs.<name>] says for the chosen environment. */
export function settingsOf({ project, envName }: Pick<Config, "project" | "envName">): SettingsFile {
  const overrides = sectionsIn(envName ? project?.envs?.[envName] : undefined);
  return { ...sectionsIn(project), ...(Object.keys(overrides).length > 0 ? { overrides } : {}) };
}

const sentences = (items: SettingsItem[]) => items.map((i) => `[${i.section}] ${i.text}`).join("\n  ");

/**
 * Applies the settings, and waits for the database when it is new or restarts. Exwave
 * compares again each time, so a deploy that was stopped goes on where it was.
 */
export async function applySettings(ctx: Context, settings: SettingsFile, send: SendSettings): Promise<SettingsReport> {
  let report = await send(settings);
  const changes = [...report.changes];
  if (report.waiting_for) {
    const spin = ui(ctx.out).spinner("Waiting until the database is ready");
    try {
      for (let i = 0; report.waiting_for && i < WAIT_TRIES; i++) {
        await ctx.sleep(WAIT_SECONDS * 1000);
        report = await send(settings);
        changes.push(...report.changes);
      }
    } finally {
      spin.stop();
    }
    if (report.waiting_for) throw new CliError("The database is still not ready after 10 minutes. Run the deploy again: it goes on from here.", EXIT.unavailable);
  }
  assertApplied(report, changes);
  return { ...report, changes };
}

function assertApplied({ failures }: SettingsReport, changes: SettingsItem[]): void {
  if (failures.length === 0) return;
  const done = changes.length > 0 ? `These are done:\n  ${sentences(changes)}\n` : "";
  throw new CliError(`Some settings could not be applied, so the deploy stopped:\n  ${sentences(failures)}\n${done}Run the deploy again to finish.`, EXIT.error);
}

/** What is left once the functions are deployed, such as giving them their new variables. Undefined when nothing is. */
export async function finishSettings(settings: SettingsFile, applied: SettingsReport, send: SendSettings): Promise<SettingsReport | undefined> {
  if (!applied.after_functions) return undefined;
  const report = await send(settings, true);
  assertApplied(report, report.changes);
  // The notices of before come again.
  const told = new Set(applied.notices.map((notice) => notice.text));
  return { ...report, notices: report.notices.filter((notice) => !told.has(notice.text)) };
}

export interface SettingsDeployment {
  /** Something changes, or the database is not ready yet. */
  pending: boolean;
  run(): Promise<void>;
  /** Once the functions are deployed, or without any. */
  finish(): Promise<void>;
}

/** The settings part of `exwave deploy`: says what changes and asks; `run` then applies it. */
export async function prepareSettingsDeploy(ctx: Context, config: Config, flags: { yes?: boolean; dryRun?: boolean }): Promise<SettingsDeployment> {
  const u = ui(ctx.out);
  const settings = settingsOf(config);
  const nothing = { pending: false, run: async () => undefined, finish: async () => undefined };
  if (!hasSettings(config.project)) throw new CliError(`${PROJECT_FILE} has no settings: ${SETTINGS_SECTIONS.map((s) => `[${s}]`).join(", ")}. To write what the game has now to the file: exwave settings pull`, EXIT.usage);
  const json = ({ changes, notices }: Pick<SettingsReport, "changes" | "notices">) => {
    if (ctx.out.json) printJson(ctx.out, { changes, notices, ...(flags.dryRun ? { dry_run: true } : {}) });
  };
  if (Object.keys(settings).length === 0) {
    json({ changes: [], notices: [] });
    u.info(`${PROJECT_FILE} has settings for other environments only`);
    return nothing;
  }
  const client = new ApiClient(ctx.apiUrl, config.apiKey!, ctx.fetch);
  const request = (query: Record<string, string>, what: string) => (body: SettingsFile) =>
    whenAvailable(ctx.sleep, () => client.json<SettingsReport>("platforms.settings.apply", { path: { platform: config.platform! }, query, body }, what));
  const send: SendSettings = (body, afterFunctions) => request(afterFunctions ? { after_functions: "true" } : {}, "Applying the settings")(body);

  const planned = await request({ preview: "true" }, "Comparing the settings")(settings);
  if (planned.failures.length > 0) throw new CliError(`The settings could not be compared, so nothing was deployed:\n  ${sentences(planned.failures)}`, EXIT.error);
  const pending = planned.changes.length > 0 || planned.waiting_for !== null;
  const tell = ({ changes, notices }: SettingsReport) => {
    for (const change of changes) u.line(change.text);
    for (const notice of notices) u.warn(notice.text);
  };
  if (planned.changes.length > 0) u.info(`Settings: ${planned.changes.length} ${planned.changes.length === 1 ? "change" : "changes"}`);
  tell(planned);

  if (flags.dryRun) {
    json(planned);
    if (!ctx.out.json) u.info(pending ? "Nothing was changed." : "The settings are already live.");
    return nothing;
  }
  if (planned.changes.length > 0 && !flags.yes) {
    if (!ctx.prompt) throw new UsageError("Pass --yes to apply these settings without a question.");
    if (!(await ctx.prompt.confirm(`Apply these settings to ${targetName(config)}?`))) throw new CliError("Cancelled: nothing was deployed.", EXIT.error);
  }
  let applied = planned;
  return {
    pending,
    async run() {
      // Also when only the notices say that something is missing: applying says what stops the deploy.
      if (pending || planned.after_functions) applied = await applySettings(ctx, settings, send);
      else applied = { ...planned, changes: [] };
      if (!ctx.out.json) u.ok(pending ? "The settings are live" : "The settings are already live");
    },
    async finish() {
      const last = await finishSettings(settings, applied, send);
      if (last && !ctx.out.json) tell(last);
      json({ changes: [...applied.changes, ...(last?.changes ?? [])], notices: [...applied.notices, ...(last?.notices ?? [])] });
    },
  };
}

type Values = Record<string, unknown>;
const isTable = (value: unknown): value is Values => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What `live` has that is different from `base`: the keys that [envs.<name>] needs. A key that
 * only `base` has can't be taken away there, so it leaves nothing.
 */
function differences(base: Values, live: Values): Values {
  return Object.fromEntries(
    Object.entries(live).flatMap(([key, value]) => {
      const before = base[key];
      if (isDeepStrictEqual(before, value)) return [];
      if (!isTable(before) || !isTable(value)) return [[key, value]];
      const inside = differences(before, value);
      return Object.keys(inside).length > 0 ? [[key, inside]] : [];
    }),
  );
}

/** `exwave settings pull [section…]`: writes what an environment has now to exwave.toml. */
async function pull(ctx: Context, names: string[], flags: TaskFlags & { yes?: boolean }): Promise<void> {
  const unknown = names.find((name) => !(SETTINGS_SECTIONS as readonly string[]).includes(name));
  if (unknown !== undefined) throw new UsageError(`exwave settings pull takes ${SETTINGS_SECTIONS.join(", ")}, or nothing for all of them; not "${unknown}".`);
  const config = loadConfig(ctx.cwd, ctx.env, { platform: flags.platform, envName: flags.env });
  if (!config.project) throw new CliError(`No ${PROJECT_FILE} here. Write one first with: exwave init`, EXIT.usage);
  await bindRemote(ctx, config, flags);
  const client = new ApiClient(ctx.apiUrl, config.apiKey!, ctx.fetch);
  const { settings: live } = await client.json<{ settings: ProjectSettings }>("platforms.settings.get", { path: { platform: config.platform! } }, "Reading the settings");

  const u = ui(ctx.out);
  const sections = SETTINGS_SECTIONS.filter((name) => names.length === 0 || names.includes(name));
  const inFile = plain(sectionsIn(config.project)) as ProjectSettings;
  const own = plain(sectionsIn(config.envName ? config.project.envs?.[config.envName] : undefined)) as ProjectSettings;
  const writes = sections.flatMap((name) => {
    const values = live[name];
    if (!values) return [];
    // The section itself stays as production has it.
    if (!isProduction(config) && inFile[name]) {
      const different = differences(inFile[name], values);
      return isDeepStrictEqual(own[name] ?? {}, different) ? [] : [{ path: ["envs", config.envName!, name], values: different, replaces: own[name] !== undefined }];
    }
    return isDeepStrictEqual(inFile[name], values) ? [] : [{ path: [name], values, replaces: inFile[name] !== undefined }];
  });
  const named = (replaces: boolean) => writes.filter((write) => write.replaces === replaces).map((write) => write.path.join("."));
  const added = named(false);
  const replaced = named(true);
  const missing = sections.filter((name) => !live[name]);

  if (replaced.length > 0 && !flags.yes) {
    const what = `${PROJECT_FILE} has other values for ${replaced.join(", ")}. Replacing them also removes the comments in those sections.`;
    if (!ctx.prompt) throw new UsageError(`${what} Pass --yes to replace them, or name the sections to write.`);
    if (!(await ctx.prompt.confirm(`${what} Replace them with what ${targetName(config)} has?`, false))) throw new CliError("Cancelled: nothing was written.", EXIT.error);
  }
  if (writes.length > 0) {
    const path = join(config.root, PROJECT_FILE);
    let text = readFileSync(path, "utf8");
    for (const write of writes) text = replaceTomlSection(text, write.path, write.values, PROJECT_FILE);
    writeFileSync(path, text);
  }
  if (ctx.out.json) return printJson(ctx.out, { added, replaced, not_used: missing });
  if (added.length > 0) u.ok(`Added to ${PROJECT_FILE}: ${added.join(", ")}`);
  if (replaced.length > 0) u.ok(`Replaced in ${PROJECT_FILE}: ${replaced.join(", ")}`);
  if (writes.length === 0) u.ok(`${PROJECT_FILE} already says what ${targetName(config)} has`);
  if (missing.length > 0) u.line(`Nothing to write for ${missing.join(", ")}: ${targetName(config)} has none.`);
}

/** The TOML parser's tables have no prototype; the API's objects do. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** `exwave settings pull`. */
export async function settings(ctx: Context, argv: string[], flags: TaskFlags & { yes?: boolean }): Promise<void> {
  const [command, ...names] = argv;
  if (command === undefined) return ctx.out.out(SETTINGS_HELP);
  if (command !== "pull") throw new UsageError(`Unknown command "exwave settings ${command}". See: exwave settings --help`);
  await pull(ctx, names, flags);
}
