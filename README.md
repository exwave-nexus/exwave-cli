# exwave-cli

Developer tooling for Exwave: **everything in Nexus from the command line**, through the
developer API at `https://api.exwave.net`; **environments** (the Exwave values a command
needs, from Nexus, without copying keys or URLs by hand); and **Exwave Functions**
(server-side TypeScript that runs next to a platform's PostgreSQL database, with the
calling player already verified).

| Path | Published as | What it is |
| --- | --- | --- |
| `packages/functions` | `@exwave-nexus/functions` | `defineFunction`, `defineEvent`, `ctx` (`player`, `economy`, `log`, `env`, ids), `json`, `HttpError`, and `database()` from `@exwave-nexus/functions/db` |
| `packages/cli` | `@exwave-nexus/cli` (bin `exwave`) | Task commands (`exwave init / status / deploy / logs / db`, `exwave assets add / tag / push / pull / merge / ls`, `exwave server init / build / deploy`), `exwave login / logout / whoami`, `exwave env list / create / delete / write`, `exwave use`, `exwave run`, `exwave auth serve`, `exwave functions new / serve / deploy / list / deployments / rollback / delete / secrets / logs / ci`, and one command per developer API operation under `exwave api`, grouped by service (`platforms`, `auth`, `postgres`, `functions`, `logs`, `assets`, `game-servers`, `byos`, `billing`, `org`, `me`) |
| `templates/starter` | bundled in the CLI | What `exwave functions new` creates in an empty folder |

## Install

macOS and Linux:

```sh
curl -fsSL https://exwave.net/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://exwave.net/install.ps1 | iex
```

