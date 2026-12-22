import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { ENGINES, findProjectRoot, OLD_PROJECT_FILE, PROJECT_FILE, parseProjectFile } from "../config.js";
import type { Context } from "../context.js";
import { accounts, type Account } from "../environments.js";
import { CliError, EXIT, UsageError } from "../errors.js";
import type { PlatformSummary } from "../nexus.js";
import { organizationAccount } from "../remote.js";
import { ui } from "../ui/print.js";
import { login } from "./account.js";

export interface InitFlags {
  game?: string;
  engine?: string;
  org?: string;
  /** Create the game when it does not exist (with --game), instead of asking. */
  create?: boolean;
  force?: boolean;
}

export interface InitResult {
  file: string;
  game: { id: string; slug: string; name: string; created: boolean };
  engine: string;
  functionsFolder: string | undefined;
  replaced: string | undefined;
}

/** A hook run at the end of init (exwave mcp's "Connect your AI agents?"), set by cli.ts. */
export type AfterInit = (ctx: Context, result: InitResult) => Promise<void>;

/** The engine a folder's files point at, if any. */
export function detectEngine(dir: string): (typeof ENGINES)[number] | undefined {
  const has = (p: string) => existsSync(join(dir, p));
  if (has("ProjectSettings/ProjectVersion.txt") || (has("Assets") && has("ProjectSettings"))) return "unity";
  if (has("project.godot")) return "godot";
  try {
    if (readdirSync(dir).some((f) => f.endsWith(".uproject"))) return "unreal";
  } catch {
    // unreadable folder: no guess
  }
  return undefined;
}

const ENGINE_LABELS: Record<string, string> = { unity: "Unity", unreal: "Unreal Engine", godot: "Godot", other: "Another engine, or none" };

/** A game slug made from a name: lowercase letters, digits and dashes. */
export function slugFrom(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}

/** The text of a new exwave.toml. Comments say what each section is for. */
export function projectFileText(p: { game: string; engine: string; functionsFolder?: string }): string {
  const lines = [
    "# Exwave project file: commit it. It never holds keys.",
    "# Reference: https://www.exwave.net/docs/cli/",
    "",
    `game = ${JSON.stringify(p.game)}`,
    `engine = ${JSON.stringify(p.engine)}`,
  ];
  if (p.functionsFolder) lines.push("", "[functions]", `folder = ${JSON.stringify(p.functionsFolder)}`);
  lines.push(
    "",
    "# Another game for one env (exwave use dev):",
    "# [envs.dev]",
    `# game = ${JSON.stringify(`${p.game}-dev`)}`,
  );
  return `${lines.join("\n")}\n`;
}

async function signedIn(ctx: Context): Promise<Account[]> {
  let list = await accounts(ctx);
  if (list.length > 0) return list;
  if (!ctx.prompt) throw new CliError("You are not signed in. Run exwave login first (or set EXWAVE_API_KEY in CI).", EXIT.auth);
  if (!(await ctx.prompt.confirm("You are not signed in to Exwave. Sign in now?", true))) {
    throw new CliError("Run exwave login, then exwave init again.", EXIT.auth);
  }
  await login(ctx, {});
  list = await accounts(ctx);
  if (list.length === 0) throw new CliError("Still not signed in. Run exwave login, then exwave init again.", EXIT.auth);
  return list;
}

async function pickGame(ctx: Context, account: Account, flags: InitFlags, folderName: string): Promise<{ platform: PlatformSummary; created: boolean }> {
  const games = await account.api.platforms();
  if (flags.game) {
    const found = games.find((g) => g.slug === flags.game || g.id.toLowerCase() === flags.game!.toLowerCase());
    if (found) return { platform: found, created: false };
    if (!flags.create && !(ctx.prompt && (await ctx.prompt.confirm(`There is no game "${flags.game}" in this organization. Create it?`, true)))) {
      throw new CliError(`No game "${flags.game}" in this organization. Pass --create to create it.`, EXIT.notFound);
    }
    return { platform: await createGame(ctx, account, flags.game, flags.game), created: true };
  }
  if (!ctx.prompt) {
    const known = games.map((g) => g.slug).join(", ");
    throw new UsageError(`Pass --game <slug>${known ? ` (one of: ${known})` : ""}, or --game <new-slug> --create.`);
  }
  const items = [...games.map((g) => ({ label: g.name, hint: g.slug })), { label: "Create a new game" }];
  const i = await ctx.prompt.select("Which game is this folder for?", items);
  if (i < games.length) return { platform: games[i]!, created: false };
  const name = await ctx.prompt.text("Name of the new game", {
    initial: folderName,
    validate: (v) => (v.trim() ? undefined : "Give it a name."),
  });
  const slug = await ctx.prompt.text("Its slug, used in URLs and commands", {
    initial: slugFrom(name),
    validate: (v) => (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(v) ? undefined : "Lowercase letters, digits and dashes."),
  });
  return { platform: await createGame(ctx, account, name.trim(), slug), created: true };
}

async function createGame(ctx: Context, account: Account, name: string, slug: string): Promise<PlatformSummary> {
  const spin = ui(ctx.out).spinner(`Creating ${name}`);
  try {
    const r = await account.api.client.json<{ platform?: PlatformSummary } & Partial<PlatformSummary>>("platforms.create", { body: { name, slug } }, "Creating the game");
    const p = (r.platform ?? r) as PlatformSummary;
    spin.ok(`Created ${p.name} (${p.slug})`);
    return p;
  } catch (e) {
    spin.fail(`Could not create ${name}`);
    throw e;
  }
}

