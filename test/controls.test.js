import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {ChannelType, MessageFlags} from 'discord.js';
import {attachPlayer} from '../dist/player.js';
import {MusicSession} from '../dist/session.js';
import {VoicePanel} from '../dist/panel.js';
import {queueCard} from '../dist/views.js';
import {QUEUE_LIMIT} from '../dist/collections.js';

const components = card => card.components.flatMap(row=>row.components);
const button = (card,label) => {
  const match=components(card).find(c=>c.label===label);
  assert.ok(match,'Missing button '+label);
  return match.custom_id;
};

// Use actual command dispatch, session mutations and component IDs. No transport or decoder.
function room(){
  const {sessions,handleCommand}=attachPlayer(new EventEmitter());
  const channel={id:'voice',type:ChannelType.GuildVoice};
  const cache=new Map(['one','two'].map(id=>[id,{channelId:channel.id,channel}]));
  const guild={id:'server',available:true,voiceStates:{cache}};
  const player={
    state:{status:'playing'},
    pause(){this.state.status='paused';return true;},
    unpause(){this.state.status='playing';return true;},
    stop(){this.state.status='idle';}
  };
  const s=Object.assign(Object.create(MusicSession.prototype),{
    channelId:channel.id,queue:[],history:[],current:{id:crypto.randomUUID(),name:'Current'},
    player,controller:new AbortController(),stats:{skipped:0},hasAudience:()=>true,
    prime(){},changed(){},advance(){},close(){this.closed=true;}
  });
  const panel=s.panel=new VoicePanel({id:'text'},s);
  panel.message={id:'public'};
  panel.update=panel.bump=()=>{};
  sessions.set(guild.id,s);
  s.enqueueMany([{name:'First'},{name:'Second'},{name:'Third'}]);
  const interact = (user,options) => handleCommand({
    user:{id:user},guildId:guild.id,guild,channel:panel.channel,channelId:'text',
    isAutocomplete:()=>false,isChatInputCommand:()=>true,isModalSubmit:()=>false,
    isMessageComponent:()=>true,message:panel.message,
    reply:async payload=>payload,update:async payload=>payload,deferUpdate:async()=>{},
    ...options
  });
  return {s,panel,cache,sessions,interact,
    click:(user,customId)=>interact(user,{customId}),
    command:(user,commandName)=>interact(user,{commandName})};
}

test('two listeners pressing the displayed Pause or Resume get the same outcome',async()=>{
  const {s,panel,click}=room();
  for(const [label,status] of [['Pause','paused'],['Resume','playing']]){
    const id=button(panel.payload(),label);
    await Promise.all([click('one',id),click('two',id)]);
    assert.equal(s.player.state.status,status);
  }
  const old=button(panel.payload(),'Pause');
  s.current.id=crypto.randomUUID();
  await click('one',old);
  assert.equal(s.player.state.status,'playing');
});

test('stale skip and stop buttons preserve the current song and a new request',async()=>{
  const {s,panel,click}=room();
  const old=panel.payload();
  const stop=button(old,'Stop');
  const skip=button(old,'Skip to First');
  s.enqueue({name:'New request'},undefined,true);
  for(const id of [skip,stop]){
    const response=await click('one',id);
    assert.equal(response.flags,MessageFlags.Ephemeral);
    assert.match(response.content,/Queue changed/);
    assert.deepEqual(response.allowedMentions.parse,[]);
  }
  assert.equal(s.closed,undefined);
  assert.equal(s.current.name,'Current');
  assert.equal(s.queue[0].name,'New request');
  await click('two',button(panel.payload(),'Stop'));
  assert.equal(s.closed,true);
});

test('shuffle counts only playable entries and leaves all held groups in order',async()=>{
  const {s,command}=room();
  const held=['A','B','C'].map(name=>({name,batch:{held:true}}));
  s.queue.push(...held);
  assert.equal(await command('one','shuffle'),'Shuffled 3 tracks.');
  assert.deepEqual(s.queue.slice(0,3).map(t=>t.name).sort(),['First','Second','Third']);
  assert.deepEqual(s.queue.slice(3),held);
  s.queue.splice(0,2);
  const revision=s.queueRevision;
  assert.equal(s.shuffle(),false);
  assert.equal(s.queueRevision,revision);
  assert.deepEqual(s.queue.slice(1),held);
});

function personal(room,user,extra={}){
  const message={id:'private-'+user,flags:new Set([MessageFlags.Ephemeral])};
  const use=(customId,values)=>room.interact(user,{message,customId,values,editReply:async data=>data,...extra});
  return {
    press:(card,label)=>use(button(card,label)),
    select:(card,id)=>use(components(card).find(c=>c.options).custom_id,[id])
  };
}

