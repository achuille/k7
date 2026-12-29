// Run from a built checkout, e.g. node --expose-gc test/bench.mjs audio.
// Everything is generated here or served by a local Python fixture.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {subscribe} from 'node:diagnostics_channel';
import {EventEmitter, once} from 'node:events';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {Readable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {MusicSession} from '../dist/session.js';
import {levelFrames} from '../dist/level.js';
import {mixFrame, FRAME_BYTES} from '../dist/mixer.js';
import {ProviderClient} from '../dist/provider.js';
import {autocomplete, suggestedAlbum} from '../dist/suggestions.js';
import {collectionRequest, resolveCollection} from '../dist/collections.js';

globalThis.fetch = async () => { throw Error('Benchmark must run offline'); };
const now = () => performance.now();
const mb = bytes => +(bytes / 1048576).toFixed(2);
function stats(values) {
  const sorted = values.slice().sort((a,b) => a-b);
  const at = p => +sorted[Math.ceil(p*sorted.length)-1].toFixed(3);
  return {n:sorted.length,p50:at(.5),p95:at(.95),max:at(1)};
}
async function timed(values, action) {
  const start = now();
  const result = await action();
  values.push(now()-start);
  return result;
}

const active = new Set();
let spawns, peak;
subscribe('child_process', ({process:child}) => {
  child.once('spawn', () => {
    spawns++;
    active.add(child);
    peak = Math.max(peak,active.size);
  });
  child.once('close', () => active.delete(child));
});
async function clean() {
  const deadline = AbortSignal.timeout(3000);
  while (active.size) await delay(5,undefined,{signal:deadline});
}
async function measure(name, scenario) {
  global.gc?.();
  const rss = [], buffers = [];
  const monitor = setInterval(() => {
    const m = process.memoryUsage();
    rss.push(m.rss);
    buffers.push(m.arrayBuffers);
  },25).unref();
  const lag = monitorEventLoopDelay({resolution:5});
  spawns = peak = 0;
  lag.enable();
  const cpu = process.cpuUsage(), start = now();
  const result = await scenario();
  await clean();
  const ms = now()-start, {user,system} = process.cpuUsage(cpu);
  clearInterval(monitor);
  lag.disable();
  global.gc?.();
  const end = process.memoryUsage();
  console.log(JSON.stringify({name,...result,ms:Math.round(ms),nodeCpuMs:Math.round((user+system)/1000),
    spawns,peak,lag95ms:+(lag.percentile(95)/1e6).toFixed(2),rssMiB:mb(Math.max(end.rss,...rss)),
    buffersMiB:mb(Math.max(end.arrayBuffers,...buffers)),endHeapMiB:mb(end.heapUsed),endBuffersMiB:mb(end.arrayBuffers)}));
}

function wav(duration) {
  return execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration='+duration,
    '-ar','48000','-ac','2','-f','wav','pipe:1'],{maxBuffer:24*1048576});
}
class Voice extends EventEmitter {
  state = {status:'ready'};
  subscribe(player) { player.subscribe(this); }
  setSpeaking() {}
  prepareAudioPacket(packet) { this.packet = packet; }
  dispatchAudio() {
    if (this.packet?.length > 3) this.emit('sent',now());
    this.packet = null;
    return true;
  }
  destroy() { this.state = {status:'destroyed'}; }
}
function room() {
  const voice = new Voice();
  const session = new MusicSession(voice,'mock',()=>{});
  return {voice,session};
}
const notice = () => assert.fail('Unexpected playback failure');

