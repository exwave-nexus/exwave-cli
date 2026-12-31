/**
 * Every developer API operation has a command under `exwave api`. A command is a few words, then the
 * operation's path parameters as arguments (in path order; `{platform}` comes from
 * --game, EXWAVE_GAME, exwave.toml or the env). Query parameters and the JSON
 * body's top-level fields are flags. See src/commands/api.ts.
 *
 * A test checks that this table and HAND_WRITTEN cover every operation in the bundled
 * spec, so a new route fails CI until it gets a command.
 */
export interface CommandEntry {
  words: string[];
  op: string;
  /** Asks for --yes (or a terminal confirmation) before calling. */
  confirm?: boolean;
}

/** Top-level command groups, one per service, in the order `exwave --help` lists them. */
export const AREAS: { name: string; title: string }[] = [
  { name: "platforms", title: "Platforms" },
  { name: "auth", title: "Auth: managed sign-in, emails, branding, players, groups, tokens" },
  { name: "postgres", title: "PostgreSQL databases" },
  { name: "functions", title: "Exwave Functions" },
  { name: "logs", title: "Exwave Logs" },
  { name: "assets", title: "Asset Storage: versions, what is live, game files, usage" },
  { name: "player-files", title: "Cloud saves: the files of your players, their folders and usage" },
  { name: "economy", title: "Economy: coins, items, wallets and trades" },
  { name: "game-servers", title: "Game Servers: fleets, rollouts, instances, variables, images, shards" },
  { name: "byos", title: "Bring your own servers: servers and enrollments" },
  { name: "exports", title: "Data exports: a copy of a platform's databases and files" },
  { name: "billing", title: "Billing: plan, credits, invoices" },
  { name: "org", title: "Your organization" },
  { name: "me", title: "You" },
];

/** Titles of the second-level groups, for `exwave api <area> --help`. */
export const GROUPS: Record<string, string> = {
  "platforms environments": "The environments of a game (exwave env lists, creates and deletes them)",
  "auth settings": "Managed auth settings",
  "auth emails": "Player emails",
  "auth branding": "Email branding",
  "auth branding logo": "Email logo",
  "auth players": "Players",
  "auth groups": "Player groups",
  "auth groups members": "Player group members",
  "auth providers": "External sign-in providers",
  "auth tokens": "Player access tokens",
  "functions deployments": "Function deployments",
  "functions secrets": "Function secrets",
  "postgres objects": "JSON objects",
  "postgres objects fields": "JSON object fields",
  "logs labels": "Log labels",
  "logs settings": "Logs settings",
  "logs push": "Push log lines",
  "assets versions": "Versions of your files",
  "assets deployments": "What is live",
  "assets game-files": "What players and game servers can download",
  "assets storage": "Storage",
  "assets files": "Files by path (deprecated)",
  "assets uploads": "Uploads by path (deprecated)",
  "assets rules": "Access rules by path (deprecated)",
  "player-files folders": "Folders, with who reads and writes them",
  "player-files uploads": "Uploads",
  "economy settings": "Settings of the economy",
  "economy things": "Coins and items",
  "economy players": "Players and their wallets",
  "economy changes": "Changes of a player's wallet",
  "economy trades": "Trades of a player",
  "economy events": "Events that call your functions",
  "economy requests": "Requests to the economy",
  "game-servers fleets": "Fleets",
  "game-servers fleets rollouts": "Rollouts",
  "game-servers instances": "Running game servers",
  "game-servers variables": "Variables of a sheet",
  "game-servers variable-sheets": "Variable sheets",
  "game-servers images": "Images",
  "game-servers shards": "Shards",
  "byos servers": "Your servers",
  "byos enrollments": "Enrollments",
  "byos ssh-enrollments": "SSH enrollments",
  "billing invoices": "Invoices",
  "billing plan": "Plan changes",
  "billing overage-cap": "Weekly overage limit",
  "org business-details": "Business details",
  "org cli-logins": "CLI logins",
  "me cli-logins": "Your CLI logins",
};

