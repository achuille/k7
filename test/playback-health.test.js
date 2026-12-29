import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {Readable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {execFileSync} from 'node:child_process';
import {subscribe,unsubscribe} from 'node:diagnostics_channel';
import {MusicSession} from '../dist/session.js';
import {openAudio,stopStandby} from '../dist/audio.js';
import {VoiceConnectionDisconnectReason as Reason,joinVoiceChannel,getVoiceConnection} from '@discordjs/voice';
import {VoiceStatus} from '../dist/status.js';

class Voice extends EventEmitter {
  state={status:'ready'};
  packets=[];
  rejoins=0;
  subscribe(p){p.subscribe(this);}
  setSpeaking(){}
  prepareAudioPacket(buf){this.packets.push(Buffer.from(buf));}
  dispatchAudio(){return true;}
  change(status,details={}){
    const was=this.state;
    this.state={status,...details};
    this.emit('stateChange',was,this.state);
    if(was.status!==status)this.emit(status,was,this.state);
  }
  rejoin(){this.rejoins++;this.change('signalling');return true;}
  destroy(){this.change('destroyed');}
}
function start(t,initial='ready'){
  const c=new Voice();
  c.change(initial);
  const s=new MusicSession(c,'mock',()=>{});
  t.after(()=>s.close());
  return s;
}
function wav(seconds,hz=330){
  return execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency='+hz+':sample_rate=48000:duration='+seconds,'-ac','2','-f','wav','pipe:1']);
}
function tone(name,seconds,hz){
  const payload=wav(seconds,hz);
  return {name,duration:seconds,openSource:()=>Readable.from([payload])};
}
const networkError=()=>Object.assign(Error('private data'),{code:'ECONNRESET'});

test('a transient voice error during the initial handshake does not discard the request',{timeout:4000},async t=>{
  const s=start(t,'connecting'),c=s.connection;
  const notices=[];
  s.enqueue(tone('Handshake',0.6),name=>notices.push(name));
  c.emit('error',networkError());
  await delay(80);
  assert.equal(s.current?.name,'Handshake');
  assert.equal(c.packets.length,0);
  const done=once(s.player,'idle',{signal:t.signal});
  c.change('ready');
  await done;
  assert.ok(c.packets.length>=30);
  assert.deepEqual(notices,[]);
  assert.equal(c.listenerCount('ready'),1);
});

test('a voice interruption pauses Opus output, keeps the queue and resumes without restarting',{timeout:5000}, async t=>{
  const s=start(t),c=s.connection;
  const a=tone('First',1), b=tone('Next',0.6,770);
  let opens=0;
  s.enqueueMany([{...a,openSource(){opens++;return a.openSource();}},b],()=>assert.fail('unexpected failure'));
  await once(s.player,'playing',{signal:t.signal});
  await delay(110);
  const r=s.player.state.resource, pos=r.playbackDuration;
  c.emit('error',networkError());
  assert.equal(s.current?.name,a.name);
  c.change('disconnected',{reason:Reason.EndpointRemoved});
  c.emit('error',networkError());
  c.change('connecting');
  await delay(180);
  assert.equal(s.queue[0]?.name,b.name);
  assert.equal(s.player.state.status,'autopaused');
  assert.equal(r.playbackDuration,pos);
  assert.equal(c.rejoins,1);
  const end=once(s.player,'idle',{signal:t.signal});
  c.change('ready');
  await end;
  assert.equal(opens,1);
  assert.equal(r.playbackDuration,1000);
  assert.deepEqual(s.history.map(t=>t.name),['Next','First']);
});

test('a server removal never triggers a rejoin, and closing cancels recovery',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const s=start(t),c=s.connection;
  c.change('disconnected',{reason:Reason.WebSocketClose,closeCode:4014});
  c.emit('error',networkError());
  assert.equal(c.rejoins,0);
  s.close();
  t.mock.timers.tick(100000);
  assert.equal(c.state.status,'destroyed');
  assert.equal(c.rejoins,0);
});