async function starts(data, slow) {
  const first = [], closed = [];
  for (let i=0; i<32; i++) {
    const {voice,session} = room();
    const sent = once(voice,'sent',{signal:AbortSignal.timeout(4000)});
    let count = 0;
    async function* source() {
      for (let pos=0; pos<data.length; pos+=7680) {
        if (slow) await delay(24);
        yield data.subarray(pos,pos+7680);
      }
    }
    const before = now();
    session.enqueue({name:'Start',duration:1,openSource() {
      if (i%4 === 3 && !count++) throw Error('Injected failure');
      return Readable.from(source(),{objectMode:false});
    }},notice);
    const [at] = await sent;
    first.push(at-before);
    await timed(closed,async () => { session.close(); await clean(); });
  }
  return {firstMs:stats(first),closeMs:stats(closed)};
}
async function transitions(data) {
  const gaps = [];
  await Promise.all([0,1].map(async id => {
    const {voice,session} = room();
    let previous, last, packets = 0;
    const finished = Promise.withResolvers();
    const deadline = setTimeout(()=>finished.reject(Error('Playback stalled')),60000);
    voice.on('sent', at => {
      const current = session.current?.id;
      if (previous && current !== previous) gaps.push(at-last);
      previous = current;
      last = at;
      packets++;
    });
    session.changed = () => {
      if (session.stats.finished===48) finished.resolve();
    };
    session.enqueueMany(Array.from({length:48},(_,i) => ({
      name:id+'-'+i,duration:.6,openSource:() => Readable.from([data])
    })),notice);
    try {
      await finished.promise;
      assert.equal(packets,48*30);
    } finally { clearTimeout(deadline); session.close(); }
  }));
  assert.equal(gaps.length,94);
  return {gapMs:stats(gaps)};
}

async function pauseAndSkip(data) {
  let bytes = 0;
  const rooms = [room(),room()];
  const started = rooms.map(({voice,session}) => {
    const sent = once(voice,'sent',{signal:AbortSignal.timeout(5000)});
    session.enqueueMany(Array.from({length:8},(_,i) => ({
      name:String(i),duration:60,openSource:() => Readable.from((function* () {
        for (let pos=0; pos<data.length; pos+=65536) {
          const chunk = Buffer.from(data.subarray(pos,pos+65536));
          bytes += chunk.length;
          yield chunk;
        }
      })(),{objectMode:false})
    })),notice);
    return sent;
  });
  await Promise.all(started);
  rooms.forEach(({session}) => session.player.pause());
  await delay(900);
  const paused = mb(bytes);
  const prepared = rooms.map(({session}) => [...session.intros.values()].map(r=>r.playStream.readableLength));
  assert.ok(prepared.every(intros => intros.length===2 && intros.every(Boolean)));
  for (const {session} of rooms) {
    session.player.unpause();
    for (let i=0; i<4; i++) {
      session.moveNext(session.queue.at(-1).id);
      await delay(90);
    }
    session.close();
  }
  await clean();
  return {pausedInputMiB:paused,readMiB:mb(bytes),prepared};
}

async function dsp() {
  const pcm = wav(6).subarray(-300*FRAME_BYTES);
  const track = Array.from({length:300},(_,i) => pcm.subarray(i*FRAME_BYTES,(i+1)*FRAME_BYTES));
  const times = [];
  let frames = 0;
  for (let i=0; i<50; i++) await timed(times,async () => {
    for await (const frame of levelFrames(track)) {
      mixFrame(frame);
      frames++;
    }
  });
  assert.equal(frames,15000);
  return {batchMs:stats(times),frames};
}

async function audio() {
  const data = wav(1);
  await measure('starts',() => starts(data,false));
  await measure('paced',() => starts(data,true));
  const short = wav(.6);
  await measure('transitions',() => transitions(short));
  const long = wav(60);
  await measure('pause-skip',() => pauseAndSkip(long));
}

async function provider() {
  process.env.K7_YTM_CONFIG = fileURLToPath(new URL('no-profiles.json',import.meta.url));
  const script = fileURLToPath(new URL('provider-fixture.py',import.meta.url));
  const client = new ProviderClient(script);
  const ready = [], cold = [], streams = [];
  let ipc = 0, bytes = 0;
  try {
    for (let i=0; i<5; i++) {
      if (i) {
        client.close();
        await clean();
      }
      client.start().stdout.on('data',chunk => { ipc += chunk.length; });
      assert.equal(await timed(cold,()=>client.call({op:'ready'})),'1.7.1');
    }
    const play = () => client.stream({profile:''},{kind:'track',key:'abcdefghijk'},AbortSignal.timeout(10000));
    const paused = play();
    paused.on('error',()=>{});
    await once(paused,'readable');
    for (let i=0; i<12; i++) {
      const transfer = async () => {
        let size = 0;
        for await (const chunk of play()) size += chunk.length;
        assert.equal(size,8*192000+44);
        bytes += size;
      };
      await Promise.all([0,1,2,3].map(() => timed(streams,transfer)).concat(
        Array.from({length:8},() => timed(ready,() => client.call({op:'ready'})))));
    }
    const pending = paused.readableLength;
    paused.destroy();
    await once(paused,'close');
    assert.equal(client.jobs.size,0);
    return {coldMs:stats(cold),callMs:stats(ready),streamMs:stats(streams),
      ipcMiB:mb(ipc),payloadMiB:mb(bytes),pausedBytes:pending};
  } finally { client.close(); }
}

