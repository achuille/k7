import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {ButtonStyle, ChannelType, Events, MessageFlags} from 'discord.js';
import {attachPlayer} from '../dist/player.js';
import {VoicePanel} from '../dist/panel.js';
import {MusicSession} from '../dist/session.js';
import {claimQueueAdd} from '../dist/queue.js';
import {queueCard} from '../dist/views.js';

const controls=card=>card.components.flatMap(row=>row.components);
const button=(card,label)=>{
  const item=controls(card).find(c=>c.label===label);
  assert.ok(item,'Missing '+label);
  return item;
};
const menu=card=>controls(card).find(c=>c.options);
const ids=card=>menu(card)?.options.map(o=>o.value)??[];
const selected=card=>menu(card)?.options.find(o=>o.default)?.value;
const label=card=>card.embeds[0].author?.name;
const echo=async data=>data;
const lost=async()=>{throw Object.assign(Error('Unknown interaction'),{code:10062});};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const entry=(name,requestedBy,extra)=>({id:crypto.randomUUID(),name,requestedBy,...extra});
const many=(n,owner='one')=>Array.from({length:n},(_,i)=>entry('Entry '+(i+1),owner));
const full=()=>[...many(200),...many(200).map(t=>({...t,batch:{held:true}}))];
const privateError=result=>{
  assert.equal(result.flags,MessageFlags.Ephemeral);
  assert.deepEqual(result.allowedMentions.parse,[]);
  assert.equal(result.embeds,undefined);
};

// Use the real dispatcher and queue edits. No gateway, transport, catalog or audio.
function room(queue=full()){
  const client=new EventEmitter();
  const {sessions,handleCommand,audio}=attachPlayer(client);
  const channel={id:'voice',type:ChannelType.GuildVoice};
  const cache=new Map(['one','two'].map(id=>[id,{channelId:channel.id,channel}]));
  const guild={id:'guild',available:true,voiceStates:{cache}};
  const blocked=()=>assert.fail('Browsing must use queue metadata alone');
  const s=Object.assign(Object.create(MusicSession.prototype),{
    channelId:channel.id,queue,queueRevision:1,history:[],current:entry('Current','two'),
    player:{state:{status:'paused'}},hasAudience:()=>true,
    prime(){},changed(){},advance:blocked,load:blocked
  });
  const panel=s.panel=new VoicePanel({id:'public-text'},s);
  panel.message={id:'public'};
  panel.loadLinks=panel.update=panel.show=panel.bump=blocked;
  audio.pick=audio.fromSearch=audio.fromLink=blocked;
  sessions.set(guild.id,s);
  function viewer(user='one',id='private-'+user){
    const message={id,flags:new Set([MessageFlags.Ephemeral])};
    const interaction=options=>({
      guildId:guild.id,guild,user:{id:user},channelId:'private-text',channel:{id:'private-text'},message,
      isAutocomplete:()=>false,isChatInputCommand:()=>!!options.commandName,
      isMessageComponent:()=>!!options.customId&&!options.fields,isModalSubmit:()=>!!options.fields,
      reply:echo,followUp:echo,editReply:echo,update:echo,showModal:echo,deleteReply:async()=>{},
      deferReply:blocked,deferUpdate:async function(){this.deferred=true;},...options
    });
    const run=options=>handleCommand(interaction(options));
    const open=(commandName='queue')=>run({commandName,reply:async card=>{
      assert.equal(card.flags,MessageFlags.Ephemeral);
      assert.equal(card.withResponse,true);
      return {...card,resource:{message}};
    }});
    const press=(card,label,extra)=>run({customId:button(card,label).custom_id,...extra});
    const choose=(card,id,extra)=>run({customId:menu(card).custom_id,values:[id],...extra});
    const submission=(form,value,extra)=>({customId:form.custom_id,fields:{getTextInputValue:key=>{
      assert.equal(key,form.components[0].components[0].custom_id);
      return value;
    }},...extra});
    const submit=(...args)=>run(submission(...args));
    const find=async(card,query)=>submit(await press(card,'Find'),query);
    const jump=async(card,page)=>submit(await press(card,'Go to page'),String(page));
    const dispatch=(...args)=>client.emit(Events.InteractionCreate,interaction(submission(...args)));
    return {open,choose,press,submit,find,jump,run,dispatch,message};
  }
  return {s,panel,cache,guild,sessions,viewer,...viewer()};
}

