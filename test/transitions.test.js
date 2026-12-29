import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {Readable} from 'node:stream';
import {setTimeout as wait} from 'node:timers/promises';
import {AudioPlayerStatus, VoiceConnectionStatus} from '@discordjs/voice';
import {openAudio} from '../dist/audio.js';
import {createEncoder, mixFrame} from '../dist/mixer.js';
import {MusicSession} from '../dist/session.js';
import {PublicAudio} from '../dist/external.js';

class Connection extends EventEmitter {
  state={status:VoiceConnectionStatus.Ready};
  packets=[];
  subscribe(player){ return player.subscribe(this); }
  setSpeaking(){}
  prepareAudioPacket(packet){ this.packets.push(Buffer.from(packet)); }
  dispatchAudio(){}
  destroy(){ this.state={status:VoiceConnectionStatus.Destroyed}; }
}

test('skip discards the old audio and preserves the pitch and duration of the replacement', {timeout:8000}, async t=>{
  const c=new Connection();
  const s=new MusicSession(c,'test',()=>{});
  t.after(()=>s.close());
  function tone(hz, seconds) {
    const wav=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency='+hz+':duration='+seconds,'-f','wav','pipe:1']);
    return {name:String(hz),duration:seconds,openSource:()=>Readable.from([wav])};
  }
  assert.equal(s.playLabel(true),'Play');
  const playing=once(s.player,AudioPlayerStatus.Playing,{signal:t.signal});
  s.enqueue(tone(320,8),()=>assert.fail());
  await playing;
  assert.equal(s.playLabel(),'Queued');
  assert.equal(s.playLabel(true),'Playing next');
  s.enqueue(tone(960,2),()=>assert.fail());
  await wait(340);
  const next=once(s.player,AudioPlayerStatus.Playing,{signal:t.signal});
  // The replacement can send its first packet before the playing promise resumes.
  c.packets=[];
  s.skip();
  await next;
  const start=performance.now();
  await once(s.player,AudioPlayerStatus.Idle,{signal:t.signal});
  const elapsed=performance.now()-start;
  assert.ok(elapsed>=1850 && elapsed<2350,'wall clock '+elapsed);
  // Compare every transmitted packet against the replacement encoded on its own.
  const reference=await openAudio(tone(960,2),new AbortController(),()=>assert.fail());
  const expected=[];
  const encoder=createEncoder();
  for await (const frame of reference.playStream) expected.push(Buffer.from(encoder.encode(mixFrame(frame))));
  assert.deepEqual(c.packets.filter(p=>p.length>3),expected.filter(p=>p.length>3));
  assert.equal(s.playLabel(),'Play');
});

test('retry before the first sample searches again, while a mid-track retry stays pinned', async t=>{
  const provider=new PublicAudio(process.execPath);
  let searches=0, pinned=0;
  const make=()=>provider.track('q',{},(_signal,info)=>{searches++; info({sourcePage:'canonical'});return Readable.from(['x']);});
  provider.openResolved=()=>{pinned++;return Readable.from(['x']);};
  const track=make();
  track.openSource(t.signal);
  track.openSource(t.signal,undefined,true);
  track.openSource(t.signal);
  assert.equal(searches,2);assert.equal(pinned,1);
});

test('idle timeout checks channel occupancy again, independently of microphone settings', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const session=new MusicSession(new Connection(),'room',()=>{});
  t.after(()=>session.close());
  let present=false;
  session.hasAudience=()=>present;
  await session.advance();
  present=true;
  t.mock.timers.tick(125000);
  assert.equal(session.closed,undefined);
  present=false;
  await session.advance();
  t.mock.timers.tick(125000);
  assert.equal(session.closed,true);
});