test('a stuck voice negotiation has a deadline, recovery never loops',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const s=start(t),c=s.connection;
  c.change('signalling');
  c.change('connecting');
  t.mock.timers.tick(60000);
  assert.equal(s.closed,true);
  assert.ok(c.rejoins<=1);
});

test('a short recording truncated to a fraction of its length cannot count as complete',{timeout:3000}, async t=>{
  const controller=new AbortController();
  t.after(()=>controller.abort());
  const partial=wav(0.25);
  let failure;
  const r=openAudio({name:'Cut',duration:2,openSource:()=>Readable.from([partial])},controller,(_,error)=>{failure=error});
  await assert.rejects(Array.fromAsync(r.playStream),{code:'K7_SHORT'});
  assert.equal(failure?.code,'K7_SHORT');
  assert.equal(r.complete,false);
});

test('two brief interludes are both heard without one consuming the other',{timeout:4500},async t=>{
  const s=start(t);
  s.enqueueMany([tone('One',0.9),tone('Two',0.9,870)],()=>assert.fail());
  await once(s.player,'idle',{signal:t.signal});
  assert.equal(s.connection.packets.filter(b=>b.length>3).length,90);
  assert.equal(s.history.length,2);
});

test('a stream that never finishes resumes at the decoded position before the player gives up',{timeout:19000},async t=>{
  const s=start(t), complete=wav(3), part=wav(1.5);
  const attempts=[],notices=[];
  const old=new Readable({read(){}});
  old.push(part);
  s.enqueue({name:'Interrupted',duration:3,openSource(signal,describe,rerank){
    attempts.push(rerank);
    return attempts.length===1 ? old : Readable.from([complete]);
  }},name=>notices.push(name));
  await once(s.player,'playing',{signal:t.signal});
  const resource=s.player.state.resource;
  await once(s.player,'idle',{signal:t.signal});
  assert.deepEqual(attempts,[false,false]);
  assert.deepEqual(notices,[]);
  assert.equal(old.destroyed,true);
  assert.equal(resource.playbackDuration,3000);
  assert.equal(s.connection.packets.filter(b=>b.length>3).length,150);
  assert.equal(s.history[0].name,'Interrupted');
  assert.equal(s.stats.recovered,1);
  assert.equal(s.stats.stalls,1);
});

test('decoded ahead does not mean played to the end if the transport stops early',{timeout:3500},async t=>{
  const s=start(t);
  const notices=[];
  s.enqueue(tone('Ahead',1.8),name=>notices.push(name));
  await once(s.player,'playing',{signal:t.signal});
  const resource=s.player.state.resource;
  while(!resource.complete)await delay(5,undefined,{signal:t.signal});
  assert.ok(resource.playStream.readableLength>0);
  s.player.stop(true);
  await delay(20);
  assert.deepEqual(notices,['Ahead']);
  assert.ok(s.queue[0]?.batch.held);
  assert.equal(s.history.length,0);
  assert.equal(s.stats.finished,0);
  assert.equal(s.stats.failed,1);
});

test('one manual retry does not unexpectedly unhold the entire album',{timeout:4000},async t=>{
  const s=start(t);
  const list=['A','B','C'].map(name=>({name,artist:'Tests',title:name,catalogUrl:'https://example.com/'+name,
    openSource(){throw Object.assign(Error(),{code:'K7_MATCH'});}}));
  const held=Promise.withResolvers();
  s.changed=()=>{if(!s.current&&s.queue.length===3&&s.queue.every(t=>t.batch.held))held.resolve();};
  s.enqueueMany(list,()=>{});
  await held.promise;
  const selected=s.queue[1];
  selected.openSource=tone('B',0.6).openSource;
  const played=once(s.player,'playing',{signal:t.signal});
  s.moveNext(selected.id);
  await played;
  assert.equal(s.current.name,'B');
  assert.ok(s.queue.every(t=>t.batch.held));
  await once(s.player,'idle',{signal:t.signal});
  assert.equal(s.stats.finished,1);
  assert.equal(s.stats.recovered,1);
  assert.equal(s.stats.failed,3);
  assert.equal(s.stats.skipped,0);
  assert.deepEqual(s.queue.map(t=>t.name),['A','C']);
});

