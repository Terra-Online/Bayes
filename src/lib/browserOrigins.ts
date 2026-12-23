import { LOOPBACK_HOSTNAMES } from "./isLocalBackendUrl";

const BROWSER_PROTOCOLS = ["http:", "https:"];

// These viewers may submit feedback but must not enter the login/callback allowlist.
export function isWorldFeedbackOrigin(origin: string): boolean {
  return origin === "https://world.opendfieldmap.org" || origin === "https://world.oem.re";
}

export const DEFAULT_FRONTEND_ORIGINS = [
  "https://opendfieldmap.org",
  "https://www.opendfieldmap.org",
  "https://beta.opendfieldmap.org",
  "https://satellite.opendfieldmap.org",
  "https://opendfieldmap.cn",
  "https://www.opendfieldmap.cn",
  "https://beta.opendfieldmap.cn",
  "https://satellite.opendfieldmap.cn",
];

// Better Auth also validates callbacks without an incoming browser Origin header.
export const LOCAL_BROWSER_ORIGIN_PATTERNS = BROWSER_PROTOCOLS.flatMap((protocol) =>
  LOOPBACK_HOSTNAMES.flatMap((hostname) => {
    const origin = `${protocol}//${hostname}`;
    return [origin, `${origin}:*`];
  }),
);

export function isLocalBrowserOrigin(origin: string): boolean {
  if (!URL.canParse(origin)) {
    return false;
  }
  const url = new URL(origin);
  return (
    url.origin === origin &&
    BROWSER_PROTOCOLS.includes(url.protocol) &&
    LOOPBACK_HOSTNAMES.includes(url.hostname)
  );
}

export function parseOriginList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}
