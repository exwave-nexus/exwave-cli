# exwave-cli

Developer tooling for Exwave. Today it covers **Exwave Functions**: server-side
TypeScript that runs next to a platform's PostgreSQL database, with the calling
player already verified.

| Path | Published as | What it is |
| --- | --- | --- |
| `packages/functions` | `@exwave-nexus/functions` | `defineFunction`, `ctx` (`player`, `log`, `env`, ids), `json`, `HttpError`, and `database()` from `@exwave-nexus/functions/db` |
| `packages/cli` | `@exwave-nexus/cli` (bin `exwave`) | `exwave functions new / serve / deploy / list / deployments / rollback / delete / secrets / logs` |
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

## The CLI

```sh
npx exwave functions new grant-reward --platform <uuid>
exwave functions serve                 # Docker; http://localhost:9000/grant-reward
export EXWAVE_API_KEY=exn_…            # functions: write (+ logs: read for logs)
exwave functions secrets set STEAM_WEB_API_KEY=…
exwave functions deploy                # bundles with edge-runtime 1.80.0, uploads, activates
exwave functions logs grant-reward --follow
exwave functions rollback grant-reward # previous version
```

`serve` runs the same pinned edge-runtime image as production, with a local main
worker that mirrors the production headers and limits. It decodes player tokens
**without verifying them**, so never expose it.

## Contracts

The APIs this repo talks to are specified in the Exwave project files:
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
