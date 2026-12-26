import test from 'node:test';
import assert from 'node:assert/strict';
import { MusicSession } from '../dist/session.js';
import { VoicePanel } from '../dist/panel.js';
import { queueCard } from '../dist/views.js';
import { openQueue } from '../dist/queue.js';
import { VoiceStatus } from '../dist/status.js';

function example() {
  const session=Object.assign(Object.create(MusicSession.prototype),{
    queue:Array.from({length:200},(_,i)=>({id:crypto.randomUUID(),name:'Track '+i+' *'.repeat(90),requestedBy:'123',duration:300})),
    history:[],current:{id:'song',name:'Current',duration:120,sourcePage:'https://youtu.be/ZX83_kg_n5c'},
    player:{state:{status:'playing',resource:{playbackDuration:45000}}},
    prime(){},changed(){},
  });
  session.panel=new VoicePanel({},session);
  session.panel.message={url:'https://discord.com/channels/1/2/3'};
  return session;
}

test('all queue pages stay within Discord limits and act on stable entries',()=>{
  const s=example();
  const ids=[];
  for(let page=0;page<20;page++){
    const card=queueCard(s,'queue',page);
    assert.ok(card.embeds[0].description.length<4096);
    assert.ok(card.components.length<=5);
    assert.ok(card.components.every(r=>r.components.length<=5));
    const select=card.components[1].components[0];
    assert.ok(select.options.every(o=>o.label.length<=100));
    ids.push(...select.options.map(o=>o.value));
  }
  assert.deepEqual(ids,s.queue.map(t=>t.id));
  const last=s.queue.at(-1);
  assert.equal(s.moveNext(last.id),last);
  assert.equal(s.remove(last.id),last);
  assert.equal(s.remove(last.id),undefined);
  assert.equal(s.current.name,'Current');
  s.clearQueue();
  assert.equal(queueCard(s,'queue',19).components.length,1);
});

test('public player shows the track clock and links and remembers only twenty played tracks',()=>{
  const s=example();
  const card=s.panel.payload();
  assert.match(card.embeds[0].description,/0:45.*2:00/);
  assert.ok(card.embeds[0].fields.some(f=>f.name==='Ends' && /^<t:\d+:R>$/.test(f.value)));
  assert.equal(card.embeds[0].url,s.current.sourcePage);
  assert.deepEqual(card.allowedMentions.parse,[]);
  s.firstAudioAt=1;
  for(let i=0;i<30;i++){s.current=s.queue[i];s.rememberTrack();}
  assert.equal(s.history.length,20);
  assert.equal(queueCard(s,'history').components[1].components[0].options[0].value,s.queue[29].id);
});

test('channel status preserves existing values and yields to a manual change',async()=>{
  const session=example(), writes=[];
  const rest={get:async()=>({status:'Quiz night'}),put:async(route,{body})=>writes.push(body.status)};
  const status=new VoiceStatus({id:'1',client:{rest}},session);
  assert.equal(await status.start(),false);
  assert.equal(await status.start(true),false);
  assert.deepEqual(writes,[]);
  rest.get=async()=>({status:null});
  await status.start();
  await status.sync();
  session.player.state.status='paused';
  await status.sync();
  assert.deepEqual(writes,['♫ Current','⏸ Current']);
  status.observe('User status');
  session.closed=true;
  status.update();
  assert.equal(status.enabled,false);
  assert.equal(writes.length,2);
});

test('the private queue shows actions for just the selected track and leaves the player intact',()=>{
  const s=example(), panel=s.panel;
  const before=panel.payload(),base=queueCard(s);
  assert.equal(base.embeds.length,1);
  assert.equal(base.components.flatMap(r=>r.components).filter(c=>c.options).length,1);
  assert.ok(base.components[0].components.some(c=>c.label==='Refresh'));
  const entry=s.queue[4];
  const selected=queueCard(s,'queue',0,entry.id);
  const actions=selected.components.at(-1).components;
  assert.deepEqual(actions.map(b=>b.label),['Deselect','Play next','Remove']);
  assert.ok(actions.slice(1).every(b=>b.custom_id.endsWith(entry.id)));
  assert.match(selected.embeds[0].description,/Requested by <@123>/);
  assert.deepEqual(selected.allowedMentions.parse,[]);
  assert.deepEqual(panel.payload().components,before.components);
  s.remove(entry.id);
  assert.ok(!queueCard(s,'queue',0,entry.id).components.at(-1).components.some(b=>b.label==='Remove'));
  assert.equal(queueCard(s,'queue',0,'confirm').components.at(-1).components[0].label,'Cancel');
});

