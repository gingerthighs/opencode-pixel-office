import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  port: number;
  host: string;
  token?: string;
  /** host names accepted without a token besides loopback and IP addresses */
  allowedHosts: string[];
  /** write event samples to the opencode log dir (contains snippets of prompts and commands) */
  debug: boolean;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

const list = (v: unknown): string[] | undefined => {
  if (Array.isArray(v)) return v.map(String).map((s) => s.trim()).filter(Boolean);
  const s = str(v);
  return s ? s.split(",").map((x) => x.trim()).filter(Boolean) : undefined;
};

const flag = (v: unknown): boolean | undefined => {
  if (typeof v === "boolean") return v;
  const s = str(v)?.toLowerCase();
  return s === undefined ? undefined : ["1", "true", "yes", "on"].includes(s);
};

/** opencode's config dir on every OS: $XDG_CONFIG_HOME/opencode, else ~/.config/opencode */
export function opencodeConfigDir(env: Record<string, string | undefined> = process.env): string {
  return join(str(env.XDG_CONFIG_HOME) ?? join(homedir(), ".config"), "opencode");
}

export const CONFIG_FILE = "pixel-office.json";

/**
 * `<config dir>/pixel-office.json` — written by the installer. A missing file is fine; a broken one is
 * reported to `onError` and otherwise treated as empty.
 */
export function readConfigFile(
  env: Record<string, string | undefined> = process.env,
  onError: (message: string) => void = () => {},
): Record<string, unknown> {
  const path = join(opencodeConfigDir(env), CONFIG_FILE);
  try {
    // Notepad and Windows PowerShell save UTF-8 with a BOM, which JSON.parse rejects
    const parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    onError(`${path} must contain a JSON object – its settings are ignored.`);
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") onError(`${path} cannot be read – its settings are ignored: ${String(err)}`);
  }
  return {};
}

const validPort = (v: unknown): number | undefined => {
  const port = typeof v === "string" || typeof v === "number" ? Number(v) : NaN;
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
};

/**
 * Precedence: env vars > plugin options from opencode.json (`["opencode-pixel-office", { port, host, token }]`)
 * > pixel-office.json > defaults. The file exists because env vars set after opencode's background
 * service started never reach it.
 */
export function loadConfig(
  opts: Record<string, unknown> = {},
  env: Record<string, string | undefined> = process.env,
  file: Record<string, unknown> = readConfigFile(env),
): Config {
  return {
    port: validPort(env.PIXEL_OFFICE_PORT) ?? validPort(opts.port) ?? validPort(file.port) ?? 4777,
    host: str(env.PIXEL_OFFICE_HOST) ?? str(opts.host) ?? str(file.host) ?? "127.0.0.1",
    token: str(env.PIXEL_OFFICE_TOKEN) ?? str(opts.token) ?? str(file.token),
    allowedHosts: list(env.PIXEL_OFFICE_ALLOWED_HOSTS) ?? list(opts.allowedHosts) ?? list(file.allowedHosts) ?? [],
    debug: flag(env.PIXEL_OFFICE_DEBUG) ?? flag(opts.debug) ?? flag(file.debug) ?? false,
  };
}