test('a late intro starts after the outgoing track without replaying its ending', {timeout:10000}, async t=>{
  const wav=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=3','-f','wav','pipe:1']);
  const first={name:'1',duration:3,openSource:()=>Readable.from([wav])};
  const next={name:'2',duration:3,openSource:async()=>{await wait(3400);return Readable.from([wav]);}};
  const c=new Connection(), session=new MusicSession(c,'test',()=>{});
  t.after(()=>session.close());
  session.enqueueMany([first,next],()=>assert.fail());
  await once(session.player,'idle',{signal:t.signal});
  await once(session.player,'idle',{signal:t.signal});
  assert.deepEqual(session.history.map(t=>t.name),['2','1']);
  const count=c.packets.filter(p=>p.length>3).length;
  // All six seconds play once. A late transition must not mix an old tail over the intro.
  assert.ok(count>=300 && count<=302);
});

test('skip during a fade never sends the old tone again', {timeout:9000}, async t=>{
  const { Decoder } = await import('@evan/opus');
  const c=new Connection(), session=new MusicSession(c,'test',()=>{});
  t.after(()=>session.close());
  function tone(hz, seconds) {
    const wav=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency='+hz+':duration='+seconds,'-f','wav','pipe:1']);
    return {name:String(hz),duration:seconds,openSource:()=>Readable.from([wav])};
  }
  session.enqueueMany([tone(300,3),tone(1000,4)],()=>assert.fail());
  await once(session.player,'playing',{signal:t.signal});
  const old=session.player.state.resource;
  await wait(1450);
  assert.equal(session.current.name,'300');
  assert.ok(session.prepared.playbackDuration>100);
  await wait(200);
  const atSkip=c.packets.length;
  const intro=session.prepared;
  const expected=await openAudio(tone(1000,4),new AbortController(),()=>assert.fail(),{pcm:true});
  const replacement=once(session.player,'playing',{signal:t.signal});
  session.skip();
  await replacement;
  assert.equal(old.controller.signal.aborted,true);
  assert.equal(session.player.state.resource,intro);
  assert.equal(session.current.name,'1000');
  const raw=[];
  const from=intro.playbackDuration / 20;
  const mix=intro.mix;
  intro.mix=frame=>{const out=mix(frame);raw.push(out);return out;};
  await once(session.player,'idle',{signal:t.signal});
  let n=0;
  for await (const frame of expected.playStream) {
    if (n>=from) assert.equal(frame.equals(raw[n-from]),true,'changed PCM frame '+n);
    n++;
  }
  assert.equal(raw.length,n-from);
  const decoder=new Decoder({channels:2,sample_rate:48000});
  const pcm=c.packets.map(p=>Buffer.from(decoder.decode(p)));
  const level=(p,hz)=>{
    let x=0,y=0;
    for(let i=0;i<p.length;i+=4){
      const theta=2*Math.PI*hz*i/4/48000;
      x+=p.readInt16LE(i)*Math.cos(theta);y+=p.readInt16LE(i)*Math.sin(theta);
    }
    return Math.hypot(x,y)*8/p.length;
  };
  assert.ok(level(pcm[20],300)>1800);
  assert.ok(pcm.slice(atSkip+5).length>120);
  assert.ok(pcm.slice(atSkip+3).length>120);
  for (let i=atSkip+3;i+6<pcm.length;i++) {
    const window=Buffer.concat(pcm.slice(i,i+6));
    assert.ok(level(window,300)<100,'old track leaked at '+i);
    assert.ok(level(window,1000)>160,'new track dropped at '+i);
  }
  assert.equal(intro.playbackDuration,4000);
});

test('fast skips abort a pending source and invalidate its late completion', {timeout:5000}, async t=>{
  const c=new Connection(), session=new MusicSession(c,'test',()=>{});
  t.after(()=>session.close());
  const wav=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=1','-f','wav','pipe:1']);
  const signals=[];
  const delayed={name:'Canceled',openSource:async signal=>{signals.push(signal);await wait(300);return Readable.from([wav]);}};
  session.enqueueMany([delayed,delayed,{name:'Final',openSource:()=>Readable.from([wav])}],()=>assert.fail());
  for(let i=0;i<2;i++){await wait(50);assert.equal(session.skip(),true);}
  await once(session.player,'playing',{signal:t.signal});
  assert.equal(signals.length,2);
  assert.ok(signals.every(signal=>signal.aborted));
  await once(session.player,'idle',{signal:t.signal});
  assert.deepEqual(session.history.map(track=>track.name),['Final']);
});

