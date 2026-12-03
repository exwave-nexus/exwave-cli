#!/usr/bin/env node
import { main } from "./cli.js";

main(process.argv.slice(2), process.cwd(), process.env).then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  },
);
