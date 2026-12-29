import type { Operation } from "../operations.js";

// Until the bundled spec has these operations (docs/asset-versions.md in exwave-asset-storage).
const op = (id: string, method: Operation["method"], path: string, more: Partial<Operation> = {}): Operation => ({
  id,
  method,
  path: `/v1/platforms/{platform}/assets${path}`,
  pathParams: ["platform", ...(path.includes("{version}") ? ["version"] : [])].map((name) => ({ name })),
  query: [],
  headers: [],
  responseTypes: ["application/json"],
  ...more,
});
const once = { headers: [{ name: "Idempotency-Key" }] };

export const OPS = {
  uploads: op("sign_asset_content_uploads", "POST", "/contents/uploads"),
  complete: op("complete_asset_contents", "POST", "/contents/complete"),
  downloads: op("sign_asset_content_downloads", "POST", "/contents/downloads"),
  createVersion: op("create_asset_version", "POST", "/versions", once),
  versions: op("list_asset_versions", "GET", "/versions"),
  version: op("get_asset_version", "GET", "/versions/{version}"),
  versionFiles: op("list_asset_version_files", "GET", "/versions/{version}/files"),
  gameFiles: op("list_game_files", "GET", "/game-files"),
  gameDownloads: op("sign_game_file_downloads", "POST", "/game-files/downloads"),
  preview: op("preview_asset_deployment", "POST", "/deployments/preview"),
  deploy: op("create_asset_deployment", "POST", "/deployments", once),
};
