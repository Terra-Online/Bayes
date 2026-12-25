import { spawn } from "node:child_process";

const args = ["exec", "wrangler", "dev", "--env", "local", "--env-file", ".dev.vars.local"];
if (process.platform === "win32") {
  // Wrangler local container emulation is unsupported on Windows.
  args.push("--enable-containers=false");
}
args.push(...process.argv.slice(2));

const child = spawn("pnpm", args, {
  stdio: "inherit",
  shell: process.platform === "win32",
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
