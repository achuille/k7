import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {ChannelType,Collection,Events,MessageFlags} from 'discord.js';
import {VoiceConnectionDisconnectReason as Reason} from '@discordjs/voice';
import {attachPlayer} from '../dist/player.js';

class Connection extends EventEmitter {
  constructor(status){super();this.state={status};}
  subscribe(player){this.player=player;}
  change(status,details={}){
    const was=this.state;
    this.state={status,...details};
    this.emit('stateChange',was,this.state);
    if(was.status!==status)this.emit(status,was,this.state);
  }
  rejoin(){this.change('signalling');return true;}
  destroy(){this.change('destroyed');}
}

// Exercise the real session, controls and gateway callbacks with metadata only.
// No decoder, audio frames, credentials or network connections are used.
async function room(t,initial='ready',getStatus=async()=>({})){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const voices=[],starts=[],writes=[];
  const client=Object.assign(new EventEmitter(),{user:{id:'bot'}});
  const channel={id:'voice',joinable:true,speakable:true,type:ChannelType.GuildVoice,
    client:{rest:{get:getStatus,put:async(route,{body})=>writes.push(body.status)}}};
  const cache=new Collection(['one','two'].map(id=>[id,{id,channel,channelId:channel.id}]));
  const guild={id:'server',available:true,voiceStates:{cache}};
  const join=({guildId,channelId})=>{
    assert.equal(guildId,guild.id);
    assert.equal(channelId,channel.id);
    const voice=new Connection(voices.length?'connecting':initial);
    voices.push(voice);
    return voice;
  };
  const bot=attachPlayer(client,undefined,join);
  const interact=(user,options)=>bot.handleCommand({
    guild,guildId:guild.id,user:{id:user},channel:{id:'text'},channelId:'text',
    isAutocomplete:()=>false,isChatInputCommand:()=>true,isModalSubmit:()=>false,
    isMessageComponent:()=>true,message:{id:'panel'},
    reply:async payload=>payload,deferUpdate:async()=>{},...options
  });
  const command=(commandName,user='one')=>interact(user,{commandName});
  const click=(customId,user='one')=>interact(user,{customId});
  const play=(user,query)=>interact(user,{
    commandName:'play',options:{getString:name=>name==='query'?query:null},
    deferReply:async()=>{},editReply:async text=>text
  });
  await command('join');
  const s=bot.sessions.get(guild.id);
  t.after(()=>s.close());
  clearTimeout(s.panel.timer);
  clearTimeout(s.panel.bumpTimer);
  s.panel.message={id:'panel'};
  s.panel.update=s.panel.bump=()=>{};
  s.load=metadata=>({metadata,controller:new AbortController(),playbackDuration:0,playStream:{readableLength:0}});
  const player=s.player;
  Object.defineProperty(player,'state',{value:{status:'idle'},writable:true});
  const change=state=>{
    const old=player.state;
    player.state=state;
    player.emit('stateChange',old,state);
  };
  player.play=resource=>{
    starts.push(resource.metadata.name);
    change({status:'playing',resource});
  };
  player.stop=()=>change({status:'idle'});
  const leave=(channelId=null)=>client.emit(Events.VoiceStateUpdate,
    {channelId:channel.id},{guild,id:client.user.id,channelId});
  const self=(sessionId,channelId=channel.id)=>{
    const before=cache.get(client.user.id)??{channelId:null};
    const after={guild,id:client.user.id,channelId,sessionId};
    cache.set(client.user.id,after);
    client.emit(Events.VoiceStateUpdate,before,after);
  };
  const buttons=()=>s.panel.payload().components.flatMap(row=>row.components);
  const button=label=>buttons().find(c=>c.label===label).custom_id;
  const interrupt=()=>{
    s.connection.change('connecting');
    t.mock.timers.tick(20000);
  };
  return {s,voices,channel,cache,starts,writes,command,click,play,button,leave,self,interrupt,bot,client,guild,interact};
}

