import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { replaceTomlSection } from "../assets/toml.js";
import { ApiClient, whenAvailable } from "../client.js";
import { type Config, loadConfig, type ProjectFile, PROJECT_FILE, SETTINGS_SECTIONS, type SettingsSection } from "../config.js";
import type { Context } from "../context.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import { printJson } from "../output.js";
import { bindRemote } from "../remote.js";
import { ui } from "../ui/print.js";
import { targetName, type TaskFlags } from "./target.js";

/** The sections of exwave.toml that are settings, as the file has them. Exwave checks what is in them. */
export type ProjectSettings = Partial<Record<SettingsSection, Record<string, unknown>>>;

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
}

export type SendSettings = (settings: ProjectSettings) => Promise<SettingsReport>;

export const SETTINGS_HELP = `exwave settings: the settings that your game keeps in exwave.toml

  settings pull [section…]     Write what an environment has now to exwave.toml, for a game
                               that you set up in Nexus. All sections, or the ones you name:
                               ${SETTINGS_SECTIONS.join(", ")}

  --env <name>                 The environment to read
  --yes                        Do not ask before a section of the file is replaced

Then exwave deploy applies them. To see first what it would change:
exwave deploy settings --dry-run`;

/** How long a deploy waits for a new or restarted database: 10 minutes. */
const WAIT_SECONDS = 5;
const WAIT_TRIES = 120;

export function settingsOf(project: ProjectFile | undefined): ProjectSettings {
  return Object.fromEntries(SETTINGS_SECTIONS.flatMap((name) => (project?.[name] ? [[name, project[name]]] : [])));
}

const sentences = (items: SettingsItem[]) => items.map((i) => `[${i.section}] ${i.text}`).join("\n  ");

/**
 * Applies the settings, and waits for the database when it is new or restarts. Exwave
 * compares again each time, so a deploy that was stopped goes on where it was.
 */
export async function applySettings(ctx: Context, settings: ProjectSettings, send: SendSettings): Promise<SettingsReport> {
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
  if (report.failures.length > 0) {
    const done = changes.length > 0 ? `These are done:\n  ${sentences(changes)}\n` : "";
    throw new CliError(`Some settings could not be applied, so the deploy stopped:\n  ${sentences(report.failures)}\n${done}Run the deploy again to finish.`, EXIT.error);
  }
  return { ...report, changes };
}

export interface SettingsDeployment {
  /** Something changes, or the database is not ready yet. */
  pending: boolean;
  run(): Promise<void>;
}

/** The settings part of `exwave deploy`: says what changes and asks; `run` then applies it. */
export async function prepareSettingsDeploy(ctx: Context, config: Config, flags: { yes?: boolean; dryRun?: boolean }): Promise<SettingsDeployment> {
  const u = ui(ctx.out);
  const settings = settingsOf(config.project);
  if (Object.keys(settings).length === 0) throw new CliError(`${PROJECT_FILE} has no settings: ${SETTINGS_SECTIONS.map((s) => `[${s}]`).join(", ")}. To write what the game has now to the file: exwave settings pull`, EXIT.usage);
  const client = new ApiClient(ctx.apiUrl, config.apiKey!, ctx.fetch);
  const request = (preview: boolean): SendSettings => (body) =>
    whenAvailable(ctx.sleep, () => client.json("platforms.settings.apply", { path: { platform: config.platform! }, query: preview ? { preview: "true" } : {}, body }, preview ? "Comparing the settings" : "Applying the settings"));

  const planned = await request(true)(settings);
  if (planned.failures.length > 0) throw new CliError(`The settings could not be compared, so nothing was deployed:\n  ${sentences(planned.failures)}`, EXIT.error);
  const pending = planned.changes.length > 0 || planned.waiting_for !== null;
  if (planned.changes.length > 0) {
    u.info(`Settings: ${planned.changes.length} ${planned.changes.length === 1 ? "change" : "changes"}`);
    for (const change of planned.changes) u.line(change.text);
  }
  for (const notice of planned.notices) u.warn(notice.text);

  const report = ({ changes, notices }: SettingsReport) => printJson(ctx.out, { changes, notices, ...(flags.dryRun ? { dry_run: true } : {}) });
  if (flags.dryRun) {
    if (ctx.out.json) report(planned);
    else u.info(pending ? "Nothing was changed." : "The settings are already live.");
    return { pending: false, run: async () => undefined };
  }
  if (planned.changes.length > 0 && !flags.yes) {
    if (!ctx.prompt) throw new UsageError("Pass --yes to apply these settings without a question.");
    if (!(await ctx.prompt.confirm(`Apply these settings to ${targetName(config)}?`))) throw new CliError("Cancelled: nothing was deployed.", EXIT.error);
  }
  return {
    pending,
    async run() {
      const applied = pending ? await applySettings(ctx, settings, request(false)) : planned;
      if (ctx.out.json) report(applied);
      else u.ok(pending ? "The settings are live" : "The settings are already live");
    },
  };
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
  const inFile = settingsOf(config.project);
  const sections = SETTINGS_SECTIONS.filter((name) => names.length === 0 || names.includes(name));
  const added = sections.filter((name) => live[name] && !inFile[name]);
  const replaced = sections.filter((name) => live[name] && inFile[name] && !isDeepStrictEqual({ ...live[name] }, plain(inFile[name])));
  const missing = sections.filter((name) => !live[name]);

  if (replaced.length > 0 && !flags.yes) {
    const what = `${PROJECT_FILE} has other values for ${replaced.join(", ")}. Replacing them also removes the comments in those sections.`;
    if (!ctx.prompt) throw new UsageError(`${what} Pass --yes to replace them, or name the sections to write.`);
    if (!(await ctx.prompt.confirm(`${what} Replace them with what ${targetName(config)} has?`, false))) throw new CliError("Cancelled: nothing was written.", EXIT.error);
  }
  if (added.length + replaced.length > 0) {
    const path = join(config.root, PROJECT_FILE);
    let text = readFileSync(path, "utf8");
    for (const name of [...added, ...replaced]) text = replaceTomlSection(text, name, live[name]!, PROJECT_FILE);
    writeFileSync(path, text);
  }
  if (ctx.out.json) return printJson(ctx.out, { added, replaced, not_used: missing });
  if (added.length > 0) u.ok(`Added to ${PROJECT_FILE}: ${added.join(", ")}`);
  if (replaced.length > 0) u.ok(`Replaced in ${PROJECT_FILE}: ${replaced.join(", ")}`);
  if (added.length + replaced.length === 0) u.ok(`${PROJECT_FILE} already says what ${targetName(config)} has`);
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