test('burst of commands publishes one replacement and retires the previous player only after success',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const s=example(), p=s.panel;
  s.player.state.status='paused';
  const calls=[];
  p.message={delete:async()=>calls.push('delete')};
  p.channel={send:async()=>{calls.push('send');return {id:'new'}}};
  p.bump();p.bump();p.bump();
  t.mock.timers.tick(410);
  assert.deepEqual(calls,[]);
  t.mock.timers.tick(200); t.mock.timers.tick(155);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,['send','delete']);
  assert.equal(p.message.id,'new');
  const warn=t.mock.method(console,'warn',()=>{});
  p.channel.send=async()=>{throw Object.assign(Error('offline'),{code:50013})};
  p.bump(true);
  await p.render();
  assert.deepEqual(warn.mock.calls.map(call=>call.arguments),[['K7 panel unavailable.',50013]]);
  assert.equal(p.message.id,'new');
});

test('closing the public player retires private pages and cancels all panel timers',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const s=example(),p=s.panel,events=[];
  p.message.edit=async()=>{events.push('edit');return p.message;};
  p.message.delete=async()=>events.push('delete');
  await p.render();
  s.player.state.status='paused';
  await openQueue({user:{id:'listener'},reply:async card=>card},s);
  assert.equal(p.pages.size,1);
  p.show('Notice');
  p.bump();
  const timers=['timer','tick','returnTimer','bumpTimer'];
  for(const name of timers)assert.ok(p[name],name);
  s.closed=true;
  await p.update();
  assert.equal(p.pages.size,0);
  for(const name of timers)assert.equal(p[name],undefined,name);
  await p.update();
  t.mock.timers.tick(60000);
  assert.deepEqual(events,['edit','delete']);
});

test('an in-flight replacement that arrives after stop cannot resurrect a panel or its timers',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const s=example(),p=s.panel,events=[],response=Promise.withResolvers();
  s.player.state.status='paused';
  p.message.delete=async()=>events.push('old');
  p.channel.send=async()=>response.promise;
  p.bump(true);
  const writing=p.render();
  p.show('Notice');
  s.closed=true;
  p.update();
  response.resolve({delete:async()=>events.push('new')});
  await writing;
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(events,['new','old']);
  assert.equal(p.message,undefined);
  assert.equal(p.timer,undefined);
  assert.equal(p.tick,undefined);
  assert.equal(p.running,false);
});

test('repeated playback notifications do not edit an unchanged card or suppress a new cover',async()=>{
  const s=example(),panel=s.panel,edits=[];
  s.player.state.status='paused';
  panel.message.edit=async payload=>{edits.push(payload);return panel.message;};
  await panel.render();
  await panel.render();
  assert.equal(edits.length,1);
  panel.cover={data:Buffer.from('GIF89a'),name:'k7-player.gif'};
  await panel.render();
  await panel.render();
  assert.equal(edits.length,2);
  assert.equal(edits[1].files.length,1);
  s.queue.shift();
  await panel.render();
  assert.equal(edits.length,3);
  assert.equal(edits[2].files,undefined);
});

test('the live player offers albums directly and a temporary wait does not look permanent',()=>{
  const s=example(),p=s.panel;
  const actions=()=>p.payload().components.flatMap(row=>row.components);
  assert.ok(actions().some(b=>b.label==='Add album'));
  s.current=undefined;
  s.player.state={status:'idle'};
  s.hasAudience=()=>true;
  s.queue=[{name:'One',id:'held',batch:{held:true,catalog:true},retryAt:Date.now()+45000,issue:{name:'One',reason:'Audio source unavailable'}}];
  assert.ok(actions().some(b=>b.label==='Play album'));
  const [embed]=p.payload().embeds;
  assert.equal(embed.author.name,'Trying again soon');
  assert.match(embed.description,/automatic retry/);
  assert.doesNotMatch(embed.description,/unavailable/);
  s.queue[0].retryAt=undefined;
  assert.equal(p.payload().embeds[0].author.name,'Audio source unavailable');
  s.queue.push({name:'Other',id:'other',batch:{held:true,catalog:true},retryAt:Date.now()+45000});
  assert.notEqual(p.payload().embeds[0].author.name,'Trying again soon');
  assert.match(queueCard(s,'queue',0,'other').embeds[0].description,/automatic retry/);
});

