import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {ChannelType,Collection,Events,MessageFlags,PermissionFlagsBits} from 'discord.js';
import {VoiceConnectionDisconnectReason as Reason} from '@discordjs/voice';
import {attachPlayer} from '../dist/player.js';
import {MusicSession} from '../dist/session.js';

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
async function room(t,initial='ready',getStatus=async()=>({}),joinOther){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const voices=[],starts=[],writes=[];
  const client=Object.assign(new EventEmitter(),{user:{id:'bot'}});
  const channel={id:'voice',joinable:true,speakable:true,type:ChannelType.GuildVoice,
    client:{rest:{get:getStatus,put:async(route,{body})=>writes.push(body.status)}}};
  const cache=new Collection(['one','two'].map(id=>[id,{id,channel,channelId:channel.id}]));
  const guild={id:'server',available:true,voiceStates:{cache}};
  const join=({guildId,channelId})=>{
    assert.equal(guildId,guild.id);
    if(channelId!==channel.id&&joinOther)return joinOther(channelId,voices);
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
    reply:async payload=>payload,followUp:async payload=>payload,editReply:async payload=>payload,
    deferReply:async function(){this.deferred=true;},deferUpdate:async function(){this.deferred=true;},...options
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
  const prepare=s=>{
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
  };
  prepare(s);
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
  return {s,voices,channel,cache,starts,writes,command,click,play,button,leave,self,interrupt,bot,client,guild,interact,prepare};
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

test('a late Stop acknowledgement or a second Skip cannot discard the song that just started',async t=>{
  const r=await room(t);
  r.s.enqueueMany(['First','Second','Third'].map(name=>({name})));
  const request=customId=>{
    const ack=Promise.withResolvers();
    return {ack,pending:r.interact('one',{customId,deferUpdate:()=>ack.promise})};
  };
  const stop=request(r.button('Stop')),skip=request(r.button('Skip to Second'));
  await r.command('skip','two');
  stop.ack.resolve();
  skip.ack.resolve();
  await Promise.all([stop.pending,skip.pending]);
  assert.equal(r.bot.sessions.get(r.guild.id),r.s);
  assert.deepEqual(r.starts,['First','Second']);
  assert.equal(r.s.current.name,'Second');
  assert.deepEqual(r.s.queue.map(t=>t.name),['Third']);
  assert.equal(r.s.stats.skipped,1);
});

test('a Skip to end cannot start a held request that became playable while waiting',async t=>{
  const r=await room(t),ack=Promise.withResolvers();
  r.s.enqueue({name:'Current'});
  r.s.deferRecording({name:'Held',problemCode:'K7_MATCH'},{},{});
  const pending=r.interact('one',{customId:r.button('Skip track'),deferUpdate:()=>ack.promise});
  r.s.moveNext(r.s.queue[0].id);
  ack.resolve();
  await pending;
  assert.deepEqual(r.starts,['Current']);
  assert.equal(r.s.queue[0].name,'Held');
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

for(const action of ['Reconnect & restart','/resume','/join']){
  test(action+' only rejoins after a live acknowledgement with current permissions',async t=>{
    const r=await room(t);
    r.s.enqueueMany([{name:'Current'},{name:'Next'}]);
    r.interrupt();
    const until=r.s.resumeUntil;
    const options=action.startsWith('/')?{commandName:action.slice(1),channel:{id:'other'},channelId:'other'}:
      {customId:r.button(action)};
    const fail=async()=>{throw Object.assign(Error('Unknown interaction'),{code:10062});};
    await assert.rejects(r.interact('one',{...options,deferReply:fail,deferUpdate:fail,reply:fail}),{code:10062});
    for(const change of ['permission','left','queue','stop']){
      const ack=Promise.withResolvers();
      if(options.customId)options.customId=r.button(action);
      const request=r.interact('one',{...options,deferReply:()=>ack.promise,deferUpdate:()=>ack.promise});
      const original=r.cache.get('one');
      if(change==='permission')r.cache.set('one',{...original,channel:{...r.channel,speakable:false}});
      if(change==='left')r.cache.delete('one');
      if(change==='queue')r.s.enqueue({name:'Late'});
      if(change==='stop')await r.command('stop','two');
      ack.resolve();
      await request;
      assert.equal(r.voices.length,1,change);
      assert.equal(r.s.panel.channel.id,'text');
      assert.equal(r.s.resumeUntil,change==='stop'?undefined:until);
      r.cache.set('one',original);
    }
  });
}

test('a late /join cannot create a player after a failed acknowledgement or a voice change',async t=>{
  const r=await room(t);
  await r.command('stop');
  const fail=async()=>{throw Object.assign(Error('Unknown interaction'),{code:10062});};
  await assert.rejects(r.interact('one',{commandName:'join',deferReply:fail,reply:fail}),{code:10062});
  const ack=Promise.withResolvers();
  const pending=r.interact('one',{commandName:'join',deferReply:()=>ack.promise});
  r.cache.delete('one');
  ack.resolve();
  await pending;
  assert.equal(r.voices.length,1);
  assert.equal(r.bot.sessions.size,0);
});

for(const wait of ['join acknowledgement','play voice lookup']){
  for(const intervening of ['join and stop','replacement guild object','guild removal']){
    test('a pending '+wait+' cannot reopen an empty room after '+intervening,async t=>{
      const attempts=[];
      const r=await room(t,'ready',undefined,id=>{attempts.push(id);throw Error('stale join');});
      await r.command('stop');
      const gate=Promise.withResolvers(),entered=Promise.withResolvers();
      const delay=()=>{entered.resolve();return gate.promise;};
      const channel={...r.channel,id:'elsewhere'},listener={id:'one',channelId:channel.id,channel};
      r.guild.voiceStates.fetch=delay;
      if(wait==='play voice lookup')r.cache.delete('one');
      else r.cache.set('one',listener);
      const pending=wait==='play voice lookup'?r.play('one','Q'):
        r.interact('one',{commandName:'join',deferReply:delay});
      await entered.promise;
      if(intervening==='guild removal')r.client.emit(Events.GuildDelete,r.guild);
      else{
        const guild=intervening==='replacement guild object'?{...r.guild}:r.guild;
        await r.interact('two',{commandName:'join',guild});
        await r.interact('two',{commandName:'stop',guild});
      }
      r.cache.set('one',listener);
      gate.resolve(listener);
      const result=await pending;
      assert.deepEqual(attempts,[]);
      assert.match(result,/expired|stopped/i);
      assert.equal(r.bot.sessions.size,0);
    });
  }
}

for(const wait of ['acknowledgement','voice lookup']){
  test('a concurrent /join in the same room retains the first /play during '+wait,async t=>{
    const r=await room(t);
    await r.command('stop');
    const gate=Promise.withResolvers(),entered=Promise.withResolvers(),listener=r.cache.get('one');
    const delay=()=>{entered.resolve();return gate.promise;};
    r.bot.audio.pick=async name=>({name});
    if(wait==='voice lookup'){
      r.cache.delete('one');
      r.guild.voiceStates.fetch=delay;
    }
    const first=r.interact('one',{commandName:'play',channel:{id:'early'},channelId:'early',
      options:{getString:name=>name==='query'?'X':null},...(wait==='acknowledgement'?{deferReply:delay}:{})});
    await entered.promise;
    await r.command('join','two');
    const live=r.bot.sessions.get(r.guild.id);
    t.after(()=>live.close());
    r.prepare(live);
    live.connection.change('ready');
    const second=wait==='acknowledgement'?r.play('two','Y'):undefined;
    await new Promise(resolve=>setImmediate(resolve));
    const before=live.current;
    r.cache.set('one',listener);
    gate.resolve(listener);
    const [reply]=await Promise.all([first,second]);
    assert.equal(before,undefined);
    assert.match(reply,/Play.*X/);
    assert.equal(live.current.name,'X');
    assert.equal(live.current.requestedBy,'one');
    assert.deepEqual(live.queue.map(t=>t.name),second?['Y']:[]);
    assert.equal(live.panel.channel.id,'text');
    assert.equal(live.requestTail,undefined);
    assert.equal(live.pendingMusic,undefined);
    assert.equal(r.voices.length,2);
  });
}

test('opening, controlling and closing a player use the guild that owns the voice cache',async t=>{
  const r=await room(t);
  await r.command('stop');
  const run=commandName=>r.interact('one',{commandName,guildId:'stale'});
  assert.match(await run('join'),/Joined/);
  const live=r.bot.sessions.get(r.guild.id);
  t.after(()=>live.close());
  assert.deepEqual([...r.bot.sessions.keys()],[r.guild.id]);
  assert.match(await run('stop'),/Stopped/);
  assert.ok(live.closed);
  assert.equal(r.bot.sessions.size,0);
});

test('an expired opening command cannot cancel a later pending join for the same guild',async t=>{
  const r=await room(t);
  await r.command('stop');
  const first=Promise.withResolvers(),last=Promise.withResolvers();
  const join=gate=>r.interact('one',{commandName:'join',deferReply:()=>gate.promise});
  const stale=join(first);
  await r.interact('two',{commandName:'join',guild:{...r.guild}});
  await r.command('stop','two');
  const fresh=join(last);
  first.resolve();
  assert.match(await stale,/expired/i);
  assert.equal(r.bot.sessions.size,0);
  last.resolve();
  assert.match(await fresh,/Joined/);
  assert.equal(r.voices.length,3);
  await r.command('stop');
});

for(const commandName of ['pause','skip','status','resume','join']){
  test('refused /'+commandName+' in another text channel never publishes or retires the interrupted player',async t=>{
    const r=await room(t),{s,channel}=r;
    s.enqueueMany([{name:'Current',requestedBy:'one'},{name:'Next'}]);
    r.interrupt();
    channel.speakable=false;
    const {panel}=s,original=panel.channel,events=[];
    const other={id:'elsewhere',send:async payload=>{events.push(payload);return {id:'copy'};}};
    panel.message.delete=async()=>events.push('deleted');
    delete panel.bump;
    delete panel.update;
    panel.timer=undefined;
    const result=await r.interact('one',{commandName,channel:other,channelId:other.id});
    t.mock.timers.tick(500);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(result.flags,MessageFlags.Ephemeral);
    assert.match(result.content,/disconnected|permission/);
    assert.deepEqual(events,[]);
    assert.equal(panel.channel,original);
    assert.equal(panel.message.id,'panel');
    assert.equal(r.voices.length,1);
  });
}

test('only an accepted reconnect may move the player while a second request is pending',async t=>{
  const r=await room(t);
  r.s.enqueue({name:'Current'});
  r.interrupt();
  const from=(commandName,id)=>r.interact('one',{commandName,channelId:id,channel:{id}});
  assert.match(await from('resume','confirmed'),/Reconnecting/);
  assert.equal(r.s.panel.channel.id,'confirmed');
  for(const cmd of ['resume','join']){
    const reply=await from(cmd,'other');
    assert.match(reply.content,/Already reconnecting/);
    assert.equal(reply.flags,MessageFlags.Ephemeral);
    assert.equal(r.s.panel.channel.id,'confirmed');
  }
  assert.equal(r.voices.length,2);
});

test('denied status permission and ineffective controls leave the player in place',async t=>{
  const r=await room(t);
  r.channel.permissionsFor=()=>({has:()=>false});
  for(const commandName of ['status','pause','skip','resume','shuffle']){
    const result=await r.interact('one',{commandName,channel:{id:'other'},channelId:'other'});
    assert.match(result.content??result,/permission|Nothing|at least two/);
    assert.equal(r.s.panel.channel.id,'text',commandName);
  }
});

test('a refused move to a different voice channel preserves the idle player',async t=>{
  const r=await room(t);
  r.cache.clear();
  const channel={...r.channel,id:'other',joinable:false};
  r.cache.set('one',{id:'one',channel,channelId:channel.id});
  assert.match(await r.play('one','Q'),/permission/);
  assert.equal(r.bot.sessions.get('server'),r.s);
  assert.equal(r.voices[0].state.status,'ready');
});

async function idlePlayer(t,joinOther){
  const joins=[];
  const r=await room(t,'ready',undefined,(id,voices)=>{
    joins.push(id);
    if(joinOther)return joinOther(voices);
    const voice=new Connection('connecting');
    voices.push(voice);
    return voice;
  });
  t.after(()=>r.bot.sessions.get(r.guild.id)?.close());
  t.mock.method(MusicSession.prototype,'load',r.s.load);
  r.s.history.push({name:'Earlier',id:'H'});
  const target={...r.channel,id:'new'};
  const listener={id:'one',channel:target,channelId:target.id};
  r.cache.clear();
  r.cache.set(listener.id,listener);
  const play=(query,extra)=>r.interact('one',{commandName:'play',channel:{id:'elsewhere'},channelId:'elsewhere',
    options:{getString:name=>name==='query'?query:null},...extra});
  return {...r,joins,target,play};
}

for(const reason of ['expired','failed search','lost permission','left voice','old audience returned',
                     'old player busy','newer placement','stopped','join failed','subscription failed']){
  test('a refused /play in another voice channel keeps the original player and history ('+reason+')',async t=>{
    const r=await idlePlayer(t,()=>{
      if(reason==='join failed')throw Error('offline');
      const voice=new Connection('connecting');
      if(reason==='subscription failed')voice.subscribe=()=>{throw Error('unavailable');};
      return voice;
    });
    const original=r.s.panel.message;
    const lookup=Promise.withResolvers(),entered=Promise.withResolvers();
    const search=t.mock.method(r.bot.audio,'pick',()=>{entered.resolve();return lookup.promise;});
    const play=r.play('Q',reason==='expired'?{
      deferReply:async()=>{throw Object.assign(Error('Unknown interaction'),{code:10062});}
    }:{});
    if(reason!=='expired'){
      await Promise.race([entered.promise,play]);
      assert.equal(search.mock.callCount(),1);
      assert.deepEqual(r.joins,[]);
      assert.equal(r.bot.sessions.get(r.guild.id),r.s);
      if(reason==='lost permission')r.cache.get('one').channel={...r.target,speakable:false};
      if(reason==='left voice')r.cache.delete('one');
      if(reason==='old audience returned')r.cache.set('two',{id:'two',channel:r.channel,channelId:r.channel.id});
      if(reason==='old player busy')r.s.enqueue({name:'On the original player'});
      if(reason==='newer placement'){
        r.cache.set('two',{id:'two',channel:r.channel,channelId:r.channel.id});
        await r.interact('two',{commandName:'nowplaying',deleteReply:async()=>{}});
        r.cache.delete('two');
      }
      if(reason==='stopped')r.s.close();
      if(reason==='failed search')lookup.reject(Error('offline'));
      else lookup.resolve({name:'Q'});
    }
    const reply=await play;
    if(reason==='expired'){
      assert.equal(reply,undefined);
      assert.equal(search.mock.callCount(),0);
    }else assert.match(reply,/unavailable|permission|voice channel|stopped|join/i);
    assert.deepEqual(r.joins,reason.endsWith('failed')?['new']:[]);
    if(reason==='stopped'){
      assert.equal(r.bot.sessions.size,0);
      return;
    }
    assert.equal(r.bot.sessions.get(r.guild.id),r.s);
    assert.ok(!r.s.closed);
    assert.equal(r.s.panel.channel.id,'text');
    assert.equal(r.s.panel.message,original);
    assert.equal(r.voices[0].state.status,'ready');
    assert.deepEqual(r.s.history,[{name:'Earlier',id:'H'}]);
    assert.equal(r.s.current?.name,reason==='old player busy'?'On the original player':undefined);
    assert.equal(r.s.requestTail,undefined);
    assert.equal(r.s.pendingMusic,undefined);
  });
}

test('concurrent requests can move an idle player once and preserve order across admission',async t=>{
  const r=await idlePlayer(t),second=Promise.withResolvers(),started=Promise.withResolvers();
  const firstAck=Promise.withResolvers();
  r.bot.audio.pick=async query=>{
    if(query==='B'){started.resolve();return second.promise;}
    return {name:query};
  };
  const a=r.play('A',{deferReply:()=>firstAck.promise}),b=r.play('B');
  await Promise.race([started.promise,b]);
  assert.deepEqual(r.joins,[]);
  firstAck.resolve();
  assert.match(await a,/Play.*A/);
  const next=r.bot.sessions.get(r.guild.id);
  assert.notEqual(next,r.s);
  assert.ok(r.s.closed);
  assert.equal(next.channelId,'new');
  assert.equal(next.current.name,'A');
  assert.ok(next.requestTail);
  const c=r.play('C');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(next.queue,[]);
  second.resolve({name:'B'});
  await Promise.all([b,c]);
  assert.deepEqual(next.queue.map(t=>t.name),['B','C']);
  assert.deepEqual(r.joins,['new']);
  assert.equal(next.requestTail,undefined);
  assert.equal(next.pendingMusic,undefined);
});

for(const outcome of ['accepted','failed','new audience','stopped']){
  test('an idle timeout waits for an in-flight voice move ('+outcome+')',async t=>{
    const r=await idlePlayer(t),gate=Promise.withResolvers(),entered=Promise.withResolvers();
    r.s.advance();
    t.mock.timers.tick(119999);
    r.bot.audio.pick=()=>{entered.resolve();return gate.promise;};
    const request=r.play('Q');
    await entered.promise;
    t.mock.timers.tick(2);
    assert.ok(!r.s.closed);
    if(outcome==='new audience'){
      r.cache.set('two',{id:'two',channel:r.channel,channelId:r.channel.id});
      r.s.advance();
    }
    if(outcome==='stopped')r.s.close();
    if(outcome==='failed')gate.reject(Error('offline'));
    else gate.resolve({name:'Q'});
    const reply=await request;
    const live=r.bot.sessions.get(r.guild.id);
    if(outcome==='accepted'){
      assert.match(reply,/Play.*Q/);
      assert.deepEqual(r.joins,['new']);
      assert.equal(live.channelId,'new');
      assert.equal(live.current.name,'Q');
    }else{
      assert.match(reply,/unavailable|voice channel|stopped/);
      assert.deepEqual(r.joins,[]);
      assert.equal(live,outcome==='new audience'?r.s:undefined);
    }
  });
}

test('an expired first /play cannot open a voice connection',async t=>{
  const r=await room(t);
  await r.command('stop');
  const result=await r.interact('one',{commandName:'play',options:{getString:()=>'Q'},
    deferReply:async()=>{throw Object.assign(Error('Unknown interaction'),{code:10062});}});
  assert.equal(result,undefined);
  assert.equal(r.bot.sessions.size,0);
  assert.equal(r.voices.length,1);
});

test('a late voice lookup cannot add a request after /stop and /join',async t=>{
  const r=await room(t),gate=Promise.withResolvers(),entered=Promise.withResolvers();
  const listener=r.cache.get('one');
  r.cache.delete('one');
  r.guild.voiceStates.fetch=()=>{entered.resolve();return gate.promise;};
  const pick=t.mock.method(r.bot.audio,'pick',async()=>({name:'Late'}));
  const pending=r.play('one','Q');
  await entered.promise;
  await r.command('stop','two');
  await r.command('join','two');
  const newer=r.bot.sessions.get(r.guild.id);
  t.after(()=>newer.close());
  r.cache.set('one',listener);
  gate.resolve(listener);
  assert.match(await pending,/Playback stopped/);
  assert.equal(pick.mock.callCount(),0);
  assert.equal(newer.current,undefined);
  assert.deepEqual(newer.queue,[]);
});

// Exercise the installed connection, including synchronous adapter refusals
// and its own reconnect path. No endpoint, credentials, packets or decoder.
async function gatewayRoom(t){
  const {getVoiceConnection}=await import('@discordjs/voice');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const id='offline-move',sent=[],client=Object.assign(new EventEmitter(),{user:{id:'bot'}});
  const cache=new Collection();
  let api,available=true;
  const guild={id,available:true,voiceStates:{cache},voiceAdapterCreator:methods=>{
    api=methods;
    return {sendPayload:({d})=>{
      sent.push(d.channel_id);
      if(available instanceof Error)throw available;
      return available;
    },destroy:()=>{}};
  }};
  const bot=attachPlayer(client);
  const current=()=>bot.sessions.get(id);
  t.after(()=>current()?.close());
  t.mock.method(MusicSession.prototype,'load',metadata=>({metadata,controller:new AbortController()}));
  bot.audio.pick=async name=>({name});
  const message={id:'panel',edit:async()=>message,delete:async()=>{}};
  const text={id:'text',send:async()=>message};
  const rest={get:async()=>({}),put:async()=>{}};
  const invoke=(commandName,channelId,query='Q')=>{
    const channel={id:channelId,client:{rest},joinable:true,speakable:true,type:ChannelType.GuildVoice};
    cache.set('listener',{id:'listener',channelId,channel});
    return bot.handleCommand({guild,guildId:id,user:{id:'listener'},channel:text,channelId:text.id,
      commandName,isAutocomplete:()=>false,isChatInputCommand:()=>true,
      options:{getString:name=>name==='query'?query:null},deferReply:async()=>{},editReply:async x=>x});
  };
  const self=(channelId,sessionId)=>{
    const before=cache.get('bot')??{channelId:null};
    const after={id:'bot',guild,channelId,sessionId};
    cache.set('bot',after);
    if(current())api.onVoiceStateUpdate({guild_id:id,user_id:'bot',channel_id:channelId,session_id:sessionId});
    client.emit(Events.VoiceStateUpdate,before,after);
  };
  await invoke('join','before');
  const old=current(),voice=getVoiceConnection(id);
  const ready=()=>{
    self('before','old');
    t.mock.method(voice,'setSpeaking',()=>{});
    voice.state={...voice.state,status:'ready'};
  };
  return {old,voice,id,sent,invoke,bot,self,ready,current,getVoiceConnection,
    gateway:value=>{available=value;},disconnect:()=>api.onVoiceServerUpdate({guild_id:id,endpoint:null})};
}

test('moving an idle player with the installed voice adapter preserves its one live subscription',async t=>{
  const {old,voice,id,sent,invoke,bot,self,getVoiceConnection}=await gatewayRoom(t);
  await invoke('play','after');
  const live=bot.sessions.get(id);
  assert.notEqual(live,old);
  assert.equal(voice,getVoiceConnection(id));
  assert.equal(old.player.subscribers.length,0);
  assert.equal(live.player.subscribers.length,1);
  assert.deepEqual(sent,['before','after']);
  assert.equal(live.panel.payload().embeds[0].author.name,'Connecting');
  assert.equal(live.current,undefined);
  assert.equal(live.queue[0].name,'Q');
  self('after','new');
  assert.equal(live.movingFrom,undefined);
  live.close();
  assert.equal(getVoiceConnection(id),undefined);
  assert.deepEqual(sent,['before','after',null]);
  assert.equal(live.player.subscribers.length,0);
});

for(const outage of ['endpoint removed','transport closed']){
  test('a reused transport recovers toward the requested channel before confirmation ('+outage+')',async t=>{
    const r=await gatewayRoom(t);
    r.ready();
    await r.invoke('play','after','X');
    await r.invoke('play','after','Y');
    const live=r.current(),entries=live.queue.slice();
    assert.deepEqual(entries.map(t=>t.name),['X','Y']);
    r.self('before','old'); // The old channel can still emit state changes.
    if(outage==='endpoint removed')r.disconnect();
    else r.voice.onNetworkingClose(1006);
    assert.deepEqual(r.sent,['before','after','after']);
    assert.equal(r.voice.joinConfig.channelId,'after');
    assert.equal(live.current,undefined);
    assert.deepEqual(live.queue,entries);
    for(const channel of r.sent.slice(1))r.self(channel,'new');
    assert.equal(r.current(),live);
    assert.deepEqual([live.current,...live.queue].filter(Boolean),entries);
    assert.equal(live.player.subscribers.length,1);
    r.self(null,'old');
    assert.equal(r.current(),live);
    r.self(null,'new');
    assert.equal(r.current(),undefined);
  });
}

for(const failure of ['return value','exception']){
  test('a move refused by '+failure+' keeps the idle player, history and retry target',async t=>{
    const r=await gatewayRoom(t);
    r.ready();
    r.old.history.push({name:'Earlier',id:'H'});
    r.gateway(failure==='exception'?Error('offline'):false);
    assert.match(await r.invoke('play','after'),/join/i);
    assert.equal(r.current(),r.old);
    assert.deepEqual(r.old.history,[{name:'Earlier',id:'H'}]);
    assert.equal(r.old.queue.length,0);
    assert.equal(r.old.player.subscribers.length,1);
    assert.deepEqual(r.sent,['before','after','before']);
    r.gateway(true);
    t.mock.timers.tick(999);
    assert.equal(r.sent.length,3);
    t.mock.timers.tick(1);
    assert.deepEqual(r.sent,['before','after','before','before']);
    assert.equal(r.voice.joinConfig.channelId,'before');
    r.voice.state={...r.voice.state,status:'ready'};
    assert.equal(r.old.voiceTimer,undefined);
    assert.equal(r.old.rejoinTimer,undefined);
  });
}

for(const timing of ['before replacement','after replacement','same channel']){
  test('a cancelled join can arrive and leave after Stop ('+timing+')',async t=>{
    const r=await gatewayRoom(t),target=timing==='same channel'?'before':'after';
    await r.invoke('stop','before');
    if(timing==='before replacement')r.self('before','late');
    await r.invoke('play',target,'X');
    await r.invoke('play',target,'Y');
    const live=r.current(),entries=[live.current,...live.queue];
    assert.deepEqual(entries.map(t=>t.name),['X','Y']);
    if(timing!=='before replacement')r.self('before','late');
    r.self(null,'late');
    assert.equal(r.current(),live);
    assert.deepEqual(r.sent,['before',null,target]);
    assert.equal(live.connection.joinConfig.channelId,target);
    r.self(target,'live');
    assert.deepEqual([live.current,...live.queue],entries);
    r.self('elsewhere','live');
    assert.equal(r.current(),undefined);
  });
}

test('several cancelled joins to the same channel retire each gateway session once',async t=>{
  const r=await gatewayRoom(t);
  await r.invoke('stop','before');
  await r.invoke('join','before');
  await r.invoke('stop','before');
  await r.invoke('play','after','X');
  await r.invoke('play','after','Y');
  const live=r.current();
  for(const id of ['late-1','late-2']){
    r.self('before',id);
    r.self('before',id); // A change of mute state can repeat the same arrival.
    r.self(null,id);
    assert.equal(r.current(),live);
  }
  r.self('after','live');
  assert.deepEqual([live.current,...live.queue].map(t=>t.name),['X','Y']);
  assert.equal(live.departures.size,2);
  assert.deepEqual(r.sent,['before',null,'before',null,'after']);
});

test('pending joins share the bounded departure history and release it on confirmation',async t=>{
  const r=await gatewayRoom(t);
  for(let n=0;n<70;n++){
    if(n)await r.invoke('join','before');
    const old=r.current();
    await r.invoke('stop','before');
    assert.equal(old.connection.listenerCount('ready'),0);
    assert.equal(old.connection.listenerCount('stateChange'),0);
    assert.equal(old.departures.size,Math.min(n+1,64));
  }
  await r.invoke('join','after');
  r.self('after','live');
  assert.equal(r.current().departures.size,0);
});

test('a confirmed join retires unanswered requests before a deliberate move back',async t=>{
  const r=await gatewayRoom(t);
  await r.invoke('stop','before');
  await r.invoke('join','after');
  r.self('after','confirmed');
  await r.invoke('play','before','X');
  const live=r.current();
  const play=t.mock.method(live.player,'play',()=>{});
  t.mock.method(live.connection,'setSpeaking',()=>{});
  assert.equal(live.movingFrom,'after');
  r.self('before','returned');
  assert.equal(live.movingFrom,undefined);
  assert.deepEqual(live.queue.map(t=>t.name),['X']);
  assert.equal(play.mock.callCount(),0);
  live.connection.state={...live.connection.state,status:'ready'};
  assert.equal(live.current.name,'X');
  assert.equal(play.mock.callCount(),1);
  r.self(null,'returned');
  assert.equal(r.current(),undefined);
});

for(const reason of ['confirmation','timeout','unknown channel']){
  test('a cancelled join cannot mask a real move after '+reason,async t=>{
    const r=await gatewayRoom(t);
    await r.invoke('stop','before');
    if(reason==='timeout')t.mock.timers.tick(20001);
    await r.invoke('play','after');
    if(reason==='confirmation')r.self('after','live');
    r.self(reason==='unknown channel'?'other':'before','external');
    assert.equal(r.current(),undefined);
    assert.deepEqual(r.sent,['before',null,'after',null]);
  });
}

for(const result of ['confirmed','timeout']){
  test('a reused ready transport waits for the actual voice move ('+result+')',async t=>{
    const r=await idlePlayer(t,voices=>voices[0]);
    r.self('before');
    r.bot.audio.pick=async()=>({name:'Q'});
    await r.play('Q');
    const s=r.bot.sessions.get(r.guild.id);
    const play=t.mock.method(s.player,'play',()=>{});
    assert.equal(s.current,undefined);
    assert.equal(s.queue[0].name,'Q');
    assert.equal(s.connection,r.voices[0]);
    r.self('before',null);
    assert.ok(!s.closed);
    assert.equal(play.mock.callCount(),0);
    if(result==='confirmed'){
      r.self('after',r.target.id);
      assert.equal(play.mock.callCount(),1);
      assert.equal(s.voiceTimer,undefined);
      assert.equal(s.current.name,'Q');
      r.self('before',null);
      assert.ok(!s.closed);
      r.self('after',null);
      assert.ok(s.closed);
    }else{
      s.panel.update=()=>{};
      clearTimeout(s.panel.timer);
      clearTimeout(s.panel.bumpTimer);
      t.mock.timers.tick(20000);
      assert.equal(play.mock.callCount(),0);
      assert.ok(s.resumeUntil);
      assert.equal(s.movingFrom,undefined);
      assert.equal(s.queue[0].name,'Q');
    }
  });
}

for(const change of ['permission revoked','left voice','stopped','interrupted','allowed']){
  test('/status rechecks the listener and session after acknowledgement, '+change,async t=>{
    const r=await room(t),gate=Promise.withResolvers();
    r.s.enqueue({name:'Current'});
    let allowed=true;
    r.channel.permissionsFor=id=>({has:bit=>{
      assert.equal(id,'one');
      assert.equal(bit,PermissionFlagsBits.SetVoiceChannelStatus);
      return allowed;
    }});
    const toggle=t.mock.method(r.s.voiceStatus,'toggle',async()=>'Track status off.');
    const pending=r.interact('one',{commandName:'status',channelId:'other',channel:{id:'other'},
      deferReply:async options=>{await gate.promise;assert.equal(options?.flags,MessageFlags.Ephemeral);},
      editReply:async data=>data
    });
    if(change==='permission revoked')allowed=false;
    if(change==='left voice')r.cache.delete('one');
    if(change==='stopped')await r.command('stop');
    if(change==='interrupted')r.interrupt();
    gate.resolve();
    const result=await pending;
    assert.equal(toggle.mock.callCount(),change==='allowed'?1:0);
    assert.match(result,({'permission revoked':/permission/,'left voice':/voice channel/,
      stopped:/expired/i,interrupted:/disconnected/,allowed:/status off/})[change]);
    assert.equal(r.s.panel.channel.id,'text');
  });
}

test('/nowplaying cannot move the player after the requesting listener has left',async t=>{
  const r=await room(t),gate=Promise.withResolvers();
  const pending=r.interact('one',{commandName:'nowplaying',channelId:'other',channel:{id:'other'},
    deferReply:()=>gate.promise,editReply:async text=>text,deleteReply:async()=>{}
  });
  r.cache.delete('one');
  gate.resolve();
  await pending;
  assert.equal(r.s.panel.channel.id,'text');
});

test('/status refusals stay private outside voice and without a session',async t=>{
  const r=await room(t);
  r.cache.delete('one');
  const outside=await r.command('status');
  assert.equal(outside.flags,MessageFlags.Ephemeral);
  assert.match(outside.content,/voice channel/);
  await r.command('stop','two');
  const missing=await r.command('status','two');
  assert.equal(missing.flags,MessageFlags.Ephemeral);
  assert.match(missing.content,/Nothing playing/);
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

for(const phase of ['retained','connecting']){
  test('identified leaves from all previous attempts are harmless while '+phase,async t=>{
    const r=await room(t),{s,self,voices}=r;
    self('A');
    s.enqueueMany([{name:'Current'},{name:'Next'}]);
    r.interrupt();
    const expiry=s.resumeUntil;
    await r.command('resume');
    self('B');
    t.mock.timers.tick(20000);
    if(phase==='connecting')await r.command('join');
    for(const id of ['A','B','A']){
      self(id,null);
      assert.equal(s.resumeUntil,expiry);
      assert.equal(s.current.name,'Current');
      assert.deepEqual(s.queue.map(entry=>entry.name),['Next']);
      assert.equal(r.bot.sessions.get('server'),s);
    }
    if(phase==='retained')await r.command('resume');
    self('C');
    voices[2].change('ready');
    assert.deepEqual(r.starts,['Current','Current']);
    self('C',null);
    assert.equal(s.closed,true);
  });
}

test('a late identified departure after /stop and /join cannot close the replacement session',async t=>{
  const r=await room(t);
  r.self('old');
  r.s.enqueue({name:'Old'});
  await r.command('stop');
  // The cache can supply a new Guild object representing the same server.
  await r.interact('one',{commandName:'join',guild:{...r.guild}});
  const fresh=r.bot.sessions.get(r.guild.id);
  t.after(()=>fresh.close());
  clearTimeout(fresh.panel.timer);
  clearTimeout(fresh.panel.bumpTimer);
  fresh.panel.update=()=>{};
  fresh.load=r.s.load;
  fresh.enqueueMany([{name:'New'},{name:'Next'}]);
  assert.equal(fresh.connection.state.status,'connecting');
  r.self('old',null);
  assert.equal(r.bot.sessions.get(r.guild.id),fresh);
  assert.equal(fresh.current.name,'New');
  assert.deepEqual(fresh.queue.map(entry=>entry.name),['Next']);
  r.self('new');
  r.self('new',null);
  assert.ok(fresh.closed);
});

test('a reused gateway identifier still identifies a real departure',async t=>{
  const r=await room(t);
  r.self('same');
  r.s.enqueue({name:'Current'});
  r.interrupt();
  await r.command('resume');
  r.self('same');
  r.self('same',null);
  assert.equal(r.s.closed,true);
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

const settle=()=>new Promise(resolve=>setImmediate(resolve));
const httpError=status=>Object.assign(Error('unavailable'),{status});

for(const result of ['empty','occupied']){
  test('an initial 503 retries without a reconnect and respects the latest track or status ('+result+')',async t=>{
    const reads=[];
    const r=await room(t,'ready',async()=>{
      reads.push(Date.now());
      if(reads.length===1)throw httpError(503);
      return {status:result==='occupied'?'Meeting':null};
    });
    await settle();
    const status=r.s.voiceStatus;
    r.s.enqueueMany([{name:'First'},{name:'Second'}]);
    t.mock.timers.tick(500);
    r.s.skip();
    await settle();
    t.mock.timers.tick(499);
    await settle();
    assert.deepEqual(reads,[1000000]);
    assert.deepEqual(r.writes,[]);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(reads,[1000000,1001000]);
    assert.deepEqual(r.writes,result==='occupied'?[]:['♫ Second']);
    assert.equal(status.retryTimer,undefined);
    assert.equal(status.checking,undefined);
    assert.equal(status.busy,undefined);
    t.mock.timers.tick(60000);
    await settle();
    assert.equal(reads.length,2);
  });
}

for(const failure of [503,408,429,403,404,50013]){
  test('status initialization bounds GET retries and stops on permanent failures ('+failure+')',async t=>{
    const reads=[];
    const r=await room(t,'ready',async()=>{
      reads.push(Date.now()-1000000);
      if(failure===50013)throw Object.assign(Error('Forbidden'),{code:failure});
      throw httpError(failure);
    });
    const status=r.s.voiceStatus;
    await settle();
    r.s.enqueue({name:'Current'});
    for(const delay of [1000,2000,4000,8000,16000,60000]){
      for(let n=0;n<20;n++)status.update();
      t.mock.timers.tick(delay);
      await settle();
    }
    assert.deepEqual(reads,[408,429,503].includes(failure)?[0,1000,3000,7000,15000]:[0]);
    assert.deepEqual(r.writes,[]);
    assert.equal(status.retryTimer,undefined);
    assert.equal(status.timer,undefined);
    assert.equal(status.checking,undefined);
    assert.equal(status.watched,undefined);
  });
}

for(const event of ['stop','manual edit','toggle','short interruption','reconnect']){
  test('a pending status retry releases its timer on '+event,async t=>{
    let reads=0;
    const r=await room(t,'ready',async()=>{
      if(!reads++)throw httpError(503);
      return {};
    });
    const status=r.s.voiceStatus;
    await settle();
    assert.ok(status.retryTimer);
    r.s.enqueue({name:'Current'});
    if(event==='stop')await r.command('stop');
    if(event==='manual edit')status.observe('Meeting');
    if(event==='toggle'){
      assert.equal(await status.toggle(),'Track status on.');
      assert.equal(await status.toggle(),'Track status off.');
    }
    if(event==='short interruption'||event==='reconnect'){
      r.s.connection.change('connecting');
      assert.equal(status.retryTimer,undefined);
      t.mock.timers.tick(event==='reconnect'?20000:1999);
      await settle();
      assert.equal(reads,1);
      if(event==='reconnect')await r.command('resume');
      r.voices.at(-1).change('ready');
    }
    await settle();
    t.mock.timers.tick(60000);
    await settle();
    const cancelled=['stop','manual edit'].includes(event);
    assert.equal(reads,cancelled?1:2);
    assert.deepEqual(r.writes,cancelled?[]:event==='toggle'?['♫ Current',null]:['♫ Current']);
    assert.equal(status.retryTimer,undefined);
    assert.equal(status.checking,undefined);
    assert.equal(status.watched,undefined);
    assert.equal(status.timer,undefined);
  });
}

for(const event of ['stop','manual edit','reconnect']){
  test('a late retry result from a superseded status read cannot write after '+event,async t=>{
    let reads=0;
    const gate=Promise.withResolvers();
    const r=await room(t,'ready',async()=>{
      if(++reads===1)throw httpError(503);
      if(reads===2)return gate.promise;
      return {status:'Meeting'};
    });
    await settle();
    r.s.enqueue({name:'Current'});
    t.mock.timers.tick(1000);
    await settle();
    assert.equal(reads,2);
    if(event==='stop')await r.command('stop');
    if(event==='manual edit')r.s.voiceStatus.observe('Meeting');
    if(event==='reconnect'){
      r.interrupt();
      await r.command('resume');
      r.voices.at(-1).change('ready');
      await settle();
    }
    gate.resolve({status:null});
    await settle();
    t.mock.timers.tick(60000);
    await settle();
    assert.deepEqual(r.writes,[]);
    assert.equal(reads,event==='reconnect'?3:2);
    assert.equal(r.s.voiceStatus.retryTimer,undefined);
    assert.equal(r.s.voiceStatus.checking,undefined);
  });
}

for(const change of ['permission','left voice','stopped','interrupted']){
  test('/status checks access again when a slow GET completes after '+change,async t=>{
    const r=await room(t),status=r.s.voiceStatus;
    assert.equal(await status.toggle(),'Track status off.');
    r.s.enqueue({name:'Current'});
    const gate=Promise.withResolvers(),entered=Promise.withResolvers();
    r.channel.client.rest.get=()=>{entered.resolve();return gate.promise;};
    r.channel.permissionsFor=()=>({has:()=>true});
    const request=r.command('status');
    await entered.promise;
    if(change==='permission')r.channel.permissionsFor=()=>({has:()=>false});
    if(change==='left voice')r.cache.delete('one');
    if(change==='stopped')await r.command('stop','two');
    if(change==='interrupted')r.interrupt();
    gate.resolve({status:null});
    assert.match(await request,({permission:/permission/,'left voice':/voice channel/,
      stopped:/expired/i,interrupted:/disconnected/})[change]);
    assert.equal(status.enabled,false);
    assert.deepEqual(r.writes,[]);
    assert.equal(status.retryTimer,undefined);
  });
}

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

for(const phase of ['checking','idle','playing']){
  test('an empty gateway status disables titles only if K7 had set one ('+phase+')',async t=>{
    const first=Promise.withResolvers();
    const r=await room(t,'ready',()=>first.promise);
    if(phase!=='checking'){
      first.resolve({});
      await new Promise(resolve=>setImmediate(resolve));
    }
    if(phase==='playing'){
      r.s.enqueue({name:'Current'});
      await r.s.voiceStatus.sync();
    }
    r.client.emit(Events.Raw,{t:'VOICE_CHANNEL_STATUS_UPDATE',d:{guild_id:r.guild.id,id:r.channel.id,status:null}});
    if(phase==='checking')first.resolve({});
    r.s.enqueue({name:'Next'});
    if(phase==='playing')r.s.finish(r.s.current,'finished');
    await new Promise(resolve=>setImmediate(resolve));
    await r.s.voiceStatus.sync();
    assert.deepEqual(r.writes,phase==='playing'?['♫ Current']:['♫ Next']);
    assert.equal(r.s.voiceStatus.enabled,phase!=='playing');
  });
}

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

async function failedStatusClear(t){
  const r=await room(t),status=r.s.voiceStatus,rest=r.channel.client.rest;
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  r.s.enqueueMany([{name:'Current'},{name:'Next'}]);
  await status.sync();
  const put=rest.put;
  rest.put=async(route,options)=>{
    if(options.body.status!==null)return put(route,options);
    entered.resolve();
    await release.promise;
    throw Object.assign(Error('unavailable'),{status:503});
  };
  r.interrupt();
  const clearing=assert.rejects(status.sync(),{status:503});
  await entered.promise;
  rest.put=put;
  const fail=async()=>{release.resolve();await clearing;};
  const resume=async()=>{await r.command('resume');r.voices[1].change('ready');};
  return {...r,rest,status,fail,resume};
}

for(const result of ['empty','previous title','manually occupied','late rejection']){
  test('a 503 clearing the status on disconnect rechecks ownership on resume, '+result,async t=>{
    const r=await failedStatusClear(t);
    const before=r.writes.slice();
    let checks=0;
    r.rest.get=async()=>{
      checks++;
      return {status:result==='manually occupied'?'Meeting':result==='previous title'?before.at(-1):null};
    };
    if(result==='late rejection')await r.resume();
    await r.fail();
    if(result!=='late rejection')await r.resume();
    await r.status.sync();
    r.s.finish(r.s.current,'finished');
    await Promise.resolve();
    await r.status.sync();
    assert.equal(checks,1);
    if(result==='manually occupied'){
      assert.deepEqual(r.writes,before);
      assert.equal(r.status.enabled,false);
    }else{
      assert.deepEqual(r.writes.slice(before.length),['♫ Current','♫ Next']);
      assert.equal(r.status.enabled,true);
    }
    assert.equal(r.status.busy,undefined);
  });
}

for(const race of ['manual edit','stop','another interruption']){
  test('a stale status read cannot overwrite newer state ('+race+')',async t=>{
    const r=await failedStatusClear(t),read=Promise.withResolvers();
    await r.fail();
    let checks=0;
    r.rest.get=()=>{checks++;return read.promise;};
    const before=r.writes.slice();
    await r.resume();
    const syncing=r.status.sync();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(checks,1);
    if(race==='manual edit')r.status.observe('Meeting');
    if(race==='stop')await r.command('stop');
    if(race==='another interruption')r.interrupt();
    read.resolve({});
    await syncing;
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(r.writes,before);
    if(race==='another interruption'){
      await r.command('resume');
      r.voices[2].change('ready');
      await r.status.sync();
      assert.equal(checks,2);
      assert.equal(r.writes.at(-1),'♫ Current');
    }
  });
}

for(const failure of [403,503]){
  test('status recovery handles HTTP '+failure+' while rechecking the channel',async t=>{
    const r=await failedStatusClear(t),before=r.writes.slice();
    await r.fail();
    let checks=0;
    r.rest.get=async()=>{
      if(++checks===1)throw Object.assign(Error('unavailable'),{status:failure});
      return {};
    };
    await r.resume();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(checks,1);
    r.s.finish(r.s.current,'finished');
    await Promise.resolve();
    t.mock.timers.tick(250);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(checks,failure===403?1:2);
    assert.equal(r.status.enabled,failure!==403);
    assert.deepEqual(r.writes.slice(before.length),failure===403?[]:['♫ Next']);
    assert.equal(r.status.busy,undefined);
  });
}

test('a permission failure does not retry each new title or erase someone else’s status',async t=>{
  const r=await room(t),status=r.s.voiceStatus;
  let attempts=0;
  r.channel.client.rest.put=async()=>{
    attempts++;
    throw Object.assign(Error('Missing permissions'),{status:403,code:50013});
  };
  r.s.enqueueMany([{name:'Current'},{name:'Next'}]);
  await assert.rejects(status.sync(),{status:403});
  r.s.finish(r.s.current,'finished');
  await Promise.resolve();
  t.mock.timers.tick(1000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(attempts,1);
  assert.equal(status.enabled,false);
  assert.equal(status.timer,undefined);
});

test('a failed manual clear retries only the cleanup while titles stay off',async t=>{
  const r=await room(t),status=r.s.voiceStatus,rest=r.channel.client.rest;
  r.s.enqueueMany([{name:'Current'},{name:'Next'}]);
  await status.sync();
  const put=rest.put;
  rest.put=async()=>{throw Object.assign(Error('unavailable'),{status:503});};
  await assert.rejects(status.toggle(),{status:503});
  rest.put=put;
  rest.get=async()=>({status:'♫ Current'});
  r.s.finish(r.s.current,'finished');
  await Promise.resolve();
  t.mock.timers.tick(250);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(r.writes,['♫ Current',null]);
  assert.equal(status.enabled,false);
  assert.equal(status.timer,undefined);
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

for(const delay of ['title','clear','manual clear','another Stop','manual takeover','different channel']){
  test('a late status PUT stays with its original channel and session ('+delay+')',async t=>{
    const gate=Promise.withResolvers(),entered=Promise.withResolvers();
    let value=null,reads=0;
    const r=await room(t,'ready',async()=>{reads++;return {status:value};},()=>new Connection('connecting'));
    const observe=status=>r.client.emit(Events.Raw,{t:'VOICE_CHANNEL_STATUS_UPDATE',
      d:{guild_id:r.guild.id,id:r.channel.id,status}});
    const A='♫ A',B='♫ B',delayed=delay.includes('clear')?null:A;
    const writes=[];
    r.channel.client.rest.put=async(route,{body:{status}})=>{
      if(status===delayed){entered.resolve();await gate.promise;}
      writes.push(status);
      value=status;
      observe(status);
      if(delay==='manual takeover'&&status===A)observe(value='Meeting');
    };
    r.s.enqueue({name:'A'});
    const writing=r.s.voiceStatus.sync();
    if(delayed===null)await writing;
    const manual=delay==='manual clear'&&r.s.voiceStatus.toggle();
    await r.command('stop');
    await entered.promise;
    // The restarted player may use a different channel object with the same ID.
    const other=delay==='different channel';
    const channel={...r.channel,id:other?'other':r.channel.id};
    if(other)channel.client={rest:{get:async()=>({}),put:async(route,{body})=>r.writes.push(body.status)}};
    r.cache.set('one',{id:'one',channelId:channel.id,channel});
    await r.command('join');
    const next=r.bot.sessions.get(r.guild.id);
    t.after(()=>next.close());
    r.prepare(next);
    next.connection.change('ready');
    next.enqueue({name:'B'});
    await settle();
    t.mock.timers.tick(250);
    await settle();
    assert.equal(reads,1);
    assert.deepEqual(r.writes,other?[B]:[]);
    if(delay==='another Stop')await r.command('stop');
    gate.resolve();
    await Promise.all([writing,manual]);
    await settle();
    t.mock.timers.tick(60000);
    await settle();
    const stopped=delay==='another Stop',foreign=delay==='manual takeover';
    assert.equal(reads,other||stopped?1:2);
    assert.deepEqual(writes,foreign?[A]:other||stopped?[A,null]:[A,null,B]);
    assert.equal(value,foreign?'Meeting':other||stopped?null:B);
    assert.equal(r.s.voiceStatus.cleanups.size,0);
    assert.equal(next.voiceStatus.timer,undefined);
    assert.equal(next.voiceStatus.checking,undefined);
    assert.equal(next.voiceStatus.busy,undefined);
  });
}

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
