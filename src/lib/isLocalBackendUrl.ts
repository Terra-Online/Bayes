export const LOOPBACK_HOSTNAMES: readonly string[] = ["localhost", "127.0.0.1"];

export function isLocalBackendUrl(raw: string | undefined): boolean {
  if (!raw || raw.trim().length === 0) {
    return false;
  }

  try {
    const url = new URL(raw.trim());
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      LOOPBACK_HOSTNAMES.includes(url.hostname)
    );
  } catch {
    return false;
  }
}
