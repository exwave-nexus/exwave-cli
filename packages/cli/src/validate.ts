import { FUNCTION_NAME, MAX_SECRET_BYTES, RESERVED_SECRET_PREFIX, SECRET_KEY } from "./constants.js";
import { CliError } from "./errors.js";

export function assertFunctionName(name: string): void {
  if (!FUNCTION_NAME.test(name)) {
    throw new CliError(
      `Invalid function name "${name}". Use lowercase letters, digits and dashes, starting with a letter (at most 63 characters).`,
    );
  }
}

export function assertSecretKey(key: string): void {
  if (!SECRET_KEY.test(key)) {
    throw new CliError(
      `Invalid secret name "${key}". Use uppercase letters, digits and underscores, starting with a letter (at most 128 characters).`,
    );
  }
  if (key.startsWith(RESERVED_SECRET_PREFIX)) {
    throw new CliError(`Secret names starting with ${RESERVED_SECRET_PREFIX} are reserved for Exwave.`);
  }
}

export function assertSecretValue(key: string, value: string): void {
  if (Buffer.byteLength(value, "utf8") > MAX_SECRET_BYTES) {
    throw new CliError(`Secret ${key} is larger than 32 KiB.`);
  }
}

/** Parses KEY=VALUE pairs and dotenv files (no interpolation, optional quotes, # comments). */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const withoutExport = line.startsWith("export ") ? line.slice(7) : line;
    const eq = withoutExport.indexOf("=");
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    let value = withoutExport.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\"/g, '"');
    } else {
      const hash = value.indexOf(" #");
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[key] = value;
  }
  return out;
}
