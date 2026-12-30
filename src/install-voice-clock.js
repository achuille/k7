// Pinned @discordjs/voice 0.19.2. Send each prepared frame immediately and never repay a stalled timer in bursts.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const clock = `function audioCycleStep() {
  if (nextTime < 0) return;
  const tick = audioCycleInterval;
  const now = performance.now();
  // Keep the 48 kHz timeline through short stalls. Bound the backlog after a long suspend.
  nextTime = Math.max(nextTime, now - 3 * FRAME_LENGTH) + FRAME_LENGTH;
  for (const player of audioPlayers.filter(p => p.checkPlayable())) {
    player._stepPrepare();
    player._stepDispatch();
    // Unpause re-registers the player. Auto-pause still polls for a voice reconnect.
    if (player.state.status === "paused" && !player.state.silencePacketsRemaining) deleteAudioPlayer(player);
  }
  if (nextTime < 0 || tick !== audioCycleInterval) return;
  // Recover at most 4 ms per packet. Keep the 16 ms floor even after a long stall.
  const sent = performance.now();
  audioCycleInterval = setTimeout(audioCycleStep, Math.max(FRAME_LENGTH - 4, nextTime - sent));
}
`;
for (const path of [createRequire(import.meta.url).resolve('@discordjs/voice'), new URL(import.meta.resolve('@discordjs/voice'))]) {
  const code = readFileSync(path,'utf8');
  if (code.includes(clock) && code.includes('queueMicrotask(startCycle)')) continue;
  const patched = code.replace(/function audioCycleStep\(.*?function hasAudioPlayer/s, clock+'function hasAudioPlayer')
    .replace('if (newResource) {\n      addAudioPlayer(this);', 'if (newResource && newState.status === "playing") {\n      addAudioPlayer(this);')
    .replace(/nextTime = (?:Date|performance)\.now\(\);\s+setImmediate\(.*?;/, 'nextTime = performance.now();\n    const startCycle = () => audioCycleInterval === startCycle && audioCycleStep();\n    audioCycleInterval = startCycle;\n    queueMicrotask(startCycle);');
  if (!patched.includes(clock) || !patched.includes('queueMicrotask(startCycle)') || !patched.includes('newResource && newState.status === "playing"')) throw Error('Review voice clock patch');
  writeFileSync(path, patched);
}
