import test from 'node:test';
import assert from 'node:assert/strict';
import { MusicSession } from '../dist/session.js';
import { VoicePanel } from '../dist/panel.js';
import { queueCard } from '../dist/views.js';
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

test('one live panel uses one selector and only shows actions for the chosen track',()=>{
  const s=example(), panel=s.panel;
  panel.view='queue';
  const base=panel.payload();
  assert.equal(base.embeds.length,1);
  assert.equal(base.components.flatMap(r=>r.components).filter(c=>c.options).length,1);
  assert.ok(base.components[0].components.some(c=>c.label==='Back to player'));
  const entry=s.queue[4];
  panel.selection=entry.id;
  const actions=panel.payload().components.at(-1).components;
  assert.deepEqual(actions.map(b=>b.label),['Play next','Remove']);
  assert.ok(actions.every(b=>b.custom_id.endsWith(entry.id)));
  s.remove(entry.id);
  assert.ok(!panel.payload().components.at(-1).components.some(b=>b.label==='Remove'));
  panel.selection='confirm';
  assert.equal(panel.payload().components.at(-1).components[0].label,'Cancel');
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
  p.channel.send=async()=>{throw Object.assign(Error('offline'),{code:50013})};
  p.bump(true);
  await p.render();
  assert.equal(p.message.id,'new');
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