test('a short voice loss keeps the original playback resource and never reopens it',async t=>{
  const {s,voices,starts}=await room(t);
  s.enqueueMany([{name:'First'},{name:'Second'}]);
  const resource=s.player.state.resource;
  resource.playbackDuration=42000;
  voices[0].change('disconnected',{reason:Reason.EndpointRemoved});
  t.mock.timers.tick(19999);
  assert.equal(s.panel.payload().embeds[0].author.name,'Reconnecting');
  voices[0].change('ready');
  t.mock.timers.tick(20001);
  assert.equal(s.voiceDeadline,undefined);
  assert.equal(s.resumeUntil,undefined);
  assert.equal(s.player.state.resource,resource);
  assert.equal(resource.playbackDuration,42000);
  assert.deepEqual(starts,['First']);
  assert.deepEqual(s.queue.map(t=>t.name),['Second']);
});

test('a skip notice follows its target and disappears if that track fails immediately',async t=>{
  const {s,click,button}=await room(t);
  s.enqueueMany(['First','Second','Third'].map(name=>({name})));
  await click(button('Skip to Second'));
  assert.equal(s.panel.payload().content,'Skipped First → Second');
  s.finish(s.current,'recording');
  await Promise.resolve();
  assert.equal(s.current.name,'Third');
  assert.equal(s.panel.payload().content,null);
});

test('a long outage releases both resources and two concurrent reconnect clicks restart only once',async t=>{
  const r=await room(t),{s,voices,starts}=r;
  s.enqueueMany(['First','Second','Third'].map(name=>({name,requestedBy:'one'})));
  s.history.push({name:'Earlier'});
  const old=s.player.state.resource,intro=s.prepared,entry=s.current,oldId=entry.id;
  const skip=r.button('Skip to Second');
  old.playbackDuration=87000;
  r.interrupt();
  assert.ok(old.controller.signal.aborted && intro.controller.signal.aborted);
  assert.equal(voices[0].state.status,'destroyed');
  assert.equal(voices[0].listenerCount('stateChange'),0);
  assert.equal(s.resumeUntil,Date.now()+300000);
  assert.equal(s.current,entry);
  assert.equal(s.stats.failed,0);
  assert.equal(s.stats.skipped,0);
  const [embed]=s.panel.payload().embeds;
  assert.equal(embed.author.name,'Voice disconnected');
  assert.match(embed.description,/1:27.*from the beginning.*expires <t:\d+:R>/);
  assert.equal(s.skip(),undefined);
  s.enqueue({name:'Fourth'});
  assert.deepEqual(starts,['First']);
  const id=r.button('Reconnect & restart');
  await Promise.all([r.click(id),r.click(id,'two')]);
  assert.equal(voices.length,2);
  assert.deepEqual(starts,['First']);
  assert.equal(s.panel.payload().embeds[0].author.name,'Reconnecting');
  assert.doesNotMatch(s.panel.payload().embeds[0].description,/Reconnect to/);
  r.leave(); // late acknowledgement for the first transport
  voices[0].emit('error',Error('late'));
  voices[0].emit('ready');
  assert.equal(s.connection,voices[1]);
  voices[1].change('ready');
  assert.deepEqual(starts,['First','First']);
  assert.equal(s.current,entry);
  assert.notEqual(s.current.id,oldId);
  assert.equal(s.current.requestedBy,'one');
  assert.equal(s.player.state.resource.playbackDuration,0);
  assert.equal(s.resumeUntil,undefined);
  assert.deepEqual(s.history.map(t=>t.name),['Earlier']);
  await Promise.all([r.click(id),r.click(skip)]);
  s.player.emit('stateChange',{status:'playing',resource:old},{status:'idle'});
  t.mock.timers.tick(310000);
  assert.equal(voices.length,2);
  assert.equal(s.current.name,'First');
  assert.deepEqual(s.queue.map(t=>t.name),['Second','Third','Fourth']);
  assert.ok(!s.closed);
  s.finish(s.current,'finished');
  await Promise.resolve();
  assert.deepEqual(starts,['First','First','Second']);
  assert.deepEqual(s.history.map(t=>t.name),['First','Earlier']);
});

