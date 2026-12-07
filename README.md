# exwave-cli

Developer tooling for Exwave: **environments** (the Exwave values a command needs,
from Nexus, without copying keys or URLs by hand) and **Exwave Functions** (server-side
TypeScript that runs next to a platform's PostgreSQL database, with the calling
player already verified).

| Path | Published as | What it is |
| --- | --- | --- |
| `packages/functions` | `@exwave-nexus/functions` | `defineFunction`, `ctx` (`player`, `log`, `env`, ids), `json`, `HttpError`, and `database()` from `@exwave-nexus/functions/db` |
| `packages/cli` | `@exwave-nexus/cli` (bin `exwave`) | `exwave login / logout / whoami`, `exwave env list / show / write`, `exwave use`, `exwave run`, `exwave auth serve`, `exwave functions new / serve / deploy / list / deployments / rollback / delete / secrets / logs` |
| `templates/starter` | bundled in the CLI | What `exwave functions new` creates in an empty folder |

## A function

```ts
import { defineFunction, json } from "npm:@exwave-nexus/functions@^0.1";
import { database } from "npm:@exwave-nexus/functions@^0.1/db";

export default defineFunction(async (req, ctx) => {
  const player = ctx.requirePlayer(); // 401 when the call has no player token
  const sql = database();             // the platform's PostgreSQL, app role
  const [wallet] = await sql`update wallets set coins = coins + 10 where player_id = ${player.id} returning coins`;
  ctx.log.info("reward granted", { coins: wallet?.coins });
  return json({ coins: wallet?.coins });
});
```

Called at `https://functions-prod.exwave.net/<platform uuid>/<function>`. Every call
has a 3 s wall-clock limit and 128 MiB of memory.

## Log in and use an environment

An environment is a named list of references to Exwave resources (publishable key,
functions URL, PostgreSQL URL), managed in Nexus. The CLI asks Nexus for the values.

```sh
exwave login                          # browser approval, once per machine (--no-browser prints the URL)
exwave whoami                         # you, and your organizations with roles
exwave env list                       # usable or not, defaults, and the one this project uses
exwave env show dev                   # references, no values
exwave use dev                        # this project uses "dev" (.exwave/env.json)
exwave run -- npm run dev             # the command gets the env's variables
exwave run --env staging -- ./game
exwave env write --env production --file .env.production   # for Render, Vercel and other tools
exwave logout                         # revokes this machine's keys
```

- `exwave login` runs the device flow of the Nexus sign-in, then Nexus creates one CLI
  key per organization you are an owner, admin or member of. The keys go to the OS
  keychain; without one (headless Linux) to `~/.config/exwave/credentials.json`
  (mode 0600), with a warning. They expire after 90 days: run `exwave login` again,
  also after joining a new organization.
- Which env: `--env <name>`, then `EXWAVE_ENV`, then `.exwave/env.json` (written by
  `exwave use`), then your personal default, then the org default. A name finds your
  personal env first, then the org env. When several organizations match, the CLI
  asks, or fails with the candidates when it cannot ask (CI); `--org <slug>` settles it.
- `.exwave/` sits next to `exwave.json` (or in the folder where you ran `exwave use`),
  is found from sub-folders, and holds a `.gitignore` with `*`, so it never shows up
  in git and your own `.gitignore` is not touched. It never holds secrets.
- `exwave run` replaces variables your shell already sets, with a one-line warning
  each, passes the command's exit code through and forwards Ctrl-C.
- `exwave env write` merges into the file (other lines are kept), lists what it would
  add or change and asks first. `--yes` skips the question; without a terminal and
  without `--yes` it fails.
- CI: set `EXWAVE_API_KEY` (an organization API key with `environments: read`, plus
  `platform: read` and `postgresql: read` or `write` for the references). It takes
  precedence over `exwave login` and sees org envs only.

## Local development

The CLI never starts a server on its own. An env can point auth at the local mock and
functions at the local `serve`; `run`, `env write` and `functions serve` then check
them (500 ms) and warn when they do not answer, or serve another platform.

```sh
exwave auth serve                     # terminal 1: auth mock for the env's platform (port from the env, else 4010)
exwave functions serve                # terminal 2: functions for the env's platform (port from the env, else 9000)
exwave run -- npm run dev             # terminal 3
```

`exwave auth serve [--port] [--platform <slug|uuid>]` runs `@exwave-nexus/auth-mock`
with the platform of the env's local publishable key reference (the real platform ID,
so tokens, headers and logs match production) and prints its publishable key.

## Functions

```sh
npx exwave functions new grant-reward --platform <slug or uuid>
exwave functions serve                 # Docker; http://localhost:9000/<platform>/grant-reward or /grant-reward
exwave functions secrets set STEAM_WEB_API_KEY=…
exwave functions deploy                # bundles with edge-runtime 1.80.0, uploads, activates
exwave functions logs grant-reward --follow
exwave functions rollback grant-reward # previous version
```

The platform comes from `--platform`, `EXWAVE_PLATFORM`, `platform` in `exwave.json`
(optional; a slug or UUID), then the selected env's functions URL references. The key
comes from `EXWAVE_API_KEY` (functions: write, logs: read), then your `exwave login`
key for the platform's organization.

`serve` runs the same pinned edge-runtime image as production, with a local main
worker that mirrors the production headers and limits:

- `/<platform id>/<function>` as in production, and `/<function>`.
- `GET /_exwave/health` answers `{ "platformId": "…" }`.
- Player tokens are **verified** with the JWKS of the env's auth: the local mock
  (reached from the container through `host.docker.internal`; on Linux the CLI adds
  `--add-host host.docker.internal:host-gateway` and `exwave auth serve` also listens on
  the Docker bridge) or `https://auth-prod.exwave.net`. Without an env, the mock on
  port 4010 is used when it serves the platform. Keys are refetched when the mock
  restarts. No token is an anonymous call; a bad token answers 401, as in production.
  `--player <id>` fakes a player for calls without a token (never verified).
- `EXWAVE_PLATFORM_ID` is the env's platform, and `EXWAVE_DATABASE_URL` the env's
  PostgreSQL reference for it (the `app` role when there are several). `.env.local`
  still provides function secrets and can set `EXWAVE_DATABASE_URL` itself.

## Contracts

The APIs this repo talks to are specified in the Exwave project files: the Nexus CLI
API (`/api/cli/v1`, in the CLI environments plan),
`exwave-functions/deploy-api.md` (management API), `exwave-functions/runtime-contract.md`
(headers and env a function receives) and `exwave-logs/api.md` (logs query and tail).

`exwave` on npm is a one-line wrapper around `@exwave-nexus/cli`
(`packages/exwave`), so `npx exwave` works. Release both with the same version.

## Development

```sh
pnpm install
pnpm typecheck && pnpm test && pnpm build
deno check packages/cli/runtime/main/index.ts
```

Releasing a version: bump `version` in `packages/cli/package.json` and in
`packages/exwave/package.json` (and its `workspace:` dependency; also
`packages/functions` if it changed), commit, then:

```sh
pnpm release            # or: bun run release; add --dry-run to try it
```

`scripts/release.mjs` checks the versions match, runs typecheck, tests and build, then
publishes to registry.npmjs.org in order: `@exwave-nexus/functions` (if its version is
new), `@exwave-nexus/cli`, and `exwave` only once that cli version is visible on npm.
It forces the public registry for the `@exwave-nexus` scope too, because a scope
registry in `~/.npmrc` (e.g. GitHub Packages) wins over a plain `--registry`.
