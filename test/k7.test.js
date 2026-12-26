import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { openAudio, crossfade } from '../dist/audio.js';
import { VoicePanel, addModal } from '../dist/panel.js';
import { queueCard } from '../dist/views.js';
import { remember, suggestions } from '../dist/suggestions.js';

test('crossfade overlaps two three-second tracks for two seconds', { timeout: 10000 }, async (t) => {
  const song = (hz) => {
    const wav = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=3`, '-f', 'wav', 'pipe:1']);
    return { name: String(hz), openSource: async () => Readable.from([wav]) };
  };
  const { MusicSession } = await import('../dist/session.js');
  const { EventEmitter, once } = await import('node:events');
  const connection = Object.assign(new EventEmitter(), {state:{status:'ready'},
    subscribe(player){player.subscribe(this);}, setSpeaking(){}, destroy(){}, dispatchAudio(){},
    prepareAudioPacket(packet){ if (packet.length) packets++; }});
  let packets = 0;
  const session = new MusicSession(connection,'voice',()=>{});
  t.after(()=>session.close());
  session.enqueueMany([song(440),song(880)], ()=>assert.fail());
  await once(session.player,'idle',{signal:t.signal});
  assert.deepEqual(session.history.map(track=>track.name),['880','440']);
  assert.ok(packets >= 198 && packets <= 203, `${packets} trames de 20 ms`);
  const a = Buffer.alloc(12); const b = Buffer.alloc(12);
  for (let i = 0; i < 12; i += 2) { a.writeInt16LE(1000, i); b.writeInt16LE(-1000, i); }
  const mixed = crossfade(a, b);
  assert.deepEqual([0, 4, 8].map((i) => mixed.readInt16LE(i)), [1000, 0, -1000]);
});

test('panel, prefill and suggestions stay scoped to the channel and server', async (t) => {
  const session = { player: { state: { status: 'paused' } }, current: { name: 'Intro' }, queue: [{ name: 'Finale' }] };
  const panel = new VoicePanel({}, session);
  assert.match(panel.payload().embeds[0].fields[0].value, /Finale/);
  assert.equal(panel.payload().components[0].components[0].label, 'Resume');
  assert.equal(addModal(panel, true, 'Jane Remover').components[0].components[0].value, 'Jane Remover');
  for (const next of [true, false]) {
    const field = addModal(panel, next).components[0].components[0];
    assert.ok(field.placeholder);
    assert.equal(field.value, undefined);
  }
  session.closed = true;
  assert.ok(panel.payload().components.flatMap((r) => r.components).every((b) => b.disabled));
  t.mock.method(globalThis, 'fetch', async () => { throw Error('offline'); });
  remember('a', 'Finale');
  assert.equal((await suggestions('a', ''))[0].value, 'Finale');
  assert.deepEqual(await suggestions('b', ''), []);
});

test('starts in under two seconds with a real-time source', { timeout: 6000 }, async (t) => {
  const { setTimeout: delay } = await import('node:timers/promises');
  const wav = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=3',
    '-ar', '48000', '-ac', '2', '-f', 'wav', 'pipe:1']);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const track = { name: 'Flux', openSource: () => Readable.from((async function* () {
    for (let i = 0; i < wav.length && !controller.signal.aborted; i += 3840) {
      yield wav.subarray(i, i + 3840);
      await delay(20);
    }
  })()) };
  const start = performance.now();
  const resource = await openAudio(track, controller, () => assert.fail('flux interrompu'));
  const iterator = resource.playStream[Symbol.asyncIterator]();
  assert.ok((await iterator.next()).value.length);
  assert.ok(performance.now() - start < 1800);
  controller.abort();
  await iterator.return();
});

test('the public player has queue controls, no footer, and disappears when stopped', async () => {
  const tracks = [{id:'a',name:'First'},{id:'b',name:'Second'}];
  const session = { current: {name:'Song',requestedBy:'1234'}, queue:tracks, player:{state:{status:'playing'}} };
  session.history=[]; const panel = session.panel = new VoicePanel({},session);
  const card = panel.payload();
  assert.equal(card.embeds[0].footer, undefined);
  assert.equal(card.components.length,2);
  assert.equal(card.components.at(-1).components.at(-1).label,'Queue · 2');
  assert.deepEqual(queueCard(session).components[1].components[0].options.map(x=>x.value),['a','b']);
  assert.deepEqual(panel.payload().components,card.components);
  assert.ok(card.embeds[0].fields.some(f=>f.name==='Requested by'));
  let deletes = 0;
  panel.message = {delete:async()=>{deletes++}};
  session.closed = true;
  await panel.render();
  assert.equal(deletes,1);
});

test('resumes a truncated remote stream at the decoded position', async t => {
  const wav = duration => execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','sine=duration='+duration,'-f','wav','pipe:1']);
  const sources = [wav(2), wav(7)];
  const controller = new AbortController();
  t.after(() => controller.abort());
  let opens = 0;
  let failed = false;
  const track = { duration:7, openSource:() => Readable.from([sources[opens++]]) };
  const resource = await openAudio(track, controller, () => { failed = true; });
  let packets = 0;
  for await (const packet of resource.playStream) if (packet.length) packets++;
  assert.equal(opens, 2);
  assert.equal(failed, false);
  assert.ok(packets >= 350 && packets <= 352, '7 s total without replaying the beginning: '+packets);
});