test('manual recovery requires the original voice channel, permission and a listener at readiness',async t=>{
  const r=await room(t),{s,voices,cache,channel,starts}=r;
  s.enqueue({name:'First'});
  r.interrupt();
  r.leave();
  const id=r.button('Reconnect & restart'),until=s.resumeUntil;
  cache.set('two',{id:'two',channel:{...channel,id:'other'},channelId:'other'});
  assert.match(await r.click(id,'two'),/voice channel/);
  channel.speakable=false;
  const denied=await r.click(id);
  assert.equal(denied.flags,MessageFlags.Ephemeral);
  assert.match(denied.content,/permission/);
  assert.equal(voices.length,1);
  channel.speakable=true;
  assert.match(await r.command('resume'),/Reconnecting/);
  cache.delete('one');
  voices[1].change('ready');
  assert.equal(s.resumeUntil,until);
  assert.equal(voices[1].state.status,'destroyed');
  assert.deepEqual(starts,['First']);
  t.mock.timers.tick(300000);
  assert.ok(s.closed);
  assert.equal(s.queue.length,0);
  assert.equal(s.current,undefined);
  assert.equal(r.bot.sessions.size,0);
  assert.match(await r.click(id),/expired/i);
});

test('a late leave after ready belongs to the old voice session, even in the same channel',async t=>{
  const r=await room(t),{s,self,voices}=r;
  self('previous');
  s.enqueueMany([{name:'Current'},{name:'Next'}]);
  r.interrupt();
  await r.command('resume');
  self('live'); // A new session can replace the old one without changing channel.
  voices[1].change('ready');
  const playing=s.player.state.resource;
  self('previous',null); // Discord.js has already replaced the cached "before" state.
  assert.equal(s.connection,voices[1]);
  assert.equal(s.player.state.resource,playing);
  assert.equal(playing.controller.signal.aborted,false);
  assert.deepEqual(s.queue.map(t=>t.name),['Next']);
  assert.deepEqual(r.starts,['Current','Current']);
  self('live',null); // The stale notification left the cache at null too.
  assert.equal(s.closed,true);
  assert.equal(r.bot.sessions.size,0);
});

for(const action of ['kick','move']){
  test('a real '+action+' after ready wins even if the old leave was never received',async t=>{
    const r=await room(t),{s,self,voices}=r;
    self('old');
    s.enqueue({name:'Current'});
    r.interrupt();
    await r.command('resume');
    self('new');
    voices[1].change('ready');
    self('new',action==='move'?'other':null);
    assert.equal(s.closed,true);
    assert.equal(s.current,undefined);
    assert.equal(r.bot.sessions.size,0);
  });
}

test('late leaves from more than one failed handoff cannot stop the live transport',async t=>{
  const r=await room(t),{s,self,voices}=r;
  self('old');
  s.enqueue({name:'Current'});
  r.interrupt();
  await r.command('resume');
  self('failed');
  t.mock.timers.tick(20000);
  await r.command('resume');
  self('live');
  voices[2].change('ready');
  self('old',null);
  self('failed',null);
  assert.equal(s.current.name,'Current');
  assert.equal(voices[2].state.status,'ready');
  assert.deepEqual(r.starts,['Current','Current']);
  self('live',null);
  assert.ok(s.closed);
});

test('an untagged acknowledgement after ready is consumed once and cannot mask a later kick',async t=>{
  const r=await room(t),{s,voices}=r;
  s.enqueue({name:'Current'});
  r.interrupt();
  await r.command('resume');
  voices[1].change('ready');
  r.leave();
  assert.equal(s.current.name,'Current');
  r.leave();
  assert.ok(s.closed);
});

test('a missing acknowledgement does not leave a permanent exemption for an untagged kick',async t=>{
  const r=await room(t);
  r.s.enqueue({name:'Current'});
  r.interrupt();
  await r.command('resume');
  r.voices[1].change('ready');
  t.mock.timers.tick(20001);
  r.leave();
  assert.ok(r.s.closed);
});

test('the ready transport identifies a stale leave when the gateway join was missed',async t=>{
  const r=await room(t);
  r.s.enqueue({name:'Current'});
  r.interrupt();
  await r.command('resume');
  r.voices[1].change('ready',{networking:{state:{connectionOptions:{sessionId:'live'}}}});
  r.self('old',null);
  assert.ok(!r.s.closed);
  r.self('live',null);
  assert.ok(r.s.closed);
});

