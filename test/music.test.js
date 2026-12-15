import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { AudioPlayerStatus, VoiceConnectionStatus } from '@discordjs/voice';
import { Readable } from 'node:stream';
import { identifyExternalLink } from '../dist/collections.js';
import { MusicSession } from '../dist/session.js';

test('arbitrary downloads and Discord attachments are not accepted as music URLs', () => {
  for (const url of ['https://cdn.discordapp.com/attachments/123/456/sample.wav','https://example.com/song.wav']) {
    assert.throws(() => identifyExternalLink(url));
  }
});

class TestConnection extends EventEmitter {
  state = { status: VoiceConnectionStatus.Ready };
  packets = [];

  subscribe(player) {
    player.subscribe(this);
  }

  prepareAudioPacket(packet) {
    this.packets.push(packet);
  }

  dispatchAudio() {}

  setSpeaking() {}

  destroy() {
    this.state = { status: VoiceConnectionStatus.Destroyed };
    this.emit(VoiceConnectionStatus.Destroyed);
  }
}

test('skips a broken file and plays real Opus packets', { timeout: 5000 }, async (t) => {
  const wav = execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-f', 'wav', 'pipe:1',
  ]);
  const connection = new TestConnection();
  const notified = [];
  let closed = 0;
  const session = new MusicSession(connection, 'channel', () => { closed += 1; });
  t.after(() => session.close());

  const notify = async (name) => { notified.push(name); };
  const track = (name, data) => ({name,openSource: () => Readable.from([data])});
  assert.equal(session.enqueue(track('broken.wav',Buffer.from('invalid WAV')), notify), true);
  assert.equal(session.enqueue(track('sample.wav',wav), notify), true);
  assert.equal(session.queue.length, 1);

  await once(session.player, AudioPlayerStatus.Playing, { signal: t.signal });
  assert.deepEqual(notified, ['broken.wav']);
  assert.equal(session.current.name, 'sample.wav');
  assert.equal(session.player.pause(), true);
  assert.equal(session.player.unpause(), true);
  await once(session.player, AudioPlayerStatus.Idle, { signal: t.signal });
  assert.ok(connection.packets.some((packet) => packet.length > 3));
  assert.equal(session.current, undefined);

  session.close();
  assert.equal(closed, 1);
  assert.equal(connection.state.status, VoiceConnectionStatus.Destroyed);
});

test('skip and stop cancel pending downloads', { timeout: 3000 }, async (t) => {
  const starts = new EventEmitter();
  const openSource = signal => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    starts.emit('download', signal);
  });
  const session = new MusicSession(new TestConnection(), 'channel', () => {});
  t.after(() => session.close());
  const track = {name:'track',openSource};
  const started = once(starts, 'download', { signal: t.signal });
  const errors = [];
  const notify = async (name) => { errors.push(name); };
  session.enqueue(track, notify);
  session.enqueue(track, notify);
  const [first] = await started;
  const next = once(starts, 'download', { signal: t.signal });
  assert.equal(session.skip(), true);
  assert.equal(first.aborted, true);
  const [second] = await next;
  session.close();
  assert.equal(second.aborted, true);
  assert.equal(session.enqueue(track, notify), false);
  assert.deepEqual(errors, []);
});

test('prepares the track while connecting and waits for Discord before playback', { timeout: 5000 }, async (t) => {
  const connection = new TestConnection();
  connection.state = { status: VoiceConnectionStatus.Connecting };
  const session = new MusicSession(connection, 'channel', () => {});
  t.after(() => session.close());
  const loaded = Promise.withResolvers();
  const wav = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=2', '-f', 'wav', 'pipe:1']);
  const openSource = () => { loaded.resolve(); return Readable.from([wav]); };
  session.enqueue({name:'sample.wav',openSource}, () => assert.fail('decoding failed'));
  await loaded.promise;
  assert.equal(connection.packets.length, 0);
  const started = once(session.player, AudioPlayerStatus.Playing, { signal: t.signal });
  connection.state = { status: VoiceConnectionStatus.Ready };
  connection.emit(VoiceConnectionStatus.Ready);
  await started;
  assert.equal(session.current.name, 'sample.wav');
});

test('moving a song next preserves the current track and ignores stale selections', t => {
  const session = new MusicSession(new TestConnection(), 'voice', () => {});
  t.after(() => session.close());
  const openSource = signal => new Promise((_res, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {once:true});
  });
  for (const name of ['Current','First','Second']) session.enqueue({openSource,name}, () => {});
  const selected = session.queue[1];
  assert.equal(session.moveNext(selected.id),selected);
  assert.equal(session.current.name,'Current');
  assert.deepEqual(session.queue.map(track=>track.name),['Second','First']);
  assert.equal(session.moveNext('stale'),undefined);
});

test('keeps the same song through a six-second upstream stall', {timeout: 20000}, async t => {
  const {Readable} = await import('node:stream');
  const {setTimeout: delay} = await import('node:timers/promises');
  const wav = execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=4','-ar','48000','-ac','2','-f','wav','pipe:1']);
  const session = new MusicSession(new TestConnection(), 'voice', () => {});
  t.after(() => session.close());
  let failed = false;
  const started = once(session.player, AudioPlayerStatus.Playing, {signal:t.signal});
  session.enqueue({name:'Stall', duration:4, openSource:() => Readable.from((async function*(){
    yield wav.subarray(0,384078);
    await delay(8500);
    yield wav.subarray(384078);
  })())}, () => { failed=true; });
  await started;
  const resource=session.player.state.resource;
  await once(session.player, AudioPlayerStatus.Idle, {signal:t.signal});
  assert.equal(failed,false);
  assert.ok(resource.playbackDuration >= 4000 && resource.playbackDuration <= 4040);
});