test('manual skipping and completed playback stay distinct in the counters',{timeout:3500},async t=>{
  const s=start(t);
  s.enqueueMany([tone('A',1),tone('B',0.5)],()=>assert.fail());
  await once(s.player,'playing',{signal:t.signal});
  const next=once(s.player,'playing',{signal:t.signal});
  s.skip();
  await next;
  await once(s.player,'idle',{signal:t.signal});
  assert.equal(s.stats.finished,1);
  assert.equal(s.stats.failed,0);
  assert.equal(s.stats.skipped,1);
});

test('a failed preload is attempted only once before the foreground turn',{timeout:4500},async t=>{
  const s=start(t);
  const attempts=[];
  const onFailure=Promise.withResolvers();
  const unavailable={name:'Unavailable',openSource(){
    attempts.push(s.current.name);
    throw Object.assign(Error(),{code:'K7_MATCH'});
  }};
  s.enqueueMany([tone('Playing',0.8),unavailable],onFailure.resolve);
  await onFailure.promise;
  assert.deepEqual(attempts,['Playing','Unavailable']);
});

test('the first held track shows its retry time and can be retried or dismissed',{timeout:3000},async t=>{
  const {playerCard,queueCard}=await import('../dist/views.js');
  const s=start(t);
  s.panel={session:s,instance:'panel'};
  s.hasAudience=()=>true;
  const failed=Promise.withResolvers();
  s.enqueue({name:'Temporary',openSource(){throw Object.assign(Error('private'),{code:'K7_SEARCH'});}},failed.resolve);
  await failed.promise;
  const msg=playerCard(s.panel);
  assert.match(msg.embeds[0].description,/Next automatic retry <t:\d+:R>/);
  const item=s.queue[0];
  const selection=queueCard(s,'queue',0,item.id);
  assert.match(selection.embeds[0].description,/Next automatic retry/);
  const button=selection.components.flatMap(r=>r.components).find(b=>b.label==='Retry track');
  assert.equal(button.disabled,false);
  assert.equal(s.remove(item.id),item);
  assert.equal(s.nextRetry(),Infinity);
  assert.equal(playerCard(s.panel).embeds[0].author.name,'Ready');
});

test('skipping and stopping during a handshake release the waiting voice listeners',async t=>{
  const s=start(t,'connecting'),c=s.connection;
  const count=c.listenerCount('ready');
  const blocked={name:'Delayed',openSource:signal=>new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  })};
  s.enqueueMany([blocked,blocked],()=>assert.fail());
  assert.equal(c.listenerCount('ready'),count+1);
  s.skip();
  await delay(10);
  assert.equal(c.listenerCount('ready'),count+1);
  s.close();
  assert.equal(c.listenerCount('ready'),0);
  assert.equal(s.stats.skipped,1);
});

test('closing a real voice adapter releases K7 listeners only, even before ready',t=>{
  for(const manual of [true,false]){
    const guildId='isolated-'+manual;
    const destroyed=t.mock.fn(),other=t.mock.fn(),closed=t.mock.fn();
    const c=joinVoiceChannel({channelId:'local',guildId,adapterCreator:()=>({sendPayload:()=>true,destroy:destroyed})});
    t.after(()=>{if(c.state.status!=='destroyed') c.destroy(false);});
    c.on('stateChange',other);
    const s=new MusicSession(c,'local',closed,()=>status.update());
    const status=new VoiceStatus({},s);
    if(manual) s.close(); else c.destroy(false);
    assert.equal(getVoiceConnection(guildId),undefined);
    assert.equal(destroyed.mock.callCount(),1);
    assert.equal(closed.mock.callCount(),1);
    assert.equal(s.closed,true);
    assert.deepEqual(c.listeners('stateChange'),[other]);
    for(const key of ['ready','connecting','signalling','disconnected','destroyed']) assert.equal(c.listenerCount(key),0,key);
    assert.doesNotThrow(()=>c.emit('error',networkError()));
  }
});

