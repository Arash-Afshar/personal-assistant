/**
 * Agent session cwd validation — JS mirror of pa-plugin-api (defense in depth on the sidecar).
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SEGMENTS_JSON = join(
  __dirname,
  "../../crates/pa-plugin-api/sensitive_home_segments.json",
);

/** Shared contract with crates/pa-plugin-api/sensitive_home_segments.json */
export const SENSITIVE_HOME_SEGMENTS = JSON.parse(readFileSync(SEGMENTS_JSON, "utf8"));

function homeDir() {
  return process.env.HOME || homedir() || "";
}

function paCoreCwd(home) {
  for (const key of ["PA_REPO_ROOT", "PA_CORE_CWD", "PA_CORE_ROOT"]) {
    const fromEnv = String(process.env[key] || "").trim();
    if (fromEnv) return fromEnv;
  }
  return home ? join(home, "repos", "pa-core") : "";
}

function pathUnderPrefix(path, prefix) {
  if (!prefix) return false;
  if (path === prefix) return true;
  const base = prefix.endsWith(sep) ? prefix : `${prefix}${sep}`;
  return path.startsWith(base);
}

function sensitivePrefixes(home) {
  return SENSITIVE_HOME_SEGMENTS.map((seg) => join(home, ...seg.split("/")));
}

const LEGACY_PA_PRODUCT_SUBDIRS = [
  "miniapp",
  "agent-runtime",
  "web",
  "scripts",
  "host",
  "packages",
  "ios",
];

/** Never open Cursor agents under discontinued PA product trees (tax/etc. under archive OK). */
export function sanitizeAgentCwd(cwd, { home = homeDir(), paCore = paCoreCwd(home) } = {}) {
  const raw = String(cwd || "").trim();
  if (!raw || !home) return raw || paCore;
  const legacy = join(home, "repos", "pa");
  const archived = join(home, "repos", "pa-legacy-archived");
  let remap = raw === legacy
    || raw.startsWith(`${legacy}${sep}`)
    || raw === archived;
  if (!remap) {
    for (const sub of LEGACY_PA_PRODUCT_SUBDIRS) {
      const p = join(archived, sub);
      if (raw === p || raw.startsWith(`${p}${sep}`)) {
        remap = true;
        break;
      }
    }
  }
  if (remap) return paCore;
  return raw;
}

/**
 * @returns {string|null} normalized cwd, or null with reason in second tuple element when invalid
 */
export function validateAgentCwd(
  cwd,
  { home = homeDir(), paCore = paCoreCwd(home) } = {},
) {
  const sanitized = sanitizeAgentCwd(cwd, { home, paCore });
  if (!sanitized) {
    return { ok: false, error: "cwd is required" };
  }
  if (!isAbsolute(sanitized)) {
    return { ok: false, error: "cwd must be an absolute path" };
  }
  if (sanitized.split(sep).includes("..")) {
    return { ok: false, error: "cwd must not contain '..'" };
  }

  const path = resolve(sanitized);
  const underHome = pathUnderPrefix(path, home);
  const underCore = pathUnderPrefix(path, paCore);
  if (!underHome && !underCore) {
    return {
      ok: false,
      error: "cwd must be under your home directory (or the PA checkout)",
    };
  }

  if (home) {
    for (const sens of sensitivePrefixes(home)) {
      if (path === sens || pathUnderPrefix(path, sens)) {
        return {
          ok: false,
          error: "cwd points at a sensitive directory that agents may not use",
        };
      }
    }
  }

  if (existsSync(path)) {
    try {
      const canon = realpathSync(path);
      if (home) {
        for (const sens of sensitivePrefixes(home)) {
          let sensCanon = sens;
          try {
            if (existsSync(sens)) sensCanon = realpathSync(sens);
          } catch {
            // lexical check above is enough when missing
          }
          if (canon === sensCanon || pathUnderPrefix(canon, sensCanon)) {
            return {
              ok: false,
              error: "cwd points at a sensitive directory that agents may not use",
            };
          }
        }
        if (!pathUnderPrefix(canon, home) && !pathUnderPrefix(canon, paCore)) {
          return { ok: false, error: "path must be under your home directory" };
        }
      }
      return { ok: true, cwd: canon };
    } catch {
      return { ok: false, error: `cannot resolve cwd: ${path}` };
    }
  }

  return { ok: true, cwd: path };
}

export function acceptAgentCwd(cwd, opts) {
  const result = validateAgentCwd(cwd, opts);
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.cwd;
}