for(const membership of ['still here','removed','moved','new connection','new session','temporary failure']){
  test('an ambiguous leave checks live membership and respects '+membership,async t=>{
    const r=await room(t),gate=Promise.withResolvers();
    r.s.enqueue({name:'Current'});
    r.interrupt();
    await r.command('resume');
    r.voices[1].change('ready');
    const checks=[];
    r.guild.voiceStates.fetch=async(...args)=>{checks.push(args);return gate.promise;};
    r.leave();
    assert.deepEqual(checks,[['@me',{force:true}]]);
    if(membership==='new connection'){
      r.interrupt();
      await r.command('resume');
      r.voices[2].change('ready');
    }
    if(membership==='new session')r.self('new-gateway-session');
    if(membership==='removed')gate.reject(Object.assign(Error('unknown voice state'),{status:404}));
    else if(membership==='temporary failure')gate.reject(Object.assign(Error('unavailable'),{status:503}));
    else gate.resolve({channelId:membership==='still here'?'voice':'other'});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(Boolean(r.s.closed),['removed','moved'].includes(membership));
    if(!r.s.closed)assert.equal(r.s.current.name,'Current');
    if(membership==='temporary failure'){
      r.leave();
      assert.ok(r.s.closed);
      assert.equal(checks.length,1);
    }
  });
}

test('stop releases voice, queue and preload timers in every phase',async t=>{
  for(const phase of ['playing','retained','rejoining','resumed']){
    await t.test(phase,async t=>{
      const r=await room(t),{s,voices}=r;
      s.enqueueMany([{name:'Current'},{name:'Next'}]);
      if(phase!=='playing')r.interrupt();
      if(['rejoining','resumed'].includes(phase))await r.command('resume');
      if(phase==='resumed')voices[1].change('ready');
      await r.command('stop');
      const played=r.starts.slice();
      for(const field of ['resumeTimer','idleTimer','voiceTimer','rejoinTimer','primeTimer','retryTimer','retiredVoice']){
        assert.equal(s[field],undefined,field);
      }
      for(const voice of voices){
        assert.equal(voice.listenerCount('ready'),0);
        assert.equal(voice.listenerCount('stateChange'),0);
      }
      t.mock.timers.tick(600000);
      assert.deepEqual(r.starts,played);
      assert.equal(r.bot.sessions.size,0);
    });
  }
});

test('a failed manual handoff cannot extend the five-minute deadline or rejoin in a loop',async t=>{
  const r=await room(t,'connecting'),{s,voices,starts}=r;
  s.enqueueMany([{name:'Waiting'},{name:'Next'}]);
  const controller=s.controller;
  t.mock.timers.tick(20000);
  assert.equal(controller.signal.aborted,true);
  const expiry=s.resumeUntil;
  await r.command('resume');
  assert.equal(voices.length,2);
  assert.equal(voices[0].listenerCount('ready'),0);
  t.mock.timers.tick(20000);
  assert.equal(s.resumeUntil,expiry);
  assert.equal(voices[1].state.status,'destroyed');
  t.mock.timers.tick(279000);
  await r.command('join');
  assert.equal(voices.length,3);
  assert.equal(s.voiceDeadline,expiry);
  t.mock.timers.tick(1000);
  assert.ok(s.closed);
  voices[2].emit('ready');
  assert.deepEqual(starts,[]);
  assert.equal(s.reconnect(()=>assert.fail()),false);
});

test('held tracks cannot auto-retry while disconnected and remain available on return',async t=>{
  const r=await room(t),{s,voices,starts}=r;
  s.deferRecording({name:'Temporary',problemCode:'K7_SOURCE'},{},{reason:'Temporary'});
  await s.advance();
  r.interrupt();
  t.mock.timers.tick(90000);
  assert.equal(s.nextRetry(),Infinity);
  assert.equal(s.queue[0].batch.held,true);
  assert.deepEqual(starts,[]);
  await r.click(r.button('Reconnect'));
  voices[1].change('ready');
  t.mock.timers.tick(1);
  assert.deepEqual(starts,['Temporary']);
  assert.equal(s.current.batch.automatic,true);
});

test('removal, server loss and a deliberate stop always discard the queue',async t=>{
  for(const action of ['manual','removed','kick','move','stop','deleted']){
    await t.test(action,async t=>{
      const r=await room(t),{s,voices}=r;
      s.enqueueMany([{name:'One'},{name:'Two'}]);
      switch(action){
        case 'manual':voices[0].change('disconnected',{reason:Reason.Manual});break;
        case 'removed':
          voices[0].change('disconnected',{reason:Reason.WebSocketClose,closeCode:4014});
          t.mock.timers.tick(20000);
          break;
        case 'kick':r.leave();break;
        case 'move':r.interrupt();r.leave('another');break;
        case 'stop':r.interrupt();await r.command('stop');break;
        case 'deleted':r.interrupt();r.client.emit(Events.GuildDelete,r.guild);break;
      }
      assert.equal(s.closed,true);
      assert.equal(s.resumeUntil,undefined);
      assert.equal(s.queue.length,0);
      assert.equal(s.current,undefined);
      assert.equal(r.bot.sessions.size,0);
      t.mock.timers.tick(360000);
      assert.equal(voices.length,1);
    });
  }
});

