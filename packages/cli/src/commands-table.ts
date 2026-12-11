/**
 * Every developer API operation has a command. A command is a few words, then the
 * operation's path parameters as arguments (in path order; `{platform}` comes from
 * --platform, EXWAVE_PLATFORM, exwave.json or the env). Query parameters and the JSON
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

/** Areas, in the order `exwave --help` lists them. */
export const AREAS: { name: string; title: string }[] = [
  { name: "platforms", title: "Platforms" },
  { name: "fleets", title: "Fleets and rollouts" },
  { name: "instances", title: "Game servers (instances)" },
  { name: "images", title: "Images" },
  { name: "shards", title: "Shards" },
  { name: "servers", title: "Your own servers (BYOS)" },
  { name: "postgres", title: "PostgreSQL" },
  { name: "billing", title: "Billing" },
  { name: "functions", title: "Functions (more in: exwave functions --help)" },
  { name: "logs", title: "Logs" },
  { name: "assets", title: "Asset Storage" },
  { name: "managed-auth", title: "Managed auth (player sign-in, emails, branding)" },
  { name: "players", title: "Players" },
  { name: "player-groups", title: "Player groups" },
  { name: "player-tokens", title: "Player access tokens" },
  { name: "environments", title: "Environments (more in: exwave env --help)" },
  { name: "org", title: "Organization" },
  { name: "me", title: "You" },
];

const c = (words: string, op: string, extra: Omit<CommandEntry, "words" | "op"> = {}): CommandEntry => ({
  words: words.split(" "),
  op,
  ...extra,
});

