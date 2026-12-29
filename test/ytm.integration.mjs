import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {EventEmitter,once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {buffer} from 'node:stream/consumers';
import {ProviderClient,provider} from '../dist/provider.js';
import {openAudio,stopStandby} from '../dist/audio.js';

test('the real provider delivers parallel streams through FFmpeg and honors a trim',async t=>{
  const client=new ProviderClient(fileURLToPath(new URL('provider-fixture.py',import.meta.url)));
  t.after(()=>client.close());
  assert.equal(await client.call({op:'ready'}),'1.7.1');
  const item={kind:'track',key:'abcdefghijk@1-3'};
  const ctx={profile:''};
  const paused=client.stream(ctx,item,t.signal);
  paused.on('error',()=>{});
  const controller=new AbortController();
  const resource=openAudio({window:{start:1,end:3},duration:2,
    openSource:signal=>client.stream(ctx,item,signal)},controller,()=>{});
  const frames=[];
  for await (const frame of resource.playStream) frames.push(frame);
  assert.equal(frames.length,100);
  assert.ok(frames[0].some(Boolean));
  assert.ok(frames.at(-1).every(v=>!v));
  paused.destroy();
  await new Promise(resolve=>paused.once('close',resolve));
  assert.equal(client.jobs.size,0);
  await assert.rejects(client.call({op:'ready',owner:'unknown',profile:'default'}),/profile/);
});

test('a range held longer than the 35 s network deadline resumes without losing bytes', {timeout:55000}, async t=>{
  const client = new ProviderClient(fileURLToPath(new URL('provider-fixture.py',import.meta.url)));
  t.after(()=>client.close());
  const open = () => client.stream({profile:''},{kind:'track',key:'abcdefghijk'},t.signal);
  const paused = open();
  await once(paused,'readable',{signal:t.signal});
  const reference = await buffer(open());
  assert.equal(reference.length,8*192000+44);
  await delay(37000,undefined,{signal:t.signal});
  assert.equal(await client.call({op:'ready'}),'1.7.1');
  assert.deepEqual(await buffer(paused),reference);
  assert.equal(client.jobs.size,0);
});

test('cancelling a full worker immediately frees its slots for a new listener',{timeout:20000},async t=>{
  const client = new ProviderClient(fileURLToPath(new URL('provider-fixture.py',import.meta.url)));
  t.after(()=>client.close());
  for (let round=0; round<4; round++) {
    const streams = Array.from({length:32},()=>client.stream({profile:''},
      {kind:'track',key:'abcdefghijk'},AbortSignal.timeout(20000)));
    await Promise.all(streams.map(stream=>once(stream,'readable')));
    await assert.rejects(client.call({op:'ready'}),{code:'K7_SOURCE'});
    await Promise.all(streams.map(stream=>{
      const closed = once(stream,'close');
      stream.destroy();
      return closed;
    }));
    assert.equal(client.jobs.size,0);
    assert.equal(await client.call({op:'ready'}),'1.7.1');
  }
});

test('one oversized catalog reply cannot interrupt another server’s audio',{timeout:10000},async t=>{
  const client = new ProviderClient(fileURLToPath(new URL('provider-fixture.py',import.meta.url)));
  t.after(()=>client.close());
  const stream = client.stream({}, {kind:'track',key:'abcdefghijk'}, t.signal);
  stream.on('error',()=>{});
  await once(stream,'readable',{signal:t.signal});
  const child = client.child;
  await assert.rejects(client.call({op:'search',mode:'track',query:'oversized'}),{code:'K7_SOURCE'});
  assert.ok(client.child===child,'only the oversized request may fail');
  assert.equal(await client.call({op:'ready'}),'1.7.1');
  assert.equal((await buffer(stream)).length,8*192000+44);
  assert.equal(client.jobs.size,0);
});

test('two servers can play a cut, switch sources in a playlist and stop independently',{timeout:15000},async t=>{
  const {Client,Events,ChannelType}=await import('discord.js');
  const {commands}=await import('../dist/commands.js');
  const {MusicSession}=await import('../dist/session.js');
  const {PublicAudio}=await import('../dist/external.js');
  const {YouTubeResolver}=await import('../dist/youtube.js');
  delete process.env.K7_MEMORY;
  delete process.env.K7_YTM_WARM;
  delete process.env.MUSIC_CATALOG_FILE;
  process.env.DISCORD_TOKEN='offline';
  t.mock.method(Client.prototype,'login',async()=>{});
  const {client,handleCommand,sessions}=await import('../dist/bot.js');
  t.after(()=>{
    for(const s of sessions.values())s.close();
    stopStandby();
    provider.close();
    return client.destroy();
  });
  client.emit(Events.ClientReady,{guilds:{cache:new Map([['a',{}],['b',{}]])},
    application:{id:'offline',client:{rest:{get:async()=>[...commands.values()]}}}});
  provider.script=fileURLToPath(new URL('provider-fixture.py',import.meta.url));
  assert.equal(await provider.call({op:'ready'}),'1.7.1');

  // Only metadata is mocked. The worker serves an eight-second synthetic WAV
  // and a second transport serves a shorter tone to the same FFmpeg mixer.
  const video='abcdefghijk',alternate='https://www.youtube.com/watch?v=abcdefghij0';
  const item={kind:'track',artist:'Test',name:'Original',title:'Original',video,key:video,duration:8};
  t.mock.method(provider,'call',async({op,item:target})=>{
    if(op==='get'&&target.kind==='track')return {...item,key:video+'@1-3',duration:2,start:1,end:3};
    if(op==='get'&&target.kind==='playlist')return {kind:'playlist',key:'PLfixture',name:'Mixed'};
    if(op==='children')return [{kind:'track',catalogOnly:true,key:'catalog-only-1',name:'Alternate',
      artist:'Test',title:'Alternate',duration:0.8},item];
    assert.fail('Unexpected metadata request');
  });
  const wav=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=0.8','-f','wav','pipe:1']);
  t.mock.method(PublicAudio.prototype,'recordings',async track=>[{url:alternate,duration:track.duration}]);
  t.mock.method(PublicAudio.prototype,'otherCopies',()=>[]);
  t.mock.method(PublicAudio.prototype,'open',()=>{throw Error('External extractor disabled');});
  t.mock.method(YouTubeResolver.prototype,'resolve',url=>{
    assert.equal(url,alternate);
    return {id:url.slice(-11),title:'Alternate',duration:0.8,filesize:wav.length,url:'https://synthetic.googlevideo.com/test'};
  });
  const fetch=t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(String(url),'https://synthetic.googlevideo.com/test');
    return new Response(wav,{headers:{'content-type':'audio/mp4','content-length':String(wav.length)}});
  });
  function room(id){
    const channel={id:'voice'+id,type:ChannelType.GuildVoice};
    const voice=new EventEmitter();
    Object.assign(voice,{state:{status:'ready'},subscribe:p=>p.subscribe(voice),setSpeaking(){},
      prepareAudioPacket(buf){if(buf.length>3)this.emit('packet',s.current.name);},
      dispatchAudio:()=>true,destroy(){this.state.status='destroyed';}});
    const s=new MusicSession(voice,channel.id,()=>sessions.delete(id));
    sessions.set(id,s);
    s.panel={channel:{id:'text'},follow(){},bump(){},show(){},update(){}};
    const guild={id,available:true,voiceStates:{cache:new Map([[id,{channel,channelId:channel.id}]])}};
    const command=(commandName,query)=>handleCommand({commandName,guild,guildId:id,user:{id},
      channel:s.panel.channel,channelId:'text',isAutocomplete:()=>false,isChatInputCommand:()=>true,
      options:{getString:n=>['query','link'].includes(n)?query:null},
      deferReply:async()=>{},reply:m=>m,editReply:m=>m});
    const packet=()=>once(voice,'packet',{signal:t.signal}).then(([name])=>name);
    return {command,s,packet};
  }
  const a=room('a'),b=room('b');
  await Promise.all([a,b].map(async({command,s,packet})=>{
    const sent=packet();
    assert.match(await command('play','https://youtu.be/'+video+' @1-3'),/Original/);
    assert.equal(await sent,'Original');
    assert.deepEqual(s.current.window,{start:1,end:3});
    assert.equal(await command('pause'),'Paused');
  }));
  assert.match(await a.command('playlist','https://music.youtube.com/playlist?list=PLfixture'),/Mixed.*2 tracks/);
  assert.equal(await a.command('resume'),'Resumed');
  while(a.s.intros.size!==2||[...a.s.intros.values()].some(i=>!i.playStream.readableLength))
    await delay(5,undefined,{signal:t.signal});
  assert.equal(b.s.player.state.status,'paused');
  await b.command('stop');
  assert.deepEqual([...sessions.keys()],['a']);
  await a.command('skip');
  assert.equal(await a.packet(),'Alternate');
  assert.equal(a.s.current.sourcePage,alternate);
  assert.equal(fetch.mock.callCount(),1);
  const next=once(a.s.player,'playing',{signal:t.signal});
  await a.command('skip');
  await next;
  assert.equal(await a.packet(),'Original');
  assert.equal(a.s.current.sourcePage,'https://music.youtube.com/watch?v='+video);
  await a.command('stop');
  assert.equal(sessions.size,0);
  assert.equal(provider.jobs.size,0);
});