test('the installed voice library drops old subscriptions even when its offline adapter fails',async t=>{
  const {joinVoiceChannel,getVoiceConnection}=await import('@discordjs/voice');
  const {MusicSession}=await import('../dist/session.js');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const guildId='offline-adapter',sent=[];
  let retired=0;
  const join=()=>joinVoiceChannel({
    guildId,channelId:'room',
    adapterCreator:()=>({
      sendPayload({d}){
        sent.push(d.channel_id);
        if(d.channel_id===null)throw Error('adapter unavailable');
        return true;
      },
      destroy(){retired++;}
    })
  });
  const s=new MusicSession(join(),'room',()=>{});
  t.after(()=>s.close());
  s.load=metadata=>({metadata,controller:new AbortController()});
  s.enqueue({name:'Waiting'});
  assert.equal(s.player.subscribers.length,1);
  t.mock.timers.tick(20000);
  assert.equal(getVoiceConnection(guildId),undefined);
  assert.equal(s.connection,undefined);
  assert.equal(s.player.subscribers.length,0);
  assert.equal(retired,1);
  assert.equal(s.reconnect(join),true);
  assert.equal(s.player.subscribers.length,1);
  assert.equal(getVoiceConnection(guildId),s.connection);
  s.close();
  assert.equal(getVoiceConnection(guildId),undefined);
  assert.equal(s.player.subscribers.length,0);
  assert.equal(retired,2);
  assert.deepEqual(sent,['room',null,'room',null]);
});

test('a late ready event cannot revive a queue once the deadline has passed',async t=>{
  const r=await room(t);
  r.s.enqueue({name:'First'});
  r.interrupt();
  await r.command('resume');
  t.mock.timers.setTime(r.s.resumeUntil+1);
  r.voices[1].change('ready');
  assert.equal(r.s.closed,true);
  assert.deepEqual(r.starts,['First']);
});

test('interruption preserves a full active queue plus 200 held requests without readmission',async t=>{
  const r=await room(t),{s}=r;
  s.enqueue({name:'Interrupted'});
  for(let i=0;i<200;i++)s.deferRecording({name:'Held '+i,problemCode:'K7_MATCH'},{},{});
  assert.equal(s.enqueueMany(Array.from({length:200},(_,i)=>({name:'Track '+i}))),true);
  const ids=s.queue.map(t=>t.id);
  r.interrupt();
  assert.equal(s.enqueue({name:'Over capacity'}),false);
  await r.command('resume');
  r.voices[1].change('ready');
  assert.equal(s.current.name,'Interrupted');
  assert.equal(s.queue.length,400);
  assert.deepEqual(s.queue.map(t=>t.id),ids);
  assert.equal(s.queue.filter(t=>t.batch?.held).length,200);
});

test('only the live voice connection can write the track status after a failed first handshake',async t=>{
  const r=await room(t,'connecting'),{s,voices,writes}=r;
  s.enqueue({name:'First'});
  t.mock.timers.tick(20000);
  assert.equal(voices[0].listenerCount('ready'),0);
  await r.command('resume');
  voices[0].emit('ready');
  assert.deepEqual(writes,[]);
  voices[1].change('ready');
  await Promise.resolve();
  await s.voiceStatus.sync();
  assert.deepEqual(writes,['♫ First']);
  r.interrupt();
  await s.voiceStatus.sync();
  assert.deepEqual(writes,['♫ First','Reconnecting · First',null]);
  s.voiceStatus.observe('Manually set');
  await r.command('resume');
  voices[2].change('ready');
  await s.voiceStatus.sync();
  assert.deepEqual(writes,['♫ First','Reconnecting · First',null]);
});

