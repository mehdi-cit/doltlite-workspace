import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..", "..");

/** Whether every source file has a compiled file in dist/ that is newer than all sources and the build settings. */
function isFresh(): boolean {
  const src = path.join(root, "src");
  const sources = fs.readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  const inputs = [...sources.map((f) => path.join(src, f)), ...["tsconfig.json", "tsconfig.build.json"].map((f) => path.join(root, f))];
  const newest = Math.max(...inputs.map((f) => fs.statSync(f).mtimeMs));
  return sources.every((f) => {
    const built = fs.statSync(path.join(root, "dist", f.replace(/\.ts$/, ".js")), { throwIfNoEntry: false });
    return built !== undefined && built.mtimeMs > newest;
  });
}

/**
 * vitest globalSetup: some tests run the built package in child processes. Build it once, before any test file starts. A test file
 * must never build: the files run side by side, and a child process of another one could then load a half-written module.
 */
export default function buildOnce(): void {
  if (isFresh()) return;
  const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (fs.existsSync(cli)) execFileSync(process.execPath, [cli, "run", "build"], { cwd: root, stdio: "inherit" });
  else execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
}
