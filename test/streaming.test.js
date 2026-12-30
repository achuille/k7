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

test('downloaded sources can play the first level block, a live feed keeps five frames in reserve',async()=>{
  for (const [downloaded,expected] of [[true,20],[false,25]]) {
    let received = 0;
    async function* feed() {
      received += 20;
      yield Buffer.alloc(20*FRAME_BYTES,1);
      received += 5;
      yield Buffer.alloc(5*FRAME_BYTES,1);
    }
    const stream = frames(feed(),25,undefined,0,{downloaded});
    assert.equal((await stream.next()).value.length,FRAME_BYTES);
    assert.equal(received,expected);
    assert.equal((await Array.fromAsync(stream)).length,24);
  }
});

test('a fast 440 ms burst followed by a network gap does not start playback early',async()=>{
  const resumed=Promise.withResolvers();
  async function* feed() {
    yield Buffer.alloc(22*FRAME_BYTES,1);
    await resumed.promise;
    yield Buffer.alloc(3*FRAME_BYTES,2);
  }
  const stream=frames(feed(),25,undefined,0,{downloaded:false});
  let started=false;
  const first=stream.next().then(x=>{started=true;return x.value});
  await tick();
  try { assert.equal(started,false); }
  finally { resumed.resolve(); }
  const output=Buffer.concat([await first,...await Array.fromAsync(stream)]);
  assert.deepEqual(output,Buffer.concat([Buffer.alloc(22*FRAME_BYTES,1),Buffer.alloc(3*FRAME_BYTES,2)]));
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

const partial = (start,body) => new Response(body,{status:206,headers:{
  'content-type':'audio/mp4','content-range':`bytes ${start}-5/6`,'content-length':String(6-start)
}});

test('a broken partial response continues at the first missing byte without repeating the intro',async t=>{
  const calls=[],describe=t.mock.fn();
  t.mock.method(globalThis,'fetch',async (url,{headers,signal})=>{
    calls.push([url.href,headers.Range,signal]);
    if(calls.length===2)return partial(3,'def');
    let first=true;
    return partial(0,new ReadableStream({pull(out){
      if(!first)return out.error(new TypeError('connection closed'));
      first=false;
      out.enqueue(Buffer.from('abc'));
    }}));
  });
  const data=await Array.fromAsync(directAudio({...metadata},page,t.signal,describe));
  assert.equal(Buffer.concat(data).toString(),'abcdef');
  assert.deepEqual(calls.map(([url,range])=>[url,range]),[[metadata.url,'bytes=0-5'],[metadata.url,'bytes=3-5']]);
  assert.ok(calls.every(([,,signal])=>signal.aborted));
  assert.equal(describe.mock.callCount(),1);
});

test('a short response cannot loop on tiny fragments or append overlapping bytes',async t=>{
  for(const [other,expected] of [[partial(0,'abcdef'),'abc'],[partial(3,'d'),'abcd'],[new Response('abcdef'),'abc']]){
    const calls=[];
    const fetch=t.mock.method(globalThis,'fetch',async (_,opts)=>{
      calls.push(opts.headers.Range);
      return calls.length===1?partial(0,'abc'):other;
    });
    const chunks=[];
    await assert.rejects(async()=>{for await(const b of directAudio({...metadata},page,t.signal))chunks.push(b)});
    assert.deepEqual(calls,['bytes=0-5','bytes=3-5']);
    assert.equal(Buffer.concat(chunks).toString(),expected);
    fetch.mock.restore();
  }
});

test('a long prefetched file can continue through multiple drops including one in the last MiB',async t=>{
  // The third connection delivered 704 KiB, just under half of the remaining audio.
  const size=9046117, ranges=[], cuts=[4308960,7520208,8241104,8912832,size];
  t.mock.method(globalThis,'fetch',async (_,{headers})=>{
    const start=Number(headers.Range.slice(6).split('-')[0]);
    ranges.push(start);
    return new Response(Buffer.alloc(cuts[ranges.length-1]-start,ranges.length),{status:206,headers:{
      'content-type':'audio/mp4','content-range':`bytes ${start}-${size-1}/${size}`,'content-length':String(size-start)
    }});
  });
  const audio=Buffer.concat(await Array.fromAsync(directAudio({...metadata,filesize:size},page,t.signal)));
  assert.deepEqual(ranges,[0,...cuts.slice(0,-1)]);
  assert.equal(audio.length,size);
  assert.deepEqual(cuts.map(end=>audio[end-1]),[1,2,3,4,5]);
});

test('a stalled tail after a cached intro resumes once with its own deadline',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const calls=[];
  t.mock.method(globalThis,'fetch',async (_,{headers,signal})=>{
    calls.push(headers.Range);
    if(calls.length===2)return partial(3,'def');
    return partial(2,new ReadableStream({start(out){
      out.enqueue(Buffer.from('c'));
      signal.addEventListener('abort',()=>out.error(signal.reason),{once:true});
    }}));
  });
  const stream=directAudio({...metadata,prefix:Promise.resolve(Buffer.from('ab'))},page,t.signal);
  assert.equal((await stream.next()).value.toString(),'ab');
  assert.equal((await stream.next()).value.toString(),'c');
  const tail=stream.next();
  await tick();
  t.mock.timers.tick(4100);
  assert.equal((await tail).value.toString(),'def');
  assert.equal((await stream.next()).done,true);
  assert.deepEqual(calls,['bytes=2-5','bytes=3-5']);
});

test('stopping after a partial response does not request the tail',async t=>{
  const ac=new AbortController();
  const fetch=t.mock.method(globalThis,'fetch',async()=>partial(0,'abc'));
  const stream=directAudio({...metadata},page,ac.signal);
  assert.equal((await stream.next()).value.toString(),'abc');
  ac.abort();
  await assert.rejects(stream.next(),{name:'AbortError'});
  assert.equal(fetch.mock.callCount(),1);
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

function syntheticWav(seconds){
  return execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=598:sample_rate=48000:duration='+seconds,
    '-ac','2','-f','wav','pipe:1']);
}

test('recovery bypasses a complete HTTP body when the recording itself was cut short',async t=>{
  const {PublicAudio}=await import('../dist/external.js');
  const player=new PublicAudio('stub');
  const item={artist:'Workshop',title:'Resume',name:'Workshop — Resume',duration:2,catalogUrl:'https://music.apple.com/fr/song/201'};
  const cut=syntheticWav(0.6),full=syntheticWav(2);
  let attempts=0;
  player.candidates=async()=>[{...item,url:page}];
  player.open=async function*(url,signal,describe){
    assert.equal(url,page);
    describe({...item,sourcePage:page});
    yield ++attempts===1?cut:full;
  };
  const decode=async track=>{
    const controller=new AbortController();
    t.after(()=>controller.abort());
    return Buffer.concat(await Array.fromAsync(openAudio(track,controller,()=>{}).playStream));
  };
  const result=await decode(player.fromCatalog(item));
  assert.equal(attempts,2);
  assert.equal(result.length,100*FRAME_BYTES);
  const reference=await decode({...item,openSource:()=>Readable.from([full])});
  assert.deepEqual(result,reference);
  assert.deepEqual(await decode(player.fromCatalog(item)),reference);
  assert.equal(attempts,2);
});

test('a recording that never decodes cannot become the preferred source on the next play',async t=>{
  const {PublicAudio}=await import('../dist/external.js');
  const player=new PublicAudio('stub');
  const item={artist:'Workshop',title:'Missing',name:'Missing',duration:2,catalogUrl:'https://music.apple.com/fr/song/202'};
  const pages=Array.from({length:5},(_,i)=>'https://www.youtube.com/watch?v=abcdefghij'+i);
  player.recordings=async()=>pages.map(url=>({...item,url}));
  player.open=async function*(url,signal,describe){
    describe({...item,sourcePage:url});
    yield Buffer.from('not an audio recording');
  };
  const controller=new AbortController();
  t.after(()=>controller.abort());
  const resource=openAudio(player.fromCatalog(item),controller,()=>{});
  await assert.rejects(Array.fromAsync(resource.playStream),{code:'K7_DECODE'});
  assert.equal(player.memory.get(item.catalogUrl),undefined);
  assert.ok(pages.every(url=>!player.replays.has(url)));
});

test('a catalog link inside a playlist skips a corrupt recording before the first frame',async t=>{
  const {PublicAudio}=await import('../dist/external.js');
  const player=new PublicAudio('stub');
  const link={service:'Deezer',id:'505',url:'https://www.deezer.com/track/505'};
  t.mock.method(globalThis,'fetch',async()=>Response.json({
    id:505,title:'Synthetic',artist:{name:'Example'},duration:2
  }));
  const urls=['https://soundcloud.com/demo/corrupt','https://soundcloud.com/demo/working'];
  const seen=[],wav=syntheticWav(2);
  player.recordings=async item=>urls.map(url=>({...item,url}));
  player.openResolved=(url,signal,describe)=>{
    seen.push(url);
    describe({sourcePage:url,duration:2});
    return Readable.from([url===urls[0]?Buffer.from('corrupt'):wav]);
  };
  const controller=new AbortController();
  t.after(()=>controller.abort());
  const resource=openAudio(player.fromLink(link),controller,()=>{});
  assert.equal((await Array.fromAsync(resource.playStream)).length,100);
  assert.deepEqual(seen,urls);
  assert.equal(player.memory.get(link.url).url,urls[1]);
});

test('two decoders retry the exact page each started, even for an unpinned search',async t=>{
  const {PublicAudio}=await import('../dist/external.js');
  const player=new PublicAudio('stub');
  const cut=syntheticWav(0.55),full=syntheticWav(2);
  const urls=['https://soundcloud.com/test/first','https://soundcloud.com/test/second'];
  const started=new Map(),resumed=new Map();
  const shared=player.track('search',{duration:2},(signal,describe)=>{
    const url=urls[started.size];
    if(!url) throw Error('A partial recording must not trigger a new search');
    started.set(signal,url);
    describe({sourcePage:url});
    return Readable.from([cut]);
  });
  player.openResolved=(url,signal)=>{
    resumed.set(signal,url);
    return Readable.from([full]);
  };
  const runs=urls.map(async()=>{
    const controller=new AbortController();
    t.after(()=>controller.abort());
    const frames=await Array.fromAsync(openAudio({...shared},controller,()=>{}).playStream);
    assert.equal(frames.length,100);
  });
  await Promise.all(runs);
  assert.deepEqual(resumed,started);
  assert.equal(new Set(resumed.values()).size,2);
});

test('resuming a catalog recording cannot rename it after its uploader',async t=>{
  const {PublicAudio}=await import('../dist/external.js');
  const player=new PublicAudio('stub');
  const item={artist:'Workshop',title:'Resume',name:'Workshop — Resume',duration:2,catalogUrl:'https://music.apple.com/fr/song/203'};
  const track=player.fromCatalog(item);
  const cut=syntheticWav(0.55),full=syntheticWav(2);
  let attempts=0;
  player.recordings=async()=>[{...item,url:page}];
  player.openResolved=(url,signal,describe)=>{
    describe?.({artist:'Uploader',title:'Upload',name:'Uploader — Upload',sourcePage:url,duration:2});
    return Readable.from([++attempts===1?cut:full]);
  };
  const controller=new AbortController();
  t.after(()=>controller.abort());
  const resource=openAudio(track,controller,()=>{},{describe:data=>Object.assign(track,data)});
  assert.equal((await Array.fromAsync(resource.playStream)).length,100);
  assert.equal(attempts,2);
  assert.equal(track.sourcePage,page);
  assert.equal(track.name,item.name);
  assert.equal(track.title,item.title);
  assert.equal(track.artist,item.artist);
});
