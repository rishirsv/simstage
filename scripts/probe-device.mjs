import assert from "node:assert/strict";

// Check the creating preview before installing Probe or driving the device.
async function status(url) {
  assert.match(url ?? "", /^http:\/\/127\.0\.0\.1:\d+$/, "Use the dedicated preview's loopback URL");
  const response = await fetch(url + "/api/tool", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(35_000),
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({ name: "sim_stage_status", arguments: {} }),
  });
  if (!response.ok) throw new Error("Preview status failed with HTTP " + response.status);
  const result = await response.json();
  if (result.isError) throw new Error(result.content[0].text);
  return result._meta["sim-stage/data"];
}

export async function probeDevice(url, id, { owner = url, connected = true } = {}) {
  assert.match(id ?? "", /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i, "Use the exact disposable simulator UUID");
  const source = await status(owner);
  const device = source.devices.find(d => d.id === id);
  assert(device?.kind === "simulator" && device.createdByHub && device.ownedByInstance &&
    device.state === "Booted" && /^iOS /.test(device.runtime), "Use a booted iOS simulator created by the dedicated preview");
  if (owner !== url) assert(!source.sessions.some(s => s.device.id === id), "Disconnect the creating preview first");
  const target = owner === url ? source : await status(url);
  assert(!target.elsewhere?.some(s => s.deviceId === id) && target.sessions.every(s => s.device.id === id),
    "Use a dedicated preview with a single, unshared test device");
  if (connected) assert(target.sessions.length === 1 && target.focus?.deviceId === id, "Connect and select the test device first");
  return { device, sessionId: target.sessions[0]?.id };
}
