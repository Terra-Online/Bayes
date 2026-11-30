export function addFrontendOrigins(origins: string[], additions: string | undefined): string[] {
  if (!additions) {
    return origins;
  }

  const exactOrigins = additions
    .split(",")
    .map((value) => value.trim())
    .filter((value) => {
      if (!URL.canParse(value)) {
        return false;
      }
      const url = new URL(value);
      return url.protocol === "https:" && url.origin === value && !url.hostname.includes("*");
    });

  return [...new Set([...origins, ...exactOrigins])];
}
