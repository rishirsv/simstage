import { stagePlugin } from "./distribution.mjs";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const destination = fileURLToPath(new URL("../release/", import.meta.url));
await mkdir(destination, { recursive: true });
// The submission ZIP runs its bundled server.
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const archive = `${destination}sim-stage-${version}.zip`;
const stage = await mkdtemp(join(destination, ".sim-stage-"));
try {
  const files = ["plugin.json", ".codex-plugin", "dist", "assets", "skills", "LICENSE", "NOTICE"];
  await stagePlugin(root, stage);
  const pending = join(stage, "plugin.zip");
  const zip = spawnSync("zip", ["-q", "-r", pending, ...files, ".mcp.json", "mcp.json"], { cwd: stage, stdio: "inherit" });
  if (zip.error) throw zip.error;
  if (zip.status !== 0) throw new Error(`zip failed (${zip.signal ?? zip.status})`);
  await rename(pending, archive);
} finally {
  await rm(stage, { recursive: true, force: true });
}
