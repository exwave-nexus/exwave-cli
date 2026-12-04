# Exwave Functions project

Server-side code for your game, run by Exwave next to your PostgreSQL database.

```sh
exwave functions new grant-reward   # functions/grant-reward/index.ts
exwave functions serve              # http://localhost:9000/<function> (needs Docker)
export EXWAVE_API_KEY=exn_…         # functions: write, logs: read
exwave functions deploy             # all functions
exwave functions logs grant-reward --follow
```

Set `platform` in `exwave.json` to your platform's UUID (shown in Nexus).
