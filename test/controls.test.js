import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {ChannelType, Events, MessageFlags} from 'discord.js';
import {attachPlayer} from '../dist/player.js';
import {MusicSession} from '../dist/session.js';
import {VoicePanel} from '../dist/panel.js';
import {QUEUE_LIMIT} from '../dist/collections.js';
import {remember,lastSearch} from '../dist/suggestions.js';

const components = card => card.components.flatMap(row=>row.components);
const button = (card,label) => {
  const match=components(card).find(c=>c.label===label);
  assert.ok(match,'Missing button '+label);
  return match.custom_id;
};

// Use actual command dispatch, session mutations and component IDs. No transport or decoder.
function room(){
  const client=new EventEmitter();
  const {sessions,handleCommand,audio}=attachPlayer(client);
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
  const interaction = (user,options) => ({
    user:{id:user},guildId:guild.id,guild,channel:panel.channel,channelId:'text',
    isAutocomplete:()=>false,isChatInputCommand:()=>true,isModalSubmit:()=>false,
    isMessageComponent:()=>true,message:panel.message,
    reply:async payload=>payload,update:async payload=>payload,followUp:async payload=>payload,
    deferReply:async function(){this.deferred=true;},editReply:async payload=>payload,
    deferUpdate:async function(){this.deferred=true;},
    ...options
  });
  const interact = (user,options) => handleCommand(interaction(user,options));
  return {s,panel,cache,sessions,interact,audio,guild,
    dispatch:(user,options)=>client.emit(Events.InteractionCreate,interaction(user,options)),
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

const lost=async()=>{throw Object.assign(Error('Unknown interaction'),{code:10062});};
const flush=()=>new Promise(resolve=>setImmediate(resolve));

for(const action of ['Stop','Skip to First','Pause','Resume','Retry 3 tracks','Leave',
                     '/stop','/skip','/pause','/resume','/shuffle']){
  test('an expired '+action+' cannot change playback, the queue or the player location',async()=>{
    const r=room(),{s,panel}=r;
    if(action.toLowerCase().endsWith('resume'))s.player.state.status='paused';
    if(action==='Retry 3 tracks'||action==='Leave'){
      s.current=undefined;
      s.player.state.status='idle';
      const batch={held:true,catalog:true};
      for(const entry of s.queue)entry.batch=batch;
    }
    const snapshot=()=>[!!s.closed,s.current?.id,s.player.state.status,s.queueRevision,
      s.queue.map(t=>[t.id,Boolean(t.batch?.held)]),panel.channel.id];
    const before=snapshot(),seen=[];
    const fail=()=>{seen.push(snapshot());return lost();};
    const command=action.startsWith('/')?
      {commandName:action.slice(1),channel:{id:'other'},channelId:'other'}:
      {customId:button(panel.payload(),action)};
    r.dispatch('one',{...command,deferUpdate:fail,deferReply:fail,reply:fail});
    await flush();
    assert.deepEqual(seen,[before]);
    assert.deepEqual(snapshot(),before);
  });
}

for(const action of ['Stop','Skip to First','/stop','/skip','/shuffle','Pause','/pause','Resume','/resume']){
  test(action+' rechecks its target after a delayed acknowledgement',async()=>{
    const r=room(),{s,panel}=r,ack=Promise.withResolvers();
    if(action.toLowerCase().endsWith('resume'))s.player.state.status='paused';
    const command=action.startsWith('/')?{commandName:action.slice(1)}:{customId:button(panel.payload(),action)};
    const before=[s.current,s.queueRevision,s.player.state.status];
    const pending=r.interact('one',{...command,deferReply:()=>ack.promise,deferUpdate:()=>ack.promise});
    assert.deepEqual([s.current,s.queueRevision,s.player.state.status],before);
    if(/pause|resume/i.test(action))s.current={id:crypto.randomUUID(),name:'New current'};
    else s.enqueue({name:'New next'},undefined,true);
    const current=s.current,status=s.player.state.status,revision=s.queueRevision,queue=s.queue.slice();
    ack.resolve();
    await pending;
    assert.ok(!s.closed);
    assert.equal(s.current,current);
    assert.equal(s.player.state.status,status);
    assert.equal(s.queueRevision,revision);
    assert.deepEqual(s.queue,queue);
  });
}

for(const change of ['left voice','replaced session','guild unavailable','replaced message','failed acknowledgement']){
  test('Stop preserves 200 upcoming and 200 held requests after '+change,async()=>{
    const r=room(),{s,panel}=r,ack=Promise.withResolvers();
    s.clearQueue();
    for(let i=0;i<QUEUE_LIMIT;i++)s.deferRecording({name:'Held',problemCode:'K7_MATCH'},{},{});
    assert.ok(s.enqueueMany(Array.from({length:QUEUE_LIMIT},()=>({name:'Next'}))));
    const ids=s.queue.map(t=>t.id),revision=s.queueRevision;
    const pending=r.interact('one',{customId:button(panel.payload(),'Stop'),deferUpdate:()=>ack.promise});
    assert.ok(!s.closed);
    if(change==='left voice')r.cache.delete('one');
    if(change==='replaced session')r.sessions.set('server',{channelId:s.channelId});
    if(change==='guild unavailable')r.guild.available=false;
    if(change==='replaced message')panel.message={id:'replacement'};
    if(change==='failed acknowledgement'){
      ack.reject(Error('offline'));
      await assert.rejects(pending,/offline/);
    }else{
      ack.resolve();
      await pending;
    }
    assert.ok(!s.closed);
    assert.equal(s.queueRevision,revision);
    assert.deepEqual(s.queue.map(t=>t.id),ids);
  });
}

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

async function queueAction(r,label){
  const one=personal(r,'one'),entry=r.s.queue[1];
  if(label==='Clear all 3 tracks')return r.command('one','clear');
  if(label==='Add to queue'){
    const prior={id:crypto.randomUUID(),name:'Previous'};
    r.s.history.push(prior);
    return one.select(await r.command('one','history'),prior.id);
  }
  if(label==='Retry track')entry.batch={held:true};
  const page=await r.command('one','queue');
  return label==='Shuffle'?page:one.select(page,entry.id);
}

for(const label of ['Clear all 3 tracks','Remove','Play next','Retry track','Shuffle','Add to queue']){
  test('an expired acknowledgement cannot commit '+label+' or retire the working buttons',async()=>{
    const r=room(),page=await queueAction(r,label);
    const before=r.s.queue.map(t=>[t.id,Boolean(t.batch?.held)]),revision=r.s.queueRevision;
    const expired=async()=>{throw Object.assign(Error('Unknown interaction'),{code:10062});};
    const stale=personal(r,'one',{update:expired,deferUpdate:expired});
    await assert.rejects(stale.press(page,label),{code:10062});
    assert.equal(r.s.queueRevision,revision);
    assert.deepEqual(r.s.queue.map(t=>[t.id,Boolean(t.batch?.held)]),before);
    const success=await personal(r,'one').press(page,label);
    assert.ok(success.embeds);
    assert.equal(r.s.queueRevision,revision+1);
  });
}

for(const race of ['left voice','replaced session','closed page','queue changed','track removed','history expired','new selection']){
  test('a pending queue edit revalidates its target after acknowledgement ('+race+')',async()=>{
    const r=room(),one=personal(r,'one');
    const label=race==='queue changed'?'Clear all 3 tracks':race==='history expired'?'Add to queue':'Remove';
    const page=await queueAction(r,label),gate=Promise.withResolvers(),events=[];
    const slow=personal(r,'one',{
      deferUpdate:async function(){events.push('ack');await gate.promise;this.deferred=true;},
      editReply:async card=>{events.push('edit');return card;},
      followUp:async card=>{events.push('private');return card;}
    });
    const revision=r.s.queueRevision;
    const pending=slow.press(page,label);
    assert.deepEqual(events,['ack']);
    assert.equal(r.s.queueRevision,revision);
    switch(race){
      case 'left voice':r.cache.delete('one');break;
      case 'replaced session':r.sessions.clear();break;
      case 'closed page':await personal(r,'one',{deleteReply:async()=>{}}).press(page,'Done');break;
      case 'queue changed':r.s.enqueue({name:'New'});break;
      case 'track removed':r.s.remove(r.s.queue[1].id);break;
      case 'history expired':r.s.history.length=0;break;
      case 'new selection':await one.select(page,r.s.queue[0].id);break;
    }
    const expected=r.s.queue.slice(),latest=r.s.queueRevision;
    gate.resolve();
    const reply=await pending;
    assert.deepEqual(r.s.queue,expected);
    assert.equal(r.s.queueRevision,latest);
    if(['left voice','replaced session'].includes(race)){
      assert.deepEqual(reply.embeds,[]);
      assert.deepEqual(reply.components,[]);
      assert.match(reply.content,/voice channel/);
    }
    if(race==='closed page'||race==='new selection')assert.ok(!events.includes('edit'));
    if(race==='queue changed')assert.match(reply.content,/Queue changed/);
    if(race==='track removed'||race==='history expired')assert.match(reply.content,/left/);
  });
}

test('out-of-order acknowledgements for the same History button enqueue once',async()=>{
  const r=room(),label='Add to queue',page=await queueAction(r,label);
  const first=Promise.withResolvers(),second=Promise.withResolvers(),writes=[];
  const press=gate=>personal(r,'one',{
    deferUpdate:async function(){await gate.promise;this.deferred=true;},
    followUp:async data=>data,
    editReply:async data=>{writes.push(data);return data;}
  }).press(page,label);
  const pending=[press(first),press(second)];
  assert.equal(r.s.queue.length,3);
  second.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  first.resolve();
  const replies=await Promise.all(pending);
  assert.equal(writes.length,1);
  assert.equal(r.s.queue.filter(t=>t.name==='Previous').length,1);
  assert.equal(replies.filter(data=>data.flags===MessageFlags.Ephemeral).length,1);
});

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
    let page=await r.command(user,'queue');
    for(let n=0;n<Math.floor(i/10);n++)page=await person.press(page,'Next');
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

test('a player shortcut cannot open a queue from an unavailable guild’s cached voice state',async()=>{
  const {panel,s,guild,click,command}=room();
  s.queue.at(-1).batch={held:true};
  const card=panel.payload();
  guild.available=false;
  const refusal=await command('one','queue');
  assert.equal(refusal.flags,MessageFlags.Ephemeral);
  for(const label of ['Queue · 3','On hold · 1']){
    assert.deepEqual(await click('one',button(card,label)),refusal);
  }
  assert.equal(panel.pages,undefined);
});

test('clear and shuffle cannot act on an older snapshot, even at the same queue size',async()=>{
  const r=room(),one=personal(r,'one');
  const card=await r.command('one','queue');
  const other=await r.command('two','queue');
  const confirm=await one.press(card,'Clear queue');
  assert.match(confirm.content,/shared queue/);
  r.s.remove(r.s.queue[0].id);
  r.s.enqueue({name:'Late request'});
  const expected=r.s.queue.slice();
  assert.match((await one.press(confirm,'Clear all 3 tracks')).content,/Queue changed/);
  assert.match((await personal(r,'two').press(other,'Shuffle')).content,/Queue changed/);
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

test('Cancel consumes a clear confirmation even if the same listener confirms again',async()=>{
  const r=room(),one=personal(r,'one');
  const first=await r.command('one','clear');
  const base=await one.press(first,'Cancel');
  const revision=r.s.queueRevision;
  const confirm='Clear all 3 tracks';
  const retired=await one.press(first,confirm);
  assert.equal(retired.flags,MessageFlags.Ephemeral);
  assert.equal(r.s.queueRevision,revision);
  const second=await one.press(base,'Clear queue');
  assert.notEqual(button(first,confirm),button(second,confirm));
  await one.press(first,confirm);
  assert.equal(r.s.queue.length,3);
  assert.match((await one.press(second,confirm)).content,/Queue cleared/);
});

for(const expired of [false,true]){
  test('Cancel retires a pending Clear all immediately even if its own update '+(expired?'expires':'is slow'),async()=>{
    const r=room(),page=await r.command('one','clear');
    const confirm=Promise.withResolvers(),cancel=Promise.withResolvers();
    const clearing=personal(r,'one',{deferUpdate:()=>confirm.promise}).press(page,'Clear all 3 tracks');
    let displayed=page;
    const cancelling=personal(r,'one',{update:async card=>{await cancel.promise;return card;}}).press(page,'Cancel');
    confirm.resolve();
    assert.match((await clearing).content,/changed/);
    if(expired){
      cancel.reject(Object.assign(Error('Unknown interaction'),{code:10062}));
      await assert.rejects(cancelling,{code:10062});
    }else{
      cancel.resolve();
      displayed=await cancelling;
      assert.match((await personal(r,'one').press(page,'Refresh')).content,/changed/);
    }
    await assert.rejects(personal(r,'one',{update:lost}).press(displayed,'Refresh'),{code:10062});
    assert.match((await personal(r,'one').press(page,'Clear all 3 tracks')).content,/changed/);
    assert.equal(r.s.queue.length,3);
  });
}

for(const expired of [false,true]){
  test('Cancel retires Clear when a pending Refresh expires and Cancel '+(expired?'also expires':'succeeds'),async()=>{
    const r=room(),page=await r.command('one','clear');
    const ack=Promise.withResolvers(),write=Promise.withResolvers(),before=r.s.queue.slice();
    const clear=personal(r,'one',{deferUpdate:()=>ack.promise}).press(page,'Clear all 3 tracks');
    const refresh=personal(r,'one',{update:()=>write.promise}).press(page,'Refresh');
    const cancel=personal(r,'one',expired?{deferUpdate:lost}:{}).press(page,'Cancel');
    if(expired)await assert.rejects(cancel,{code:10062});
    write.reject(Object.assign(Error('Unknown interaction'),{code:10062}));
    await assert.rejects(refresh,{code:10062});
    ack.resolve();
    assert.match((await clear).content,/changed/);
    assert.deepEqual(r.s.queue,before);
    const current=expired?page:await cancel;
    assert.match((await personal(r,'one').press(page,'Clear all 3 tracks')).content,/changed/);
    const fresh=await personal(r,'one').press(current,'Refresh');
    assert.ok(button(fresh,'Clear queue'));
    assert.deepEqual(r.s.queue,before);
  });
}

test('a late second Play next cannot undo a different listener’s newer promotion',async()=>{
  const r=room(),one=personal(r,'one'),two=personal(r,'two');
  const [a,b,c]=r.s.queue;
  const left=await one.select(await r.command('one','queue'),b.id);
  const right=await two.select(await r.command('two','queue'),c.id);
  await one.press(left,'Play next');
  assert.deepEqual(r.s.queue,[b,a,c]);
  await two.press(right,'Play next');
  assert.deepEqual(r.s.queue,[c,b,a]);
  const revision=r.s.queueRevision;
  await one.press(left,'Play next');
  assert.equal(r.s.queueRevision,revision);
  assert.deepEqual(r.s.queue,[c,b,a]);
});

test('a concurrent Play next for the same entry leaves newer controls valid',async()=>{
  const r=room(),one=personal(r,'one'),two=personal(r,'two'),ack=Promise.withResolvers();
  const target=r.s.queue[1];
  const first=await one.select(await r.command('one','queue'),target.id);
  const second=await two.select(await r.command('two','queue'),target.id);
  const late=personal(r,'one',{deferUpdate:()=>ack.promise}).press(first,'Play next');
  await two.press(second,'Play next');
  const revision=r.s.queueRevision,order=r.s.queue.slice();
  ack.resolve();
  assert.match((await late).content,/already first/);
  assert.equal(r.s.queueRevision,revision);
  assert.deepEqual(r.s.queue,order);
  assert.equal(r.s.queue[0],target);
});

test('changing selection revokes the old actions on that message only',async()=>{
  const r=room(),one=personal(r,'one');
  const another=personal(r,'one',{message:{id:'another',flags:new Set([MessageFlags.Ephemeral])}});
  const [a,b,c]=r.s.queue;
  const first=await one.select(await r.command('one','queue'),a.id);
  const separate=await another.select(await r.command('one','queue'),c.id);
  const second=await one.select(first,b.id);
  const sibling={id:'private-one',flags:new Set([MessageFlags.Ephemeral])};
  const wrongOwner=await personal(r,'two',{message:sibling}).press(second,'Remove');
  const wrongMessage=await another.press(second,'Remove');
  assert.equal(wrongOwner.flags,MessageFlags.Ephemeral);
  assert.equal(wrongMessage.flags,MessageFlags.Ephemeral);
  await one.press(first,'Remove');
  assert.deepEqual(r.s.queue,[a,b,c]);
  await Promise.all([one.press(second,'Remove'),another.press(separate,'Remove')]);
  assert.deepEqual(r.s.queue,[a]);
});

test('a refused selection leaves the last displayed actions usable',async()=>{
  const r=room(),one=personal(r,'one'),[a,b]=r.s.queue;
  const displayed=await one.select(await r.command('one','queue'),a.id);
  await assert.rejects(personal(r,'one',{update:lost}).select(displayed,b.id),{code:10062});
  assert.match((await one.press(displayed,'Remove')).content,/Removed/);
  assert.equal(r.s.queue.includes(a),false);
  assert.equal(r.s.queue.includes(b),true);
});

test('an expired refresh never authorizes clearing unseen changes',async()=>{
  const r=room(),page=await r.command('one','clear');
  r.s.enqueue({name:'New'});
  const revision=r.s.queueRevision;
  await assert.rejects(personal(r,'one',{update:lost}).press(page,'Refresh'),{code:10062});
  const response=await personal(r,'one').press(page,'Clear all 3 tracks');
  assert.match(response.content,/changed/);
  assert.equal(r.s.queueRevision,revision);
  assert.equal(r.s.queue.length,4);
});

test('an expired second acknowledgement cannot retire an earlier write still in flight',async()=>{
  const r=room(),one=personal(r,'one'),[a,b]=r.s.queue;
  const gate=Promise.withResolvers(),page=await r.command('one','queue');
  const pending=personal(r,'one',{update:async card=>{await gate.promise;return card;}}).select(page,a.id);
  await assert.rejects(personal(r,'one',{deferUpdate:lost}).select(page,b.id),{code:10062});
  gate.resolve();
  const displayed=await pending;
  assert.match((await one.press(displayed,'Remove')).content,/Removed/);
  assert.deepEqual(r.s.queue.map(t=>t.name),['Second','Third']);
});

for(const source of ['resource','interaction']){
  test('a message ID returned in the callback '+source+' cannot be claimed on another message',async()=>{
    const r=room();
    const page=await r.interact('one',{commandName:'clear',reply:async card=>{
      assert.equal(card.withResponse,true);
      const callback=source==='resource'?{resource:{message:{id:'actual'}}}:
        {resource:null,interaction:{responseMessageId:'actual'}};
      return {...card,...callback};
    }});
    const wrong=await personal(r,'one').press(page,'Clear all 3 tracks');
    assert.equal(wrong.flags,MessageFlags.Ephemeral);
    assert.equal(r.s.queue.length,3);
    const actual=personal(r,'one',{message:{id:'actual',flags:new Set([MessageFlags.Ephemeral])}});
    await actual.press(page,'Clear all 3 tracks');
    assert.equal(r.s.queue.length,0);
  });
}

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
  assert.match((await one.select(page,entry.id)).content,/changed/);
  const leaving=one.select(other,entry.id);
  r.cache.delete('one');
  const expired=await leaving;
  assert.deepEqual(expired.components,[]);
  assert.deepEqual(expired.embeds,[]);
});

for(const method of ['update','editReply']){
  test('a delayed '+method+' finishes before the latest selection is written',async()=>{
    const r=room(),[first,second,held]=r.s.queue;
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    const writes=[],acks=[];
    const write=async card=>{writes.push(button(card,'Remove'));return card;};
    const initial=method==='update'?first:held;
    if(method==='editReply'){
      Object.assign(held,{batch:{held:true},issue:{artist:'Artist'}});
      r.panel.loadLinks=async issue=>{issue.links=[];};
    }
    const slow=personal(r,'one',{[method]:async card=>{
      entered.resolve();
      await release.promise;
      return write(card);
    }});
    const next=personal(r,'one',{
      deferUpdate:async()=>acks.push('ack'),update:write,editReply:write
    });
    const page=await r.command('one','queue');
    const old=slow.select(page,initial.id);
    await entered.promise;
    const skipped=next.select(page,held.id);
    const latest=next.select(page,second.id);
    await new Promise(resolve=>setImmediate(resolve));
    try {
      assert.deepEqual(acks,['ack','ack']);
      assert.deepEqual(writes,[]);
    } finally {release.resolve();}
    const [,superseded,card]=await Promise.all([old,skipped,latest]);
    assert.equal(superseded,undefined);
    assert.equal(writes.length,2);
    assert.ok(writes[0].endsWith(initial.id));
    assert.ok(writes[1].endsWith(second.id));
    assert.equal(writes[1],button(card,'Remove'));
    assert.equal(r.s.queue.length,3);
  });
}

test('a new link lookup revokes old actions immediately and lets another listener edit',async()=>{
  const r=room(),one=personal(r,'one'),two=personal(r,'two');
  const [a,b,c]=r.s.queue;
  Object.assign(c,{batch:{held:true},issue:{artist:'Artist'}});
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  r.panel.loadLinks=async()=>{entered.resolve();await release.promise;};
  const first=await one.select(await r.command('one','queue'),a.id);
  const lookup=one.select(first,c.id);
  await entered.promise;
  try {
    await one.press(first,'Remove');
    const other=await two.select(await r.command('two','queue'),b.id);
    await two.press(other,'Remove');
    assert.deepEqual(r.s.queue,[a,c]);
  } finally {release.resolve();}
  assert.ok(button(await lookup,'Retry track').endsWith(c.id));
});

test('closing a page during acknowledgement prevents even a delayed link lookup',async()=>{
  const r=room(),held=r.s.queue[2],ack=Promise.withResolvers();
  Object.assign(held,{batch:{held:true},issue:{artist:'Artist'}});
  r.panel.loadLinks=async()=>assert.fail('The page was already closed');
  const page=await r.command('one','queue');
  const pending=personal(r,'one',{deferUpdate:()=>ack.promise}).select(page,held.id);
  await personal(r,'one',{deleteReply:async()=>{}}).press(page,'Done');
  ack.resolve();
  assert.equal(await pending,undefined);
  assert.equal(r.panel.pages.size,0);
});

test('Done waits for an in-flight write and retires the whole page',async()=>{
  const r=room(),events=[];
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const one=personal(r,'one',{
    update:async card=>{entered.resolve();await release.promise;events.push('edit');return card;},
    deleteReply:async()=>events.push('delete')
  });
  const page=await r.command('one','queue');
  const editing=one.select(page,r.s.queue[0].id);
  await entered.promise;
  const done=one.press(page,'Done');
  await new Promise(resolve=>setImmediate(resolve));
  release.resolve();
  const [edited]=await Promise.all([editing,done]);
  assert.deepEqual(events,['edit','delete']);
  const late=await one.press(edited,'Remove');
  assert.equal(late.flags,MessageFlags.Ephemeral);
  assert.equal(r.s.queue.length,3);
});

test('failed deferred writes release the page without an out-of-order error edit',async t=>{
  const r=room(),[a,,c]=r.s.queue;
  Object.assign(c,{batch:{held:true},issue:{artist:'Artist'}});
  r.panel.loadLinks=async issue=>{issue.links=[];};
  const page=await r.command('one','queue');
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),sent=[];
  t.mock.method(console,'error',()=>{});
  r.dispatch('one',{
    message:{id:'private-one',flags:new Set([MessageFlags.Ephemeral])},
    customId:components(page).find(c=>c.options).custom_id,values:[c.id],
    deferUpdate:async function(){this.deferred=true;},
    editReply:async card=>{
      sent.push(card);
      entered.resolve();
      await release.promise;
      throw Error('unavailable');
    }
  });
  await entered.promise;
  const latest=personal(r,'one').select(page,a.id);
  release.resolve();
  assert.ok(button(await latest,'Remove').endsWith(a.id));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sent.length,1);
  assert.equal(r.panel.pages.values().next().value.writing,undefined);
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

async function privateAdd(r,channelId='other-text'){
  const channel={id:channelId},message={id:'private-one',flags:new Set([MessageFlags.Ephemeral])};
  const location={channelId,channel,message};
  const page=await r.interact('one',{...location,commandName:'queue'});
  const open=()=>personal(r,'one',{...location,showModal:async data=>data}).press(page,'Add');
  const modal=await open();
  const acknowledgements=[],publicCalls=[];
  for(const name of ['show','bump','update']) r.panel[name]=()=>publicCalls.push(name);
  const submit=(text,extra={},source=modal)=>r.interact('one',{
    ...location,customId:source.custom_id,isModalSubmit:()=>true,isMessageComponent:()=>false,
    fields:{getTextInputValue:()=>text},deferReply:async options=>acknowledgements.push(options),
    editReply:async data=>data,...extra
  });
  const verify=()=>{
    assert.deepEqual(acknowledgements,[{flags:MessageFlags.Ephemeral}]);
    assert.deepEqual(publicCalls,[]);
    assert.equal(r.panel.channel.id,'text');
  };
  return {modal,submit,verify,open,page,acknowledgements,publicCalls};
}

for(const failure of ['empty','no results','unavailable','left during search','full','stopped']){
  test('private Add in another channel stays private when '+failure,async t=>{
    const r=room(),form=await privateAdd(r);
    t.mock.method(globalThis,'fetch',async()=>Response.json({results:[],data:[]}));
    if(failure==='full')r.s.enqueueMany(Array.from({length:QUEUE_LIMIT-3},()=>({name:'Other'})));
    const before=r.s.queue.slice(),started=Promise.withResolvers(),release=Promise.withResolvers();
    const pick=t.mock.method(r.audio,'pick',async()=>{
      started.resolve();
      await release.promise;
      if(failure==='no results')throw Error('No matching official recording.');
      if(failure==='unavailable')throw Error('private provider details');
      return {name:'Found'};
    });
    const result=form.submit(failure==='empty'?'   ':'Missing title');
    if(failure!=='empty'){
      await started.promise;
      if(failure==='left during search')r.cache.delete('one');
      if(failure==='stopped')r.sessions.delete('server');
    }
    release.resolve();
    const response=await result;
    form.verify();
    assert.match(response.content,({
      empty:/Enter a song/,'no results':/find that song/,unavailable:/Search is unavailable/,'left during search':/voice channel/,
      full:/Queue full/,stopped:/Playback stopped/
    })[failure]);
    assert.deepEqual(response.allowedMentions.parse,[]);
    assert.equal(pick.mock.callCount(),failure==='empty'?0:1);
    assert.deepEqual(r.s.queue,before);
  });
}

test('a stale, foreign or out-of-voice Add modal always fails privately before searching',async()=>{
  for(const reason of ['left','expired','another listener','done','replaced']){
    const r=room(),form=await privateAdd(r);
    if(reason==='left')r.cache.delete('one');
    if(reason==='expired')r.sessions.clear();
    if(reason==='done')await personal(r,'one',{deleteReply:async()=>{}}).press(form.page,'Done');
    if(reason==='replaced')await form.open();
    const reply=await form.submit('Q',reason==='another listener'?{user:{id:'two'}}:{});
    assert.equal(reply.flags,MessageFlags.Ephemeral);
    assert.match(reply.content,/expired|voice channel/i);
    assert.deepEqual(form.acknowledgements,[]);
    assert.deepEqual(form.publicCalls,[]);
    assert.equal(r.panel.channel.id,'text');
    assert.equal(r.s.queue.length,3);
  }
});

test('a successful private Add shares the track once and keeps the raw search out of public history',async t=>{
  const r=room();
  remember('server','Earlier public request');
  const form=await privateAdd(r);
  assert.equal(form.modal.components[0].components[0].value,undefined);
  t.mock.method(globalThis,'fetch',async()=>Response.json({results:[],data:[]}));
  const pick=t.mock.method(r.audio,'pick',async()=>({name:'Shared title'}));
  const [success,duplicate]=await Promise.all([form.submit('private search'),form.submit('private search')]);
  form.verify();
  assert.equal(duplicate.flags,MessageFlags.Ephemeral);
  assert.match(success.content,/Queued.*Shared title/);
  assert.deepEqual(success.allowedMentions.parse,[]);
  assert.equal(pick.mock.callCount(),1);
  assert.equal(r.s.queue.length,4);
  assert.equal(r.s.queue.at(-1).requestedBy,'one');
  assert.equal(lastSearch('server'),'Earlier public request');
});

test('a late selection from before Refresh cannot retire the new Add form',async t=>{
  const r=room(),message={id:'private-one',flags:new Set([MessageFlags.Ephemeral])};
  const one=personal(r,'one',{message,showModal:async data=>data});
  const initial=await r.command('one','queue');
  const refreshed=await one.press(initial,'Refresh');
  const modal=await one.press(refreshed,'Add');
  t.mock.method(globalThis,'fetch',async()=>Response.json({results:[],data:[]}));
  const pick=t.mock.method(r.audio,'pick',async()=>({name:'Shared'}));
  const late=await one.select(initial,r.s.queue[0].id);
  const reply=await r.interact('one',{message,customId:modal.custom_id,
    isModalSubmit:()=>true,isMessageComponent:()=>false,fields:{getTextInputValue:()=>'Q'},
    deferReply:async data=>assert.equal(data.flags,MessageFlags.Ephemeral),editReply:async data=>data
  });
  assert.match(reply.content,/Queued.*Shared/);
  assert.equal(pick.mock.callCount(),1);
  assert.equal(r.s.queue.length,4);
  assert.equal(late.flags,MessageFlags.Ephemeral);
});

for(const result of ['accepted','expired','failed deferred update']){
  test('a selection on the same page leaves Add usable once ('+result+')',async t=>{
    const r=room(),form=await privateAdd(r),entry=r.s.queue[0];
    if(result==='failed deferred update')Object.assign(entry,{batch:{held:true},issue:{artist:'Artist'}});
    const one=personal(r,'one',result==='accepted'?{}:{update:lost,deferUpdate:lost});
    const select=one.select(form.page,entry.id);
    if(result==='accepted')assert.ok(button(await select,'Remove').endsWith(entry.id));
    else await assert.rejects(select,{code:10062});
    const pick=t.mock.method(r.audio,'pick',async()=>({name:'Submitted'}));
    assert.match((await form.submit('Q')).content,/Queued.*Submitted/);
    assert.match((await form.submit('Q')).content,/expired/);
    assert.equal(pick.mock.callCount(),1);
    assert.equal(r.s.queue.filter(t=>t.name==='Submitted').length,1);
    form.verify();
  });
}

for(const change of ['Done','another Add','eviction']){
  for(const phase of ['acknowledgement','search']){
    test(change+' retires a private form during '+phase,async t=>{
      const r=room(),form=await privateAdd(r),gate=Promise.withResolvers(),entered=Promise.withResolvers();
      const pick=t.mock.method(r.audio,'pick',async()=>{
        entered.resolve();
        await gate.promise;
        return {name:'Stale'};
      });
      const pending=form.submit('Q',phase==='search'?{}:{deferReply:()=>gate.promise});
      if(phase==='search')await entered.promise;
      if(change==='another Add')await form.open();
      if(change==='Done')await personal(r,'one',{deleteReply:async()=>{}}).press(form.page,'Done');
      if(change==='eviction')r.panel.pages.clear();
      gate.resolve();
      assert.match((await pending).content,/expired/i);
      assert.equal(pick.mock.callCount(),phase==='search'?1:0);
      assert.equal(r.s.queue.length,3);
      assert.equal(r.s.requestTail,undefined);
      assert.deepEqual(form.publicCalls,[]);
    });
  }
}

test('out-of-order modal responses keep the latest successfully displayed Add form',async t=>{
  const r=room(),form=await privateAdd(r),a=Promise.withResolvers(),b=Promise.withResolvers();
  const show=gate=>personal(r,'one',{showModal:async modal=>{await gate.promise;return modal;}}).press(form.page,'Add');
  const first=show(a),second=show(b);
  b.reject(Object.assign(Error('Unknown interaction'),{code:10062}));
  await assert.rejects(second,{code:10062});
  const latest=await form.open();
  a.resolve();
  const early=await first;
  const pick=t.mock.method(r.audio,'pick',async()=>({name:'Latest'}));
  for(const old of [form.modal,early])assert.match((await form.submit('Q',{},old)).content,/expired/);
  assert.match((await form.submit('Q',{},latest)).content,/Queued.*Latest/);
  assert.equal(pick.mock.callCount(),1);
  form.verify();
});

test('two failed replacement forms cannot orphan the original when acknowledgements arrive in order',async t=>{
  const r=room(),form=await privateAdd(r),a=Promise.withResolvers(),b=Promise.withResolvers();
  const show=gate=>personal(r,'one',{showModal:()=>gate.promise}).press(form.page,'Add');
  const first=show(a),second=show(b);
  a.reject(Error('offline'));
  await assert.rejects(first,/offline/);
  b.reject(Error('offline'));
  await assert.rejects(second,/offline/);
  t.mock.method(r.audio,'pick',async()=>({name:'Still valid'}));
  assert.match((await form.submit('Q')).content,/Queued.*Still valid/);
  form.verify();
});

test('a late Done from before Refresh cannot cancel an in-flight Add from a newer page',async t=>{
  const r=room(),form=await privateAdd(r),one=personal(r,'one',{showModal:async card=>card,deleteReply:async()=>{}});
  const fresh=await one.press(form.page,'Refresh'),modal=await one.press(fresh,'Add');
  const gate=Promise.withResolvers(),entered=Promise.withResolvers();
  t.mock.method(r.audio,'pick',async()=>{entered.resolve();return gate.promise;});
  const pending=form.submit('Q',{},modal);
  await entered.promise;
  assert.match((await one.press(form.page,'Done')).content,/changed/);
  gate.resolve({name:'Still valid'});
  assert.match((await pending).content,/Queued.*Still valid/);
  form.verify();
});

test('a failed or late private reply cannot allocate a page after stop',async()=>{
  const r=room(),gate=Promise.withResolvers();
  await assert.rejects(r.interact('one',{commandName:'queue',reply:lost}),{code:10062});
  assert.equal(r.panel.pages.size,0);
  const pending=r.interact('one',{commandName:'queue',reply:()=>gate.promise});
  assert.equal(r.panel.pages.size,0);
  await r.command('one','stop');
  gate.resolve({});
  await pending;
  assert.equal(r.panel.pages.size,0);
});

test('a failed private submission acknowledgement releases its claim without reviving an older form',async t=>{
  const r=room(),form=await privateAdd(r);
  const pick=t.mock.method(r.audio,'pick',async()=>({name:'Retry'}));
  assert.equal(await form.submit('Q',{deferReply:lost}),undefined);
  assert.equal(pick.mock.callCount(),0);
  assert.match((await form.submit('Q')).content,/Queued.*Retry/);
  assert.equal(pick.mock.callCount(),1);
  form.verify();
});

for(const deferred of [false,true]){
  test('Done still closes Add after an expired '+(deferred?'deferred':'immediate')+' selection',async()=>{
    const r=room(),form=await privateAdd(r),entry=r.s.queue[0];
    if(deferred)Object.assign(entry,{batch:{held:true},issue:{artist:'Artist'}});
    const select=personal(r,'one',{update:lost,deferUpdate:lost}).select(form.page,entry.id);
    await assert.rejects(select,{code:10062});
    await personal(r,'one',{deleteReply:async()=>{}}).press(form.page,'Done');
    assert.equal(r.panel.pages.size,0);
    assert.match((await form.submit('Q')).content,/expired/);
    assert.deepEqual(form.acknowledgements,[]);
  });
}

for(const order of ['Done first','selection first']){
  test('acknowledged Done cancels Add before a concurrent selection expires ('+order+')',async t=>{
    const r=room(),form=await privateAdd(r),search=Promise.withResolvers(),entered=Promise.withResolvers();
    const ack=Promise.withResolvers(),write=Promise.withResolvers(),events=[];
    t.mock.method(r.audio,'pick',()=>{entered.resolve();return search.promise;});
    const add=form.submit('Q');
    await entered.promise;
    const one=personal(r,'one',{deferUpdate:()=>ack.promise,update:()=>write.promise,
      deleteReply:async()=>events.push('delete')});
    const done=()=>one.press(form.page,'Done');
    let closing;
    if(order==='Done first')closing=done();
    const selection=one.select(form.page,r.s.queue[0].id);
    closing??=done();
    ack.resolve();
    await flush();
    assert.equal(r.panel.pages.size,0);
    assert.deepEqual(events,[]);
    search.resolve({name:'Cancelled'});
    assert.match((await add).content,/expired/i);
    assert.equal(r.s.queue.length,3);
    write.reject(Object.assign(Error('Unknown interaction'),{code:10062}));
    await assert.rejects(selection,{code:10062});
    await closing;
    assert.deepEqual(events,['delete']);
    assert.equal(r.s.requestTail,undefined);
    form.verify();
  });
}

for(const change of ['Refresh','Add']){
  test('a delayed Done cannot close a newer confirmed '+change,async t=>{
    const r=room(),form=await privateAdd(r),ack=Promise.withResolvers();
    const closing=personal(r,'one',{deferUpdate:()=>ack.promise,deleteReply:()=>assert.fail()}).press(form.page,'Done');
    const one=personal(r,'one',{showModal:async data=>data});
    const result=await one.press(form.page,change);
    ack.resolve();
    await closing;
    t.mock.method(r.audio,'pick',async()=>({name:'New'}));
    assert.match((await form.submit('Q',{},change==='Add'?result:form.modal)).content,/Queued.*New/);
    form.verify();
  });
}

test('a failed replacement Add or Done and a submission from another message leave the real form valid',async t=>{
  const r=room(),form=await privateAdd(r);
  const expired=async()=>{throw Object.assign(Error('Unknown interaction'),{code:10062});};
  const stale=personal(r,'one',{showModal:expired,deferUpdate:expired});
  for(const label of ['Add','Done'])await assert.rejects(stale.press(form.page,label),{code:10062});
  const wrong=await form.submit('Q',{message:{id:'other',flags:new Set([MessageFlags.Ephemeral])}});
  assert.equal(wrong.flags,MessageFlags.Ephemeral);
  t.mock.method(r.audio,'pick',async()=>({name:'New'}));
  assert.match((await form.submit('Q')).content,/Queued.*New/);
  assert.equal(r.s.queue.length,4);
  form.verify();
});

test('a failed edit after acknowledgement cannot replay an already committed history request',async()=>{
  const r=room(),label='Add to queue',page=await queueAction(r,label);
  const failed=personal(r,'one',{
    deferUpdate:async function(){this.deferred=true;},
    editReply:async()=>{throw Object.assign(Error('Unknown message'),{code:10008});}
  });
  await assert.rejects(failed.press(page,label),{code:10008});
  assert.equal(r.s.queue.length,4);
  await assert.rejects(personal(r,'one',{update:lost}).press(page,'Refresh'),{code:10062});
  const again=await personal(r,'one').press(page,label);
  assert.equal(again.flags,MessageFlags.Ephemeral);
  assert.equal(r.s.queue.length,4);
});

for(const reason of ['other text channel','retired player','expired acknowledgement','replaced during acknowledgement','left voice','stopped']){
  test('a stale public Add form cannot enqueue ('+reason+')',async t=>{
    const r=room(),original=r.panel.message;
    const modal=await r.interact('one',{customId:button(r.panel.payload(),'Add to queue'),showModal:async data=>data});
    const pick=t.mock.method(r.audio,'pick',async()=>({name:'New'}));
    if(reason==='retired player')r.panel.message={id:'newer'};
    const id=reason==='other text channel'?'other':'text';
    const result=await r.interact('one',{channel:{id},channelId:id,message:original,
      customId:modal.custom_id,isModalSubmit:()=>true,isMessageComponent:()=>false,
      fields:{getTextInputValue:()=>'Q'},
      deferReply:async()=>{
        if(reason==='expired acknowledgement')throw Object.assign(Error('Unknown interaction'),{code:10062});
        if(reason==='replaced during acknowledgement')r.panel.message={id:'replacement'};
        if(reason==='left voice')r.cache.delete('one');
        if(reason==='stopped')r.sessions.clear();
      },editReply:async data=>data
    });
    if(reason!=='expired acknowledgement')assert.match(result,/expired|voice channel|stopped/i);
    assert.equal(pick.mock.callCount(),0);
    assert.equal(r.s.queue.length,3);
    assert.equal(r.panel.channel.id,'text');
  });
}

for(const commandName of ['play','album','artist','playlist']){
  test('an expired /'+commandName+' leaves the idle player unchanged even during acknowledgement',async t=>{
    const r=room(),ack=Promise.withResolvers(),{s,panel}=r;
    s.current=undefined;
    s.player.state.status='idle';
    s.clearQueue();
    const update=t.mock.method(panel,'update');
    const pending=r.interact('one',{commandName,options:{getString:name=>name==='position'?null:'Q'},
      deferReply:()=>ack.promise});
    await flush();
    const during=panel.payload().embeds[0].author.name;
    ack.reject(Object.assign(Error('Unknown interaction'),{code:10062}));
    assert.equal(await pending,undefined);
    assert.equal(during,'Ready');
    assert.equal(update.mock.callCount(),0);
    assert.equal(s.pendingMusic,undefined);
    assert.equal(s.requestTail,undefined);
  });
}

test('reversed acknowledgements keep the later search visible when the first request finishes',async t=>{
  const r=room(),ack=Promise.withResolvers(),lookup=Promise.withResolvers(),entered=Promise.withResolvers();
  t.mock.method(r.audio,'pick',async q=>{
    if(q==='B'){entered.resolve();return lookup.promise;}
    return {name:q};
  });
  const play=(query,extra)=>r.interact('one',{commandName:'play',
    options:{getString:name=>name==='query'?query:null},...extra});
  const first=play('A',{deferReply:()=>ack.promise}),second=play('B');
  await entered.promise;
  assert.ok(r.s.pendingMusic);
  ack.resolve();
  await first;
  assert.ok(r.s.pendingMusic);
  lookup.resolve({name:'B'});
  await second;
  assert.deepEqual(r.s.queue.slice(-2).map(t=>t.name),['A','B']);
  assert.equal(r.s.pendingMusic,undefined);
  assert.equal(r.s.requestTail,undefined);
});

test('only an accepted public /play moves an existing player to the request channel',async t=>{
  const r=room();
  const pick=t.mock.method(r.audio,'pick',async()=>{throw Error('offline');});
  const play=()=>r.interact('one',{commandName:'play',channel:{id:'other'},channelId:'other',
    options:{getString:name=>name==='query'?'Q':null},deferReply:async()=>{},editReply:async data=>data
  });
  assert.match(await play(),/unavailable/);
  assert.equal(r.panel.channel.id,'text');
  pick.mock.mockImplementation(async()=>({name:'New'}));
  assert.match(await play(),/Queued.*New/);
  assert.equal(r.panel.channel.id,'other');
});

for(const destination of ['new channel','same channel','expired']){
  test('a slow search respects a newer /nowplaying placement ('+destination+')',async t=>{
    const r=room(),search=Promise.withResolvers(),entered=Promise.withResolvers();
    const here=destination==='same channel'?'text':'here';
    const events=[];
    const output=id=>({id,send:async()=>{
      events.push('send '+id);
      const message={id,channelId:id,delete:async()=>events.push('delete '+id),edit:async()=>message};
      return message;
    }});
    const panel=r.panel;
    t.after(()=>[panel.bumpTimer,panel.tick].forEach(clearTimeout));
    panel.channel=output('text');
    panel.message.delete=async()=>events.push('delete old');
    delete panel.bump;
    t.mock.method(r.audio,'pick',()=>{entered.resolve();return search.promise;});
    const pending=r.interact('one',{commandName:'play',channel:output('search'),channelId:'search',
      options:{getString:name=>name==='query'?'Q':null}});
    await entered.promise;
    const place=r.interact('two',{commandName:'nowplaying',channel:output(here),channelId:here,
      deleteReply:async()=>{},...(destination==='expired'?{deferReply:lost}:{})});
    if(destination==='expired')await assert.rejects(place,{code:10062});
    else{
      await place;
      await panel.render();
      assert.equal(panel.message.channelId,here);
    }
    search.resolve({name:'Accepted'});
    await pending;
    clearTimeout(panel.bumpTimer);
    await panel.render();
    const expected=destination==='expired'?'search':here;
    assert.equal(r.s.queue.at(-1).name,'Accepted');
    assert.equal(panel.channel.id,expected);
    assert.equal(panel.message.channelId,expected);
    assert.deepEqual(events,['send '+expected,'delete old']);
  });
}

for(const commandName of ['nowplaying','pause','shuffle']){
  test('a delayed /'+commandName+' acknowledgement cannot undo a later placement',async()=>{
    const r=room(),ack=Promise.withResolvers();
    const at=(commandName,id,extra)=>r.interact('one',{commandName,channel:{id},channelId:id,deleteReply:async()=>{},...extra});
    const first=at(commandName,'first',{deferReply:()=>ack.promise});
    await at('nowplaying','latest');
    ack.resolve();
    await first;
    assert.equal(r.panel.channel.id,'latest');
    if(commandName==='pause')assert.equal(r.s.player.state.status,'paused');
    await at('nowplaying','new');
    assert.equal(r.panel.channel.id,'new');
  });
}

test('an unacknowledged private Add cannot enqueue or fall back to a public response',async t=>{
  const r=room(),form=await privateAdd(r,'text');
  const pick=t.mock.method(r.audio,'pick',async()=>({name:'Unacknowledged'}));
  const reply=await form.submit('Q',{deferReply:async()=>{throw Error('expired');}});
  assert.equal(reply,undefined);
  assert.equal(pick.mock.callCount(),0);
  assert.equal(r.s.queue.length,3);
  assert.deepEqual(form.publicCalls,[]);
});
