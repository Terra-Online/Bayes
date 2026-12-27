import { readAuthCatalog } from "@/repositories/authSchema";

// Better Auth's D1 introspector reads only schema metadata here. Never cache
// business statements, sessions, prepared statements, or pending database I/O.
export type SchemaQueryResult = D1Result<Record<string, unknown>>;
export type SchemaQueryResults = ReadonlyMap<string, SchemaQueryResult>;

const columnsSql = "SELECT * FROM pragma_table_info(?)";
const catalogSql =
  'select "name", "type" from "sqlite_master" where "type" in (?, ?) and "name" not like ? and "name" not like ? and "name" != ? and "name" != ?';

// Cache only the SQLite introspection queries used by Better Auth/Kysely:
// - SELECT ... FROM sqlite_master/sqlite_schema: table definitions.
// - SELECT * FROM pragma_table_info(?): columns of the bound table.
// - PRAGMA table_info(...), index_list(...), index_info(...): columns and indexes.
// Whitespace is normalized before matching; SQL plus bound parameters identifies
// each result (for example, the same column query for two different tables).
// Reject semicolons, JOIN and UNION to keep compound queries out of the cache.
// This is a narrow allowlist, not a SQL parser; other queries go directly to D1.
function schemaQueryCacheKey(sql: string, parameters: unknown[]): string | undefined {
  const normalizedSql = sql.trim().replace(/\s+/g, " ");
  const isSchemaQuery =
    /^select\s+[^;]+\s+from\s+["`]?sqlite_(?:master|schema)["`]?(?:\s|$)/i.test(normalizedSql) ||
    /^select \* from pragma_table_info\(\?\)$/i.test(normalizedSql) ||
    /^pragma (?:table_info|index_list|index_info)\s*\([^;]+\)$/i.test(normalizedSql);
  if (!isSchemaQuery || /;|\bjoin\b|\bunion\b/i.test(normalizedSql)) {
    return undefined;
  }
  return JSON.stringify([normalizedSql, parameters]);
}

function copySchemaResult(result: SchemaQueryResult): SchemaQueryResult {
  // The catalog and table_info rows consist of SQLite scalar values.
  // Keep nested metadata and any blobs isolated from the cached result.
  return {
    ...result,
    results: result.results.map((row) => {
      const copy = { ...row };
      for (const field in copy) {
        if (copy[field] !== null && typeof copy[field] === "object") {
          copy[field] = structuredClone(copy[field]);
        }
      }
      return copy;
    }),
    meta: { ...structuredClone(result.meta), duration: 0, rows_read: 0, rows_written: 0 },
  };
}

export function wrapDatabaseWithSchemaCache(
  database: D1Database,
  cachedResults?: SchemaQueryResults,
  getTableNames?: () => ReadonlySet<string>,
) {
  const uncachedResults = new Map<string, SchemaQueryResult>();
  async function readAuthSchema(
    parameters: unknown[],
    names: string[],
  ): Promise<SchemaQueryResult> {
    const catalog = await readAuthCatalog(database, names, parameters);
    const tables: SchemaQueryResult = { ...catalog, results: [] };
    for (const { name, type, columns_json } of catalog.results) {
      tables.results.push({ name, type });
      const columns = JSON.parse(columns_json) as [
        number,
        string,
        string,
        number,
        string | null,
        number,
      ][];
      uncachedResults.set(schemaQueryCacheKey(columnsSql, [name])!, {
        ...catalog,
        results: columns.map(([cid, name, type, notnull, dflt_value, pk]) => ({
          cid,
          name,
          type,
          notnull,
          dflt_value,
          pk,
        })),
      });
    }
    return tables;
  }
  const statementSources = new WeakMap<
    D1PreparedStatement,
    { sourceStatement: D1PreparedStatement; cacheKey?: string }
  >();
  function prepare(sql: string, parameters: unknown[] = []): D1PreparedStatement {
    const cacheKey = schemaQueryCacheKey(sql, parameters);
    const sourceStatement = parameters.length
      ? database.prepare(sql).bind(...parameters)
      : database.prepare(sql);
    if (!cacheKey) {
      return sourceStatement;
    }
    async function all(): Promise<SchemaQueryResult> {
      const cachedResult = cacheKey ? cachedResults?.get(cacheKey) : undefined;
      if (cachedResult) {
        return copySchemaResult(cachedResult);
      }
      const names = sql === catalogSql ? getTableNames?.() : undefined;
      const result = names?.size
        ? await readAuthSchema(parameters, [...names])
        : await sourceStatement.all<Record<string, unknown>>();
      // Kysely enumerates every table before reading columns and indexes. Auth
      // validates only its configured models, including models added by plugins.
      if (
        !names?.size &&
        getTableNames &&
        /^select "name", "type" from "sqlite_master" where /i.test(sql.trim())
      ) {
        const allowedTableNames = getTableNames();
        result.results = result.results.filter((row) => allowedTableNames.has(String(row.name)));
      }
      if (cacheKey && result.success) {
        uncachedResults.set(cacheKey, copySchemaResult(result));
      }
      return result;
    }
    const wrappedStatement = new Proxy(sourceStatement, {
      get(target, property) {
        if (property === "bind") {
          return (...bindings: unknown[]) => prepare(sql, bindings);
        }
        if (cacheKey && property === "all") {
          return all;
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    statementSources.set(wrappedStatement, { sourceStatement, cacheKey });
    return wrappedStatement;
  }
  const patchedDatabase = new Proxy(database, {
    get(target, property) {
      if (property === "prepare") {
        return prepare;
      }
      if (property === "batch") {
        return async (batch: D1PreparedStatement[]) => {
          const sources = batch.map((statement) => statementSources.get(statement));
          const metadata = sources.map((source) =>
            source?.cacheKey
              ? (cachedResults?.get(source.cacheKey) ?? uncachedResults.get(source.cacheKey))
              : undefined,
          );
          if (batch.length && metadata.every((result) => result !== undefined)) {
            return metadata.map(copySchemaResult);
          }
          const results = await database.batch<Record<string, unknown>>(
            batch.map((statement, index) => sources[index]?.sourceStatement ?? statement),
          );
          sources.forEach((source, index) => {
            if (source?.cacheKey && results[index]?.success) {
              uncachedResults.set(source.cacheKey, copySchemaResult(results[index]!));
            }
          });
          return results;
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    db: patchedDatabase,
    getUncachedResults: (): SchemaQueryResults => {
      return uncachedResults;
    },
  };
}
