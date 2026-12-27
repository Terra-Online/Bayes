import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

// Read-only. Emit the SQL only after every public object has been verified.
// No account IDs or non-public storage paths leave the database.
if (process.argv.length !== 3 || process.argv[2] !== "--remote") {
  throw new Error("Use --remote to inspect the production public gallery.");
}

const query = `SELECT snapshot_id,file_path,size_bytes FROM (
  SELECT snapshot_id,file_path,size_bytes,
    COUNT(*) OVER (PARTITION BY user_id,poi_id,size_bytes) AS candidates
  FROM v_ugc_public_submissions
  WHERE kind='image' AND substr(file_path,1,6)<>'_test/' AND size_bytes>0
) WHERE candidates>1 ORDER BY file_path`;
const [result] = JSON.parse(
  execFileSync(
    "pnpm",
    ["exec", "wrangler", "d1", "execute", "DB", "--remote", "--json", "--command", query],
    { encoding: "utf8" },
  ),
);
if (!result.success || result.meta.rows_written !== 0) {
  throw new Error("Expected a successful read-only result.");
}

const sql = [];
const quote = (value) => `'${value.replaceAll("'", "''")}'`;
for (const { snapshot_id: id, file_path: path, size_bytes: size } of result.results) {
  const url = new URL("https://assets.opendfieldmap.org");
  url.pathname = "/" + path.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(url, {
    redirect: "error",
    headers: { "accept-encoding": "identity" },
    signal: AbortSignal.timeout(15000),
  });
  if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("image/")) {
    throw new Error(`Unexpected image response for snapshot ${id} (HTTP ${response.status})`);
  }
  const body = await response.bytes();
  if (body.length !== size) {
    throw new Error(`Size mismatch for snapshot ${id}`);
  }
  const hash = createHash("sha256").update(body).digest("hex");
  sql.push(`INSERT OR IGNORE INTO ugc_image_hashes(file_path,sha256)
SELECT file_path,'${hash}' FROM v_ugc_public_submissions
WHERE kind='image' AND snapshot_id=${quote(id)} AND file_path=${quote(path)} AND size_bytes=${size};`);
}
console.log(sql.join("\n"));
