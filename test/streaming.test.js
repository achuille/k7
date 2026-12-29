import test from 'node:test';
import assert from 'node:assert/strict';
import {channel} from 'node:diagnostics_channel';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {Readable} from 'node:stream';
import {setImmediate as tick, setTimeout as delay} from 'node:timers/promises';
import {frames, openAudio} from '../dist/audio.js';
import {FRAME_BYTES} from '../dist/mixer.js';
import {directAudio} from '../dist/youtube.js';

const page = 'https://www.youtube.com/watch?v=abcdefghijk';
const metadata = {id:'abcdefghijk',url:'https://test.googlevideo.com/demo',filesize:6,title:'Test',duration:1};

test('fast sources can play the first level block, a real-time feed keeps five frames in reserve',async t=>{
  let time = 0;
  t.mock.method(performance,'now',()=>time);
  for (const [arrival,expected] of [[230,20],[400,25]]) {
    let received = 0;
    async function* feed() {
      time += arrival;
      received += 20;
      yield Buffer.alloc(20*FRAME_BYTES,1);
      received += 5;
      yield Buffer.alloc(5*FRAME_BYTES,1);
    }
    const stream = frames(feed(),25);
    assert.equal((await stream.next()).value.length,FRAME_BYTES);
    assert.equal(received,expected);
    assert.equal((await Array.fromAsync(stream)).length,24);
  }
});

test('a paused consumer does not time out a healthy CDN response',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let scope;
  t.mock.method(globalThis,'fetch',async (url,{signal})=>{
    scope = signal;
    return new Response(new ReadableStream({start(out) {
      out.enqueue(Buffer.from('abc'));
      out.enqueue(Buffer.from('def'));
      out.close();
    }}),{headers:{'content-type':'audio/mp4','content-length':'6'}});
  });
  const reader = directAudio({...metadata},page,t.signal);
  t.after(()=>reader.return());
  assert.equal((await reader.next()).value.toString(),'abc');
  t.mock.timers.tick(45000);
  assert.equal(scope.aborted,false);
  assert.equal((await reader.next()).value.toString(),'def');
  assert.ok((await reader.next()).done);
  assert.equal(scope.aborted,true);
});

test('an outstanding CDN read still has a deadline',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const started = Promise.withResolvers();
  t.mock.method(globalThis,'fetch',async (url,{signal})=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    started.resolve();
  }));
  const pending = assert.rejects(directAudio({...metadata},page,t.signal).next(),{name:'AbortError'});
  await started.promise;
  t.mock.timers.tick(4100);
  await pending;
});

test('a missing catalog recording does not launch a decoder',async t=>{
  const children = [];
  const spawn = channel('child_process');
  const observe = ({process})=>children.push(process);
  spawn.subscribe(observe);
  t.after(()=>spawn.unsubscribe(observe));
  const resource = openAudio({openSource(){
    throw Object.assign(Error('Missing'),{code:'K7_MATCH'});
  }},new AbortController(),()=>{});
  await assert.rejects(Array.fromAsync(resource.playStream),{code:'K7_MATCH'});
  assert.equal(children.length,0);
});

test('stop closes an unresolved source promptly and destroys its late result',{timeout:3000},async t=>{
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  const controller = new AbortController();
  const {playStream} = openAudio({openSource(){
    started.resolve();
    return pending.promise;
  }},controller,()=>assert.fail('cancelled source reported as a failure'));
  const late = new Readable({read(){}});
  t.after(()=>{ pending.resolve(late); late.destroy(); });
  const closed = new Promise(resolve=>playStream.once('close',()=>resolve(true)));
  await started.promise;
  controller.abort();
  assert.ok(await Promise.race([closed,delay(250,false,{ref:false})]));
  pending.resolve(late);
  await tick();
  assert.ok(late.destroyed);
});

test('a provider can abort its request before returning a stream promise',async t=>{
  const controller = new AbortController();
  const stream = new Readable({read(){}});
  t.after(()=>stream.destroy());
  const resource = openAudio({openSource(){
    controller.abort();
    return Promise.resolve(stream);
  }},controller,()=>assert.fail('cancelled source reported as a failure'));
  await tick();
  assert.ok(resource.playStream.closed);
  assert.ok(stream.destroyed);
});

test('two prefetched intros cannot download entire long recordings while paused',{timeout:5000},async t=>{
  const wav = execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=60:sample_rate=48000',
    '-ac','2','-f','wav','pipe:1'],{maxBuffer:12*1024*1024});
  await Promise.all([0,1].map(async ()=>{
    const controller = new AbortController();
    t.after(()=>controller.abort());
    let bytes = 0;
    function* chunks(){
      for (let pos=0; pos<wav.length; pos+=65536) {
        const part = wav.subarray(pos,pos+65536);
        bytes += part.length;
        yield part;
      }
    }
    const source = Readable.from(chunks(),{objectMode:false});
    const resource = openAudio({duration:60,openSource:()=>source},controller,()=>assert.fail('decode failed'));
    await once(resource.playStream,'readable',{signal:t.signal});
    while (resource.playStream.readableLength<resource.playStream.readableHighWaterMark) {
      await delay(5,undefined,{signal:t.signal});
    }
    assert.ok(resource.playStream.readableLength>100,'not enough frames for a full crossfade');
    assert.ok(bytes<4*1024*1024,'too much input buffered: '+bytes);
    controller.abort();
  }));
});
