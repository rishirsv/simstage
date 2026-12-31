import { mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const destination = "packages/sim-stage-mcp/dist";
await mkdir(new URL(`../${destination}/`, import.meta.url), { recursive: true });

function build(name, source, target, frameworks) {
  const file = `${destination}/${name}`;
  const compilation = spawnSync("xcrun", [
    ...target, "-fobjc-arc", "-fblocks", "-O2", "-Wall", "-Wextra", "-Wno-unused-parameter", source, "-o", file,
    ...frameworks.flatMap(framework => ["-framework", framework]),
  ], { cwd: root, stdio: "inherit" });
  if (compilation.status !== 0) throw new Error(`Failed to compile ${name}.`, { cause: compilation.error });

  const signing = spawnSync("codesign", ["--force", "--sign", "-", file], { cwd: root, stdio: "inherit" });
  if (signing.status !== 0) throw new Error(`Failed to sign ${name}.`, { cause: signing.error });
}

build("simulator-stream", "native/SimulatorStream.m", ["clang", "-arch", "arm64", "-mmacosx-version-min=14.0"],
  ["Foundation", "CoreImage", "CoreVideo", "CoreMedia", "CoreGraphics", "VideoToolbox", "IOSurface", "ImageIO"]);
build("simulator-touch", "native/SimulatorTouch.m", ["--sdk", "iphonesimulator", "clang", "-target", "arm64-apple-ios17.0-simulator"],
  ["Foundation", "IOKit"]);