export const COMMANDS: CommandEntry[] = [
  // Platforms (Nexus)
  c("platforms list", "cli.platforms.list"),
  c("platforms create", "platforms.create"),
  c("platforms setup", "platforms.setup"),
  c("platforms services", "platforms.services.get"),
  c("platforms deletion", "platforms.deletion.inspect"),
  c("platforms delete", "platforms.delete", { confirm: true }),

  // Fleets, rollouts, instances, images, shards
  c("fleets list", "platforms.fleets.list"),
  c("fleets get", "platforms.fleets.get"),
  c("fleets create", "platforms.fleets.create"),
  c("fleets update", "platforms.fleets.update"),
  c("fleets delete", "platforms.fleets.delete", { confirm: true }),
  c("fleets runs-on", "platforms.fleets.runs_on.update"),
  c("fleets rollouts list", "platforms.fleets.rollouts.list"),
  c("fleets rollouts get", "platforms.fleets.rollouts.get"),
  c("fleets rollouts create", "platforms.fleets.rollouts.create"),
  c("fleets rollouts pause", "platforms.fleets.rollouts.pause"),
  c("fleets rollouts resume", "platforms.fleets.rollouts.resume"),
  c("fleets rollouts rollback", "platforms.fleets.rollouts.roll_back"),
  c("instances list", "platforms.instances.list"),
  c("instances get", "platforms.instances.get"),
  c("instances logs", "platforms.instances.logs.list"),
  c("instances stop", "platforms.instances.stop", { confirm: true }),
  c("images list", "platforms.images.list"),
  c("shards list", "platforms.shards.list"),
  c("shards create", "platforms.shards.create"),

  // Your own servers (BYOS)
  c("servers list", "platforms.servers.list"),
  c("servers get", "platforms.servers.get"),
  c("servers delete", "platforms.servers.delete", { confirm: true }),
  c("servers cordon", "platforms.servers.cordon"),
  c("servers check-ports", "platforms.servers.port_checks.create"),
  c("servers runtime", "platforms.servers.runtime.get"),
  c("servers update-window", "platforms.servers.update_window.set"),
  c("servers enroll", "platforms.servers.enrollments.create"),
  c("servers enrollment", "platforms.servers.enrollments.get"),
  c("servers enrollment-cancel", "platforms.servers.enrollments.delete", { confirm: true }),
  c("servers ssh-enroll", "platforms.servers.ssh_enrollments.create"),
  c("servers ssh-enrollment", "platforms.servers.ssh_enrollments.get"),
  c("servers ssh-enrollment-log", "platforms.servers.ssh_enrollments.log.list"),
  c("servers ssh-enrollment-target", "platforms.servers.ssh_enrollments.target.set"),
  c("servers ssh-enrollment-consent", "platforms.servers.ssh_enrollments.consent"),

  // PostgreSQL
  c("postgres list", "platforms.postgresql.list"),
  c("postgres get", "platforms.postgresql.get"),
  c("postgres create", "platforms.postgresql.create"),
  c("postgres delete", "platforms.postgresql.delete", { confirm: true }),
  c("postgres url", "platforms.postgresql.connection"),

  // Billing
  c("billing get", "platforms.billing.get"),
  c("billing credits", "platforms.billing.credits.get"),
  c("billing invoices", "platforms.billing.invoices.list"),
  c("billing invoice-pdf", "platforms.billing.invoices.document"),
  c("billing overage-cap", "platforms.billing.overage_cap.set"),
  c("billing plan-preview", "platforms.billing.plan_changes.preview"),
  c("billing plan-change", "platforms.billing.plan_changes.create", { confirm: true }),
  c("billing cancel-scheduled-change", "platforms.billing.scheduled_change.cancel"),
  c("billing portal", "platforms.billing.portal_sessions.create"),
  c("billing setup", "platforms.billing.setup_sessions.create"),

  // Functions (the hand-written ones are in cli.ts)
  c("functions get", "functions.get"),
  c("functions update", "functions.update"),
  c("functions overview", "functions.overview.get"),
  c("functions deployment", "functions.deployments.get"),

  // Logs
  c("logs query", "logs_query"),
  c("logs tail", "logs_tail"),
  c("logs label-values", "logs_list_label_values"),
  c("logs usage", "logs_get_usage"),
  c("logs settings", "logs_get_settings"),
  c("logs settings-update", "logs_update_settings"),
  c("logs push", "logs_push_json"),
  c("logs push-loki", "logs_push_loki"),
  c("logs push-otlp", "logs_push_otlp"),

  // Asset Storage
  c("assets list", "list_asset_files"),
  c("assets delete", "delete_asset_file", { confirm: true }),
  c("assets download-urls", "sign_asset_downloads"),
  c("assets upload-start", "create_asset_upload"),
  c("assets upload-complete", "complete_asset_upload"),
  c("assets storage", "get_asset_storage"),
  c("assets enable", "enable_asset_storage"),
  c("assets usage", "get_asset_usage"),
  c("assets rules list", "list_asset_rules"),
  c("assets rules create", "create_asset_rule"),
  c("assets rules update", "update_asset_rule"),
  c("assets rules delete", "delete_asset_rule", { confirm: true }),
  c("assets rules test", "test_asset_rules"),
  c("assets rules templates", "list_asset_rule_templates"),

  // Managed auth
  c("managed-auth get", "getManagedAuth"),
  c("managed-auth enable", "enableManagedAuth"),
  c("managed-auth update", "updateManagedAuth"),
  c("managed-auth emails", "getManagedAuthEmails"),
  c("managed-auth email-set", "setManagedAuthEmailText"),
  c("managed-auth email-reset", "resetManagedAuthEmailText"),
  c("managed-auth email-test", "sendManagedAuthTestEmail"),
  c("managed-auth branding", "getManagedAuthBranding"),
  c("managed-auth branding-set", "setManagedAuthBranding"),
  c("managed-auth branding-reset", "resetManagedAuthBranding"),
  c("managed-auth logo-set", "setManagedAuthLogo"),
  c("managed-auth logo-remove", "removeManagedAuthLogo"),

  // Players
  c("players list", "listPlayers"),
  c("players lookup", "lookUpPlayer"),
  c("players get", "getPlayer"),
  c("players delete", "deletePlayer", { confirm: true }),
  c("players lock", "lockPlayer"),
  c("players unlock", "unlockPlayer"),
  c("players password-reset", "sendPlayerPasswordReset"),

  // Player groups
  c("player-groups list", "listPlayerGroups"),
  c("player-groups get", "getPlayerGroup"),
  c("player-groups create", "createPlayerGroup"),
  c("player-groups update", "updatePlayerGroup"),
  c("player-groups delete", "deletePlayerGroup", { confirm: true }),
  c("player-groups members", "listPlayerGroupMembers"),
  c("player-groups member", "getPlayerGroupMember"),
  c("player-groups add", "setPlayerGroupMember"),
  c("player-groups remove", "removePlayerGroupMember"),

  // Player access tokens
  c("player-tokens trusted", "issueTrustedPlayerAccessToken"),
  c("player-tokens dev", "issueDevPlayerAccessToken"),

  // Environments (env list/show/write and use are hand-written)
  c("environments list", "cli.environments.list"),
  c("environments get", "environments.get"),
  c("environments create", "environments.create"),
  c("environments update", "environments.update"),
  c("environments delete", "environments.delete", { confirm: true }),
  c("environments resolve", "cli.environments.resolve"),

  // Organization
  c("org business-details", "organization.business_details.get"),
  c("org business-details-save", "organization.business_details.save"),
  c("org cli-logins", "organization.cli_logins.list"),
  c("org cli-login-revoke", "organization.cli_logins.revoke", { confirm: true }),
  c("org default-env", "organization.default_environment.set"),
  c("org default-env-clear", "organization.default_environment.clear"),
  c("org deletion", "organization.deletion.inspect"),
  c("org delete", "organization.delete", { confirm: true }),

  // You
  c("me get", "cli.me"),
  c("me cli-logins", "me.cli_logins.list"),
  c("me sign-out", "me.cli_logins.sign_out"),
  c("me default-env", "me.default_environment.set"),
  c("me default-env-clear", "me.default_environment.clear"),
];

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
  "Reading one plan change's status (poll: exwave billing get)",
];