test('an initially disconnected voice adapter waits for the session to be attached before joining',async t=>{
  const c=new Voice();
  c.change('disconnected',{reason:Reason.AdapterUnavailable});
  let attached=false;
  const s=new MusicSession(c,'mock',()=>{},()=>assert.ok(attached));
  t.after(()=>s.close());
  assert.equal(c.rejoins,0);
  attached=true;
  await Promise.resolve();
  assert.equal(c.rejoins,1);
  assert.equal(c.state.status,'signalling');
});

test('a refused voice handoff retries after the Discord adapter becomes available',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const s=start(t),c=s.connection;
  c.rejoin=()=>{
    if(++c.rejoins===1)return false;
    c.change('signalling');
    return true;
  };
  c.change('disconnected',{reason:Reason.AdapterUnavailable});
  assert.equal(c.rejoins,1);
  t.mock.timers.tick(1000);
  assert.equal(c.rejoins,2);
  assert.equal(c.state.status,'signalling');
  c.change('ready');
  t.mock.timers.tick(30000);
  assert.equal(c.rejoins,2);
  assert.ok(!s.closed);
});

test('connection repair is bounded and cancelled by a recovery, stop or server removal',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const action of ['ready','stop','removed','offline']){
    const s=start(t),c=s.connection;
    c.rejoin=()=>{c.rejoins++;return false};
    c.change('disconnected',{reason:Reason.AdapterUnavailable});
    if(action==='ready')c.change('ready');
    if(action==='stop')s.close();
    if(action==='removed')c.change('disconnected',{reason:Reason.WebSocketClose,closeCode:4014});
    for(let i=0;i<30;i++)t.mock.timers.tick(1000);
    assert.equal(c.rejoins,action==='offline'?4:1);
    assert.equal(!!s.closed,action!=='ready');
    s.close();
  }
});

test('two upcoming tracks are decoded early, a failed first intro cannot block the next one', {timeout:5000}, async t=>{
  const s=start(t),attempts=[],ready=Promise.withResolvers();
  const blocked={name:'Unavailable',openSource(){
    throw Object.assign(Error(),{code:'K7_MATCH'});
  }};
  const make=name=>{
    const track=tone(name,1.4);
    return {...track,openSource:signal=>{
      attempts.push([name,s.current.name]);
      if(name==='Third') ready.resolve();
      return track.openSource(signal);
    }};
  };
  s.enqueueMany([make('One'),blocked,make('Third'),make('Fourth')],undefined,false,{kind:'album'});
  await ready.promise;
  const third=s.intros.get(s.queue[1]);
  if(!third.playStream.readableLength) await once(third.playStream,'readable',{signal:t.signal});
  assert.equal(s.current.name,'One');
  assert.deepEqual(attempts,[['One','One'],['Third','One']]);
  const next=once(s.player,'playing',{signal:t.signal});
  s.skip();
  await next;
  assert.equal(s.current.name,'Third');
  assert.equal(s.player.state.resource,third);
  assert.equal(attempts.filter(([name])=>name==='Third').length,1);
  assert.equal(s.queue.at(-1).name,'Unavailable');
  assert.ok(s.queue.at(-1).batch.held);
  const fourth=s.intros.get(s.queue[0]);
  s.clearQueue();
  assert.ok(fourth.controller.signal.aborted);
  assert.equal(s.intros.size,0);
});