async function pickEngine(ctx: Context, flags: InitFlags, root: string, current?: string): Promise<string> {
  if (flags.engine) {
    if (!(ENGINES as readonly string[]).includes(flags.engine)) throw new UsageError(`--engine must be one of ${ENGINES.join(", ")}.`);
    return flags.engine;
  }
  const detected = detectEngine(root) ?? current;
  if (!ctx.prompt) return detected ?? "other";
  const initial = Math.max(0, ENGINES.indexOf((detected ?? "other") as (typeof ENGINES)[number]));
  const items = ENGINES.map((e) => ({ label: ENGINE_LABELS[e]!, hint: e === detected ? "found in this folder" : undefined }));
  return ENGINES[await ctx.prompt.select("Which engine does it use?", items, { initial })]!;
}

/**
 * `exwave init`: links the current folder to a game and writes exwave.toml. Asks for what
 * is missing (sign-in, organization, game, engine) when it can, else names the flag.
 * An old exwave.json is converted and removed.
 */
export async function init(ctx: Context, flags: InitFlags, afterInit?: AfterInit): Promise<InitResult> {
  const u = ui(ctx.out);
  const root = resolve(ctx.cwd);
  const file = join(root, PROJECT_FILE);
  const oldFile = join(root, OLD_PROJECT_FILE);

  let existing: ReturnType<typeof parseProjectFile> | undefined;
  if (existsSync(file)) {
    existing = parseProjectFile(readFileSync(file, "utf8"), file);
    if (!flags.force && !flags.game) {
      throw new CliError(
        `${relative(ctx.cwd, file) || PROJECT_FILE} already links this folder to ${existing.game ? `the game ${existing.game}` : "Exwave"}. Pass --game <slug> to link another game, or --force to start over.`,
        EXIT.conflict,
      );
    }
  } else if (!existsSync(oldFile)) {
    // A project further up: init here would make a second, nested one.
    let above: string | undefined;
    try {
      above = findProjectRoot(join(root, ".."));
    } catch {
      above = undefined;
    }
    if (above && !flags.force) {
      throw new CliError(`${join(above, PROJECT_FILE)} already covers this folder. Run exwave init there, or pass --force to make a separate project here.`, EXIT.conflict);
    }
  }

  // exwave.json (before 0.7.0): its platform and functions folder carry over.
  let old: { platform?: string; functionsDir?: string } | undefined;
  if (existsSync(oldFile)) {
    try {
      old = JSON.parse(readFileSync(oldFile, "utf8"));
    } catch (e) {
      throw new CliError(`Could not read ${oldFile}: ${(e as Error).message}`);
    }
  }

  const list = await signedIn(ctx);
  const account = flags.org || list.length > 1 ? await organizationAccount(ctx, { org: flags.org }) : list[0]!;
  const org = await account.organization();
  const { platform, created } = await pickGame(ctx, account, { ...flags, game: flags.game ?? old?.platform }, basename(root));
  const engine = await pickEngine(ctx, flags, root, existing?.engine);

  const functionsFolder =
    existing?.functions?.folder ??
    old?.functionsDir ??
    (existsSync(join(root, "functions")) && statSync(join(root, "functions")).isDirectory() ? "functions" : undefined);

  if (existing && !flags.force) {
    // --game on a linked folder: change only the game line, keep the rest of the file.
    const text = readFileSync(file, "utf8");
    writeFileSync(file, /^game\s*=.*$/m.test(text) ? text.replace(/^game\s*=.*$/m, `game = ${JSON.stringify(platform.slug)}`) : `game = ${JSON.stringify(platform.slug)}\n${text}`);
  } else {
    writeFileSync(file, projectFileText({ game: platform.slug, engine, functionsFolder }));
  }
  if (old) rmSync(oldFile);

  u.ok(`Linked this folder to ${u.c.bold(platform.name)} (${platform.slug}) in ${org.slug}`);
  u.ok(`Wrote ${PROJECT_FILE}${old ? ` (replaces ${OLD_PROJECT_FILE}, now removed)` : ""}`);

  const result: InitResult = {
    file,
    game: { id: platform.id, slug: platform.slug, name: platform.name, created },
    engine,
    functionsFolder,
    replaced: old ? oldFile : undefined,
  };
  if (afterInit) await afterInit(ctx, result);

  if (ctx.out.json) {
    ctx.out.out(JSON.stringify({ file, game: result.game, engine, functions_folder: functionsFolder ?? null, replaced: result.replaced ?? null }, null, 2));
  } else {
    u.line();
    ctx.out.err("Next:");
    u.line(`${u.c.code("exwave status")}                 what the game uses`);
    u.line(`${u.c.code("exwave functions new <name>")}   add server-side code`);
    u.line(`${u.c.code("exwave assets push")}            upload game files players download`);
    u.line(`${u.c.code("exwave server init")}            write a Dockerfile for your game server`);
    u.line(`${u.c.code("exwave deploy")}                 deploy what ${PROJECT_FILE} declares`);
  }
  return result;
}