test('two listeners can browse different pages and edit distinct entries with identical names',async()=>{
  const r=room(),{s,panel}=r, first=personal(r,'one'),second=personal(r,'two');
  s.enqueueMany(Array.from({length:12},()=>({name:'Same name'})));
  const a=s.queue[7],b=s.queue[13];
  const player=panel.payload();
  const [left,right]=await Promise.all([
    r.click('one',button(player,'Queue · 15')),
    r.interact('two',{commandName:'queue',channel:{id:'another'}})
  ]);
  assert.equal(left.flags,MessageFlags.Ephemeral);
  assert.equal(right.flags,MessageFlags.Ephemeral);
  assert.equal(panel.channel.id,'text');
  const [L,R]=await Promise.all([
    first.select(left,a.id),second.select(await second.press(right,'Next'),b.id)
  ]);
  assert.match(L.embeds[0].title,/1\/2/);
  assert.match(R.embeds[0].title,/2\/2/);
  assert.deepEqual(panel.payload().components,player.components);
  panel.message={id:'replacement'};
  const [remove,promote]=await Promise.all([first.press(L,'Remove'),second.press(R,'Play next')]);
  assert.match(remove.content,/Removed/);
  assert.match(promote.content,/Up next/);
  assert.equal(s.queue.includes(a),false);
  assert.equal(s.queue[0],b);
  assert.equal(s.queue.length,14);
  assert.equal(s.current.name,'Current');
  assert.match((await first.press(L,'Remove')).content,/left the queue/);
  assert.equal(s.queue.length,14);
});

test('200 listeners double-clicking Remove leave the 200 held requests intact',async()=>{
  const r=room(),{s,cache}=r;
  s.clearQueue();
  for(let i=0;i<QUEUE_LIMIT;i++)s.deferRecording({name:'Same',problemCode:'K7_MATCH'},{},{});
  const held=s.queue.map(t=>t.id);
  assert.ok(s.enqueueMany(Array.from({length:QUEUE_LIMIT},()=>({name:'Same'}))));
  const confirm=await r.command('one','clear');
  const choices=await Promise.all(s.queue.slice(0,QUEUE_LIMIT).map(async(entry,i)=>{
    const user='listener-'+i;
    cache.set(user,cache.get('one'));
    const person=personal(r,user);
    const page=queueCard(s,'queue',Math.floor(i/10));
    const selection=await person.select(page,entry.id);
    return ()=>person.press(selection,'Remove');
  }));
  const results=await Promise.all([...choices,...choices.toReversed()].map(remove=>remove()));
  assert.equal(results.filter(reply=>reply.content.startsWith('Removed')).length,QUEUE_LIMIT);
  assert.equal(results.filter(reply=>reply.content.includes('left the queue')).length,QUEUE_LIMIT);
  const late=await personal(r,'one').press(confirm,`Clear all ${2*QUEUE_LIMIT} tracks`);
  assert.match(late.content,/Queue changed/);
  assert.deepEqual(s.queue.map(t=>t.id),held);
  assert.equal(s.current.name,'Current');
});

test('queue edits are private, scoped to this session and require the same voice channel',async()=>{
  const r=room(),one=personal(r,'one');
  const card=await r.command('one','queue');
  const selected=await one.select(card,r.s.queue[0].id);
  await r.click('one',button(selected,'Remove')); // wrong message type
  r.cache.delete('one');
  const refused=await one.press(selected,'Remove');
  assert.equal(refused.flags,MessageFlags.Ephemeral);
  assert.match(refused.content,/voice channel/);
  r.sessions.delete('server');
  assert.match((await one.press(selected,'Remove')).content,/expired/);
  assert.equal(r.s.queue.length,3);
});

test('opening a queue from outside voice or an expired player fails privately',async()=>{
  const {s,panel,cache,command,click,sessions}=room();
  const open=button(panel.payload(),'Queue · 3');
  panel.bump=()=>assert.fail('Private errors must leave the public player in place');
  cache.delete('one');
  for(const name of ['queue','history','clear']){
    const error=await command('one',name);
    assert.equal(error.flags,MessageFlags.Ephemeral);
    assert.match(error.content,/voice channel/);
  }
  assert.equal((await click('one',open)).flags,MessageFlags.Ephemeral);
  sessions.clear();
  assert.equal((await click('two',open)).flags,MessageFlags.Ephemeral);
  assert.equal((await command('two','history')).flags,MessageFlags.Ephemeral);
  assert.equal(s.queue.length,3);
});