const c = (words: string, op: string, extra: Omit<CommandEntry, "words" | "op"> = {}): CommandEntry => ({
  words: words.split(" "),
  op,
  ...extra,
});

export const COMMANDS: CommandEntry[] = [
  // exwave api platforms
  c("platforms list", "cli.platforms.list"),
  c("platforms create", "platforms.create"),
  c("platforms setup", "platforms.setup"),
  c("platforms services", "platforms.services.get"),
  c("platforms connection", "platforms.connection.get"),
  c("platforms environments get", "platforms.environments.get"),
  c("platforms deletion", "platforms.deletion.inspect"),
  c("platforms delete", "platforms.delete", { confirm: true }),

  // exwave api auth (`auth serve`, `auth tokens` and `auth providers` are hand-written)
  c("auth settings get", "getManagedAuth"),
  c("auth settings enable", "enableManagedAuth"),
  c("auth settings update", "updateManagedAuth"),
  c("auth emails get", "getManagedAuthEmails"),
  c("auth emails set", "setManagedAuthEmailText"),
  c("auth emails reset", "resetManagedAuthEmailText"),
  c("auth emails test", "sendManagedAuthTestEmail"),
  c("auth branding get", "getManagedAuthBranding"),
  c("auth branding set", "setManagedAuthBranding"),
  c("auth branding reset", "resetManagedAuthBranding"),
  c("auth branding logo set", "setManagedAuthLogo"),
  c("auth branding logo remove", "removeManagedAuthLogo"),
  c("auth players list", "listPlayers"),
  c("auth players lookup", "lookUpPlayer"),
  c("auth players get", "getPlayer"),
  c("auth players delete", "deletePlayer", { confirm: true }),
  c("auth players lock", "lockPlayer"),
  c("auth players unlock", "unlockPlayer"),
  c("auth players password-reset", "sendPlayerPasswordReset"),
  c("auth groups list", "listPlayerGroups"),
  c("auth groups get", "getPlayerGroup"),
  c("auth groups create", "createPlayerGroup"),
  c("auth groups update", "updatePlayerGroup"),
  c("auth groups delete", "deletePlayerGroup", { confirm: true }),
  c("auth groups members list", "listPlayerGroupMembers"),
  c("auth groups members get", "getPlayerGroupMember"),
  c("auth groups members add", "setPlayerGroupMember"),
  c("auth groups members remove", "removePlayerGroupMember"),
  c("auth tokens trusted", "issueTrustedPlayerAccessToken"),
  c("auth tokens dev", "issueDevPlayerAccessToken"),

  // exwave api postgres (`postgres connect` and `postgres mongodb on|off` are hand-written;
  // JSON objects are exported and imported with `exwave db objects`)
  c("postgres list", "platforms.postgresql.list"),
  c("postgres get", "platforms.postgresql.get"),
  c("postgres create", "platforms.postgresql.create"),
  c("postgres delete", "platforms.postgresql.delete", { confirm: true }),
  c("postgres url", "platforms.postgresql.connection"),
  c("postgres collections", "platforms.postgresql.collections.list"),
  c("postgres migrations", "platforms.postgresql.migrations.list"),
  c("postgres objects list", "platforms.postgresql.objects.list"),
  c("postgres objects create", "platforms.postgresql.objects.create"),
  c("postgres objects delete", "platforms.postgresql.objects.delete", { confirm: true }),
  c("postgres objects fields create", "platforms.postgresql.objects.fields.create"),
  c("postgres objects fields update", "platforms.postgresql.objects.fields.update"),
  c("postgres objects fields delete", "platforms.postgresql.objects.fields.delete", { confirm: true }),
  c("postgres objects fields usage", "platforms.postgresql.objects.fields.usage"),

  // exwave api functions (new, serve, deploy, list, rollback, delete, logs, secrets and
  // `deployments <name>` are hand-written in cli.ts)
  c("functions get", "functions.get"),
  c("functions update", "functions.update"),
  c("functions overview", "functions.overview.get"),
  c("functions deployments get", "functions.deployments.get"),

  // exwave api logs
  c("logs query", "logs_query"),
  c("logs tail", "logs_tail"),
  c("logs labels values", "logs_list_label_values"),
  c("logs usage", "logs_get_usage"),
  c("logs settings get", "logs_get_settings"),
  c("logs settings update", "logs_update_settings"),
  c("logs push json", "logs_push_json"),
  c("logs push loki", "logs_push_loki"),
  c("logs push otlp", "logs_push_otlp"),

  // exwave api assets (`exwave assets push` and `exwave deploy assets` make versions and put them live)
  c("assets versions list", "list_asset_versions"),
  c("assets versions get", "get_asset_version"),
  c("assets versions files", "list_asset_version_files"),
  c("assets versions update", "update_asset_version"),
  c("assets versions delete", "delete_asset_version", { confirm: true }),
  c("assets history", "list_asset_file_history"),
  c("assets deployments list", "list_asset_deployments"),
  c("assets deployments get", "get_asset_deployment"),
  c("assets game-files list", "list_game_files"),
  c("assets game-files download-urls", "sign_game_file_downloads"),
  c("assets files list", "list_asset_files"),
  c("assets files delete", "delete_asset_file", { confirm: true }),
  c("assets files download-urls", "sign_asset_downloads"),
  c("assets uploads start", "create_asset_upload"),
  c("assets uploads complete", "complete_asset_upload"),
  c("assets storage get", "get_asset_storage"),
  c("assets storage enable", "enable_asset_storage"),
  c("assets storage update", "update_asset_storage"),
  c("assets usage", "get_asset_usage"),
  c("assets daily-usage", "get_asset_daily_usage"),
  c("assets rules list", "list_asset_rules"),
  c("assets rules create", "create_asset_rule"),
  c("assets rules update", "update_asset_rule"),
  c("assets rules delete", "delete_asset_rule", { confirm: true }),
  c("assets rules test", "test_asset_rules"),
  c("assets rules templates", "list_asset_rule_templates"),

  // exwave api player-files
  c("player-files list", "list_player_files"),
  c("player-files delete", "delete_player_file", { confirm: true }),
  c("player-files download-urls", "sign_player_file_downloads"),
  c("player-files uploads start", "sign_player_file_upload"),
  c("player-files uploads complete", "complete_player_file_upload"),
  c("player-files folders list", "list_player_file_folders"),
  c("player-files folders set", "set_player_file_folder"),
  c("player-files folders delete", "delete_player_file_folder", { confirm: true }),
  c("player-files usage", "get_player_file_usage"),
  c("player-files daily-usage", "get_player_file_daily_usage"),
  c("player-files overview", "get_player_file_overview"),

  // exwave api game-servers
  c("economy settings get", "economy.settings.get"),
  c("economy settings update", "economy.settings.update"),
  c("economy things list", "economy.things.list"),
  c("economy things create", "economy.things.create"),
  c("economy things update", "economy.things.update"),
  c("economy things delete", "economy.things.delete", { confirm: true }),
  c("economy players list", "economy.players.list"),
  c("economy players get", "economy.players.get"),
  c("economy players update", "economy.players.update"),
  c("economy players delete", "economy.players.delete", { confirm: true }),
  c("economy changes list", "economy.changes.list"),
  c("economy changes create", "economy.changes.create"),
  c("economy trades list", "economy.trades.list"),
  c("economy trades create", "economy.trades.create"),
  c("economy trades accept", "economy.trades.accept"),
  c("economy trades cancel", "economy.trades.cancel"),
  c("economy events list", "economy.events.list"),
  c("economy events retry", "economy.events.retry"),
  c("economy requests list", "economy.requests.list"),
  c("economy requests count", "economy.requests.count"),
  c("economy usage", "economy.usage.get"),

  c("game-servers fleets list", "platforms.fleets.list"),
  c("game-servers fleets get", "platforms.fleets.get"),
  c("game-servers fleets create", "platforms.fleets.create"),
  c("game-servers fleets update", "platforms.fleets.update"),
  c("game-servers fleets delete", "platforms.fleets.delete", { confirm: true }),
  c("game-servers fleets runs-on", "platforms.fleets.runs_on.update"),
  c("game-servers fleets rollouts list", "platforms.fleets.rollouts.list"),
  c("game-servers fleets rollouts get", "platforms.fleets.rollouts.get"),
  c("game-servers fleets rollouts create", "platforms.fleets.rollouts.create"),
  c("game-servers fleets rollouts pause", "platforms.fleets.rollouts.pause"),
  c("game-servers fleets rollouts resume", "platforms.fleets.rollouts.resume"),
  c("game-servers fleets rollouts rollback", "platforms.fleets.rollouts.roll_back"),
  c("game-servers instances list", "platforms.instances.list"),
  c("game-servers instances get", "platforms.instances.get"),
  c("game-servers instances logs", "platforms.instances.logs.list"),
  c("game-servers instances stop", "platforms.instances.stop", { confirm: true }),
  c("game-servers variables list", "platforms.variables.list"),
  c("game-servers variables set", "platforms.variables.set"),
  c("game-servers variables delete", "platforms.variables.delete", { confirm: true }),
  c("game-servers variable-sheets list", "platforms.variable_sheets.list"),
  c("game-servers variable-sheets create", "platforms.variable_sheets.create"),
  c("game-servers variable-sheets update", "platforms.variable_sheets.update"),
  c("game-servers variable-sheets delete", "platforms.variable_sheets.delete", { confirm: true }),
  c("game-servers images list", "platforms.images.list"),
  c("game-servers shards list", "platforms.shards.list"),
  c("game-servers shards create", "platforms.shards.create"),

  // exwave api byos
  c("byos servers list", "platforms.servers.list"),
  c("byos servers get", "platforms.servers.get"),
  c("byos servers delete", "platforms.servers.delete", { confirm: true }),
  c("byos servers cordon", "platforms.servers.cordon"),
  c("byos servers check-ports", "platforms.servers.port_checks.create"),
  c("byos runtime", "platforms.servers.runtime.get"),
  c("byos update-window", "platforms.servers.update_window.set"),
  c("byos enrollments create", "platforms.servers.enrollments.create"),
  c("byos enrollments get", "platforms.servers.enrollments.get"),
  c("byos enrollments cancel", "platforms.servers.enrollments.delete", { confirm: true }),
  c("byos ssh-enrollments create", "platforms.servers.ssh_enrollments.create"),
  c("byos ssh-enrollments get", "platforms.servers.ssh_enrollments.get"),
  c("byos ssh-enrollments log", "platforms.servers.ssh_enrollments.log.list"),
  c("byos ssh-enrollments target", "platforms.servers.ssh_enrollments.target.set"),
  c("byos ssh-enrollments consent", "platforms.servers.ssh_enrollments.consent"),

  // exwave api exports
  c("exports list", "list_exports"),
  c("exports create", "create_export"),
  c("exports get", "get_export"),
  c("exports cancel", "cancel_export"),

  // exwave api billing
  c("billing get", "platforms.billing.get"),
  c("billing credits", "platforms.billing.credits.get"),
  c("billing invoices list", "platforms.billing.invoices.list"),
  c("billing invoices pdf", "platforms.billing.invoices.document"),
  c("billing overage-cap set", "platforms.billing.overage_cap.set"),
  c("billing plan preview", "platforms.billing.plan_changes.preview"),
  c("billing plan change", "platforms.billing.plan_changes.create", { confirm: true }),
  c("billing plan cancel-scheduled", "platforms.billing.scheduled_change.cancel"),
  c("billing portal", "platforms.billing.portal_sessions.create"),
  c("billing setup", "platforms.billing.setup_sessions.create"),

  // exwave api org
  c("org business-details get", "organization.business_details.get"),
  c("org business-details save", "organization.business_details.save"),
  c("org cli-logins list", "organization.cli_logins.list"),
  c("org cli-logins revoke", "organization.cli_logins.revoke", { confirm: true }),
  c("org deletion", "organization.deletion.inspect"),
  c("org delete", "organization.delete", { confirm: true }),

  // exwave api me
  c("me get", "cli.me"),
  c("me cli-logins list", "me.cli_logins.list"),
  c("me cli-logins sign-out", "me.cli_logins.sign_out"),
];

