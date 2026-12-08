# Exwave Functions project

Server-side code for your game, run by Exwave next to your PostgreSQL database.

```sh
exwave login                        # once per machine
exwave use dev                      # the Nexus environment this project uses
exwave functions new grant-reward   # functions/grant-reward/index.ts
exwave functions serve              # http://localhost:9000/<platform>/<function> (needs Docker)
exwave functions deploy             # all functions
exwave functions logs grant-reward --follow
```

The platform comes from `--platform`, `EXWAVE_PLATFORM`, `platform` in `exwave.json`
(a slug or UUID), or the functions URL of your environment. In CI, use an organization
API key instead of `exwave login`: `export EXWAVE_API_KEY=exn_…` (functions: write,
logs: read).
