# Privacy and data handling

Sim Stage runs locally and sends selected device observations to the host and assistant so they can inspect and control the device. Local execution does not keep tool results out of the conversation.

## Data processed

Sim Stage discovers device identifiers, names, runtimes and availability. A connected session can return the foreground app identity, accessibility labels/values, logical screen coordinates and requested screenshots. The live viewer receives video frames and accessibility state. Input tools process the text, coordinates, keys and setting changes supplied for the selected device.

Simulator tools can list installed app names and identifiers, open a URL and import confirmed files. The Mac installer uses a native chooser for a simulator app bundle. Physical size uses the dimensions reported by your displays and simulator. Clipboard transfers use plain text and require an explicit paste or transfer action. Copying a simulator clipboard to the Mac replaces the Mac clipboard contents.

Use development apps and sample data. Do not supply passwords, API keys, authentication codes, payment-card data, government identifiers or health records. Secure accessibility-field text values are replaced with `[redacted]`, including in viewer metadata. Typing into an observed secure field, or without a target when secure fields are present, is rejected. These controls do not identify every kind of sensitive content and do not redact screenshot/video pixels. Keep such content off the selected screen.

## Recipients

The local server uses Apple's Xcode bridge and simulator services. The host processes tool observations and arguments, which may reach the assistant. Its own data policies and conversation settings apply. Embedded video, direct keyboard input, clipboard transfers and imported file bytes pass through the host using tools designated for the viewer only. Direct keyboard and clipboard commands are unavailable when the screen hierarchy includes a secure field. **More controls → Type text** uses the general device action tool, which the assistant can also call. Opening a URL can send information to its destination. No plugin-operated external analytics service is configured in the current source.

**Attach screen to chat** sends the current image and available accessibility hierarchy to the host for conversation context. Saving PNGs, silent videos or step files uses the browser or host download facility. Review exports before sharing. Step files contain labels, app identifiers and before/after images. Sim Stage covers recognized text fields in step images, but other content remains visible.

## Storage and retention

The per-user file `~/Library/Caches/sim-stage/sessions.json` stores native interaction-session keys, device identifiers/names, process holders, server instance identities, optional workspace paths/labels, preview loopback URLs and creation ownership for simulators created by Sim Stage. Viewer focus stays in server memory. New cache directories use mode 0700 and files 0600. Servers sharing the same OS user can use this registry across chats. Dead process holders are removed from active ownership; recognizable abandoned session records can support recovery. Previous-boot sessions and preview records are discarded. Created simulator IDs and their ownership remain until removed, with no general time-based expiry.

Observations, comparison images, unsaved recordings and steps live in memory. Device sessions default to five minutes of inactivity expiry. An idle video relay expires after ten seconds without reads. The server stages file imports in a private temporary directory. Normal cleanup removes temporary captures and imports. An abnormal process termination can leave temporary files. These timings do not govern host/chat retention, simulator app data or recordings you explicitly save.

## Controls and deletion

Restore temporary appearance and accessibility settings before closing the viewer. Disconnect attempts to restore changes to the on-screen keyboard, mute, slow animations and status bar when those values still match the session's changes. App input, installations, imported files and clipboard contents can persist. Other chats sharing the device retain their own sessions. `simulator_delete` removes a simulator created by Sim Stage, including its apps and data, after checking this instance owns it and no other instance holds it. Abandoned creation records require an explicit `simulator_claim` before cleanup.

To remove the local registry, stop the Sim Stage MCP processes first, then delete `~/Library/Caches/sim-stage/`. Deleting the registry does not delete simulators or their apps/data and removes Sim Stage's record of which simulators it created. Remove unwanted disposable simulators before clearing that record. Delete explicitly saved captures and recordings separately. Use the host's controls to manage conversation data.

## Support

Rishi Sharma maintains Sim Stage. Repository issues are the support channel. Use synthetic examples and redact device IDs, session keys, personal paths and screen content before sharing a report.