test('full queues, held issues and replay fit component and embed limits with unique IDs',()=>{
  const s=example();
  s.hasAudience=()=>true;
  s.queueRevision=Number.MAX_SAFE_INTEGER;
  const scope='123456789abc:'+Number.MAX_SAFE_INTEGER.toString(36);
  s.history=s.queue.slice(0,20);
  s.queue.push(...s.queue.map((track,i)=>({
    ...track,id:crypto.randomUUID(),batch:{held:true},
    catalogUrl:'https://example.com/'+'a'.repeat(500)+'/'+i,
    issue:{reason:'Incomplete audio',links:[{label:'Example',url:'https://example.com/'}]}
  })));
  const validate=payload=>{
    const all=payload.components.flatMap(r=>r.components);
    const ids=all.map(c=>c.custom_id).filter(Boolean);
    assert.equal(new Set(ids).size,ids.length);
    assert.ok(ids.every(id=>id.length<=100));
    assert.ok(payload.components.length<=5);
    assert.ok(payload.components.every(r=>r.components.length<=5));
    assert.ok(all.every(c=>!c.label||c.label.length<=80));
    assert.ok(payload.embeds[0].description.length<=4096);
    assert.ok(payload.embeds[0].description.isWellFormed());
    assert.deepEqual(payload.allowedMentions.parse,[]);
  };
  for(const [view,tracks] of [['queue',s.queue],['held',s.queue.slice(200)],['history',s.history]]){
    const ids=[];
    for(let page=0;page<tracks.length/10;page++){
      const base=queueCard(s,view,page,undefined,undefined,scope);
      validate(base);
      const options=base.components[1].components[0].options;
      ids.push(...options.map(o=>o.value));
      const selected=queueCard(s,view,page,options.at(-1).value,undefined,scope);
      validate(selected);
      const last=(page+1)*10;
      const marker=view==='held'?'#'+(200+last)+' · ':last+'. ';
      assert.ok(selected.embeds[0].description.includes('▸ '+marker));
      assert.ok(options.at(-1).label.startsWith(marker));
      if(view==='held')assert.equal(selected.components.at(-1).components[0].label,'Open in Example');
    }
    assert.deepEqual(ids,tracks.map(t=>t.id));
  }
  validate(queueCard(s,'queue',39,'confirm',undefined,scope));
  validate(s.panel.payload());
});

test('player, queue, and voice status agree during stalls and voice changes',async()=>{
  const s=example(),writes=[];
  s.connection={state:{status:'ready'}};
  const rest={get:async()=>({}),put:async(route,{body})=>writes.push(body.status)};
  const voice=new VoiceStatus({id:'voice',client:{rest}},s);
  await voice.start();
  for(const [status,voiceState,empty,expected,channel] of [
    ['playing','ready',false,'Now playing','♫ Current'],
    ['playing','ready',true,'Buffering','Buffering · Current'],
    ['playing','connecting',true,'Reconnecting','Reconnecting · Current'],
    ['autopaused','disconnected',false,'Reconnecting','Reconnecting · Current'],
    ['paused','ready',false,'Paused','⏸ Current'],
    ['playing','ready',false,'Now playing','♫ Current']
  ]){
    Object.assign(s.player.state,{status,rebuffering:empty});
    s.connection.state.status=voiceState;
    s.voiceDeadline=voiceState==='ready'?undefined:Date.now()+20000;
    const card=s.panel.payload(),embed=card.embeds[0];
    assert.equal(embed.author.name,expected);
    assert.ok(queueCard(s).embeds[0].description.startsWith(expected+' · '));
    assert.equal(embed.fields.some(f=>f.name==='Ends'),expected==='Now playing');
    assert.match(embed.description,/0:45.*2:00/);
    if(expected==='Reconnecting'){
      assert.match(embed.description,/Waiting for voice until <t:\d+:T>/);
      assert.equal(card.components[0].components[0].disabled,true);
    }
    await voice.sync();
    assert.equal(writes.at(-1),channel);
  }
  assert.equal(writes.length,5);
  s.current=undefined;
  s.player.state={status:'idle'};
  s.pendingMusic=Promise.resolve();
  assert.equal(s.panel.payload().embeds[0].author.name,'Searching');
  assert.match(queueCard(s).embeds[0].description,/^Searching/);
});

test('the earliest automatic retry is visible behind an active queue and a permanent hold',()=>{
  const s=example();
  s.hasAudience=()=>true;
  const [next,absent,late,early]=s.queue;
  s.queue=[next,absent,late,early];
  for(const t of [absent,late,early])Object.assign(t,{
    name:'Held',batch:{held:true,catalog:true},issue:{name:'Held',reason:'No matching recording'}
  });
  early.name='First retry';
  early.retryAt=Date.now()+45000;
  late.retryAt=Date.now()+90000;
  const visible=()=>s.panel.payload().embeds[0].fields;
  assert.ok(visible().some(f=>f.name==='Up next · 1'));
  const note=()=>visible().find(f=>f.name==='On hold · 3').value;
  assert.match(note(),/First retry · Next automatic retry when the queue is free/);
  s.current=undefined;
  s.player.state={status:'idle'};
  s.queue.shift();
  assert.match(note(),new RegExp('First retry · Next automatic retry <t:'+Math.ceil(early.retryAt/1000)+':R>'));
  s.hasAudience=()=>false;
  assert.doesNotMatch(note(),/automatic retry/);
});