/**
 * Hand-written subcommands, by area: these words go to cli.ts instead of the table.
 * `undefined` is the area alone (`exwave env` lists envs).
 */
export const HAND_SUBCOMMANDS: Record<string, (string | undefined)[]> = {
  functions: ["new", "serve", "deploy", "list", "ls", "deployments", "rollback", "delete", "secrets", "logs", "ci"],
  env: [undefined, "list", "ls", "create", "delete", "write"],
  auth: ["serve"],
  assets: ["add", "tag", "push", "pull", "merge", "resolve", "ls", "list", "publish"],
};

/** Operations with a hand-written command only, and that command. */
export const HAND_WRITTEN: Record<string, string> = {
  "cli.login": "exwave login",
  "cli.logout": "exwave logout",
  "functions.list": "exwave functions list",
  "functions.delete": "exwave functions delete",
  "functions.deployments.list": "exwave functions deployments",
  "functions.deployments.create": "exwave functions deploy",
  "functions.deployments.activate": "exwave functions rollback",
  "functions.secrets.list": "exwave functions secrets list",
  "functions.secrets.set": "exwave functions secrets set",
  "functions.secrets.delete": "exwave functions secrets unset",
  "platforms.environments.list": "exwave env list",
  "platforms.environments.create": "exwave env create",
  "platforms.environments.delete": "exwave env delete",
  sign_asset_content_uploads: "exwave assets push",
  complete_asset_contents: "exwave assets push",
  create_asset_version: "exwave assets push",
  sign_asset_content_downloads: "exwave assets pull",
  preview_asset_deployment: "exwave deploy assets --dry-run",
  create_asset_deployment: "exwave deploy assets",
  getEosAuthProvider: "exwave api auth providers eos get",
  updateEosAuthProvider: "exwave api auth providers eos set",
  getSteamAuthProvider: "exwave api auth providers steam get",
  updateSteamAuthProvider: "exwave api auth providers steam set",
  getMetaAuthProvider: "exwave api auth providers meta get",
  updateMetaAuthProvider: "exwave api auth providers meta set",
  "platforms.postgresql.update": "exwave api postgres mongodb on|off",
  "platforms.postgresql.objects.export": "exwave db objects export",
  "platforms.postgresql.objects.import": "exwave db objects import",
  "functions.github_connection.get": "exwave functions ci status",
  "functions.github_connection.set": "exwave functions ci setup",
  "functions.github_connection.update": "exwave functions ci resume",
  "functions.github_connection.delete": "exwave functions ci remove",
};

/**
 * Nexus actions with no developer API route yet, so no command. Listed in
 * `exwave --help` and the README; each needs a /v1 route in Nexus first.
 */
export const NOT_YET_IN_THE_API = [
  "Organization API keys (create, list, revoke)",
  "Creating an organization, and managing its members and invitations",
  "PostgreSQL compute size, lifecycle (pause/resume), credential rotation, activity and usage",
  "Image registry credentials",
  "Uploading a shard version",
  "Reading one plan change's status (poll: exwave api billing get)",
];