test('a brief pause preserves a downloaded intro and skip consumes it exactly once', {timeout:5000}, async t=>{
  const c=new Connection(), session=new MusicSession(c,'test',()=>{});
  t.after(()=>session.close());
  const wav=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=8','-f','wav','pipe:1']);
  let opens=0;
  session.enqueueMany([{name:'First',duration:8,openSource:()=>Readable.from([wav])},
    {name:'Second',duration:8,openSource:()=>{opens++;return Readable.from([wav]);}}],()=>assert.fail());
  await once(session.player,'playing',{signal:t.signal});
  const prepared=session.prepared;
  await once(prepared.playStream,'readable',{signal:t.signal});
  assert.equal(prepared.downloaded,true);
  session.player.pause();
  await wait(200);
  session.player.unpause();
  const after=once(session.player,'playing',{signal:t.signal});
  session.skip();
  await after;
  assert.equal(session.player.state.resource,prepared);
  assert.equal(opens,1);
});

test('swapping untouched intros reuses both decoders and clearing cancels both', {timeout:5000}, async t=>{
  const c=new Connection(), session=new MusicSession(c,'test',()=>{});
  t.after(()=>session.close());
  const wav=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=2','-f','wav','pipe:1']);
  const make=name=>({name,duration:2,openSource:()=>Readable.from([wav])});
  session.enqueueMany(['Current','First','Second'].map(make),()=>assert.fail());
  await once(session.player,'playing',{signal:t.signal});
  const first=session.prepared;
  await once(first.playStream,'readable',{signal:t.signal});
  const second=session.queue[1];
  const secondIntro=session.intros.get(second);
  session.moveNext(second.id);
  assert.equal(first.controller.signal.aborted,false);
  assert.equal(session.intros.get(session.queue[1]),first);
  const displaced=session.prepared;
  assert.equal(displaced,secondIntro);
  assert.equal(displaced.metadata,second);
  session.clearQueue();
  assert.equal(first.controller.signal.aborted,true);
  assert.equal(displaced.controller.signal.aborted,true);
  assert.equal(session.prepared,undefined);
  await once(session.player,'idle',{signal:t.signal});
  assert.equal(session.current,undefined);
  assert.deepEqual(session.history.map(t=>t.name),['Current']);
});

test('moving an intro that already entered a crossfade cancels it and restarts it from zero', {timeout:5000}, async t=>{
  const session=new MusicSession(new Connection(),'mock',()=>{});
  t.after(()=>session.close());
  const wav=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=4','-f','wav','pipe:1']);
  session.enqueueMany(['Current','First','Second'].map(name=>({name,duration:4,openSource:()=>Readable.from([wav])})));
  await once(session.player,'playing',{signal:t.signal});
  const first=session.prepared;
  while(!first.playbackDuration) await wait(10,undefined,{signal:t.signal});
  const second=session.intros.get(session.queue[1]);
  session.moveNext(session.queue[1].id);
  assert.equal(first.controller.signal.aborted,true);
  assert.equal(session.prepared,second);
  const restarted=session.intros.get(first.metadata);
  assert.notEqual(restarted,first);
  assert.equal(restarted.playbackDuration,0);
  session.clearQueue();
  assert.equal(restarted.controller.signal.aborted,true);
  assert.equal(second.controller.signal.aborted,true);
});

test('a burst of queue changes only opens the final two replacement intros', {timeout:5000}, async t=>{
  const session=new MusicSession(new Connection(),'mock',()=>{});
  t.after(()=>session.close());
  const audio=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=14:sample_rate=16000','-f','wav','pipe:1']);
  const opens=[];
  session.enqueueMany(Array.from({length:14},(_,n)=>({name:String(n),duration:14,openSource(){
    opens.push(String(n));
    return Readable.from([audio]);
  }})));
  await once(session.player,'playing',{signal:t.signal});
  await wait(60);
  assert.deepEqual(opens,['0','1','2']);
  for(let n=0;n<8;n++)session.moveNext(session.queue.at(-1).id);
  assert.deepEqual(opens,['0','1','2']);
  const head=session.queue.slice(0,2);
  while(!head.every(t=>session.intros.get(t)?.playStream.readableLength))await wait(5,undefined,{signal:t.signal});
  assert.deepEqual(opens,['0','1','2',...head.map(t=>t.name)]);
  session.moveNext(session.queue.at(-1).id);
  const expected=session.prepared;
  const playing=once(session.player,'playing',{signal:t.signal});
  session.skip();
  await playing;
  assert.equal(session.player.state.resource,expected);
  assert.equal(opens.filter(name=>name===expected.metadata.name).length,1);
  session.clearQueue();
  const closedAt=opens.length;
  await wait(180);
  assert.equal(opens.length,closedAt);
});