test('one album plays verified recordings from different sources in order, even after bad bytes', {timeout:8500},async t=>{
  const {PublicAudio}=await import('../dist/external.js');
  const payload=wav(0.7);
  const opens=[];
  const provider={
    call:async({query})=>{
      const title=query.slice('Test Artist '.length);
      return [{kind:'track',artist:'Test Artist',title:title+' (Remix)',duration:0.7,video:'remix123456'},
        {kind:'track',artist:'Test Artist',title,duration:0.7,video:'track123456'}];
    },
    stream(_,row){
      opens.push(row.title);
      if(row.title==='Two')return Readable.from([payload]);
      throw Error('unavailable');
    }
  };
  const audio=new PublicAudio('stub',provider);
  const names=['One','Two','Three','Missing','Five'];
  const songs=names.map((title,n)=>({title,artist:'Test Artist',name:title,duration:0.7,catalogUrl:'https://www.deezer.com/track/'+(n+1)}));
  const copy=(item,site)=>({...item,url:site+item.title});
  audio.recordings=async item=>[copy(item,'native/'),copy(item,'upload/')];
  audio.catalogs=[audio.providerMatches,async item=>[copy(item,'bandcamp/')],async item=>[copy(item,'soundcloud/')]];
  audio.openResolved=(url,signal,describe)=>{
    opens.push(url);
    describe({sourcePage:url,duration:0.7});
    if(['native/One','bandcamp/Three','soundcloud/Five'].includes(url))return Readable.from([payload]);
    if(['native/Five','upload/Five'].includes(url))return Readable.from([Buffer.from('corrupt response')]);
    throw Error('unavailable');
  };
  const s=start(t);
  const started=[];
  const done=Promise.withResolvers();
  s.player.on('playing',(_,{resource})=>started.push([resource.metadata.name,resource.metadata.sourcePage]));
  s.changed=()=>{if(!s.current&&s.queue.length===1&&s.queue[0].batch.held)done.resolve();};
  s.enqueueMany(songs.map(item=>audio.fromCatalog(item)),undefined,false,{kind:'album'});
  await done.promise;
  assert.deepEqual(started,[['One','native/One'],['Two','https://music.youtube.com/watch?v=track123456'],
    ['Three','bandcamp/Three'],['Five','soundcloud/Five']]);
  assert.equal(s.queue[0].name,'Missing');
  assert.ok(!opens.some(name=>name.includes('Remix')));
  assert.equal(opens.filter(name=>name==='native/Five').length,1);
  assert.equal(opens.filter(name=>name==='upload/Five').length,1);
  assert.equal(s.stats.finished,4);
});

test('late metadata from a cancelled attempt cannot rename the track now waiting for retry',async t=>{
  const session=start(t),failed=Promise.withResolvers();
  let describe;
  session.enqueue({name:'Expected',openSource(signal,info){
    describe=info;
    throw Object.assign(Error(),{code:'K7_MATCH'});
  }},failed.resolve);
  await failed.promise;
  assert.equal(session.queue[0].name,'Expected');
  describe({name:'Stale result',duration:1});
  assert.equal(session.queue[0].name,'Expected');
});