for(const firstResult of ['empty','occupied','failed']){
  test('a first '+firstResult+' status read settling during retention is retried on reconnect',async t=>{
    const first=Promise.withResolvers();
    let reads=0;
    const r=await room(t,'ready',async()=>++reads===1?first.promise:{});
    assert.equal(reads,1);
    r.s.enqueue({name:'Current'});
    r.interrupt();
    if(firstResult==='failed')first.reject(Error('offline'));
    else first.resolve({status:firstResult==='occupied'?'Old value':null});
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(r.writes,[]);
    await r.command('resume');
    r.voices[1].change('ready');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(reads,2);
    assert.deepEqual(r.writes,['♫ Current']);
    assert.equal(r.voices[0].listenerCount('ready'),0);
    assert.equal(r.voices[1].listenerCount('ready'),1);
    assert.equal(r.s.voiceStatus.timer,undefined);
  });
}

for(const order of ['older first','newer first']){
  test('overlapping status reads respect the new connection’s existing status, '+order,async t=>{
    const first=Promise.withResolvers(),second=Promise.withResolvers();
    let reads=0;
    const r=await room(t,'ready',async()=>++reads===1?first.promise:second.promise);
    r.s.enqueue({name:'Current'});
    r.interrupt();
    await r.command('resume');
    r.voices[1].change('ready');
    assert.equal(reads,2);
    const empty=()=>first.resolve({status:null}),occupied=()=>second.resolve({status:'Quiz night'});
    const [early,late]=order==='older first'?[empty,occupied]:[occupied,empty];
    early();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(r.writes,[]);
    late();
    await new Promise(resolve=>setImmediate(resolve));
    await r.s.voiceStatus.sync();
    assert.deepEqual(r.writes,[]);
    assert.ok(!r.s.voiceStatus.enabled);
  });
}

test('a late first status read cannot write after stop, and leaves no ready listener or timer',async t=>{
  const first=Promise.withResolvers();
  const r=await room(t,'ready',()=>first.promise);
  r.s.enqueue({name:'Current'});
  await r.command('stop');
  first.resolve({});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(r.writes,[]);
  assert.equal(r.s.voiceStatus.timer,undefined);
  assert.equal(r.voices[0].listenerCount('ready'),0);
});

test('a listener disabling status is respected across reconnects',async t=>{
  let reads=0;
  const r=await room(t,'ready',async()=>{reads++;return {};});
  r.s.enqueue({name:'Current'});
  await r.s.voiceStatus.sync();
  assert.equal(await r.s.voiceStatus.toggle(),'Track status off.');
  r.interrupt();
  await r.command('resume');
  r.voices[1].change('ready');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,1);
  assert.deepEqual(r.writes,['♫ Current',null]);
  assert.equal(r.s.voiceStatus.timer,undefined);
});

