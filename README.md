# Sim Stage

View and control an Apple simulator beside a Codex chat. You and the agent share a screen. The agent reads accessibility elements, acts on current targets and checks the result.

[Website](https://simstage.swellapp.app) · [Support](https://github.com/rishirsv/simstage/issues)

## Requirements

- Apple Silicon Mac, Bun 1.4.2 or later, Xcode 27 and an installed simulator runtime.
- Xcode open with **Settings → Intelligence → Model Context Protocol** enabled.
- A desktop host with local stdio MCP and MCP Apps support. Installation is unavailable on web and mobile.

Physical-device interaction requires pairing and Apple eligibility and remains unverified. Live video is simulator-only. It uses HEVC or H.264 when the viewer supports WebCodecs and falls back to screenshots otherwise. The native host targets macOS 14 or later. On iOS 27 and later, a helper runs inside the selected simulator while streaming to send touches through its primary display's active touchscreen. It does not install an app. Development checks run on macOS 27 and Xcode 27.

## Install

```sh
git clone https://github.com/rishirsv/simstage.git
cd simstage
bun install --frozen-lockfile
bun run dev:plugin
codex plugin marketplace add "$PWD/.dev-plugin" --json
codex plugin add sim-stage@sim-stage-dev --json
```

Start a new Codex chat and ask “Open the Sim Stage widget.” The OpenAI MCP extension prefers inline display and supports fullscreen. Use the standalone preview as a fallback. To update, rerun `bun run dev:plugin` and the two `codex` commands, then start a new chat. Each development build gets a distinct version so the host can refresh its cached copy.

Agents can navigate directly on an iOS simulator. Pass `sessionId` and an action such as `{"type":"launchApp","name":"Safari"}` or `{"type":"openURL","url":"sample://articles/42"}` to `device_action`. Check the returned screen. For a partial or duplicate name, use `simulator_apps` with an optional `query`, then launch by `bundleId`.

Use current accessibility refs for input and request `screenshot: "always"` for visual checks. The [simulator skill](plugins/sim-stage/skills/drive-simulator/SKILL.md) covers selection, snapshots, settings and cleanup. Sim Stage does not build apps or generate SwiftUI previews.

Use development apps and sample data. Screens, element text and tool arguments can reach the assistant. Sim Stage redacts secure accessibility values and blocks typing into observed secure fields. Screenshot and video pixels can still show sensitive data.

## Using the viewer

Select a device or choose **New simulator**. Click the device name to switch or disconnect. **Pause** freezes the viewer and blocks its input until a fresh frame arrives after **Resume**. An agent or another viewer can still change the device.

To delete a disposable simulator owned by this viewer, disconnect it everywhere, then choose the trash icon beside its name in the device list. Check the name and runtime before confirming **Delete**. If names repeat, match the displayed device ID. Deletion permanently erases its apps and data.

| Task | Controls |
| --- | --- |
| Interact | Click, hold, drag or scroll over the screen. Shift-click for a double tap. With live input, Option-drag pinches or rotates and Shift-Option-drag moves two fingers together. |
| Type and edit | Click a text field and type. Escape releases typing focus. **More controls → Edit** separates simulator paste from Mac paste and offers explicit clipboard transfers. |
| Zoom | Use **Zoom to fit**, **1:1 points** for one CSS pixel per point, or **Physical size** for an estimate from the iOS simulator and monitor. Use **Pan view** or middle-drag to move the image without sending touches. |
| Inspect | Open **Elements** to filter or pick a control, then choose **Tap**. **Show what the agent sees** highlights current targets. Look under **More controls** on narrow screens. |
| Compare | In **Appearance**, choose **Compare** before changing settings. Review the images and use **Restore** or **Keep changes** before closing the viewer. Changes persist on the device. |
| Test an app | In **Simulator tools**, open an installed app or URL. Drop files or use **Add files** and confirm the destination. **Install app** accepts a compatible iOS simulator `.app` build. |
| Present | **Device controls** includes rotation, volume and lock. Supported iOS **Simulator tools** include the on-screen keyboard, mute, slow animations and a 9:41 status bar. Use **Restore now** to undo these temporary controls. |
| Capture | **Save screenshot** downloads a PNG. **Record video** captures silent live video for review before saving. **Attach screen to chat** shares the current screen and available accessibility details with a supporting host. |
| Replay taps | With Elements enabled, use **Steps** to record labeled taps that reveal a new screen or control. Review the images, return to the starting screen on the same device and choose **Replay**. Text entry is excluded. Exported JSON includes images. |

Clipboard access, file downloads and chat attachments depend on host support. For blocked clipboard reads, focus the simulator and paste plain text with Command-V. The standalone preview supports browser downloads. If live input or video fails, check the current screen before retrying the affected control.

## Independent worktree previews

Device selection stays on the server serving your chat or preview. Opening another
chat does not join its device, and another worktree's selections do not move your
viewer. Connecting to a busy device returns `DEVICE_BUSY`; use another simulator
or explicitly pass `share: true` to `device_connect` when shared control is intended.
The viewer offers **Share control** after a busy-device refusal. Both participants
can send input. Sessions held by another tool still require `takeOver: true`.

For a browser preview tied to a worktree, build first, then run:

```sh
bun run preview --workspace /path/to/worktree --device DEVICE_UDID --label "Workout prototype"
```

Use a device ID from `sim_stage_status`. The launcher allocates an available
loopback port and prints JSON containing the actual URL, workspace, instance
identity and reuse status. `--port NUMBER` selects a specific port; `0` is the
default. `SIM_STAGE_PREVIEW_PORT` remains supported. Omit `--device` to choose in
the viewer. Workspace paths are canonicalized, so a symlink reuses the same
preview. Concurrent launches for that workspace reuse its verified running
instance; requesting a different device fails without changing the existing
preview. A command that reuses a preview exits and leaves its owner running.

The creating instance owns cleanup of disposable simulators. `simulator_delete`
refuses another creator or another active holder. Disconnect shared participants
before cleanup. After a creator stops, inspect the exact device ID and abandonment
status, then explicitly call `simulator_claim` to accept cleanup ownership. Legacy
creation records also require a claim. Personal devices can never be claimed.
Upgrade all participating Sim Stage processes to use these policies; this cannot
constrain other device tools or an older running plugin.

## Development

```sh
bun run typecheck
bun run build
bun test
bun run pack
bun run verify:packages
```

The submission ZIP is written to `release/` and verified from an isolated extraction directory. Native signing is ad-hoc, without Developer ID notarization. Edit `plugins/sim-stage/plugin.json`, then run `bun scripts/sync-version.mjs` to regenerate its Codex overlay. Keep generated builds, recordings and measurements out of Git.

### Simulator checks and measurements

Use Node 24+ and Playwright Chromium (`node node_modules/playwright-core/cli.js install chromium`). After building, run `bun run preview`. Create one dedicated iPhone in that preview, wait for it to connect, then close the viewer tab and leave its server running. Set `URL` to the printed loopback origin. Use that preview's `sim_stage_status` to confirm the sole active session has the new device ID and its device lists `ownedByInstance: true`. Set `UDID` to that exact ID. The installer replaces the simulator's Probe app.

```sh
bash scripts/install-probe.sh "$UDID" "$URL"
node scripts/check-live-input.mjs --url "$URL" --device "$UDID"
node scripts/check-viewer.mjs --url "$URL" --device "$UDID"
node scripts/measure-viewer.mjs --url "$URL" --device "$UDID" --out artifacts/direct.json
node scripts/measure-viewer.mjs --url "$URL" --device "$UDID" --relay --out artifacts/relay.json
```

Run `check-live-input` with Probe in portrait. It verifies an Xcode tap and then checks the app's actual response to a tap, split drag and two-finger touch through each codec. It requires no browser.

The viewer checks drive a real app, change and restore appearance, and inject delayed and rejected input replies. Use `--only pause,keyboard` for selected checks. Both viewer scripts accept `--relay` to exercise MCP video transport in the preview. Verify host permissions and downloads separately in the embedded viewer.

For matched runs, keep the device, browser, transport, codec and `--edge` size fixed across builds. When switching builds, disconnect the previous preview first. To measure the same device through a second preview, pass its URL to `--url` and the creating preview's URL to `--owner`. Use a new output path each time. Defaults are HEVC, 1024 pixels on the long edge, 60 taps, 20 seconds each of idle and animated video and three recovery trials. Use `--h264` for H.264 and `--seconds 1800` for 30 minutes per phase.

Tap latency runs from browser pointer-down to the first captured Chromium compositor frame showing the app's color change. Startup and frame age end at the canvas draw. Recovery runs from the requested socket close or relay interruption to the first fresh draw on a replacement stream. Compare the same codec transitions. Missing frame IDs and received frames skipped before drawing are recorded separately. Gaps over 100 ms count as stalls only during animation. Resource samples cover the browser and server process trees, excluding the simulated OS, short-lived processes between samples and physical display scanout.

The small square inside the tap pad changes on release. The benchmark keeps a second, two-pixel animation in the corner of the browser only during tap sampling so the compositor keeps reporting frames. A missing marker before the next tap leaves a null timing and a nonzero exit code. Use the recorded counter and color samples to distinguish a lost touch from an unobserved screen change.

When finished, call `simulator_delete` with the recorded disposable device ID on the creating preview. Its local `POST /api/tool` endpoint accepts JSON of the form `{"name":"simulator_delete","arguments":{"deviceId":"TEST_UDID"}}`. This disconnects the test session and permanently removes that simulator's data. Check the result before stopping the preview.

For another local MCP client, build and run `bun packages/sim-stage-mcp/dist/server.js`; the root `.mcp.json` declares this command. `bun run preview` prints a loopback browser URL.

Source lives in `src/`, the native helper in `native/`, plugin metadata and assets in `plugins/sim-stage/`, and the Sites website in `sites/`.

[Privacy](PRIVACY.md) · [Terms](TERMS.md) · [Security](SECURITY.md)

MIT; see [LICENSE](LICENSE). Derived from [Max Weinbach's Apple simulator plugin](https://github.com/mweinbach/AppleSimChatGPTPlugin), with attribution in [NOTICE](NOTICE). Bundled dependency notices ship with the runtime. Maintained by Rishi Sharma; independent of Apple and OpenAI.