function store(term, apple, isSong) {
  const id = Number(term.match(/\d+$/)[0]);
  const artist = 'K7 Ensemble', name = 'Test '+id;
  return Array.from({length:20},(_,i) => {
    const title = i ? 'Alternative '+id+' '+i : name;
    return apple ? {artistName:artist,collectionName:title,collectionId:id+i,trackCount:200,
      trackName:isSong ? title : undefined,trackId:id*100+i,trackTimeMillis:180000}
      : {artist:{name:artist},title,id:id+i,nb_tracks:200,record_type:'album',duration:180,
        album:isSong ? {title,id,nb_tracks:200} : undefined};
  });
}
function listing(id, apple) {
  const artist = 'K7 Ensemble', title = 'Test '+id;
  const rows = Array.from({length:200},(_,i) => apple ?
    {kind:'song',trackId:id*1000+i,trackName:'Song '+i,artistName:artist,trackNumber:i+1,discNumber:1,trackCount:200,trackTimeMillis:180000}
    : {title:'Song '+i,artist:{name:artist},id:id*1000+i,duration:180});
  return apple ? {results:[{collectionName:title,artistName:artist,trackCount:200},...rows]}
    : {title,artist:{name:artist},tracks:{data:rows},nb_tracks:200};
}
async function catalog() {
  const cold = [], warm = [], imports = [], cached = [], play = [];
  let requests = 0, bytes = 0;
  globalThis.fetch = async (input,{signal}) => {
    const url = new URL(input);
    assert.ok(['itunes.apple.com','api.deezer.com'].includes(url.hostname));
    const apple = url.hostname==='itunes.apple.com';
    requests++;
    await delay(apple ? 12 : 24,undefined,{signal});
    const term = url.searchParams.get(apple ? 'term' : 'q');
    const song = apple ? url.searchParams.get('entity')==='song' : url.pathname.endsWith('/track');
    const body = term ? {[apple ? 'results':'data']:store(term,apple,song)}
      : listing(Number(apple ? url.searchParams.get('id') : url.pathname.split('/').at(-1)),apple);
    const response = JSON.stringify(body);
    bytes += Buffer.byteLength(response);
    return new Response(response);
  };
  const i = {user:{id:'listener'},guildId:'room',commandName:'album',respond:choices=>choices};
  for (let n=1000; n<1032; n++) {
    const q = 'album K7 Ensemble Test '+n;
    const [top] = await timed(cold,()=>autocomplete(i,q,false));
    assert.equal(top.value,'https://music.apple.com/fr/album/'+n);
    const [again] = await timed(warm,()=>autocomplete(i,q,false));
    assert.deepEqual(again,top);
    const preferred = suggestedAlbum(i,q);
    assert.equal(preferred,top.value);
    const read = () => resolveCollection(collectionRequest(q),AbortSignal.timeout(2000),preferred);
    const album = await timed(imports,read);
    assert.equal(album.url,top.value);
    assert.equal(album.tracks.length,200);
    assert.equal(album.tracks.at(-1).title,'Song 199');
    const copies = await timed(cached,()=>Promise.all(Array.from({length:8},read)));
    assert.ok(copies.every(c=>c.url===album.url && c.tracks.length===200));
    const [song] = await timed(play,()=>autocomplete({...i,commandName:'play'},'K7 Ensemble Test '+n,false));
    assert.equal(song.value,'https://music.apple.com/fr/song/'+(n*100));
  }
  return {coldMs:stats(cold),cachedMs:stats(warm),importMs:stats(imports),parallelCachedMs:stats(cached),
    playMs:stats(play),requests,bytes};
}
const modes = {audio,dsp,provider,catalog};
for (const name of process.argv.length>2 ? process.argv.slice(2) : Object.keys(modes)) {
  assert.ok(Object.hasOwn(modes,name),'Choose audio, dsp, provider or catalog');
  if (name==='audio') await audio();
  else await measure(name,modes[name]);
}