test('first join trims extra digital silence without changing the next song', async t=>{
  const wav=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=600:duration=1',
    '-af','adelay=1000:all=1','-ar','48000','-ac','2','-f','wav','pipe:1']);
  const c=new Connection();
  const session=new MusicSession(c,'test',()=>{});
  t.after(()=>session.close());
  function load(name) {
    const entry={name,sourcePage:'https://www.youtube.com/watch?v=JhulBGMA7G4',openSource:()=>Readable.from([wav])};
    return entry;
  }
  const current=session.current=load('first');
  async function leadingZeros(track) {
    const res=session.load(track);
    let count=0;
    try {
      for await (const frame of res.playStream){
        if(frame.some(value=>value!==0))break;
        count++;
      }
      return count;
    }finally{res.controller.abort();}
  }
  assert.equal(await leadingZeros(current),0);
  assert.ok(await leadingZeros(load('next'))>=19);
});

test('two consecutive failures stop only the broken import and notify once', {timeout:5000}, async t=>{
  const session=new MusicSession(new Connection(),'test',()=>{});
  t.after(()=>session.close());
  const attempts=new Set(), notices=[];
  const album=Array.from({length:42},(_,i)=>({name:String(i),openSource(){
    attempts.add(i);
    throw Error('unavailable');
  }}));
  session.enqueueMany(album,name=>notices.push(name));
  const wav=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=2','-f','wav','pipe:1']);
  session.enqueue({name:'Other request',openSource:()=>Readable.from([wav])},()=>assert.fail());
  await once(session.player,'playing',{signal:t.signal});
  assert.equal(session.current.name,'Other request');
  assert.equal(session.queue.length,40);
  assert.equal(session.prepared,undefined);
  assert.ok(session.queue.every(entry=>entry.batch.held));
  session.skip();
  await wait(50);
  assert.equal(session.current,undefined);
  assert.equal(session.playLabel(),'Play');
  session.enqueue({name:'New request',openSource:()=>Readable.from([wav])},()=>assert.fail());
  await once(session.player,'playing',{signal:t.signal});
  assert.equal(session.current.name,'New request');
  assert.equal(session.queue.length,40);
  assert.deepEqual([...attempts],[0,1]);
  assert.equal(notices.length,1);
});

test('stop cancels the album before any late failures can advance it', async()=>{
  const session=new MusicSession(new Connection(),'test',()=>{});
  let notices=0;
  session.enqueueMany(Array(42).fill({name:'Unavailable',openSource(){throw Error('offline')}}),()=>notices++);
  session.close();
  await wait(50);
  assert.equal(notices,0);
  assert.equal(session.queue.length,0);
  assert.equal(session.current,undefined);
});

test('two unavailable recordings do not discard the rest of a 20-track album', {timeout: 5000}, async t => {
  const session = new MusicSession(new Connection(), 'test', () => {});
  t.after(() => session.close());
  const wav = execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','anullsrc=d=2','-f','wav','pipe:1']);
  const notices = [];
  session.enqueueMany(Array.from({length: 20}, (_, i) => ({
    name: String(i + 1),
    openSource() {
      if (i === 4 || i === 5) throw Error('unavailable');
      return Readable.from([wav]);
    }
  })), name => notices.push(name));
  for (let i = 1; i <= 4; i++) {
    await once(session.player, 'playing', {signal: t.signal});
    assert.equal(session.current.name, String(i));
    session.skip();
  }
  await once(session.player, 'playing', {signal: t.signal});
  assert.equal(session.current.name, '7');
  assert.equal(session.queue.length, 13);
  assert.deepEqual(notices, ['5']);
});

