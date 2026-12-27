import { operation } from "@/routes/openapi/operation";

export type QueryDomain = "ugc" | "uploads";

// Retain the generated client method names on the original paths during migration.
export function queryOperation(domain: QueryDomain) {
  return (resource: string, ...[id, tag, summary, options]: Parameters<typeof operation>) => {
    if (domain === "uploads") {
      return operation(id, tag, summary, {
        ...options,
        deprecated: true,
        description: `Use GET /ugc/v1/${resource}. This compatibility route remains available during migration.\n\n${options?.description ?? ""}`,
      });
    }
    return operation(`ugc${id[0]!.toUpperCase()}${id.slice(1)}`, tag, summary, options);
  };
}
