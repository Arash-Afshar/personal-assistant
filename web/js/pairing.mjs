/**
 * Pairing payload parsing + device-token helpers.
 */

export function normalizeToken(raw) {
  let value = String(raw || "").trim();
  if (
    (value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value.replace(/[\u2010-\u2015\u2212]/g, "-");
}

/**
 * Pull a device token from the landing URL (Host QR uses `#pair=<token>`).
 * Clears the sensitive fragment/query from the address bar when found.
 */
export function consumePairTokenFromLocation(loc = window.location) {
  let token = "";
  try {
    const hash = String(loc.hash || "").replace(/^#/, "");
    if (hash) {
      const hp = new URLSearchParams(hash.includes("=") ? hash : `pair=${hash}`);
      token = normalizeToken(hp.get("pair") || hp.get("token") || "");
    }
    if (!token) {
      const qp = new URLSearchParams(loc.search || "");
      token = normalizeToken(qp.get("pair") || qp.get("token") || "");
    }
  } catch {
    return "";
  }
  if (!token) return "";
  try {
    const clean = `${loc.pathname || "/"}${loc.search || ""}`.replace(
      /([?&])(pair|token)=[^&]*/g,
      "$1",
    ).replace(/[?&]$/, "").replace(/\?&/, "?");
    history.replaceState(null, "", clean || loc.pathname || "/");
  } catch {
    // ignore history errors
  }
  return token;
}

export function parsePairingPayload(text, fallbackUrl = "") {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{")) {
    try {
      const object = JSON.parse(trimmed);
      const url = String(object.url || "").trim();
      const token = normalizeToken(object.token || "");
      if (url && token) return { url, token };
      if (token) return { url: fallbackUrl || url, token };
    } catch {
      return null;
    }
  }

  if (trimmed.startsWith("pa:")) {
    try {
      const parsed = new URL(trimmed);
      const url = parsed.searchParams.get("url") || "";
      const token = normalizeToken(parsed.searchParams.get("token") || "");
      if (url && token) return { url, token };
      if (token) return { url: fallbackUrl || url, token };
    } catch {
      return null;
    }
  }

  return null;
}

/** Accept pairing JSON, pa: URL, or the bare device token. */
export function resolveCredentials({ paste = "", server = "", token = "", origin = "" } = {}) {
  const fromPaste = parsePairingPayload(paste, origin);
  if (fromPaste?.token) {
    return {
      url: (fromPaste.url || origin || server).trim(),
      token: fromPaste.token,
    };
  }
  const bare = normalizeToken(paste);
  if (bare && !bare.includes("{") && bare.length >= 20 && !/\s/.test(bare)) {
    return { url: (origin || server).trim(), token: bare };
  }
  return {
    url: String(server || origin || "").trim(),
    token: normalizeToken(token),
  };
}