test('a failed import holds its tail without spinning and can continue exactly once', {timeout: 5000}, async t => {
  const {playerCard} = await import('../dist/views.js');
  const session = new MusicSession(new Connection(), 'test', () => {});
  t.after(() => session.close());
  const attempts = new Set(), notices = [];
  const wav = execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','anullsrc=d=2','-f','wav','pipe:1']);
  const held = Promise.withResolvers();
  session.changed = () => {
    if (!session.current && session.queue[0]?.batch?.held) held.resolve();
  };
  session.enqueueMany(Array.from({length: 20}, (_, i) => ({name: String(i + 1), openSource() {
    attempts.add(i);
    if (i < 3) throw Error('unavailable');
    return Readable.from([wav]);
  }})), name => notices.push(name));
  await held.promise;
  await session.advance();
  assert.deepEqual([...attempts], [0,1,2]);
  assert.equal(session.queue.length, 17);
  assert.equal(notices.length, 1);
  const card = playerCard({session, instance:'test'});
  const id = session.queue[0].id;
  assert.ok(card.components[0].components.some(b => b.custom_id === 'k7:test:continue:'+id));
  assert.equal(session.resumeBatch('stale'), false);
  assert.equal(session.resumeBatch(id), true);
  assert.equal(session.resumeBatch(id), false);
  await once(session.player, 'playing', {signal:t.signal});
  assert.equal(session.current.name, '4');
  assert.equal(session.queue.length, 16);
});

test('player shows a safe reason and the official link for a failed recording', {timeout: 5000}, async t => {
  const {playerCard} = await import('../dist/views.js');
  const session = new MusicSession(new Connection(), 'test', () => {});
  t.after(() => session.close());
  const catalogUrl = 'https://music.apple.com/fr/song/6834948909';
  for (const [code, label] of [['K7_MATCH','No matching recording'],['K7_SOURCE','Audio source unavailable'],
    ['K7_DURATION','Wrong track length'],['INVALID','Invalid audio file']]) {
    const failure = Promise.withResolvers();
    session.enqueue({name:'Title', catalogUrl, openSource() {
      if (code === 'INVALID') return Readable.from([Buffer.from('bad file')]);
      throw Object.assign(Error('sensitive provider message'), {code});
    }}, failure.resolve);
    await failure.promise;
    const card = playerCard({session, instance:'test'});
    assert.equal(card.embeds[0].author.name, label);
    assert.equal(card.embeds[0].url, catalogUrl);
    assert.doesNotMatch(JSON.stringify(card), /sensitive provider/);
    assert.equal(card.components[0].components[0].label,'Retry 1 track');
    session.clearQueue();
  }
});

test('catalog lists pass a long gap, play later recordings in order and isolate misses', {timeout: 5500}, async t => {
  const session = new MusicSession(new Connection(),'test',()=>{});
  t.after(()=>session.close());
  const wav = execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','anullsrc=d=2','-f','wav','pipe:1']);
  const attempts = [], notices = [];
  let restored = false;
  const items = Array.from({length:8},(_,i)=>({
    name:String(i), artist:'Artist', title:String(i), catalogUrl:'https://music.apple.com/fr/song/'+i,
    openSource(){
      attempts.push(i);
      if(!restored && i<6) throw Object.assign(Error('no match'),{code:i===3?'K7_SOURCE':'K7_MATCH'});
      return Readable.from([wav]);
    }
  }));
  session.enqueueMany(items,name=>notices.push(name));
  await once(session.player,'playing',{signal:t.signal});
  assert.equal(session.current.name,'6');
  assert.equal(session.queue[0].name,'7');
  assert.deepEqual(notices,['0']);
  assert.equal(attempts.filter(i=>i===0).length,1);
  const next = once(session.player,'playing',{signal:t.signal});
  session.skip();
  await next;
  assert.equal(session.current.name,'7');
  session.skip();
  await wait(60);
  assert.equal(session.current,undefined);
  assert.deepEqual(session.queue.map(t=>t.name),['0','1','2','3','4','5']);
  assert.ok(session.queue.every(t=>t.batch.held));
  assert.equal(session.prepared,undefined);
  restored = true;
  const playing = once(session.player,'playing',{signal:t.signal});
  assert.equal(session.resumeBatch(session.queue[0].id),true);
  await playing;
  assert.equal(session.current.name,'0');
  assert.equal(session.queue.length,5);
});

