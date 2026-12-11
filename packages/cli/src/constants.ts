/** The edge-runtime release Exwave runs. Bundles must be built with the same version. */
export const EDGE_RUNTIME_VERSION = "1.80.0";
export const EDGE_RUNTIME_IMAGE = `ghcr.io/supabase/edge-runtime:v${EDGE_RUNTIME_VERSION}`;

/** Every service's developer API: Nexus, Functions, Logs, Auth, Asset Storage. */
export const DEFAULT_API_URL = "https://api.exwave.net";
/** Where players' games call functions (not part of the developer API). */
export const DEFAULT_FUNCTIONS_INVOKE_URL = "https://functions-prod.exwave.net";

export const FUNCTION_NAME = /^[a-z][a-z0-9-]{0,62}$/;
export const SECRET_KEY = /^[A-Z][A-Z0-9_]{0,127}$/;
export const RESERVED_SECRET_PREFIX = "EXWAVE_";
export const MAX_BUNDLE_BYTES = 20 * 1024 * 1024;
export const MAX_SECRET_BYTES = 32 * 1024;
export const SOURCE_VERSION_MAX = 200;

export const DEFAULT_NEXUS_URL = "https://nexus.exwave.net";
/** Better Auth for Nexus users (device flow). */
export const DEFAULT_NEXUS_AUTH_URL = "https://auth-prod.exwave.net/nexus/auth";
/** Exwave Auth for players: publishable keys and the JWKS that signs player tokens. */
export const DEFAULT_AUTH_ORIGIN = "https://auth-prod.exwave.net";
export const CLI_CLIENT_ID = "exwave-cli";

export const DEFAULT_AUTH_MOCK_PORT = 4010;
export const DEFAULT_FUNCTIONS_PORT = 9000;
/** How long the CLI waits for a local auth mock or `functions serve` to answer. */
export const LOCAL_CHECK_TIMEOUT_MS = 500;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const VARIABLE_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
