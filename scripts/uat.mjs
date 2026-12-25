import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const name = "oem-backend-uatenv";
const config = "wrangler.uat.toml";
const args = ["--config", config];
const expected = process.argv[2];
if (process.argv.length !== 3 || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(expected)) {
  throw new Error("Usage: node scripts/uat.mjs <current UAT version UUID>");
}

// Pin the reviewed bindings, entrypoint and absence of custom routes. Never forward CLI flags.
function checkConfig() {
  if (existsSync(new URL("../.wrangler/deploy/config.json", import.meta.url))) {
    throw new Error("Refusing redirected configuration");
  }
  const source = readFileSync(new URL(`../${config}`, import.meta.url), "utf8");
  const hash = createHash("sha256").update(source.replaceAll("\r\n", "\n")).digest("hex");
  if (hash !== "ed057a94d23d8aee1b7d456f31912bd8cf05045764b9c08d4a319544e4185c03") {
    throw new Error("Review UAT config before deploying");
  }
}
checkConfig();
function wrangler(command, capture = false) {
  const result = spawnSync(
    process.execPath,
    ["node_modules/wrangler/bin/wrangler.js", ...command, ...args],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
        WRANGLER_SEND_METRICS: "false",
      },
      stdio: capture ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
    },
  );
  if (result.status !== 0) {
    throw new Error(`Wrangler ${command[0]} failed`);
  }
  if (capture) {
    return JSON.parse(result.stdout);
  }
}
const deploy = ["deploy", "--name", name, "--no-autoconfig"];
wrangler([...deploy, "--dry-run"]);
for (const [target, id] of Object.entries({
  "oem-db-uatenv": "d401fe6e-7200-42d9-ae9e-21511f30ed93",
  "oem-heatmap-uatenv": "4c2511d3-7e05-480f-8125-1eb52382cf08",
})) {
  const db = wrangler(["d1", "info", target, "--json"], true);
  if (db.name !== target || db.uuid !== id) {
    throw new Error(`UAT database mismatch: ${target}`);
  }
}
const { resources } = wrangler(["versions", "view", expected, "--name", name, "--json"], true);
const secrets = resources.bindings.filter((binding) => binding.type === "secret_text");
if (secrets.length !== 1 || secrets[0].name !== "BETTER_AUTH_SECRET") {
  throw new Error("Unexpected UAT secret bindings");
}
const { versions } = wrangler(["deployments", "status", "--name", name, "--json"], true);
if (
  versions.length !== 1 ||
  versions[0].version_id !== expected ||
  versions[0].percentage !== 100
) {
  throw new Error("UAT deployment changed");
}
checkConfig();
wrangler(deploy);