test('a fully unavailable catalog finishes one pass, gives another request priority and never loops', {timeout: 7000}, async t => {
  const {playerCard} = await import('../dist/views.js');
  const session = new MusicSession(new Connection(),'test',()=>{});
  t.after(()=>session.close());
  const wav = execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','anullsrc=d=2','-f','wav','pipe:1']);
  const calls = [], notices = [];
  const allHeld = Promise.withResolvers();
  session.changed = () => {
    if (!session.current && session.queue.length === 42 && session.queue.every(e=>e.batch?.held)) allHeld.resolve();
  };
  session.enqueueMany(Array.from({length:42},(_,i)=>({
    name:'Recording '+i, artist:'Artist', title:'Track '+i, catalogUrl:'https://music.apple.com/fr/song/'+i,
    openSource() { calls.push(i); throw Object.assign(Error('no match'),{code:'K7_MATCH'}); }
  })), name=>notices.push(name));
  session.enqueue({name:'Other request',openSource:()=>Readable.from([wav])},()=>assert.fail());
  await once(session.player,'playing',{signal:t.signal});
  assert.equal(session.current.name,'Other request');
  assert.equal(session.queue[0].name,'Recording 2');
  session.skip();
  await allHeld.promise;
  await session.advance();
  await wait(100);
  assert.equal(notices.length,1);
  assert.equal(session.current,undefined);
  assert.equal(session.queue.length,42);
  assert.deepEqual([...new Set(calls)],Array.from({length:42},(_,i)=>i));
  assert.equal(calls.filter(n=>n!==2).length,41);
  assert.equal(playerCard({session,instance:'test'}).components[0].components[0].label,'Retry 42 tracks');
  assert.equal(session.clearQueue(),true);
  assert.equal(session.queue.length,0);
});

test('a single transient failure stays available for retry and can reach the end of playback', {timeout:5000}, async t=>{
  const session=new MusicSession(new Connection(),'test',()=>{});
  t.after(()=>session.close());
  const wav=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=0.6','-f','wav','pipe:1']);
  const failed=Promise.withResolvers();
  let restored=false;
  session.enqueue({name:'Solo',openSource(){
    if(!restored) throw Object.assign(Error(),{code:'K7_SEARCH'});
    return Readable.from([wav]);
  }},failed.resolve);
  await failed.promise;
  assert.equal(session.queue.length,1);
  assert.equal(session.history.length,0);
  restored=true;
  const done=once(session.player,'idle',{signal:t.signal});
  assert.equal(session.resumeBatch(session.queue[0].id),true);
  await done;
  assert.deepEqual(session.history.map(t=>t.name),['Solo']);
  assert.ok(session.connection.packets.length>=30);
  assert.equal(session.queue.length,0);
});

test('a playlist of individual links keeps unavailable entries and plays the next working link', {timeout:5000}, async t=>{
  const s=new MusicSession(new Connection(),'test',()=>{});
  t.after(()=>s.close());
  const wav=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','anullsrc=d=1','-f','wav','pipe:1']);
  const outcome=Promise.withResolvers();
  s.player.once('playing',()=>outcome.resolve(s.current.name));
  s.changed=()=>{if(!s.current&&s.queue[0]?.batch?.held)outcome.resolve('held');};
  s.enqueueMany([1,2,3,4].map(n=>({name:'Track '+n,externalUrl:'https://example.org/'+n,openSource(){
    if(n!==4)throw Object.assign(Error(),{code:'K7_MATCH'});
    return Readable.from([wav]);
  }})),()=>{});
  assert.equal(await outcome.promise,'Track 4');
  assert.deepEqual(s.queue.map(t=>t.name),['Track 1','Track 2','Track 3']);
  assert.ok(s.queue.every(t=>t.batch.held));
});
