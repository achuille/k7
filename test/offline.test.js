import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('an unmocked request fails an offline worker even when caught by a fallback', () => {
  // Invalid inputs cannot contact a host even if the guard itself regresses.
  const probe = `
    import {connect} from 'node:net';
    import {resolve} from 'node:dns/promises';
    import {spawnSync} from 'node:child_process';
    const calls = [() => fetch('invalid'), () => connect({port:-1}), () => resolve(null)];
    for (const program of ['curl','yt-dlp']) calls.push(() => spawnSync(program, []));
    for (const call of calls) {
      try { await call(); } catch (error) { console.log(error.message); }
    }
  `;
  const child = spawnSync(process.execPath, ['--import','./test/offline.js','--input-type=module','-e',probe],
    {encoding:'utf8',env:{PATH:''}});
  assert.equal(child.status,1);
  assert.match(child.stdout,/Offline test attempted fetch/);
  assert.match(child.stdout,/Offline test attempted a network connection/);
  assert.match(child.stdout,/Offline test attempted DNS resolve/);
  assert.match(child.stdout,/Offline test attempted curl/);
  assert.match(child.stdout,/Offline test attempted yt-dlp/);
  assert.match(child.stderr,/Offline test attempted fetch/);
});