test('My requests finds sparse requests among 400 entries and reveals one at its real position',async()=>{
  const queue=full();
  for(const [i,t] of queue.entries())t.requestedBy=[13,179,399].includes(i)?'one':'two';
  delete queue[15].requestedBy;
  const r=room(queue),before=structuredClone(queue),player=r.panel.payload();
  const page=await r.open(),mine=await r.press(page,'My requests');
  assert.equal(label(mine),'My requests');
  assert.equal(button(mine,'My requests').style,ButtonStyle.Primary);
  assert.equal(mine.embeds[0].title,'Queue · 3 of 400');
  assert.deepEqual(ids(mine),[13,179,399].map(i=>queue[i].id));
  assert.deepEqual(menu(mine).options.map(o=>o.label.split(' ')[0]),['#14','#180','#400']);
  assert.match(mine.embeds[0].description,/#400 .*On hold/);
  assert.match(mine.embeds[0].footer.text,/full queue/);
  const choice=await r.choose(mine,queue.at(-1).id);
  assert.match(choice.embeds[0].description,/Requested by <@one>[\s\S]*▸ #400/);
  assert.ok(button(choice,'Retry track'));
  const actual=await r.press(choice,'Show in queue');
  assert.equal(label(actual),undefined);
  assert.match(actual.embeds[0].title,/40\/40/);
  assert.equal(selected(actual),queue[399].id);
  assert.equal(button(actual,'Next').disabled,true);
  assert.deepEqual(queue,before);
  assert.equal(r.s.queueRevision,1);
  assert.deepEqual(r.panel.payload(),player);
  assert.equal(r.panel.channel.id,'public-text');
});

test('Find combines title, artist and display name without using links, requester names or history',async()=>{
  const tracks=[
    entry('Unresolved','one',{title:'Légère',artist:'Île d’Été'}),
    entry('Légère','two',{artist:'Ile d’ete'}),
    entry('Elsewhere','one',{catalogUrl:'https://example.invalid/legere'}),
    entry('Other','legere')
  ];
  const r=room(tracks);
  r.s.history.push(entry('Légère','one'));
  let page=await r.find(await r.open(),"  ÉTÉ   LEGEre  île   ");
  assert.equal(label(page),'“ÉTÉ LEGEre île”');
  assert.deepEqual(ids(page),tracks.slice(0,2).map(t=>t.id));
  assert.match(page.embeds[0].description,/Île d’Été/);
  assert.equal(button(page,'Find').style,ButtonStyle.Primary);
  page=await r.press(page,'My requests');
  assert.deepEqual(ids(page),[tracks[0].id]);
  const form=await r.press(page,'Find');
  assert.equal(form.components[0].components[0].value,'ÉTÉ LEGEre île');
  page=await r.submit(form,"ile d'ete");
  assert.deepEqual(ids(page),[tracks[0].id]);
  page=await r.find(page,'    ');
  assert.equal(label(page),'My requests');
  assert.deepEqual(ids(page),[tracks[0].id,tracks[2].id]);
  page=await r.press(page,'My requests');
  assert.equal(label(page),undefined);
  assert.deepEqual(ids(page),tracks.map(t=>t.id));
});

test('partial metadata still identifies matches when the display name is generic or missing',async()=>{
  const tracks=[
    entry('Pending','one',{title:'Fanal'}),
    entry(undefined,'one',{artist:'Fanal'}),
    entry('Pending','one',{artist:'Atelier',title:'Fanal'}),
    entry('Pending','one')
  ];
  const r=room(tracks),result=await r.find(await r.open(),'fanal');
  assert.deepEqual(menu(result).options.map(o=>o.label),['#1 · Fanal','#2 · Fanal','#3 · Atelier — Fanal']);
  assert.doesNotMatch(result.embeds[0].description,/undefined|Pending/);
});

for(const [name,q] of [
  ['東京の森','東京'],['حُرُوف','حُرُوف'],['音 🐳','🐳'],['ＡＢＣ１２','abc12'],
  ['Lumière','lumie\u0300re'],['Привет','ПРИВЕТ'],['[x].*','[x].*'],['नदी','नदी'],
  ['Straße','STRASSE'],['STRASSE','Straße'],['ΟΣΑ','ος'],['ΟΣ','οσ']
])test('Find matches Unicode or literal text: '+name,async()=>{
  const r=room([entry(name),entry(name==='नदी'?'नद':'Other')]);
  const result=await r.find(await r.open(),q);
  assert.deepEqual(ids(result),[r.s.queue[0].id]);
});

test('a missing result retains both filters and offers safe recovery even when the queue empties',async()=>{
  const r=room(many(20,'two'));
  const page=await r.press(await r.open(),'Next');
  let empty=await r.find(await r.press(page,'My requests'),'none');
  for(const clear of [false,true]){
    if(clear){
      r.s.clearQueue();
      empty=await r.press(empty,'Refresh');
    }
    assert.equal(label(empty),'My requests · “none”');
    assert.match(empty.embeds[0].description,/No matches.*Reset filters/);
    assert.deepEqual(ids(empty),[]);
    assert.deepEqual(controls(empty).filter(c=>!c.disabled).map(c=>c.label),
      ['History','Refresh','Done','My requests','Find','Reset filters']);
  }
  const reset=await r.press(empty,'Reset filters');
  assert.match(reset.embeds[0].description,/Queue empty/);
  assert.ok(button(reset,'Add'));
  assert.equal(label(reset),undefined);
});

test('Go to page reaches page 40, pages through results and Reset filters returns to the original page',async()=>{
  const r=room();
  let page=await r.jump(await r.open(),40);
  assert.deepEqual(ids(page),r.s.queue.slice(390).map(t=>t.id));
  page=await r.find(page,'Entry');
  assert.match(page.embeds[0].title,/400 of 400.*1\/40/);
  page=await r.jump(page,24);
  page=await r.press(await r.press(page,'Previous'),'Next');
  assert.match(page.embeds[0].title,/24\/40/);
  assert.deepEqual(ids(page),r.s.queue.slice(230,240).map(t=>t.id));
  page=await r.press(page,'My requests');
  assert.match(page.embeds[0].title,/1\/40/);
  page=await r.press(page,'Reset filters');
  assert.match(page.embeds[0].title,/40\/40/);
  assert.equal(label(page),undefined);
  assert.equal(r.s.queueRevision,1);
});

test('invalid input, a dismissed form and an expired acknowledgement leave the displayed selection usable',async()=>{
  const r=room(),page=await r.choose(await r.open(),r.s.queue[5].id);
  const jump=await r.press(page,'Go to page');
  for(const value of ['0','41','-2','1.5','2e1','foo','','9999']){
    const result=await r.submit(jump,value);
    privateError(result);
    assert.match(result.content,/1 to 40/);
  }
  const form=await r.press(page,'Find');
  const bad=await r.submit(form,'x'.repeat(101));
  privateError(bad);
  assert.match(bad.content,/100/);
  await assert.rejects(r.submit(form,'Entry',{deferUpdate:lost}),{code:10062});
  await r.press(page,'Find');
  const result=await r.press(page,'Remove');
  assert.match(result.content,/Removed/);
  assert.equal(r.s.queue.length,399);
  privateError(await r.submit(form,'Entry'));
});

test('On hold and Queue keep the same filters, History clears them, and cached links fit beside actions',async()=>{
  const r=room();
  const held=r.s.queue[390];
  held.issue={reason:'Temporary issue',artist:'Sample',links:[{label:'Example',url:'https://example.invalid/'}]};
  const base=await r.press(await r.find(await r.open(),'entry'),'My requests');
  const heldPage=await r.jump(await r.press(base,'On hold · 200'),20);
  assert.equal(label(heldPage),'My requests · “entry”');
  assert.match(heldPage.embeds[0].title,/On hold · 200 of 200.*20\/20/);
  const choice=await r.choose(heldPage,held.id);
  assert.ok(button(choice,'Open in Example'));
  assert.ok(button(choice,'Retry track'));
  assert.ok(button(choice,'Remove'));
  assert.equal(choice.components.length,5);
  assert.match(choice.embeds[0].description,/Temporary issue[\s\S]*▸ #391/);
  const queue=await r.press(choice,'Queue');
  assert.equal(label(queue),label(heldPage));
  assert.equal(selected(queue),undefined);
  const history=await r.press(queue,'History');
  assert.equal(label(history),undefined);
  assert.ok(!controls(history).some(c=>['My requests','Find','Reset filters'].includes(c.label)));
  assert.equal(label(await r.press(history,'Queue')),undefined);
});

test('a search reads the live queue after acknowledgement, including changed metadata and deletions',async()=>{
  const [a,b,c]=many(3),r=room([a,b,c]),gate=Promise.withResolvers();
  a.title='Target';
  const form=await r.press(await r.open(),'Find');
  const pending=r.submit(form,'target',{deferUpdate:()=>gate.promise});
  r.s.remove(a.id);
  b.artist='Target';
  r.s.queue.unshift(entry('Other'));
  const revision=r.s.queueRevision;
  gate.resolve();
  const result=await pending;
  assert.deepEqual(ids(result),[b.id]);
  assert.match(result.embeds[0].description,/#2 · Target/);
  assert.equal(r.s.queueRevision,revision);
  assert.deepEqual(r.s.queue.slice(1),[b,c]);
});

test('selection follows its UUID across filtered pages and Refresh rechecks the filter',async()=>{
  const r=room(many(20)),target=r.s.queue[9];
  const mine=await r.press(await r.open(),'My requests');
  r.s.queue.unshift(entry('New','one'));
  const moved=await r.choose(mine,target.id);
  assert.match(moved.embeds[0].title,/2\/3/);
  assert.equal(selected(moved),target.id);
  assert.match(moved.embeds[0].description,/▸ #11/);
  r.s.queue.splice(0,2);
  const updated=await r.press(moved,'Refresh');
  assert.match(updated.embeds[0].description,/▸ #9/);
  target.requestedBy='two';
  const gone=await r.press(updated,'Refresh');
  assert.match(gone.content,/no longer here/);
  assert.equal(selected(gone),undefined);
  assert.ok(!ids(gone).includes(target.id));
  assert.ok(!controls(gone).some(c=>c.label==='Remove'));
  privateError(await r.press(updated,'Remove'));
  assert.ok(r.s.queue.includes(target));
});

test('when a filtered page disappears, a jump, Refresh or removal clamps to the last real page',async()=>{
  const r=room(many(31)),mine=await r.press(await r.open(),'My requests');
  const modal=await r.press(mine,'Go to page');
  r.s.queue.splice(21);
  const third=await r.submit(modal,'4');
  assert.match(third.content,/Showing page 3 of 3/);
  assert.match(third.embeds[0].title,/3\/3/);
  const target=r.s.queue[20];
  const second=await r.press(await r.choose(third,target.id),'Remove');
  assert.match(second.embeds[0].title,/20 of 20.*2\/2/);
  assert.equal(ids(second).length,10);
  r.s.queue.splice(1);
  const only=await r.press(second,'Refresh');
  assert.deepEqual(ids(only),[r.s.queue[0].id]);
  assert.ok(!controls(only).some(c=>c.label==='Go to page'));
});

for(const verb of ['Remove','Play next','Retry track']){
  test(verb+' on identical names targets only the selected entry and accepts one acknowledgement',async()=>{
    const [a,b,c,d]=['one','two','one','one'].map(user=>entry('Double',user));
    if(verb==='Retry track'){
      const batch={held:true,catalog:true};
      for(const item of [c,d])Object.assign(item,{batch,issue:{artist:'Local',title:'Double',duration:20}});
    }
    const r=room([a,b,c,d]);
    const mine=await r.press(await r.find(await r.open(),'double'),'My requests');
    assert.deepEqual(ids(mine),[a.id,c.id,d.id]);
    assert.ok(!controls(mine).some(c=>['Shuffle','Clear queue','Add'].includes(c.label)));
    const chosen=await r.choose(mine,c.id);
    assert.ok(button(chosen,verb).custom_id.endsWith(c.id));
    const gate=Promise.withResolvers();
    const pending=r.press(chosen,verb,{deferUpdate:()=>gate.promise});
    const result=await r.press(chosen,verb);
    gate.resolve();
    privateError(await pending);
    assert.equal(r.s.queueRevision,2);
    assert.equal(label(result),label(mine));
    assert.deepEqual(r.s.queue,verb==='Remove'?[a,b,d]:[c,a,b,d]);
    assert.equal(selected(result),undefined);
    if(verb==='Retry track'){
      assert.ok(d.batch.held);
      assert.ok(!c.batch.held);
    }
  });
}

test('first match in a subset is movable unless it is first in the actual queue',async()=>{
  const r=room([entry('A','two'),entry('B','one')]);
  const mine=await r.press(await r.open(),'My requests');
  const second=await r.choose(mine,r.s.queue[1].id);
  assert.equal(button(second,'Play next').disabled,false);
  const promoted=await r.press(second,'Play next');
  const first=await r.choose(promoted,r.s.queue[0].id);
  assert.equal(button(first,'Play next').disabled,true);
  privateError(await r.press(first,'Play next'));
  assert.equal(r.s.queueRevision,2);
});

for(const change of ['removed','left filter','reset','left voice','replaced session','guild unavailable','Done']){
  test('a delayed filtered Remove cannot affect another entry after '+change,async()=>{
    const target=entry('Double','one');
    const r=room([entry('Double','one'),target,entry('Double','two')]);
    const page=await r.choose(await r.find(await r.open(),'double'),target.id);
    const gate=Promise.withResolvers();
    const pending=r.press(page,'Remove',{deferUpdate:()=>gate.promise});
    if(change==='removed')r.s.remove(target.id);
    if(change==='left filter')target.name='Different';
    if(change==='reset')await r.press(page,'Reset filters');
    if(change==='left voice')r.cache.delete('one');
    if(change==='replaced session')r.sessions.set('guild',{channelId:'voice'});
    if(change==='guild unavailable')r.guild.available=false;
    if(change==='Done')await r.press(page,'Done');
    const revision=r.s.queueRevision,before=r.s.queue.slice();
    gate.resolve();
    const reply=await pending;
    assert.equal(r.s.queueRevision,revision);
    assert.deepEqual(r.s.queue,before);
    if(change==='reset')privateError(reply);
    if(change==='removed'||change==='left filter')assert.ok(!ids(reply).includes(target.id));
    if(change==='left filter')assert.match(reply.content,/no longer matches/);
    if(change==='Done')assert.equal(reply,undefined);
    if(['left voice','replaced session','guild unavailable'].includes(change)){
      assert.deepEqual(reply.components,[]);
      assert.deepEqual(reply.embeds,[]);
    }
  });
}

test('a missing selection is never silently replaced by the identical next result',async()=>{
  const [a,b]=[entry('Twin'),entry('Twin')],r=room([a,b]);
  const list=await r.find(await r.open(),'twin');
  r.s.remove(a.id);
  const gone=await r.choose(list,a.id);
  assert.match(gone.content,/no longer here/);
  assert.deepEqual(ids(gone),[b.id]);
  assert.equal(selected(gone),undefined);
  assert.ok(!controls(gone).some(c=>c.label==='Remove'));
  assert.deepEqual(r.s.queue,[b]);
});

test('filters and selections are private to the listener, message, guild and player',async()=>{
  const r=room([entry('Private token','one'),entry('Other','two')]);
  const sibling=r.viewer('one','another'),other=r.viewer('two');
  const [first,second,third]=await Promise.all([r.open(),sibling.open(),other.open()]);
  const form=await r.press(first,'Find');
  const otherGuild={...r.guild,id:'other'};
  r.sessions.set(otherGuild.id,room().s);
  for(const [who,extra] of [
    [other,{message:r.message}],[sibling,{}],[r,{guild:otherGuild,guildId:otherGuild.id}],
    [r,{message:r.panel.message}],[r,{message:null}]
  ])privateError(await who.submit(form,'private',extra));
  const own=await r.submit(form,'private');
  const choice=await r.choose(own,ids(own)[0]);
  const independent=await sibling.press(second,'My requests');
  const foreign=await other.press(third,'My requests');
  assert.deepEqual(ids(own),[r.s.queue[0].id]);
  assert.equal(label(independent),'My requests');
  assert.equal(selected(independent),undefined);
  assert.deepEqual(ids(foreign),[r.s.queue[1].id]);
  privateError(await other.press(choice,'Remove',{message:r.message}));
  privateError(await sibling.press(choice,'Remove'));
  const old=await r.press(choice,'Find');
  r.sessions.set(r.guild.id,room().s);
  privateError(await r.submit(old,'private'));
  privateError(await r.press(choice,'Remove'));
  assert.equal(r.s.queue.length,2);
});

test('hidden, disabled and forged actions and old menus cannot replace a filtered page',async()=>{
  const r=room([entry('A','one'),entry('B','two'),entry('C','one')]);
  const page=await r.open(),mine=await r.press(page,'My requests');
  privateError(await r.choose(mine,r.s.queue[1].id));
  privateError(await r.choose(mine,r.s.queue[0].id,{values:ids(mine)}));
  privateError(await r.choose(page,r.s.queue[0].id));
  privateError(await r.press(page,'Clear queue'));
  const key=button(mine,'Refresh').custom_id.replace(/:refresh$/,'');
  for(const action of ['shuffle','confirm','clear','remove:'+r.s.queue[1].id,'replay:'+r.s.queue[1].id]){
    privateError(await r.run({customId:key+':'+action}));
  }
  const real=await r.choose(mine,r.s.queue[2].id);
  const reset=await r.press(real,'Reset filters');
  privateError(await r.press(real,'Remove'));
  privateError(await r.press(mine,'My requests'));
  assert.deepEqual(ids(reset),r.s.queue.map(t=>t.id));
  assert.equal(r.s.queueRevision,1);
});

test('only the latest successfully displayed Find or Go to page form can apply',async()=>{
  const r=room(many(20)),page=await r.open(),gate=Promise.withResolvers();
  const old=r.press(page,'Find',{showModal:async form=>{await gate.promise;return form;}});
  const jump=await r.press(page,'Go to page');
  await assert.rejects(r.press(page,'Find',{showModal:lost}),{code:10062});
  gate.resolve();
  privateError(await r.submit(await old,'late'));
  const second=await r.submit(jump,'2');
  assert.match(second.embeds[0].title,/2\/2/);
  privateError(await r.submit(jump,'1'));
  const form=await r.press(second,'Find');
  const refreshed=await r.press(second,'Refresh');
  privateError(await r.submit(form,'late'));
  assert.equal(label(refreshed),undefined);
});

for(const operation of ['Reset filters','Refresh','Done','eviction','session change','voice departure']){
  test('a Find submission awaiting acknowledgement respects '+operation,async()=>{
    const r=room(many(20)),mine=await r.press(await r.open(),'My requests');
    const form=await r.press(mine,'Find'),gate=Promise.withResolvers(),writes=[];
    const pending=r.submit(form,'hidden',{deferUpdate:()=>gate.promise,editReply:async data=>writes.push(data)});
    privateError(await r.submit(form,'duplicate'));
    if(operation==='eviction')r.panel.pages.clear();
    else if(operation==='session change')r.sessions.clear();
    else if(operation==='voice departure')r.cache.delete('one');
    else await r.press(mine,operation);
    gate.resolve();
    await pending;
    if(['session change','voice departure'].includes(operation)){
      assert.equal(writes.length,1);
      assert.deepEqual(writes[0].components,[]);
      assert.deepEqual(writes[0].embeds,[]);
      assert.doesNotMatch(writes[0].content,/hidden/);
    }else assert.deepEqual(writes,[]);
    if(['Done','eviction','session change','voice departure'].includes(operation))assert.equal(r.panel.pages.size,0);
    assert.equal(r.s.queueRevision,1);
  });
}

test('a late Done cannot close a newer Find and a successful Done retires its outstanding form',async()=>{
  const r=room(),page=await r.open(),gate=Promise.withResolvers(),deleted=[];
  const old=r.press(page,'Done',{deferUpdate:()=>gate.promise,deleteReply:async()=>deleted.push('old')});
  const form=await r.press(page,'Find');
  gate.resolve();
  await old;
  const found=await r.submit(form,'entry 2');
  const late=await r.press(found,'Find');
  await r.press(found,'Done',{deleteReply:async()=>deleted.push('new')});
  privateError(await r.submit(late,'late'));
  assert.deepEqual(deleted,['new']);
  assert.equal(r.panel.pages.size,0);
});

test('a failed deferred modal write cannot send a late error over a newer selection',async t=>{
  const r=room(many(12)),page=await r.open(),entered=Promise.withResolvers(),gate=Promise.withResolvers();
  const form=await r.press(page,'Find'),writes=[];
  t.mock.method(console,'error',()=>{});
  r.dispatch(form,'obsolete',{editReply:async payload=>{
    writes.push(payload);
    entered.resolve();
    await gate.promise;
    throw Error('unavailable');
  }});
  await entered.promise;
  const choosing=r.choose(page,r.s.queue[0].id);
  gate.resolve();
  const current=await choosing;
  await tick();
  assert.equal(writes.length,1);
  assert.equal(label(current),undefined);
  assert.equal(selected(current),r.s.queue[0].id);
  assert.equal(r.panel.pages.values().next().value.writing,undefined);
});

test('after an expired filter update, the previous selection and filter still work',async()=>{
  const r=room(many(12));
  const choice=await r.choose(await r.find(await r.open(),'entry'),r.s.queue[3].id);
  await assert.rejects(r.press(choice,'Reset filters',{update:lost}),{code:10062});
  await assert.rejects(r.submit(await r.press(choice,'Find'),'other',{editReply:lost}),{code:10062});
  const current=await r.press(choice,'Refresh');
  assert.equal(selected(current),r.s.queue[3].id);
  assert.equal(label(current),'“entry”');
  assert.equal(r.s.queueRevision,1);
});

test('a filtered failure uses only available metadata, including when a duplicate is retried elsewhere',async()=>{
  const a=entry('Double','one',{batch:{held:true},issue:{artist:'Local',title:'Double',duration:30}});
  const b={...a,id:crypto.randomUUID()};
  const r=room([a,b]);
  const page=await r.find(await r.press(await r.open(),'On hold · 2'),'double');
  const chosen=await r.choose(page,b.id);
  r.s.remove(b.id,true);
  const updated=await r.press(chosen,'Retry track');
  assert.match(updated.content,/no longer on hold/);
  assert.deepEqual(ids(updated),[a.id]);
  assert.equal(label(updated),'“double”');
  assert.deepEqual(r.s.queue,[b,a]);
  assert.equal(r.s.queueRevision,2);
});

test('filtered results, IDs, embeds and modals fit Discord with hostile metadata at maximum page and turn',async()=>{
  const r=room();
  const text='🐳'.repeat(50),scope='123456789abc:'+Number.MAX_SAFE_INTEGER.toString(36);
  for(const [i,t] of r.s.queue.entries()){
    Object.assign(t,{
      name:text+'*[]\n'.repeat(180),artist:'Å'.repeat(100),duration:123456,
      requestedBy:'12345678901234567890',catalogUrl:'https://example.invalid/'+'x'.repeat(i%2?100:900)
    });
    if(t.batch)t.issue={
      reason:'💡'.repeat(500),
      links:Array.from({length:7},(_,n)=>({label:'X'.repeat(120),url:'https://example.invalid/'+n}))
    };
  }
  const filters={mine:r.s.queue[0].requestedBy,query:text};
  for(const view of ['queue','held']){
    const seen=[];
    for(let n=0;n<(view==='held'?20:40);n++){
      const target=r.s.queue[n*10+(view==='held'?209:9)];
      const card=queueCard(r.s,view,n,target.id,undefined,scope,filters);
      const all=controls(card),custom=all.map(c=>c.custom_id).filter(Boolean);
      assert.equal(new Set(custom).size,custom.length);
      assert.ok(custom.every(c=>c.length<=100&&!c.includes('🐳')));
      assert.ok(card.components.length<=5);
      assert.ok(card.components.every(r=>r.components.length>0&&r.components.length<=5));
      assert.ok(all.every(c=>!c.label||c.label.length<=80&&c.label.isWellFormed()));
      assert.equal(menu(card).options.length,10);
      assert.ok(menu(card).options.every(o=>o.label.length<=100&&o.label.isWellFormed()&&
        o.value.length<=100&&(!o.description||o.description.length<=100)));
      const [embed]=card.embeds;
      assert.ok(embed.title.length<=256&&embed.description.length<=4096&&embed.description.isWellFormed());
      assert.ok(embed.author.name.length<=256);
      assert.match(embed.description,new RegExp('▸ #'+(r.s.queue.indexOf(target)+1)+' ·'));
      assert.equal(selected(card),target.id);
      assert.deepEqual(card.allowedMentions.parse,[]);
      seen.push(...ids(card));
    }
    assert.deepEqual(seen,r.s.queue.slice(view==='held'?200:0).map(t=>t.id));
  }
  const found=await r.find(await r.open(),text);
  for(const action of ['Find','Go to page']){
    const form=await r.press(found,action),field=form.components[0].components[0];
    assert.ok(form.custom_id.length<=100&&!form.custom_id.includes(text));
    assert.ok(form.title.length<=45&&field.label.length<=45);
    assert.ok(field.max_length<=100);
    if(action==='Find')assert.equal(field.value,text);
  }
});

test('Show in queue and Back to results follow a moved match and Deselect keeps its result page',async()=>{
  const r=room();
  for(let i=0;i<400;i++)r.s.queue[i].requestedBy=i%2?'one':'two';
  let results=await r.press(await r.find(await r.open(),'entry'),'My requests');
  results=await r.jump(await r.press(results,'On hold · 200'),9);
  const target=r.s.queue[377];
  const selection=await r.choose(results,target.id);
  const all=await r.press(selection,'Show in queue');
  assert.match(all.embeds[0].title,/38\/40/);
  assert.equal(selected(all),target.id);
  assert.equal(label(all),undefined);
  assert.ok(button(all,'Back to results'));
  r.s.queue.splice(300,30);
  const refreshed=await r.press(all,'Refresh');
  assert.equal(selected(refreshed),target.id);
  const back=await r.press(refreshed,'Back to results');
  assert.equal(label(back),label(results));
  assert.equal(selected(back),target.id);
  assert.match(back.embeds[0].title,/On hold · 85 of 170.*8\/9/);
  assert.match(back.embeds[0].description,/▸ #348/);
  const unselected=await r.press(back,'Deselect');
  assert.equal(selected(unselected),undefined);
  assert.deepEqual(ids(unselected),ids(back));
  assert.equal(label(unselected),label(back));
  privateError(await r.press(back,'Remove'));
  assert.ok(r.s.queue.includes(target));
});

test('Back to results reports a removed match and never selects a replacement',async()=>{
  const r=room([entry('A','one'),entry('A','one')]);
  const mine=await r.press(await r.open(),'My requests'),target=r.s.queue[0];
  const all=await r.press(await r.choose(mine,target.id),'Show in queue');
  r.s.remove(target.id);
  const back=await r.press(all,'Back to results');
  assert.match(back.content,/no longer here/);
  assert.equal(label(back),'My requests');
  assert.equal(selected(back),undefined);
  assert.deepEqual(ids(back),[r.s.queue[0].id]);
});

test('Back to results survives a page boundary and follows the original match after selecting a neighbor',async()=>{
  const r=room(many(31)),target=r.s.queue[9],neighbor=r.s.queue[10];
  const results=await r.press(await r.find(await r.open(),'entry'),'My requests');
  const full=await r.press(await r.choose(results,target.id),'Show in queue');
  assert.equal(ids(full).at(-1),target.id);
  const adjacent=await r.press(full,'Next');
  assert.equal(ids(adjacent)[0],neighbor.id);
  const nearby=await r.choose(adjacent,neighbor.id);
  const page=await r.press(nearby,'Deselect');
  assert.equal(selected(page),undefined);
  assert.ok(page.components.every(row=>row.components.length<=5));
  const later=await r.jump(page,4);
  r.s.remove(target.id,true);
  const back=await r.press(later,'Back to results');
  assert.equal(label(back),label(results));
  assert.equal(selected(back),target.id);
  assert.equal(ids(back)[0],target.id);
  assert.ok(!controls(back).some(c=>c.label==='Back to results'));
});

test('removing a revealed match keeps a route back without selecting its replacement',async()=>{
  const r=room([entry('Double','one'),entry('Double','one')]),[a,b]=r.s.queue;
  const page=await r.find(await r.open(),'double');
  const full=await r.press(await r.choose(page,a.id),'Show in queue');
  const removed=await r.press(full,'Remove');
  const back=await r.press(removed,'Back to results');
  assert.deepEqual(ids(back),[b.id]);
  assert.equal(label(back),label(page));
  assert.equal(selected(back),undefined);
  assert.match(back.content,/no longer here/);
  assert.ok(!controls(back).some(c=>c.label==='Remove'));
  privateError(await r.press(full,'Remove'));
  assert.deepEqual(r.s.queue,[b]);
});

test('a late selection queued behind a successful Find never restores the old menu or its actions',async()=>{
  const r=room([entry('First','one'),entry('Other','two')]),page=await r.open();
  const gate=Promise.withResolvers(),entered=Promise.withResolvers(),writes=[];
  const form=await r.press(page,'Find');
  const pending=r.submit(form,'First',{editReply:async data=>{
    entered.resolve();
    await gate.promise;
    writes.push(data);
    return data;
  }});
  await entered.promise;
  const late=r.choose(page,r.s.queue[1].id,{editReply:async data=>writes.push(data)});
  gate.resolve();
  const result=await pending;
  privateError(await late);
  assert.deepEqual(writes,[result]);
  assert.deepEqual(ids(result),[r.s.queue[0].id]);
  const current=await r.choose(result,r.s.queue[0].id);
  assert.equal(selected(current),r.s.queue[0].id);
  assert.equal(label(current),'“First”');
});

test('Deselect restores whole-queue actions on a one-page queue without authorizing the old Remove',async()=>{
  const r=room(many(3));
  const choice=await r.choose(await r.open(),r.s.queue[1].id);
  const page=await r.press(choice,'Deselect');
  assert.ok(button(page,'Shuffle'));
  assert.ok(button(page,'Clear queue'));
  assert.equal(selected(page),undefined);
  privateError(await r.press(choice,'Remove'));
  assert.equal(r.s.queue.length,3);
});

test('switching tabs before filtering remembers the actual starting page for Reset filters',async()=>{
  const r=room();
  const held=await r.jump(await r.press(await r.open(),'On hold · 200'),16);
  const mine=await r.press(held,'My requests');
  const reset=await r.press(mine,'Reset filters');
  assert.match(reset.embeds[0].title,/16\/20/);
  assert.deepEqual(ids(reset),ids(held));
});

test('a late held selection behind Find cannot start a link lookup for a retired menu',async()=>{
  const held=entry('Other','two',{batch:{held:true},issue:{artist:'Local',title:'Other',duration:30}});
  const r=room([entry('Target','one'),held]),page=await r.open(),lookups=[];
  r.panel.loadLinks=async issue=>lookups.push(issue);
  const gate=Promise.withResolvers(),entered=Promise.withResolvers();
  const form=await r.press(page,'Find');
  const pending=r.submit(form,'Target',{editReply:async data=>{
    entered.resolve();
    await gate.promise;
    return data;
  }});
  await entered.promise;
  const late=r.choose(page,held.id);
  await tick();
  gate.resolve();
  const found=await pending;
  privateError(await late);
  assert.deepEqual(lookups,[]);
  assert.deepEqual(ids(found),[r.s.queue[0].id]);
});

test('a removed held selection never starts a lookup after a slow acknowledgement',async()=>{
  const held=entry('Gone','two',{batch:{held:true},issue:{artist:'Local',title:'Gone',duration:30}});
  const r=room([entry('Remaining','one'),held]),page=await r.open(),lookups=[];
  r.panel.loadLinks=async issue=>lookups.push(issue);
  const gate=Promise.withResolvers();
  const pending=r.choose(page,held.id,{deferUpdate:()=>gate.promise});
  r.s.remove(held.id);
  gate.resolve();
  const result=await pending;
  assert.deepEqual(lookups,[]);
  assert.match(result.content,/no longer here/);
  assert.equal(selected(result),undefined);
});

test('a late selection cannot fetch links for an entry displaced from a refreshed menu',async()=>{
  const held=entry('Double','one',{batch:{held:true},issue:{artist:'Local',title:'Double',duration:30}});
  const r=room([...many(9),held]),page=await r.open(),gate=Promise.withResolvers(),lookups=[];
  r.panel.loadLinks=async issue=>lookups.push(issue);
  r.s.enqueue({name:'New'},undefined,true);
  const refresh=r.press(page,'Refresh',{update:async card=>{await gate.promise;return card;}});
  const late=r.choose(page,held.id);
  gate.resolve();
  const current=await refresh;
  assert.ok(!ids(current).includes(held.id));
  privateError(await late);
  assert.deepEqual(lookups,[]);
  assert.equal(selected(await r.press(current,'Refresh')),undefined);
  assert.equal(r.s.queue.at(-1),held);
});

for(const action of ['Refresh','Show in queue','Back to results','Deselect']){
  test('a delayed '+action+' cannot restore or dismiss an earlier selection after a successful choice',async()=>{
    const r=room([entry('Double','one'),entry('Double','one')]),[a,b]=r.s.queue;
    const first=await r.choose(await r.find(await r.open(),'double'),a.id);
    const page=action==='Back to results'?await r.press(first,'Show in queue'):first;
    const gate=Promise.withResolvers();
    const next=r.choose(page,b.id,{update:async card=>{await gate.promise;return card;}});
    const late=r.press(page,action);
    gate.resolve();
    const current=await next;
    privateError(await late);
    assert.equal(selected(await r.press(current,'Refresh')),b.id);
    privateError(await r.press(page,'Remove'));
    assert.deepEqual(r.s.queue,[a,b]);
    assert.equal(r.s.queueRevision,1);
  });
}

test('Find, dismissal, filtering and a separate Add form have independent lifetimes until Done',async()=>{
  const r=room(many(3)),page=await r.open();
  const old=await r.press(page,'Find');
  const add=await r.press(page,'Add');
  privateError(await r.submit(old,'obsolete'));
  const [,,,,id,token]=add.custom_id.split(':');
  const mine=await r.press(page,'My requests');
  const found=await r.find(mine,'entry');
  const claim=claimQueueAdd({user:{id:'one'},message:r.message},r.s,id,token);
  assert.ok(claim.valid());
  const pending=await r.press(found,'Find');
  await r.press(found,'Done');
  assert.equal(claim.valid(),false);
  privateError(await r.submit(pending,'late'));
  assert.equal(r.s.queueRevision,1);
});

test('a late form opening after a switch, a closed page or replacement never claims the new list',async()=>{
  for(const action of ['History','Done','replace']){
    const r=room(many(3)),page=await r.open(),gate=Promise.withResolvers();
    const pending=r.press(page,'Find',{showModal:async form=>{await gate.promise;return form;}});
    let current;
    if(action==='replace')current=await r.press(page,'Find');
    else await r.press(page,action);
    gate.resolve();
    privateError(await r.submit(await pending,'late'));
    if(current)assert.equal(label(await r.submit(current,'fresh')),'“fresh”');
    assert.equal(r.s.queueRevision,1);
  }
});

test('a private query stays out of controls, public metadata, errors and other listeners’ forms',async()=>{
  const r=room(many(12)),other=r.viewer('two');
  const token='@everyone 🔍 secret-token-9834';
  const page=await r.open(),form=await r.press(page,'Find');
  const result=await r.submit(form,token);
  assert.equal(label(result),'“'+token+'”');
  assert.deepEqual(result.allowedMentions.parse,[]);
  const theirs=await other.press(await other.open(),'Find');
  const late=await r.submit(form,token);
  privateError(late);
  const rest=[result.components,result.content,r.s.queue,r.s.history,r.panel.payload(),theirs,late];
  assert.ok(!JSON.stringify(rest).includes('secret-token-9834'));
  const current=await r.press(result,'Find');
  assert.equal(current.components[0].components[0].value,token);
  await r.press(result,'Done');
  assert.equal(r.panel.pages.size,1);
});
