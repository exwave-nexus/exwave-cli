// Stands in for Exwave's sign-in and developer API in test-binary.sh: approves every device
// login at once. Writes its address to the file named by the first argument.
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

const KEY = "exn_cli_test";
const organization = { id: "org-test", slug: "test-studio", name: "Test studio" };
const user = { id: "u1", email: "keychain-test@example.com" };
const answers = {
  "POST /auth/device/code": { device_code: "device", user_code: "TEST-CODE", expires_in: 60, interval: 1 },
  "POST /auth/device/token": { access_token: "session" },
  "POST /v1/cli/login": { user, organizations: [{ ...organization, role: "owner", key_id: "k1", key: KEY, expires_at: "2999-01-01T00:00:00Z" }] },
  "GET /v1/me": { kind: "user", user, organization, role: "owner", permissions: {} },
  "DELETE /v1/cli/login": null,
};

const server = createServer((req, res) => {
  const route = `${req.method} ${new URL(req.url, "http://x").pathname}`;
  // /v1/me proves that the CLI read the key back from where it stored it.
  const allowed = route !== "GET /v1/me" || req.headers.authorization === `Bearer ${KEY}`;
  const answer = answers[route];
  req.resume().on("end", () => {
    if (answer === undefined) return res.writeHead(404).end();
    if (!allowed) return res.writeHead(401).end();
    if (answer === null) return res.writeHead(204).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
});
server.listen(0, "127.0.0.1", () => writeFileSync(process.argv[2], `http://127.0.0.1:${server.address().port}`));