test('clear and shuffle cannot act on an older snapshot, even at the same queue size',async()=>{
  const r=room(),one=personal(r,'one');
  const card=await r.command('one','queue');
  const confirm=await one.press(card,'Clear queue');
  assert.match(confirm.content,/shared queue/);
  r.s.remove(r.s.queue[0].id);
  r.s.enqueue({name:'Late request'});
  const expected=r.s.queue.slice();
  assert.match((await one.press(confirm,'Clear all 3 tracks')).content,/Queue changed/);
  assert.match((await one.press(card,'Shuffle')).content,/Queue changed/);
  assert.deepEqual(r.s.queue,expected);
  const slash=await r.command('one','clear');
  assert.equal(slash.flags,MessageFlags.Ephemeral);
  assert.equal(r.s.queue.length,3);
  assert.equal((await one.press(slash,'Cancel')).content,null);
  const latest=await r.command('one','clear');
  const empty=await one.press(latest,'Clear all 3 tracks');
  assert.match(empty.content,/Queue cleared/);
  assert.equal(r.s.queue.length,0);
  assert.equal(r.s.current.name,'Current');
});

test('a selection follows its track across pages and history replay cannot enqueue twice',async()=>{
  const r=room(),one=personal(r,'one');
  r.s.enqueueMany(Array.from({length:8},(_,i)=>({name:'Track '+i})));
  const page=await r.command('one','queue'),entry=r.s.queue[9];
  r.s.enqueue({name:'Inserted'},undefined,true);
  const moved=await one.select(page,entry.id);
  assert.match(moved.embeds[0].title,/2\/2/);
  assert.ok(button(moved,'Remove').endsWith(entry.id));
  r.s.history.push({name:'Encore',id:crypto.randomUUID()});
  const history=await r.command('one','history');
  const replay=await one.select(history,r.s.history[0].id);
  const [first,again]=await Promise.all([one.press(replay,'Add to queue'),one.press(replay,'Add to queue')]);
  assert.match(first.content,/Queued/);
  assert.match(again.content,/Queue changed/);
  assert.equal(r.s.queue.filter(t=>t.name==='Encore').length,1);
  assert.equal(r.s.queue.at(-1).requestedBy,'one');
});

test('a late listening-link result cannot overwrite a newer choice, or survive the listener leaving',async()=>{
  const r=room(),one=personal(r,'one'),entry=r.s.queue[2];
  entry.batch={held:true};
  entry.issue={artist:'Artist',reason:'No matching recording'};
  const gate=Promise.withResolvers();
  r.panel.loadLinks=async()=>gate.promise;
  const page=await r.command('one','queue');
  const pending=one.select(page,entry.id);
  const other=await one.select(page,r.s.queue[0].id);
  gate.resolve();
  assert.equal(await pending,undefined);
  assert.ok(button(other,'Remove').endsWith(r.s.queue[0].id));
  const leaving=one.select(page,entry.id);
  r.cache.delete('one');
  const expired=await leaving;
  assert.deepEqual(expired.components,[]);
  assert.deepEqual(expired.embeds,[]);
});

test('retrying one held track keeps its group on hold and an old button cannot retry it again',async()=>{
  const r=room(),one=personal(r,'one');
  const batch={held:true,catalog:true,failures:2};
  const [a,b]=r.s.queue.slice(1);
  for(const entry of [a,b])Object.assign(entry,{batch,issue:{reason:'Incomplete audio'},retryAt:Date.now()+45000});
  const held=await one.press(await r.command('one','queue'),'On hold · 2');
  const selection=await one.select(held,b.id);
  assert.match(selection.embeds[0].description,/Incomplete audio · Next automatic retry/);
  const updated=await one.press(selection,'Retry track');
  assert.match(updated.content,/Up next/);
  assert.equal(r.s.queue[0],b);
  assert.equal(r.s.queue.at(-1),a);
  assert.equal(a.batch,batch);
  assert.equal(a.batch.held,true);
  assert.equal(Boolean(b.batch.held),false);
  const revision=r.s.queueRevision;
  assert.match((await one.press(selection,'Retry track')).content,/no longer on hold/);
  assert.equal(r.s.queueRevision,revision);
});

test('the public hold shortcut opens just the failures, without moving or pausing the player',async()=>{
  const r=room(),last=r.s.queue.at(-1);
  last.batch={held:true,catalog:true};
  const card=r.panel.payload();
  const hold=await r.click('one',button(card,'On hold · 1'));
  assert.equal(hold.flags,MessageFlags.Ephemeral);
  assert.deepEqual(components(hold).find(c=>c.options).options.map(o=>o.value),[last.id]);
  assert.equal(r.s.player.state.status,'playing');
  assert.equal(r.s.queue.at(-1),last);
});