The script picks the binary for your OS and CPU (x64 or arm64) from the latest
[release](https://github.com/exwave-nexus/exwave-cli/releases), checks it against the
release's `SHA256SUMS`, installs it to `~/.exwave/bin` and adds that folder to your PATH.
Run it again to update. `EXWAVE_VERSION=0.5.0` installs a given release,
`EXWAVE_INSTALL=<dir>` another folder, and `EXWAVE_NO_MODIFY_PATH=1` leaves your PATH alone.
No Node.js needed. With Node.js, `npm install -g exwave` or `npx exwave` work too.

The binaries carry no developer signature yet. Downloaded through the scripts that does not matter; a
binary downloaded with a browser may be blocked by macOS (`xattr -d com.apple.quarantine
<file>`) or flagged by Windows SmartScreen. The Linux binaries need glibc: on Alpine, use npm.

## Your game in a few commands

```sh
exwave login                 # once per machine
cd my-game && exwave init    # pick or create the game, writes exwave.toml
exwave status                # what the game uses, and the state of each part
exwave functions new reward  # server-side code in functions/reward/index.ts
exwave assets push           # send the game's big files to Exwave, as a version
exwave server init           # write a Dockerfile for the Linux server build
exwave deploy                # deploy what exwave.toml declares
exwave logs --level error    # follow the game's logs (--since 1h for past lines)
exwave db open               # the database's tables in Nexus (url, connect: psql)
exwave db migrations         # the changes made to its tables, newest first
exwave mcp setup             # connect Claude Code, Cursor and other agents to Exwave
```

`exwave mcp setup` finds the AI agents on this machine and adds the Exwave MCP server
(`https://mcp.exwave.net/mcp`) to the ones you pick, for every project or this one. It writes
only the URL, never a key: each agent signs in the first time. `status`, `remove` and `url`
do the rest; `AGENTS.md` and `CLAUDE.md` are never touched. `exwave init` offers it at the end.

`exwave.toml` sits at the game's root and is committed; it never holds keys:

```toml
game = "hollow-reach"        # the game's slug in Exwave
engine = "unity"             # unity, unreal, godot or other

[functions]
folder = "Backend/Functions" # default: functions

[assets]
folders = ["Art", "Levels"]  # big files, kept in Exwave

[assets.tags]                # what files are: folders, files or patterns
base-game = ["Levels/Main"]
season-2 = ["Levels/Season2"]

[access]                     # which tags players can download, once live
base-game = "players"        # every player
season-2 = ["servers", "season-pass"] # game servers, and players in this group

[database]                   # the game uses a database
mongodb = true               # and it is MongoDB compatible

[player_groups.season-pass]  # a group of players; who is in it stays in Exwave
name = "Season pass"

[player_files.saves]         # a folder of files that each player has
read = "owner"
write = "owner"

[logs]
client_logs = true           # game clients may send logs

[sign_in]
registration = true          # players may create accounts
site_url = "https://bossrush.com"
redirect_urls = ["bossrush://callback"]

[variables.root]             # every function and game server gets these
MAX_PLAYERS = "16"
hidden = ["STATS_KEY"]       # set its value in Nexus: it is never in the file

[variables.ranked]           # a sheet: what it has wins over the sheet it is under
under = "root"
functions = ["reward"]
SEASON = "3"

[envs.dev.sign_in]           # only what is different in dev
site_url = "http://localhost:3000"

[server]
build = "Builds/Server"      # where your engine puts the Linux server build
dockerfile = "Server.Dockerfile"
fleet = "main"               # default: main

[run]                        # the variables your app reads, for exwave run
EXWAVE_PUBLISHABLE_KEY = "publishable_key"
EXWAVE_FUNCTIONS_URL = "functions_url"
DATABASE_URL = "database_url"
```

`[database]`, `[player_groups]`, `[player_files]`, `[logs]`, `[sign_in]` and `[variables]` are
the game's settings. `[envs.<name>.…]` has what is different in one environment.
`exwave deploy` says what they change, asks, and applies them before the functions and the
files. A section that the file leaves out is not touched. A deploy never deletes: what is live
and not in the file is named and stays. `exwave deploy settings --dry-run` only compares. For a
game that you set up in Nexus, `exwave settings pull` writes what it has now to the file. When
an environment follows a Git branch, Nexus shows the sections of the file as read-only.

A deploy stops when a name in `hidden` has no value in Nexus yet. Functions get their variables
again after the upload, so an API key needs write access to the functions too. Game servers get
new variables with their next deployment.

The game comes from `--game`, then `EXWAVE_GAME`, then `game`. Unknown keys are an error that names them. When something is
missing the CLI asks for it in a terminal; with `--json`, `--no-input`, `CI` set or no
terminal it never asks, and fails with the flag to pass instead.

The output uses a few common Unicode symbols (never Nerd Font glyphs) with ASCII
stand-ins where Unicode is not safe, such as the old Windows console or `TERM=linux`.
`EXWAVE_ASCII=1` forces ASCII. Colour follows `NO_COLOR` and `FORCE_COLOR`.

`exwave deploy` runs the parts the file declares: functions, then assets, then the server.
The assets and the server rollout ask first, before anything is deployed. `--yes` skips the
questions, and CI needs it. It never undoes what somebody else changed since your last deploy:
for that, pass `--undo-changes` too. `exwave deploy assets` runs one part, and `--tag v1.4` names the
server image.

## Game files

The first time, one command does everything. It asks for the folder, a tag that says what the
files are, and who can download them, then writes the answers to `exwave.toml`:

```sh
exwave deploy assets
```

The other commands:

```sh
exwave assets add Art Levels               # keep these folders in Exwave
exwave assets tag base-game Levels/Main    # say what files are, in exwave.toml
exwave assets push                         # send new and changed files: a new version
exwave assets push -m "New boss level"     # the same, and say what changed
exwave deploy assets --name 1.4            # say who gets which files, ask, then go live
exwave assets pull                         # on another machine: get the files (or: pull 1.4)
exwave assets ls                           # what changed here (--versions: every version)
```

A push makes nothing live. Players only get a file that is live and has a tag, and `[access]`
must open every tag the file has. All other files stay with your team.

A push sends what changed on this computer as a new version. Without Git, it must be on top of the
newest one: `exwave assets pull` first when a colleague pushed. When both changed the same file, the
push names the file, the version and the author, and asks which one to keep. Without a terminal it
stops, and `--force` keeps yours. Hidden files are left out. `pull` never replaces a file whose
content Exwave does not have.

A build machine makes its folders from scratch. There, pass `--complete` to `exwave assets push`
or `exwave deploy assets`: files that are not in these folders go. An empty folder is an error.

In a Git repository, the number in `exwave-assets.lock` decides. `push` writes it, and you commit it
with your code. `exwave assets pull` gets exactly that version, also after a `git switch`, `git pull`
or `git revert`. When Git reports a conflict in the file, `exwave assets merge` joins both versions.
`exwave assets merge 46` brings another version into the project, such as one made in Nexus.
Exwave does all of the joining; the CLI only reports the numbers and asks when both sides changed
the same file. `exwave assets add` offers to put the folder in `.gitignore`, Unity's `.meta` files too.

`exwave deploy assets` pushes what changed here, then puts the version in `exwave-assets.lock` on top
of what is live. With `CI` set it pushes nothing: it sends only the folders that the build made, so
the machine does not need the others. What somebody made live by hand stays. When the project
changes the same file, the deploy asks, and without a terminal it stops and says how to choose.

On a game server, `exwave assets pull` gets the live files with a key made for game servers. It
needs no `exwave.toml`: set `EXWAVE_API_KEY` and `EXWAVE_GAME`, and run it in the folder where
the files go.

`folder = "Levels"` still works, for one folder: the listed paths then start inside it.

## Game servers

```sh
exwave server init               # Server.Dockerfile for your engine, and [server]
exwave server build              # docker build, to check it
exwave server deploy --tag v1.4  # build, push to Exwave's registry, roll out to the fleet
```

This needs Docker, and a Linux x86-64 server build in the `build` folder. By default each
server is replaced when its session ends; `--immediate` stops running sessions. `--create`
creates the fleet when there is none, with 1 compute unit, 1 spare server and at most 5
servers: it uses credits. `--image <image>` pushes an image you built yourself.

Pushing needs an image credential, which you create in Nexus: the CLI opens the page and runs
`docker login`. In CI, set `EXWAVE_REGISTRY_USERNAME` and `EXWAVE_REGISTRY_PASSWORD`.

## A function

```ts
import { defineFunction, json } from "npm:@exwave-nexus/functions@^0.2";
import { database } from "npm:@exwave-nexus/functions@^0.2/db";

export default defineFunction(async (req, ctx) => {
  const player = ctx.requirePlayer(); // 401 when the call has no player token
  const sql = database();             // the platform's PostgreSQL, app role
  const [wallet] = await sql`update wallets set coins = coins + 10 where player_id = ${player.id} returning coins`;
  ctx.log.info("reward granted", { coins: wallet?.coins });
  return json({ coins: wallet?.coins });
});
```

Coins, items and trades are in `ctx.economy`, which needs no API key:

```ts
const change = await ctx.economy.change({
  take: { gold: 50 },
  give: { "iron-sword": 1 },
  event: { call: "receipt" }, // optional: a function to call once the change is safe
});
```

- The game sends an `Idempotency-Key` header with each tap. The same key counts once, so it
  can send the call again when it gets no answer.
- A refusal such as `not_enough` reaches the game as a 409, unless the function catches it.
- `defineEvent` declares the function that `event.call` names. It runs again until it succeeds,
  for three days. Only the economy can call it.
- It doesn't work in `exwave functions serve` yet.

Called at `https://functions-prod.exwave.net/<platform uuid>/<function>`. Every call
has a 3 s wall-clock limit and 128 MiB of memory.

## Log in and use an environment

An environment is a separate copy of a game's services, such as `dev`, with its own database,
functions, game servers and players. It starts empty and shares the game's plan. Every game has
`production`, which is the game itself.

```sh
exwave login                          # browser approval, once per machine (--no-browser prints the URL)
exwave whoami                         # you, and your organizations with roles
exwave env create dev                 # an empty environment
exwave env list                       # the game's environments, and the one this folder uses
exwave use dev                        # this folder uses dev (.exwave/env.json)
exwave deploy functions --env production   # one command somewhere else
exwave env delete dev                 # deletes it with everything in it; asks first
exwave logout                         # revokes this machine's keys
```

- `exwave login` runs the device flow of the Nexus sign-in, then Nexus creates one CLI
  key per organization you are an owner, admin or member of. The keys go to the OS
  keychain; without one (headless Linux) to `~/.config/exwave/credentials.json`
  (mode 0600), with a warning. They expire after 90 days: run `exwave login` again,
  also after joining a new organization.
- Which environment: `--env <name>`, then `EXWAVE_ENV`, then `exwave use`. When none is chosen:

  | The game has | On your computer | On a build machine (`CI` is set) |
  | --- | --- | --- |
  | production only | production | production |
  | one other environment | that one | stops, and asks for `--env` |
  | several others | asks once, and remembers | stops, and asks for `--env` |

  A name the game doesn't have is an error. Commands that change something first print the game
  and the environment.
- An API key without `platform: read` can't see the environments. With none chosen, the command
  goes to production, and says so before a change.
- Commands about the whole game (`exwave api billing …`, `exwave api platforms delete`) always
  use the game, and refuse `--env dev`.
- Versions of assets belong to the game: every environment has the same ones, and each has its own
  live version. Turn on Asset Storage once, with `exwave assets push --env production`.
- `.exwave/` sits next to `exwave.toml` (or in the folder where you ran `exwave use`),
  is found from sub-folders, and holds a `.gitignore` with `*`, so it never shows up
  in git and your own `.gitignore` is not touched. It never holds secrets.
- `[envs.dev] game = "other-game"` in `exwave.toml` makes `dev` stand for another game.

## Run your app

`[run]` in `exwave.toml` names the variables your app reads. The environment gives the values:
`publishable_key`, `functions_url` and `database_url` (the `app` role of its database).

```sh
exwave run -- npm run dev                                  # with this folder's environment
exwave run --env staging -- ./game
exwave env write --env production --file .env.production   # for Render, Vercel and other tools
```

- `exwave run` replaces variables your shell already sets, with a one-line warning
  each, passes the command's exit code through and forwards Ctrl-C.
- `exwave env write` merges into the file (other lines are kept), lists what it would
  add or change and asks first. `--yes` skips the question; without a terminal and
  without `--yes` it fails.
- CI: set `EXWAVE_API_KEY` (an organization API key with `platform: read`, plus `postgresql: write`
  for a database URL). It takes precedence over `exwave login`.

## Local development

The CLI never starts a server on its own. `--local` gives your app the addresses of the sign-in and
functions servers on this computer; the database stays the environment's. The CLI checks that both
servers answer (500 ms) and warns when they do not, or serve another environment.

```sh
exwave auth serve                     # terminal 1: sign-in with test players, port 4010
exwave functions serve                # terminal 2: your functions, port 9000
exwave run --local -- npm run dev     # terminal 3
```

`exwave auth serve [--port] [--env <name>]` runs `@exwave-nexus/auth-mock` with the ID of the
chosen environment, so tokens, headers and logs match, and prints its publishable key.

## Everything in Nexus

Every operation of the [developer API](https://www.exwave.net/docs/api/) has a command
under `exwave api`. Commands are grouped by service, then by resource, then the action.
The hand-written commands (`login`, `use`, `run`, `env …`, `auth serve`
and `functions …`) stay at the top level.

| Service | Groups |
| --- | --- |
| `exwave api platforms` | list, create, setup, services, connection, deletion, delete, `environments` |
| `exwave api auth` | `settings`, `emails`, `branding` (`logo`), `players`, `groups` (`members`), `providers` (`eos`, `steam`, `meta`), `tokens` (`eos`, `steam`, `meta`) |
| `exwave api postgres` | list, get, create, delete, url, connect, collections, migrations, `objects` (`fields`), `mongodb` (on, off) |
| `exwave api functions` | get, update, overview |
| `exwave api logs` | query, tail, usage, `labels`, `settings`, `push` |
| `exwave api assets` | `versions`, `history`, `deployments`, `game-files`, `storage`, usage; `files`, `uploads` and `rules` are deprecated |
| `exwave api player-files` | cloud saves: `folders`, `uploads`, the files of a player, usage |
| `exwave api game-servers` | `fleets` (`rollouts`), `instances`, `variables`, `variable-sheets`, `images`, `shards` |
| `exwave api byos` | `servers`, `enrollments`, `ssh-enrollments`, runtime, update-window |
| `exwave api exports` | list, create, get, cancel |
| `exwave api billing` | get, credits, `invoices`, `plan`, `overage-cap`, portal, setup |
| `exwave api org` | `business-details`, `cli-logins`, deletion, delete |
| `exwave api me` | get, `cli-logins` |

All of them go to `https://api.exwave.net` (`EXWAVE_API_URL` to override) with your
`exwave login` key or `EXWAVE_API_KEY`. `--help` works at every level.

```sh
exwave api --help                               # the services
exwave api auth --help                              # a service's groups and commands
exwave api auth players --help                      # one group
exwave api game-servers fleets rollouts create --help   # arguments, flags and body fields
exwave api platforms create --name "My game"
exwave api auth players list --search @example.com --all
exwave api auth players lock <player_id>
exwave api postgres url <database_id> --role app --json
exwave api game-servers fleets rollouts create <fleet_id> --oci-image-id <image_id> --expected-revision 3 --expected-active-rollout-id null
exwave api billing invoices pdf <invoice_id> --output invoice.pdf
exwave api logs tail --level error
exwave api GET /v1/platforms/my-game/fleets     # any operation, by path
exwave api platforms.fleets.get <fleet_id>      # or by operationId
exwave api list                                 # every operation and its command
```

- A command is its words, then the operation's path parameters as arguments. The
  game comes from `--game`, `EXWAVE_GAME` or `exwave.toml`, and its environment is chosen as
  for other commands; calls that name no platform (`platforms list`, `org`, `me`) take
  `--org` when you are logged in to several organizations.
- Query parameters and the JSON body's top-level fields are flags (`--oci-image-id`,
  `--compute-units 2`, `--ports '[…]'`; values are converted by the field's type). For
  the whole body: `--data '{…}'`, `--data @body.json` or `--data -`; for nested fields:
  `--set settings.max_players=8`. Raw bodies (a logo, a log push) take `--file`.
- Calls that create something send an `Idempotency-Key` (a new UUID; `--idempotency-key`
  to choose it), so a retry never does the work twice.
- Lists print a table and say when there are more pages: `--cursor <next>`, or `--all`.
- Deleting asks first, or needs `--yes` without a terminal.
- `--json` prints the API's answer as is, and errors as one JSON object on stderr:
  `{"error": {"code", "message", "status", "request_id", "exit_code"}}`.
- The commands come from the API spec bundled in the CLI (`src/generated/operations.ts`,
  built by `pnpm spec:sync`) and the tree in `src/commands-table.ts`. A test fails when an
  operation has no command.

### PostgreSQL and MongoDB compatible

```sh
exwave api postgres connect <database_id>                 # psql as the app role (--role read_only|owner)
exwave api postgres create --mongodb                      # a database that MongoDB drivers can use too
exwave api postgres mongodb on <database_id>              # or turn it on later
exwave api postgres connect <database_id> --mongodb       # mongosh, with the same role and password
exwave api postgres collections <database_id>             # name, documents, size
exwave api postgres mongodb off <database_id>             # only once no collections are left
```

With MongoDB compatible on, the database also answers MongoDB drivers at
`<database>.mongo.eu.exwave.net:27017` (TLS, SCRAM-SHA-256), with the same roles and
passwords as SQL (owner and app read and write, read_only reads). Change streams are
not supported. It works on every plan. Turning it on or off restarts the database
once, which takes a few seconds, so `mongodb on|off` asks first (`--yes` to skip the
question; without a terminal, `--yes` is needed). Off is refused while collections
exist: the CLI says how many and exits with code 6.

`connect` opens `psql`, or `mongosh` with `--mongodb`, when it is on your PATH and you
are in a terminal; otherwise, or with `--print`, it prints the URL (password included).
`exwave api postgres list` shows a MONGODB column (`off`, `installing`, `ready`,
`removing`), and `get`, `--json` and `url` carry the API's `mongodb` fields.

### JSON objects

JSON objects are tables that Exwave manages from the fields you define, in the `exwave`
schema of the game's database. Carry them from a test game to the real one with a file:

```sh
exwave db objects                                          # the objects and their fields
exwave db objects export objects.json --game hollow-reach-test
exwave db objects import objects.json --game hollow-reach  # shows the changes, then asks
```

The file holds definitions only, never players' data. Import adds objects and fields and
updates start values and limits; it never removes anything, and applies everything or
nothing. When a field has another type in that game, or stored values are outside the
file's limits, nothing is imported and the CLI exits with code 6. `--dry-run` only shows
the changes; without a terminal, `--yes` is needed to import. With several databases, add
the database ID after the file.

### Epic Online Services sign-in

Players of a game that uses EOS sign in to Exwave with their EOS Connect ID token. Set
the platform up once (owners and admins; also in Nexus: platform → Auth → Sign-in
methods → Epic Online Services):

```sh
exwave api auth providers eos set --enabled --product-id <product_id> \
  --client-id <client_id> --deployment-id <deployment_id> [--deployment-id <another>]
exwave api auth providers eos get
```

`set` changes only what its flags name; `--client-id` and `--deployment-id` replace the
list and take one ID each (repeat them, 1 to 10). Turning EOS on needs a product ID, a
client ID and a deployment ID; `--disabled` keeps the IDs. Changes apply within 60 s.

To check the setup, exchange an ID token the way the game does (after `EOS_Connect_Login`,
`EOS_Connect_CopyIdToken`):

```sh
exwave api auth tokens eos --game my-game --id-token <jwt>
pbpaste | exwave api auth tokens eos --game my-game --id-token -   # keeps it out of shell history
```

It prints the 15-minute player access token, the player and the token's claims. It calls
Exwave Auth directly (`$EXWAVE_AUTH_URL`, default `https://auth-prod.exwave.net`), not the
developer API, and sends no API key. When the exchange is refused, the CLI prints Exwave's
error code and what to do: `eos_not_enabled`, `invalid_token`, `id_token_expired`,
`client_not_allowed` (shows the token's `aud`), `deployment_not_allowed` (shows `pfpid`
and `pfdid`), `player_locked`, `rate_limited`, `eos_keys_unavailable`, `invalid_request`.

### Steam and Meta Quest sign-in

Both work like EOS sign-in, with one difference: Exwave checks players with a secret of
yours, a Steam Web API key or the Meta app secret. The CLI reads it from stdin only, and
nobody can read it back.

```sh
pbpaste | exwave api auth providers steam set --enabled --app-id 480 --key-kind publisher --key-stdin
pbpaste | exwave api auth providers meta set --enabled --secret-for <app_id>
```

`--key-kind` is `publisher` for a key created in Steamworks and `personal` for one from
steamcommunity.com/dev/apikey. To check the setup, send a proof from your game:

```sh
exwave api auth tokens steam --app-id 480 --ticket <hex>      # GetAuthTicketForWebApi("exwave")
exwave api auth tokens meta --app-id <app_id> --user-id <user_id> --nonce <proof>
```

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Another error |
| 2 | Usage: unknown command or flag, missing argument, ambiguous organization or environment |
| 3 | Not signed in, or the key was refused (401) |
| 4 | Permission denied (403) |
| 5 | Not found (404) |
| 6 | Conflict (409, 412) |
| 7 | The API refused the request as invalid (400, 413, 415, 422) |
| 8 | Rate limited (429) |
| 9 | Exwave unavailable (5xx, or not reachable) |

### Not in the API yet

These Nexus actions have no developer API route yet, so no command: organization API
keys; creating an organization and managing its members; PostgreSQL compute size,
lifecycle, credential rotation, activity and usage; image registry credentials;
uploading a shard version; reading one plan change's status (poll `exwave api billing get`).

## Functions

```sh
npx exwave functions new grant-reward --game <slug>
exwave functions serve                 # Docker; http://localhost:9000/<platform>/grant-reward or /grant-reward
exwave functions deploy                # bundles with edge-runtime 1.80.0, uploads, activates
exwave functions redeploy grant-reward # the same code, with its latest variables
exwave functions logs grant-reward --follow
exwave functions rollback grant-reward # previous version
```

`deploy` builds every function before it sends the first one, so a build that fails changes
nothing. It does not send a function whose live version is the same, and it warns about a
function that is live but no longer in the folder (it never deletes one). `--folder <path>`
chooses the functions folder.

In a GitHub Actions job without `EXWAVE_API_KEY`, `deploy` signs in with the token that GitHub
makes for the job (`permissions: id-token: write`), and `--game` takes the game's ID. To deploy on
every push, see [below](#deploy-on-every-push-to-github).

Import packages with their version: `npm:zod@3.24.1`. A `package.json` also works, but
edge-runtime then packs all of `node_modules` in each function. When that is over the 20 MiB
limit, or when `package.json` does not list a package, `deploy` builds the function without
`package.json`, as `serve` does.

The game comes from `--game`, `EXWAVE_GAME`, `game` in `exwave.toml`
(optional; a slug or UUID). The key
comes from `EXWAVE_API_KEY` (functions: write, logs: read), then your `exwave login`
key for the platform's organization.

`serve` runs the same pinned edge-runtime image as production, with a local main
worker that mirrors the production headers and limits:

- `/<platform id>/<function>` as in production, and `/<function>`.
- `GET /_exwave/health` answers `{ "platformId": "…" }`.
- Player tokens are **verified** with the JWKS of the local mock when it serves this environment
  (reached from the container through `host.docker.internal`; on Linux the CLI adds
  `--add-host host.docker.internal:host-gateway` and `exwave auth serve` also listens on
  the Docker bridge) else of `https://auth-prod.exwave.net`. Keys are refetched when the mock
  restarts. No token is an anonymous call; a bad token answers 401, as in production.
  `--player <id>` fakes a player for calls without a token (never verified).
- `EXWAVE_PLATFORM_ID` is the environment's ID, and `EXWAVE_DATABASE_URL` its database (the
  `app` role) when `[run]` has a `database_url`. `.env.local`
  gives functions their variables and can set `EXWAVE_DATABASE_URL` itself.

## Deploy on every push to GitHub

Each environment can follow one branch. For example, `dev` follows `dev` and production follows
`main`: a push to `dev` changes only the dev environment, and a merge into `main` is a release.

```sh
exwave ci setup      # asks which branch each environment follows, and writes the workflow file
exwave ci status     # the repository, the branches and the last deploys
exwave ci resume     # start deploys again after a rollback
exwave ci remove     # disconnect the repository and delete the workflow file
```

`setup` saves the branches in Exwave and writes `.github/workflows/exwave-<game>.yml`. Commit it
and push it to every branch that an environment follows. There is no key to put on GitHub: GitHub
signs a message that says where the run comes from, and Exwave compares it with the saved
branches. Everyone who can push to production's branch can change production, so protect that
branch on GitHub. Only an owner or an admin who is signed in can connect a repository.

A run deploys the functions and the files of `exwave.toml`, never the game server. It builds and
compares everything before the first change. When it fails halfway, start it again: it finishes
the job. A branch that no environment follows deploys nothing, and its run is green.

- **Your computer.** When an environment follows a branch, `exwave deploy` works from that branch
  only. From another one it stops and names the branch to merge into. `exwave deploy server` still
  works from any branch.
- **Rollback.** A rollback of the functions pauses the environment's deploys, so that the next push
  does not bring the bug back. A rollback of the files in Nexus pauses nothing: those files stay as
  they are, and the next push deploys the others.
- **Git LFS.** The run does not download LFS files. It takes them from the version in
  `exwave-assets.lock`, and stops when that version has other files. Run `exwave assets push`
  and commit the lock file with your change.

`exwave functions ci` was the older command, for the functions of one branch. Run
`exwave ci setup` once to replace its workflow file: your install and build commands are kept.

## Contracts

The CLI calls the developer API, specified in
[exwave-nexus/exwave-api](https://github.com/exwave-nexus/exwave-api) and published at
[exwave.net/docs/api](https://www.exwave.net/docs/api/). `exwave-functions/runtime-contract.md`
specifies the headers and env a function receives. The device sign-in runs on the
Nexus auth (`EXWAVE_NEXUS_AUTH_URL`) and its approval page on Nexus (`EXWAVE_NEXUS_URL`).

To pick up new operations: `pnpm spec:sync` (the spec published at
exwave.net/docs/api/openapi.json, or a path to a local `bun run merge` of exwave-api),
then give each new operation a command in `packages/cli/src/commands-table.ts`.

`exwave` on npm is a one-line wrapper around `@exwave-nexus/cli`
(`packages/exwave`), so `npx exwave` works. Release both with the same version.

## Development

```sh
pnpm install
pnpm typecheck && pnpm test && pnpm build
deno check packages/cli/runtime/main/index.ts
```

### Releasing

Bump `version` in `packages/cli/package.json` and in `packages/exwave/package.json` (and its
`workspace:` dependency; also `packages/functions` if it changed), run `pnpm install`, and
merge to `main`. Then, from that commit:

```sh
pnpm release            # or: bun run release; add --dry-run to only run the checks
```

`scripts/release.mjs` checks the versions and pushes the `vX.Y.Z` tag. The tag runs
`.github/workflows/release.yml`, which tests, publishes the standalone binaries (with
`SHA256SUMS` and `install/install.sh` / `install/install.ps1`) as that tag's GitHub release,
then publishes to npm in order: `@exwave-nexus/functions` (if its version is new),
`@exwave-nexus/cli`, and `exwave` once that cli version is visible. If a job fails, rerun the
failed jobs: versions already on npm are skipped.

There is no npm token. Each package trusts this repository's `release.yml` and its `npm`
environment, which only `v*` tags can use ([trusted publishing](https://docs.npmjs.com/trusted-publishers)).
For a new package, publish its first version by hand, then:

```sh
npm trust github <package> --repo exwave-nexus/exwave-cli --file release.yml --env npm --allow-publish
```

Its next version must be published within 2 days, or npm drops the setup.

To build the binaries locally (Bun cross-compiles every target from any OS):

```sh
bun run build:binaries                                  # all six, plus SHA256SUMS, in dist-bin/
bun scripts/build-binaries.mjs --target darwin-arm64    # just one
```

A binary embeds the starter template and the local Functions runtime, written to a
per-version cache folder on first use (`~/.cache/exwave`, `~/Library/Caches/exwave` or
`%LOCALAPPDATA%\exwave\cache`), and the `@napi-rs/keyring` native module of its own
platform, downloaded from npm and checked against `pnpm-lock.yaml`.
