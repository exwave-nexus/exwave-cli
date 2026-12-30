#!/usr/bin/env node
// Starts a release: `pnpm release` or `bun run release`.
// Checks the versions and that this commit is merged, then pushes the tag vX.Y.Z.
// The tag runs .github/workflows/release.yml, which tests, builds and publishes the
// GitHub release and the npm packages. Pass --dry-run to only run the checks.
import { execFileSync } from "node:child_process";
import { checkVersions, fail, isPublished, root } from "./npm-packages.mjs";

const dryRun = process.argv.includes("--dry-run");
const git = (...args) => execFileSync("git", args, { cwd: root }).toString().trim();

const { cli, exwave } = checkVersions();
const tag = `v${cli.version}`;

const status = git("status", "--porcelain");
if (status && !dryRun) fail(`the working tree has uncommitted changes:\n${status}`);

// A detached HEAD is fine (exwave-cli is a submodule of the superproject), but the
// commit must already be on origin/main.
git("fetch", "--quiet", "--tags", "origin", "main");
try {
  execFileSync("git", ["merge-base", "--is-ancestor", "HEAD", "origin/main"], { cwd: root });
} catch {
  const problem = `this checkout (${git("rev-parse", "--short", "HEAD")}) is not on origin/main. Release only merged code: git fetch && git checkout origin/main`;
  if (!dryRun) fail(problem);
  console.log(`\nNote: ${problem}`);
}
if (git("rev-parse", "HEAD") !== git("rev-parse", "origin/main")) {
  console.log(`\nNote: ${git("rev-parse", "--short", "HEAD")} is not the latest commit of origin/main.`);
}

if (git("tag", "--list", tag)) {
  fail(`the tag ${tag} already exists. Bump the versions, or if its release failed, rerun the failed jobs of that run on GitHub.`);
}
for (const { name, version } of [cli, exwave]) {
  if (await isPublished(name, version)) fail(`${name}@${version} is already on npm. Bump the versions first.`);
}

if (dryRun) {
  console.log(`\nDry run: would push the tag ${tag}.`);
} else {
  git("tag", "-a", tag, "-m", `Release ${cli.version}`);
  execFileSync("git", ["push", "origin", tag], { cwd: root, stdio: "inherit" });
  console.log(`\nPushed ${tag}. Follow the release: https://github.com/exwave-nexus/exwave-cli/actions/workflows/release.yml`);
}