test('closing a session clears the status once and cancels its pending refresh immediately',async t=>{
  const r=await room(t);
  r.s.enqueue({name:'Current'});
  await r.s.voiceStatus.sync();
  r.s.voiceStatus.update();
  assert.ok(r.s.voiceStatus.timer);
  await r.command('stop');
  assert.equal(r.s.voiceStatus.timer,undefined);
  t.mock.timers.tick(1000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(r.writes,['♫ Current',null]);
  assert.equal(r.s.voiceStatus.busy,undefined);
});

test('searches finishing out of order across a disconnect stay queued until an explicit reconnect',async t=>{
  const r=await room(t);
  r.s.enqueue({name:'Current'});
  const slow=Promise.withResolvers();
  r.bot.audio.pick=async query=>query==='A'?slow.promise:{name:query};
  const first=r.play('one','A'),second=r.play('two','B');
  await Promise.resolve();
  r.interrupt();
  slow.resolve({name:'A'});
  for(const reply of await Promise.all([first,second])){
    assert.match(reply,/Queued for reconnect/);
    assert.match(reply,/Use \/resume/);
  }
  assert.deepEqual(r.starts,['Current']);
  assert.deepEqual(r.s.queue.map(t=>[t.name,t.requestedBy]),[['A','one'],['B','two']]);
  assert.equal(r.voices.length,1);
  await r.command('resume');
  r.voices[1].change('ready');
  assert.deepEqual(r.starts,['Current','Current']);
  assert.deepEqual(r.s.queue.map(t=>t.name),['A','B']);
});

async function pendingSearch(t,r,query){
  // exactChoice consults both catalogs before audio.pick. Give each test its
  // own query so a cached promise cannot hide a missing mock or skip this step.
  const catalogs=t.mock.method(globalThis,'fetch',async()=>Response.json({results:[],data:[]}));
  const gate=Promise.withResolvers(),started=Promise.withResolvers();
  const pick=t.mock.method(r.bot.audio,'pick',()=>{started.resolve();return gate.promise;});
  const pending=r.play('one',query);
  await Promise.race([started.promise,pending]);
  assert.deepEqual(new Set(catalogs.mock.calls.map(c=>new URL(c.arguments[0]).hostname)),
    new Set(['itunes.apple.com','api.deezer.com']));
  assert.deepEqual(pick.mock.calls.map(c=>c.arguments[0]),[query]);
  return {...gate,pending};
}

test('a search still in flight after the last song ends can finish during a voice outage',async t=>{
  const r=await room(t);
  r.s.enqueue({name:'Last'});
  const {pending,resolve}=await pendingSearch(t,r,'New');
  r.s.finish(r.s.current,'finished');
  await Promise.resolve();
  assert.equal(r.s.current,undefined);
  assert.ok(r.s.pendingMusic);
  r.interrupt();
  resolve({name:'New'});
  const waiting=r.s.panel.payload();
  assert.match(await pending,/Queued for reconnect/);
  assert.match(waiting.embeds[0].description,/Searching/);
  assert.deepEqual(r.starts,['Last']);
  assert.deepEqual(r.s.queue.map(t=>t.name),['New']);
  await r.click(r.button('Reconnect'));
  r.voices[1].change('ready');
  assert.deepEqual(r.starts,['Last','New']);
});

test('a failed last search leaves an empty session with the original expiry',async t=>{
  const r=await room(t);
  r.s.enqueue({name:'Last'});
  const {pending,reject}=await pendingSearch(t,r,'Unavailable');
  r.s.skip();
  await Promise.resolve();
  r.interrupt();
  reject(Error('offline'));
  assert.match(await pending,/Search is unavailable/);
  assert.match(r.s.panel.payload().embeds[0].description,/Queue empty\. Session expires/);
  t.mock.timers.tick(300000);
  assert.equal(r.bot.sessions.size,0);
  assert.equal(r.voices.length,1);
});

test('a private Add survives a voice outage without announcing the search on an idle player',async t=>{
  const r=await room(t),{s,interact}=r;
  const location={channel:{id:'other'},channelId:'other'};
  const page=await interact('one',{...location,commandName:'queue'});
  const add=page.components.flatMap(row=>row.components).find(c=>c.label==='Add');
  const message={id:'private',flags:new Set([MessageFlags.Ephemeral])};
  const modal=await interact('one',{...location,message,customId:add.custom_id,showModal:async data=>data});
  const started=Promise.withResolvers(),search=Promise.withResolvers();
  r.bot.audio.pick=async()=>{started.resolve();return search.promise;};
  const pending=interact('one',{...location,message,customId:modal.custom_id,
    isModalSubmit:()=>true,isMessageComponent:()=>false,fields:{getTextInputValue:()=>'Q'},
    deferReply:async options=>assert.equal(options.flags,MessageFlags.Ephemeral),editReply:async data=>data
  });
  await started.promise;
  assert.equal(s.panel.payload().embeds[0].author.name,'Ready');
  r.interrupt();
  assert.ok(s.resumeUntil);
  assert.doesNotMatch(s.panel.payload().embeds[0].description,/Searching/);
  search.resolve({name:'Shared'});
  assert.match((await pending).content,/Queued for reconnect/);
  assert.equal(s.panel.channel.id,'text');
  assert.equal(s.requestTail,undefined);
  assert.deepEqual(r.starts,[]);
  await r.command('resume');
  r.voices[1].change('ready');
  assert.deepEqual(r.starts,['Shared']);
});

test('stop while reconnecting cancels late ready and search events together',async t=>{
  const r=await room(t);
  r.s.enqueue({name:'Current'});
  r.interrupt();
  const gate=Promise.withResolvers();
  r.bot.audio.pick=async()=>gate.promise;
  const late=r.play('one','X');
  await r.command('resume');
  await r.command('stop');
  gate.resolve({name:'X'});
  r.voices[1].emit('ready');
  assert.match(await late,/Playback stopped/);
  assert.deepEqual(r.starts,['Current']);
  assert.equal(r.s.queue.length,0);
  assert.equal(r.bot.sessions.size,0);
});
