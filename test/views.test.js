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
  assert.deepEqual(actions.map(b=>b.label),['Move to front','Remove']);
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

test('one album needs one artwork upload per Discord message, including brief gaps between tracks',async t=>{
  const s=example(),p=s.panel,edits=[];
  const art='https://example.invalid/record.jpg';
  const data=Buffer.from('GIF89a');
  p.message.edit=async payload=>{edits.push(payload);return p.message;};
  const load=t.mock.method(p,'loadCover',track=>{
    p.coverRequest=new AbortController();
    p.cover={data,source:track.cover,name:'k7-'+track.id+'.gif'};
  });
  t.after(()=>{clearTimeout(p.timer); clearTimeout(p.tick);});
  for(let n=1;n<=12;n++){
    s.current=undefined;
    p.update();
    s.current={id:'t'+n,name:'Track '+n,cover:art};
    p.update(true);
    await p.render();
  }
  assert.equal(edits.length,12);
  assert.equal(edits.filter(e=>e.files).length,1);
  assert.equal(load.mock.callCount(),1);
  assert.ok(edits.every(e=>e.embeds[0].thumbnail.url==='attachment://k7-t1.gif'));
  assert.equal(p.payload(true).files.length,1);
  s.current={id:'other',name:'New record',cover:art+'?different'};
  p.update(true);
  await p.render();
  assert.equal(edits.at(-1).files[0].name,'k7-other.gif');
  s.current={id:'missing',name:'No artwork'};
  s.player.state.status='paused';
  p.update(true);
  await p.render();
  assert.equal(edits.at(-1).embeds[0].thumbnail,undefined);
  assert.deepEqual(edits.at(-1).attachments,[]);
});

test('a replacement message without attachment permission falls back to one text-only player',async t=>{
  const s=example(),p=s.panel,posts=[];
  t.after(()=>{clearTimeout(p.timer);clearTimeout(p.tick);});
  const source='https://example.invalid/same-art.jpg';
  p.uploaded={source,data:Buffer.from('GIF89a'),name:'k7-before.gif'};
  s.current.cover=source;
  p.message.delete=async()=>{};
  p.channel.send=async payload=>{
    posts.push(payload);
    if(payload.files)throw Object.assign(Error('no attachments'),{code:50013});
    return {id:'replacement'};
  };
  t.mock.method(p,'loadCover',()=>assert.fail('should not render art again'));
  p.bump(true);
  await p.render();
  await p.render();
  assert.equal(posts.length,2);
  assert.equal(posts[0].files.length,1);
  assert.equal(posts[1].files,undefined);
  assert.equal(posts[1].embeds[0].thumbnail,undefined);
  assert.equal(p.message.id,'replacement');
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

function brand(panel) {
  const keys=['pause','skip','stop','play','add','next','queue','album','paw','cat','history','wave','waiting','retry','shuffle','clear','previous','forward','remove'];
  const cache=keys.map((key,i)=>({name:'k7_'+key,id:String(1000000000000000000n+BigInt(i))}));
  panel.channel.client={application:{emojis:{cache}}};
  return key=>cache.find(e=>e.name==='k7_'+key);
}

test('the themed player keeps labels, actions and track links, with distinct playback states',()=>{
  const s=example(),p=s.panel,plain=p.payload(),emoji=brand(p);
  const card=p.payload(), buttons=c=>c.components.flatMap(r=>r.components);
  assert.deepEqual(buttons(card).map(b=>[b.custom_id,b.label]),buttons(plain).map(b=>[b.custom_id,b.label]));
  assert.deepEqual(buttons(card).map(b=>b.emoji),['pause','skip','stop','add','album','next','queue'].map(emoji));
  assert.equal(card.embeds[0].color,0xff5429);
  assert.equal(card.embeds[0].url,s.current.sourcePage);
  assert.ok(card.embeds[0].description.includes('<:k7_paw:'+emoji('paw').id+'>'));
  assert.ok(card.embeds[0].author.icon_url.includes(emoji('wave').id));
  s.player.state.rebuffering=true;
  assert.ok(p.payload().embeds[0].author.icon_url.includes(emoji('waiting').id));
  s.player.state.status='paused';
  assert.deepEqual(buttons(p.payload())[0].emoji,emoji('play'));
  assert.equal(p.payload().embeds[0].color,0xfff9e6);
  assert.equal(queueCard(s).embeds[0].color,0xffda65);
  assert.ok(queueCard(s,'history').embeds[0].author.icon_url.includes(emoji('history').id));
  assert.deepEqual(queueCard(s).components[0].components[0].emoji,emoji('cat'));
});

test('a removed emoji falls back to native controls without losing the attached disc',async t=>{
  const s=example(),p=s.panel,posts=[];
  t.after(()=>{clearTimeout(p.timer);clearTimeout(p.tick);});
  brand(p);
  s.player.state.status='paused';
  p.entry=s.current;
  p.cover={data:Buffer.from('GIF89a'),name:'art.gif'};
  p.message.edit=async data=>{
    posts.push(data);
    if(data.components[0].components[0].emoji.id)throw Object.assign(Error('unknown emoji'),{code:50035});
    return p.message;
  };
  await p.render();
  await p.render();
  assert.equal(posts.length,2);
  assert.equal(posts[1].components[0].components[0].emoji.name,'▶️');
  assert.equal(posts[1].embeds[0].author.icon_url,undefined);
  assert.equal(posts[1].files[0].name,'art.gif');
  assert.doesNotMatch(posts[1].embeds[0].description,/k7_paw/);
});

test('album details stay separate from the title through the queue, playback and history',()=>{
  const s=example();
  s.queue=[];
  s.enqueueMany([{name:'One',duration:180},{name:'Two'}],null,false,
    {kind:'album',name:'Forest',year:'2004',total:16});
  const option=mode=>queueCard(s,mode).components[1].components[0].options[0];
  assert.equal(option('queue').description,'3:00 · 2004 · 16 tracks · Forest');
  s.current=s.queue.shift();
  const [embed]=s.panel.payload().embeds;
  assert.equal(embed.title,'One');
  assert.ok(embed.description.includes('**Album** · Forest  `2004 · 16 tracks`'));
  s.firstAudioAt=1;
  s.rememberTrack();
  assert.equal(option('history').description,'3:00 · 2004 · 16 tracks · Forest');
});

test('playback and queue buttons keep their action colors with and without application icons',()=>{
  const s=example();
  const cache=['pause','skip','stop','add','album','next','queue'].map((key,i)=>({name:'k7_'+key,id:String(i+1)}));
  s.panel.channel={client:{application:{emojis:{cache}}}};
  for(const plain of [false,true]){
    s.panel.plain=plain;
    const [transport,queue]=s.panel.payload().components.map(r=>r.components);
    assert.deepEqual(transport.map(b=>b.style),[1,2,4]);
    assert.equal(transport[2].label,'Stop & clear');
    assert.match(transport[1].label,/^Skip to /);
    assert.deepEqual(queue.map(b=>b.label),['Add to end','Add album','Add next','Queue · 200']);
    assert.deepEqual(queue.map(b=>b.style),[3,3,1,2]);
    assert.equal(!!transport[0].emoji.id,!plain);
  }
  s.player.state.status='paused';
  const resume=s.panel.payload().components[0].components[0];
  assert.equal(resume.label,'Resume');
  assert.equal(resume.style,3);
});