test('successive replacements share a warmup deadline but a simple swap never starts a decoder',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const children=[];
  const count=({process})=>children.push(process);
  subscribe('child_process',count);
  t.after(()=>{
    unsubscribe('child_process',count);
    stopStandby();
  });
  const session=start(t),opened=[];
  session.current={name:'Current',duration:30};
  const resource={metadata:session.current,playbackDuration:2000};
  const state={status:'playing',resource};
  Object.defineProperty(session.player,'state',{get:()=>state});
  session.player.stop=()=>true;
  session.load=(metadata,defer)=>{
    const playStream={readableLength:0,read(){
      if(!this.readableLength)opened.push(metadata.name);
      this.readableLength=50;
    }};
    if(!defer)playStream.read(0);
    return {metadata,controller:new AbortController(),playStream};
  };
  session.enqueueMany([{name:'A'},{name:'B'},{name:'C'}]);
  for(let n=0;n<10;n++){
    session.moveNext(session.queue[1].id);
    t.mock.timers.tick(90);
  }
  assert.deepEqual(opened,['A','B']);
  t.mock.timers.tick(40);
  assert.deepEqual(opened,['A','B']);
  assert.equal(children.length,0);
  for(let n=0;n<10;n++){
    session.moveNext(session.queue[2].id);
    assert.equal(children.length,n===0?0:1);
    t.mock.timers.tick(90);
  }
  assert.deepEqual(opened,['A','B']);
  t.mock.timers.tick(40);
  assert.deepEqual(opened,['A','B','C','A']);
  resource.playbackDuration=28000;
  session.moveNext(session.queue[2].id);
  assert.deepEqual(opened,['A','B','C','A','B']);
  assert.equal(session.prepared.metadata,session.queue[0]);
  // The fake streams leave the shared decoder idle. Clearing a new burst
  // releases it immediately, even when a different room is still open.
  resource.playbackDuration=2000;
  for(let n=0;n<2;n++)session.moveNext(session.queue[2].id);
  assert.equal(children[0].killed,false);
  session.clearQueue();
  assert.equal(children[0].killed,true);
});

test('a timed-out intro is not restarted by unrelated queue changes before its foreground turn',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const session=start(t);
  const started=[];
  session.current={name:'Current'};
  const state={status:'playing',resource:{metadata:session.current}};
  Object.defineProperty(session.player,'state',{get:()=>state});
  session.player.stop=()=>true;
  session.load=entry=>{
    started.push(entry.name);
    return {metadata:entry,controller:new AbortController(),playStream:{readableLength:entry.name==='Blocked'?0:120}};
  };
  session.enqueueMany([{name:'Blocked'},{name:'Ready'}]);
  const blocked=session.prepared;
  const ready=session.intros.get(session.queue[1]);
  t.mock.timers.tick(28000);
  assert.ok(blocked.controller.signal.aborted);
  assert.ok(!ready.controller.signal.aborted);
  session.enqueue({name:'Later'});
  session.prime();
  assert.deepEqual(started,['Blocked','Ready']);
});

test('a completed profile track reports its actual playback duration exactly once at idle',async t=>{
  const session=start(t),played=[];
  const entry={...tone('Profile',0.6),report:(...args)=>played.push(args)};
  const finished=once(session.player,'idle',{signal:t.signal});
  session.enqueue(entry);
  await finished;
  session.close();
  assert.deepEqual(played,[[600,true,false]]);
});

test('a failed private recording, podcast or timed cut never submits its name to public stores',async t=>{
  const {VoicePanel}=await import('../dist/panel.js');
  const {ytmTrack}=await import('../dist/ytm.js');
  const requests=t.mock.method(globalThis,'fetch',async()=>Response.json({results:[],data:[]}));
  const item={kind:'track',artist:'Personal recording',title:'Private title',name:'Personal recording — Private title',
    duration:80,key:'abcdefghijk',video:'abcdefghijk'};
  async function fail(ctx,item){
    const s=start(t),failed=Promise.withResolvers();
    const track=ytmTrack(ctx,item,{fromCatalog:()=>({})});
    track.openSource=()=>{throw Object.assign(Error(),{code:'K7_MATCH'});};
    s.enqueue(track,failed.resolve);
    await failed.promise;
    const issue=s.queue[0].issue;
    assert.equal(issue.name,item.name);
    await new VoicePanel({id:'output'},s).loadLinks(issue);
    s.close();
  }
  await fail({profile:'default',owner:'me'},item);
  for(const patch of [{kind:'podcast_episode'},{start:12},{end:14}])await fail({},{...item,...patch});
  assert.equal(requests.mock.callCount(),0);
  await fail({},{...item,artist:'Public artist',title:'Public song',name:'Public artist — Public song'});
  assert.ok(requests.mock.callCount()>0);
});
