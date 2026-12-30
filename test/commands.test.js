import test from 'node:test';
import assert from 'node:assert/strict';
import { SlashCommandBuilder } from 'discord.js';
import { commands, syncCommands } from '../dist/commands.js';

test('registration ignores API defaults and updates only a changed command', async ()=>{
  const play=new SlashCommandBuilder().setName('play').setDescription('Play').setContexts(0)
    .addStringOption(o=>o.setName('query').setDescription('Song').setAutocomplete(true).setMaxLength(2048));
  const stop=new SlashCommandBuilder().setName('stop').setDescription('Stop').setContexts(0);
  const existing=[play,stop].map((builder,i)=>{
    const data=JSON.parse(JSON.stringify(builder.toJSON()));
    if(i===0) delete data.options[0].required;
    if(i===1) delete data.options;
    return {...data,nsfw:false,dm_permission:false,integration_types:[0],id:String(i+1),application_id:'1',version:'1'};
  });
  const updates=[];
  const manager={id:'1',client:{rest:{get:async()=>existing}},
    commands:{create:async payload=>updates.push(payload.name)}};
  assert.equal(await syncCommands(manager,[play,stop]),0);
  stop.setDescription('Stop playback');
  assert.equal(await syncCommands(manager,[play,stop]),1);
  assert.deepEqual(updates,['stop']);
});

test('new library commands explicitly register for server installations only',async()=>{
  const existing=[];
  const album=new SlashCommandBuilder().setName('album').setDescription('Play an album in order').setContexts(0);
  const manager={id:'1',client:{rest:{get:async()=>existing}},
    commands:{create:async payload=>existing.push(payload)}};
  assert.equal(await syncCommands(manager,[album]),1);
  assert.deepEqual(existing[0].integration_types,[0]);
  assert.equal(await syncCommands(manager,[album]),0);
});

test('queue position choices sync once and changing their labels updates Discord',async()=>{
  const existing=[];
  const play=new SlashCommandBuilder().setName('play').setDescription('Play').setContexts(0)
    .addStringOption(o=>o.setName('position').setDescription('Where to add it')
      .addChoices({name:'End of queue',value:'end'},{name:'Play next',value:'next'}));
  const manager={id:'1',client:{rest:{get:async()=>existing}},
    commands:{create:async payload=>{existing[0]=structuredClone(payload)}}};
  assert.equal(await syncCommands(manager,[play]),1);
  assert.equal(await syncCommands(manager,[play]),0);
  existing[0].options[0].choices[1].name='Next';
  assert.equal(await syncCommands(manager,[play]),1);
});

let offline;
async function offlineBot(t) {
  t.after(() => offline?.sessions.clear());
  if (offline) return offline;
  const {Client, Events} = await import('discord.js');
  const login = t.mock.method(Client.prototype, 'login', async () => {});
  process.env.DISCORD_TOKEN = 'offline-test';
  const {client, sessions, handleCommand} = await import('../dist/bot.js');
  test.after(() => client.destroy());
  assert.equal(login.mock.callCount(),1);
  assert.equal(process.env.DISCORD_TOKEN,undefined);
  client.emit(Events.ClientReady,{
    guilds:{cache:new Map()},generateInvite:()=> 'offline',
    application:{id:'test',client:{rest:{get:async()=>[]}},commands:{create:async()=>{}}}
  });
  return offline = {client,sessions,handleCommand};
}

test('a late voice event for a previous room cannot close a new session',async t=>{
  const {client,sessions}=await offlineBot(t);
  const {Events}=await import('discord.js');
  const previous=client.user;
  client.user={id:'bot'};
  t.after(()=>{client.user=previous});
  const guild={id:'server'};
  const calls=[];
  sessions.set(guild.id,{channelId:'new',close:()=>calls.push('closed'),audienceChanged:()=>calls.push('audience')});
  const event=(id,from,to)=>client.emit(Events.VoiceStateUpdate,{guild,id,channelId:from},{guild,id,channelId:to});
  event('bot','old',null);
  event('listener','other',null);
  event('listener','new','new');
  assert.deepEqual(calls,[]);
  event('listener','new',null);
  event('listener',null,'new');
  assert.deepEqual(calls,['audience','audience']);
  event('bot','new','elsewhere');
  assert.equal(calls.at(-1),'closed');
  event('bot','new',null);
  assert.equal(calls.filter(c=>c==='closed').length,2);
});

test('voice departures release listeners locally, preserving live members and the bot', async t=>{
  const {client}=await offlineBot(t);
  const member=(id,bot=false)=>({user:{id,username:'Test',avatar:null,discriminator:'0',bot},
    joined_at:'2025-01-03T00:00:00.000Z',roles:[],flags:0});
  const previous=client.user;
  client.user=client.users._add(member('999',true).user);
  const [a,b]=['100','200'].map(id=>client.guilds._add({id,name:'offline',channels:[],members:[],voice_states:[]}));
  t.after(()=>{
    client.user=previous;
    client.users.cache.clear();
    for (const guild of [a,b]) client.guilds.cache.delete(guild.id);
  });
  const update=(guild,id,channel_id,bot=false)=>client.actions.VoiceStateUpdate.handle({
    guild_id:guild.id,user_id:id,channel_id,session_id:'x',member:member(id,bot)
  });
  for (const guild of [a,b]) {
    update(guild,'999','111',true);
    update(guild,'555','222');
  }
  update(a,'555',null);
  update(a,'999',null,true);
  for (let i=1000;i<2000;++i) {
    update(a,String(i),'111');
    update(a,String(i),null);
  }
  a.members._add(member('777')); // Interaction outside voice
  assert.equal(client.sweepers.sweepGuildMembers(client.options.sweepers.guildMembers.filter()),1);
  assert.equal(a.voiceStates.cache.size,0);
  assert.deepEqual([...a.members.cache.keys()],['999']);
  assert.equal(b.voiceStates.cache.get('555').member.user.bot,false);
  assert.equal(b.voiceStates.cache.get('999').member.user.bot,true);
  assert.equal(client.users.cache.get('999'),client.user);
  assert.ok(client.users.cache.size<=128);
  update(a,'555','333');
  assert.equal(a.voiceStates.cache.get('555').member.voice.channelId,'333');
  assert.equal(b.voiceStates.cache.get('555').channelId,'222');
});

test('Discord messages remain editable and deletable without caching old panels',async t=>{
  const {client}=await offlineBot(t);
  const previous=client.user;
  client.user={id:'999'};
  const guild=client.guilds._add({id:'100',name:'offline',channels:[]});
  const channel=client.channels._add({id:'300',name:'test',type:0,guild_id:guild.id},guild);
  t.after(()=>{client.user=previous;client.channels._remove('300');client.guilds.cache.delete(guild.id);client.users.cache.clear()});
  const response=async (_, {body})=>({id:'444',channel_id:'300',content:body.content,
    timestamp:'2025-01-03T00:00:00.000Z',author:{id:'999',username:'K7',bot:true,discriminator:'0'}});
  t.mock.method(client.rest,'post',response);
  t.mock.method(client.rest,'patch',response);
  const remove=t.mock.method(client.rest,'delete',async()=>{});
  const panel=await channel.send('playing');
  assert.equal(channel.messages.cache.size,0);
  const edited=await panel.edit('paused');
  assert.equal(edited.content,'paused');
  assert.equal(channel.messages.cache.size,0);
  await edited.delete();
  assert.equal(remove.mock.callCount(),1);
});

test('play takes the title first and never queues a default or a recent track', async t => {
  const [query, position] = commands.get('play').options;
  assert.equal(query.name, 'query');
  assert.equal(query.required, true);
  assert.equal(query.autocomplete, true);
  assert.equal(position.required ?? false, false);
  const {sessions,handleCommand} = await offlineBot(t);
  const {remember} = await import('../dist/suggestions.js');
  const {PublicAudio} = await import('../dist/external.js');
  const {ChannelType} = await import('discord.js');
  const channel = {type:ChannelType.GuildVoice,id:'voice'};
  const voice = {channel,channelId:channel.id};
  const guild = {id:'guild',available:true,voiceStates:{cache:new Map([['me',voice]])}};
  const play = value => handleCommand({
    guild,guildId:guild.id,user:{id:'me'},channel:{id:'text'},channelId:'text',
    commandName:'play',isAutocomplete:()=>false,isChatInputCommand:()=>true,
    options:{getString:name=>name==='query'?value:null},
    deferReply:async()=>{},editReply:async message=>message
  });
  const pick = t.mock.method(PublicAudio.prototype,'pick',async name=>({name}));
  t.mock.method(globalThis,'fetch',async()=>Response.json({results:[],data:[]}));
  assert.match(await play(null), /Enter a song/);
  assert.equal(sessions.size,0);
  remember(guild.id, 'Census Designated');
  const queue=[];
  sessions.set(guild.id, {
    channelId:channel.id,queue,current:{name:'Current'},
    panel:{channel:{id:'text'},follow(){},show(){},bump(){}},
    playLabel:()=> 'Queued',enqueueMany:items=>queue.push(...items)
  });
  assert.match(await play('   '), /Enter a song/);
  assert.deepEqual(queue,[]);
  assert.equal(pick.mock.callCount(),0);
  assert.match(await play('  Kraftwerk Autobahn  '), /Kraftwerk Autobahn/);
  assert.deepEqual(queue.map(t=>t.name),['Kraftwerk Autobahn']);
  assert.equal(pick.mock.callCount(),1);
  pick.mock.mockImplementation(async()=>{throw Error('Internal network error at a private address')});
  assert.equal(await play('Unavailable title'),'Search is unavailable. Try again in a moment.');
  pick.mock.mockImplementation(async()=>{throw new DOMException('private data','TimeoutError')});
  assert.match(await play('Slow title'),/taking too long/);
  assert.match(await play('https://unrecognized.example/song'),/searching by name/);
  assert.deepEqual(queue.map(t=>t.name),['Kraftwerk Autobahn']);
});

test('play looks up immediately but commits only acknowledged commands in arrival order',async t=>{
  const {sessions,handleCommand}=await offlineBot(t);
  const {PublicAudio}=await import('../dist/external.js');
  const {ChannelType}=await import('discord.js');
  const channel={type:ChannelType.GuildVoice,id:'voice'};
  const guild={id:'ack',available:true,voiceStates:{cache:new Map([['me',{channel,channelId:'voice'}]])}};
  const queue=[],requests=[];
  sessions.set(guild.id,{channelId:channel.id,queue,current:{name:'Current'},
    panel:{channel:{id:'text'},follow(){},show(){},bump(){}},
    playLabel:()=> 'Queued',enqueueMany:items=>queue.push(...items)});
  const play=(query,ack)=>handleCommand({
    guild,guildId:guild.id,user:{id:'me'},channel:{id:'text'},commandName:'play',
    isAutocomplete:()=>false,isChatInputCommand:()=>true,
    options:{getString:name=>name==='query'?query:null},deferReply:()=>ack.promise,editReply:m=>m
  });
  const first=Promise.withResolvers(), duplicate=Promise.withResolvers(), last=Promise.withResolvers();
  const held=Promise.withResolvers();
  t.mock.method(PublicAudio.prototype,'pick',async(name,signal)=>{
    requests.push(signal);
    if (name==='zz') return held.promise;
    return {name};
  });
  const calls=[play('x',first),play('zz',duplicate),play('y',last)];
  try{
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(requests.length,3);
    assert.equal(queue.length,0);
    last.resolve();
    duplicate.reject(Object.assign(Error('already acknowledged'),{code:40060}));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(requests[1].aborted,true);
    assert.equal(queue.length,0);
    first.resolve();
    const replies=await Promise.all(calls);
    assert.equal(replies[1],undefined);
    assert.deepEqual(queue.map(t=>t.name),['x','y']);
  }finally{
    first.resolve();duplicate.resolve();last.resolve();held.resolve({name:'zz'});
    await Promise.allSettled(calls);
  }
});

test('expired or cross-channel modals cannot create a session or change the queue', async t => {
  const {sessions,handleCommand} = await offlineBot(t);
  const state = {channel:{id:'other'}};
  const interaction = {
    guildId:'server',user:{id:'listener'},
    guild:{voiceStates:{cache:new Map([['listener',state]])}},
    customId:'k7:old:submit:add',
    isMessageComponent:()=>false,isModalSubmit:()=>true,
    reply:async text=>text,
    deferReply:()=>assert.fail('stale request reached playback')
  };
  assert.match(await handleCommand(interaction),/expired/i);
  assert.equal(sessions.size,0);
  sessions.set('server',{channelId:'room',panel:{instance:'current'},queue:[]});
  interaction.customId='k7:current:submit:next';
  assert.match(await handleCommand(interaction),/voice channel/);
  state.channel.id='room';
  interaction.customId='k7:current:submit:unknown';
  assert.match(await handleCommand(interaction),/expired/i);
  assert.deepEqual(sessions.get('server').queue,[]);
  sessions.clear();
});

async function playerButtons(t) {
  const {sessions,handleCommand}=await offlineBot(t);
  const {VoicePanel}=await import('../dist/panel.js');
  const {MusicSession}=await import('../dist/session.js');
  const tracks=Array.from({length:5},(_,i)=>({id:crypto.randomUUID(),name:'Song '+i}));
  const state={status:'playing'};
  const s=Object.assign(Object.create(MusicSession.prototype),{
    channelId:'room',current:tracks[0],queue:tracks.slice(1,4),history:[],prime(){},changed(){},
    player:{state,pause(){state.status='paused';return true;},unpause(){state.status='playing';return true;}}
  });
  const panel=s.panel=new VoicePanel({id:'text'},s);
  panel.update=()=>{};
  panel.message={id:'current'};
  t.after(()=>clearTimeout(panel.returnTimer));
  sessions.set('buttons',s);
  const click=(customId,message=panel.message)=>handleCommand({
    guildId:'buttons',user:{id:'me'},guild:{voiceStates:{cache:new Map([['me',{channel:{id:'room'}}]])}},
    customId,message,isMessageComponent:()=>true,isModalSubmit:()=>false,deferUpdate:async()=>{},reply:async m=>m
  });
  const button=label=>panel.payload().components.flatMap(r=>r.components).find(c=>c.label===label).custom_id;
  return {s,button,click,tracks};
}

test('a double click on Pause or Resume cannot reverse the same action',async t=>{
  const {s,click,button,tracks}=await playerButtons(t);
  const pause=button('Pause');
  await Promise.all([click(pause),click(pause)]);
  assert.equal(s.player.state.status,'paused');
  const resume=button('Resume');
  await Promise.all([click(resume),click(resume)]);
  assert.equal(s.player.state.status,'playing');
  s.current=tracks[1];
  await click(pause);
  await click(button('Pause'),{id:'old'});
  assert.equal(s.player.state.status,'playing');
});

test('Skip only advances once and only to the track named on the current button',async t=>{
  const {s,click,button,tracks}=await playerButtons(t);
  const old=button('Skip to Song 1');
  s.skip=()=>{s.current=s.queue.shift();return true;};
  s.moveNext(tracks[3].id);
  assert.match(await click(old),/Queue changed.*Song 3/);
  assert.equal(s.current,tracks[0]);
  const current=button('Skip to Song 3');
  assert.ok(current.length<=100);
  await Promise.all([click(current),click(current)]);
  assert.equal(s.current,tracks[3]);
  assert.deepEqual(s.queue,[tracks[1],tracks[2]]);
});

test('Clear all only removes the tracks present when the confirmation was rendered',async t=>{
  const {s,click,button,tracks}=await playerButtons(t);
  s.panel.show('queue');
  await click(button('Clear queue'));
  const confirm=button('Clear all 3 tracks');
  s.queue[1]=tracks[4];
  await click(confirm);
  assert.deepEqual(s.queue,[tracks[1],tracks[4],tracks[3]]);
  await click(button('Clear queue'));
  const fresh=button('Clear all 3 tracks');
  assert.notEqual(fresh,confirm);
  assert.ok(fresh.length<=100);
  await click(fresh);
  assert.deepEqual(s.queue,[]);
  assert.equal(s.current,tracks[0]);
});

test('history retries the heard page first and keeps the original edition if it disappeared',async t=>{
  const {sessions,handleCommand}=await offlineBot(t);
  const {MusicSession}=await import('../dist/session.js');
  const {PublicAudio}=await import('../dist/external.js');
  const {Readable}=await import('node:stream');
  const {text}=await import('node:stream/consumers');
  const page='https://soundcloud.com/workshop/old',copy='https://soundcloud.com/workshop/verified';
  const current={id:'played',title:'One',artist:'Workshop',name:'Workshop — One',duration:130,
    catalogUrl:'https://www.deezer.com/track/450901',sourcePage:page,album:'Test (2018 Remaster)',requestedBy:'another',
    openSource:()=>assert.fail('stale closure'),report:()=>assert.fail('stale reporter')};
  const session={history:[],queue:[],channelId:'room',current,firstAudioAt:1,playLabel:()=> 'Queued',
    panel:{instance:'p',selection:current.id,show(){}},enqueue(track){return this.queue.push(track);}};
  MusicSession.prototype.rememberTrack.call(session);
  assert.equal(session.history[0].openSource,undefined);
  assert.equal(session.history[0].report,undefined);
  sessions.set('replay',session);
  const event={guildId:'replay',user:{id:'me'},guild:{voiceStates:{cache:new Map([['me',{channel:{id:'room'}}]])}},
    customId:'k7:p:replay:0:played',isMessageComponent:()=>true,isModalSubmit:()=>false,deferUpdate:async()=>{}};
  const seen=[];
  t.mock.method(PublicAudio.prototype,'openResolved',(url,signal,describe)=>{
    seen.push(url);
    if(url===page) throw Error('The previous copy is offline');
    describe({sourcePage:url,duration:130});
    return Readable.from(['same recording']);
  });
  t.mock.method(PublicAudio.prototype,'recordings',async item=>{
    assert.equal(item.album,current.album);
    return [{url:copy,duration:130}];
  });
  await handleCommand(event);
  const [replay]=session.queue;
  assert.equal(replay.requestedBy,'me');
  assert.equal(replay.album,current.album);
  assert.equal(await text(replay.openSource(t.signal)),'same recording');
  assert.deepEqual(seen,[page,copy]);
  // A private, trimmed recording must never be treated as a public catalog entry.
  const item={kind:'track',key:'abcdefghijk@10-20',video:'abcdefghijk',name:'Private cut',start:10,end:20};
  session.history[0].ytm={ctx:{profile:'mine',owner:'another'},item};
  assert.match(await handleCommand({...event,reply:async m=>m}),/Only the requester/);
  assert.equal(session.queue.length,1);
  session.history[0].ytm.ctx.owner='me';
  await handleCommand(event);
  assert.deepEqual(session.queue[1].window,{start:10,end:20});
  assert.equal(session.queue[1].ytm.originalOnly,true);
  assert.deepEqual(seen,[page,copy]);
});

test('album autocomplete, selection and typed submit all enqueue the same ordered release',async t=>{
  const {sessions,handleCommand}=await offlineBot(t);
  const {ChannelType}=await import('discord.js');
  const channel={type:ChannelType.GuildVoice,id:'voice'};
  const guild={id:'g',available:true,voiceStates:{cache:new Map([['me',{channel,channelId:'voice'}]])}};
  const queue=[];
  sessions.set(guild.id,{channelId:channel.id,queue,current:{name:'Current'},
    panel:{channel:{id:'text'},follow(){},show(){},bump(){}},
    playLabel:()=> 'Queued',enqueueMany(items,notify,next,collection){
      assert.equal(collection.kind,'album');
      assert.equal(collection.name,'Revengeseekerz');
      assert.ok(items.every(t=>t.requestedBy==='me'));
      return queue.push(...items);
    }});
  const album={id:68122,title:'Revengeseekerz',artist:{name:'Jane Remover'}};
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    if(u.hostname==='itunes.apple.com') return Response.json({results:[]});
    if(u.pathname==='/search/album') return Response.json({data:[album]});
    assert.equal(u.pathname,'/album/68122');
    const data=['TWICE REMOVED','Psychoboost'].map((title,i)=>({title,artist:album.artist,id:21+i,duration:239}));
    return Response.json({...album,release_date:'2025-04-04',tracks:{data},nb_tracks:data.length});
  });
  const query='jane remover revenge';
  const base={guild,guildId:guild.id,user:{id:'me'},channel:{id:'text'},channelId:'text',commandName:'album'};
  const [choice]=await handleCommand({...base,isAutocomplete:()=>true,options:{getFocused:()=>query},respond:c=>c});
  assert.equal(choice.name,'Revengeseekerz — Jane Remover  [2025 · 2 tracks]');
  for(const value of [choice.value,query]){
    const reply=await handleCommand({...base,isAutocomplete:()=>false,isChatInputCommand:()=>true,
      options:{getString:name=>name==='query'?value:null},deferReply:async()=>{},editReply:m=>m});
    assert.match(reply,/Revengeseekerz.*`2025 · 2 tracks`/);
    assert.deepEqual(queue.splice(0).map(t=>t.title),['TWICE REMOVED','Psychoboost']);
  }
});

test('exact typed song and dropdown keep their catalog metadata through a provider outage',async t=>{
  const {sessions,handleCommand}=await offlineBot(t);
  const {ChannelType}=await import('discord.js');
  const channel={type:ChannelType.GuildVoice,id:'voice'};
  const guild={id:'songs',available:true,voiceStates:{cache:new Map([['me',{channel,channelId:'voice'}]])}};
  const queue=[];
  sessions.set(guild.id,{channelId:channel.id,queue,current:{name:'Current'},
    panel:{channel:{id:'text'},follow(){},show(){},bump(){}},
    playLabel:()=> 'Queued',enqueueMany:items=>queue.push(...items)});
  const calls=t.mock.method(globalThis,'fetch',async()=>Response.json({results:[],data:[
    {artist:{name:'Test Artist'},title:'Flicker',duration:15,id:7632,album:{title:'Lights'}}
  ]}));
  const query='Test Artist Flicker';
  const base={guild,guildId:guild.id,user:{id:'me'},channel:{id:'text'},channelId:'text',commandName:'play'};
  const {PublicAudio}=await import('../dist/external.js');
  const pick=t.mock.method(PublicAudio.prototype,'pick',async()=>{throw Error('unexpected second search')});
  const direct=await handleCommand({...base,isAutocomplete:()=>false,isChatInputCommand:()=>true,
    options:{getString:name=>name==='query'?query:null},deferReply:async()=>{},editReply:m=>m});
  assert.match(direct,/Test Artist — Flicker/);
  assert.equal(queue.shift().catalogUrl,'https://www.deezer.com/track/7632');
  assert.equal(pick.mock.callCount(),0);
  const [choice]=await handleCommand({...base,isAutocomplete:()=>true,options:{getFocused:()=>query},respond:c=>c});
  assert.equal(choice.value,'https://www.deezer.com/track/7632');
  calls.mock.mockImplementation(async()=>new Response(null,{status:503}));
  for(const value of [choice.value,query]){
    const reply=await handleCommand({...base,isAutocomplete:()=>false,isChatInputCommand:()=>true,
      options:{getString:name=>name==='query'?value:null},deferReply:async()=>{},editReply:m=>m});
    assert.match(reply,/Test Artist — Flicker/);
    const track=queue.shift();
    assert.equal(track.duration,15);
    assert.equal(track.album,'Lights');
    assert.equal(track.catalogUrl,choice.value);
  }
  assert.equal(calls.mock.callCount(),4);
});

test('upgrade retires only the old global slash command and confirms its removal',async()=>{
  assert.equal(commands.has('diagnostic'),false);
  let entries=[
    {name:'diagnostic',id:'retired',type:1,application_id:'k7'},
    {name:'diagnostic',id:'menu',type:2,application_id:'k7'},
    {name:'other',id:'other',type:1,application_id:'k7'}
  ];
  const removed=[];
  const app={id:'k7',client:{rest:{get:async()=>structuredClone(entries)}},commands:{
    delete:async id=>{removed.push(id);entries=entries.filter(e=>e.id!==id);},
    create:async()=>assert.fail()
  }};
  assert.equal(await syncCommands(app,[]),1);
  assert.deepEqual(removed,['retired']);
  assert.equal(await syncCommands(app,[]),0);
  assert.deepEqual(removed,['retired']);
  entries.push({name:'diagnostic',id:'delayed',type:1,application_id:'k7'});
  app.commands.delete=async()=>{};
  await assert.rejects(syncCommands(app,[]),/still registered/i);
});

test('/play shows the matching album and accepts both the typed name and the chosen release',async t=>{
  const {sessions,handleCommand}=await offlineBot(t);
  const {ChannelType}=await import('discord.js');
  const channel={type:ChannelType.GuildVoice,id:'voice'};
  const guild={id:'album-in-play',available:true,voiceStates:{cache:new Map([['me',{channel,channelId:'voice'}]])}};
  const queue=[];
  sessions.set(guild.id,{channelId:channel.id,queue,current:{name:'Current'},
    panel:{channel:{id:'text'},follow(){},show(){},bump(){}},
    playLabel:()=> 'Queued',enqueueMany(items,notify,next,collection){
      assert.equal(collection.kind,'album');
      return queue.push(...items);
    }});
  const album={id:722106551,title:'Revengeseekerz',artist:{name:'Jane Remover'},record_type:'album',nb_tracks:12};
  const titles=['TWICE REMOVED','Psychoboost','Star people','Experimental Skin','angels in camo','Dreamflasher','TURN UP OR DIE','Dancing with your eyes closed','Fadeoutz','Professional Vengeance','Dark night castle','JRJRJR'];
  const times=[239,244,259,300,221,224,281,230,200,236,258,268];
  const requests=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    requests.push(u.hostname+u.pathname);
    if(u.hostname==='itunes.apple.com') return Response.json({results:[]});
    if(u.pathname==='/search/album') return Response.json({data:[album]});
    if(u.pathname==='/album/722106551') return Response.json({...album,release_date:"2025-04-04",tracks:{data:titles.map((title,i)=>({title,artist:album.artist,id:60+i,duration:times[i]}))}});
    return Response.json({data:[],contents:[]});
  });
  const query='Jane Remover Revengeseekerz';
  const base={guild,guildId:guild.id,user:{id:'me'},channel:{id:'text'},channelId:'text',commandName:'play'};
  const {PublicAudio}=await import('../dist/external.js');
  const pick=t.mock.method(PublicAudio.prototype,'pick',async()=>{throw Error('wrong song')});
  const submit=value=>handleCommand({...base,isAutocomplete:()=>false,isChatInputCommand:()=>true,
    options:{getString:name=>name==='query'?value:null},deferReply:async()=>{},editReply:m=>m});
  assert.match(await submit(query),/Revengeseekerz.*12 tracks/);
  assert.deepEqual(queue.splice(0).map(t=>t.title),titles);
  const fast='Revengeseekerz Jane Remover';
  const results=handleCommand({...base,isAutocomplete:()=>true,options:{getFocused:()=>fast},respond:c=>c});
  assert.match(await submit(fast),/Revengeseekerz.*12 tracks/);
  await results;
  assert.deepEqual(queue.splice(0).map(t=>t.title),titles);
  const [choice]=await handleCommand({...base,isAutocomplete:()=>true,options:{getFocused:()=>query},respond:c=>c});
  assert.match(choice.name,/^Album .*Revengeseekerz.*\[2025 · 12 tracks\]$/);
  assert.equal(choice.value,'https://www.deezer.com/album/722106551');
  for(const value of [query,choice.value]){
    const reply=await submit(value);
    assert.match(reply,/Revengeseekerz.*12 tracks/);
    assert.deepEqual(queue.splice(0).map(t=>t.title),titles);
  }
  const s=sessions.get(guild.id);
  Object.assign(s.panel,{instance:'current',session:s});
  const button={...base,commandName:undefined,customId:'k7:current:album',
    isMessageComponent:()=>true,isModalSubmit:()=>false,showModal:m=>m};
  const modal=await handleCommand(button);
  assert.equal(modal.custom_id,'k7:current:submit:album');
  assert.equal(modal.title,'Add album');
  assert.equal(modal.components[0].components[0].value,undefined);
  const reply=await handleCommand({...button,customId:modal.custom_id,isModalSubmit:()=>true,isMessageComponent:()=>false,
    fields:{getTextInputValue:()=>query},deferReply:async()=>{},editReply:m=>m});
  assert.match(reply,/Revengeseekerz.*12 tracks/);
  assert.deepEqual(queue.splice(0).map(t=>t.title),titles);
  assert.ok(requests.every(host=>host.startsWith('itunes.apple.com/')||host.startsWith('api.deezer.com/')));
  assert.equal(pick.mock.callCount(),0);
});

test('Discord /play sends typed and pasted provider selections through the shared queue',async t=>{
  const {sessions,handleCommand}=await offlineBot(t);
  const {ChannelType}=await import('discord.js');
  const {provider}=await import('../dist/provider.js');
  const channel={type:ChannelType.GuildVoice,id:'voice'};
  const guild={id:'ytm',available:true,voiceStates:{cache:new Map([['me',{channel,channelId:'voice'}]])}};
  const queue=[];
  sessions.set(guild.id,{channelId:channel.id,queue,current:{name:'Current'},
    panel:{channel:{id:'text'},follow(){},show(){},bump(){}},
    playLabel:()=> 'Queued',enqueueMany:items=>queue.push(...items)});
  const song={kind:'track',key:'abcdefghijk',video:'abcdefghijk',name:'Original'};
  const calls=t.mock.method(provider,'call',async r=>{
    if(r.op!=='get')return [song];
    return r.item.trim?{...song,start:15,end:90,key:song.key+'@15-90'}:song;
  });
  const values={type:'track',query:'sample'};
  const base={guild,guildId:guild.id,user:{id:'me'},channel:{id:'text'},channelId:'text',commandName:'play',
    options:{getString:n=>values[n]||null,getFocused:()=>({name:'query',value:values.query})},
    isAutocomplete:()=>false,isChatInputCommand:()=>true,deferReply:async()=>{},editReply:m=>m};
  const [choice]=await handleCommand({...base,isAutocomplete:()=>true,respond:c=>c});
  values.query=choice.value;
  assert.match(await handleCommand(base),/Original/);
  assert.equal(queue.shift().ytm.item.key,song.key);
  delete values.type;
  values.query='https://youtu.be/abcdefghijk @15-90';
  assert.match(await handleCommand({...base,commandName:'play'}),/Original/);
  assert.deepEqual(queue.shift().window,{start:15,end:90});
  // A full video takes a different path from a cut, including after autocomplete.
  t.mock.method(globalThis,'fetch',async()=>Response.json({title:'Original',author_name:'Artist'}));
  values.query='https://youtu.be/abcdefghijk';
  base.options.getFocused=full=>full?{name:'query',value:values.query}:values.query;
  const [link]=await handleCommand({...base,isAutocomplete:()=>true,respond:c=>c});
  assert.equal(link.value,'https://www.youtube.com/watch?v=abcdefghijk');
  for(const url of [link.value,'https://music.youtube.com/watch?v=abcdefghijk']){
    values.query=url;
    assert.match(await handleCommand(base),/Original/);
    const track=queue.shift();
    assert.equal(track.ytm.item.key,song.key);
    assert.equal(track.window,undefined);
  }
  assert.equal(calls.mock.callCount(),4);
  calls.mock.mockImplementation(async()=>{throw Error('offline')});
  sessions.get(guild.id).describe=Object.assign;
  values.query='ytmusic_free://track/abcdefghijk';
  assert.match(await handleCommand(base),/Original/);
  assert.equal(queue.shift().externalUrl,'https://music.youtube.com/watch?v=abcdefghijk');
});

test('after idle, typing in voice starts the anonymous worker once without delaying autocomplete',async t=>{
  const {handleCommand,sessions}=await offlineBot(t);
  const {ChannelType}=await import('discord.js');
  const {provider}=await import('../dist/provider.js');
  const previous=process.env.K7_YTM_WARM;
  const ready=Promise.withResolvers();
  const call=t.mock.method(provider,'call',args=>{
    assert.deepEqual(args,{op:'ready'});
    provider.child={};
    return ready.promise;
  });
  t.after(()=>{
    if(previous===undefined)delete process.env.K7_YTM_WARM;
    else process.env.K7_YTM_WARM=previous;
    provider.child=undefined;
    ready.resolve('offline');
  });
  const room={id:'voice',type:ChannelType.GuildVoice};
  const guild={id:'idle-room',available:true,voiceStates:{cache:new Map()}};
  const i={guild,guildId:guild.id,user:{id:'me'},commandName:'play',options:{getString:()=>null,getFocused:()=> 'x'},
    isAutocomplete:()=>true,isChatInputCommand:()=>false,respond:c=>c};
  process.env.K7_YTM_WARM='1';
  await handleCommand(i);
  guild.voiceStates.cache.set('me',{channel:room,channelId:room.id});
  await handleCommand({...i,commandName:'pause',isAutocomplete:()=>false});
  sessions.set(guild.id,{channelId:'another'});
  await handleCommand(i);
  assert.equal(call.mock.callCount(),0);
  sessions.clear();
  assert.equal((await handleCommand(i))[0].value,'x');
  await handleCommand(i);
  assert.equal(call.mock.callCount(),1);
});

test('migration removes both standalone commands and leaves context menus in place',async()=>{
  let entries=[{name:'ytm',type:1,id:'a'},{name:'ytm-library',type:1,id:'b'},{name:'ytm',type:2,id:'c'}];
  const app={id:'test',client:{rest:{get:async()=>structuredClone(entries)}},commands:{
    delete:async id=>{entries=entries.filter(e=>e.id!==id);}
  }};
  assert.equal(await syncCommands(app,[]),2);
  assert.deepEqual(entries.map(c=>c.id),['c']);
  assert.equal(await syncCommands(app,[]),0);
});

test('plain /play, /album and /playlist use the provider after a native miss without a mode',async t=>{
  const {sessions,handleCommand}=await offlineBot(t);
  const {ChannelType}=await import('discord.js');
  const {provider}=await import('../dist/provider.js');
  const {PublicAudio}=await import('../dist/external.js');
  const {Readable}=await import('node:stream');
  const {text}=await import('node:stream/consumers');
  const channel={type:ChannelType.GuildVoice,id:'voice'};
  const guild={id:'mixed',available:true,voiceStates:{cache:new Map([['me',{channel,channelId:'voice'}]])}};
  const queue=[];
  sessions.set(guild.id,{channelId:channel.id,queue,current:{name:'Current'},
    panel:{channel:{id:'text'},follow(){},show(){},bump(){}},
    playLabel:()=> 'Queued',enqueueMany:items=>queue.push(...items)});
  const entry={id:193572,title:'Reference',artist:{name:'Demo'},duration:127};
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    if(url.pathname==='/track/193572')return Response.json(entry);
    if(url.pathname==='/album/994433')return Response.json({title:'Test',artist:entry.artist,nb_tracks:1,tracks:{data:[entry]}});
    return Response.json({contents:[]});
  });
  const row={kind:'track',key:'abcdefghijk',video:'abcdefghijk',name:'Demo — Reference',artist:'Demo',title:'Reference',duration:127};
  t.mock.method(PublicAudio.prototype,'recordings',async()=>[]);
  t.mock.method(provider,'call',async r=>r.op==='get'?{kind:'playlist',key:'PLabc',name:'List'}:[row]);
  const streams=t.mock.method(provider,'stream',(_,r)=>Readable.from([r.video]));
  for(const [commandName,value] of [['play','https://www.deezer.com/track/193572'],
    ['album','https://www.deezer.com/album/994433'],['playlist','https://music.youtube.com/playlist?list=PLabc']]){
    const message=await handleCommand({guild,guildId:guild.id,user:{id:'me'},channel:{id:'text'},channelId:'text',
      commandName,options:{getString:n=>n===(commandName==='playlist'?'link':'query')?value:null},
      isAutocomplete:()=>false,isChatInputCommand:()=>true,deferReply:async()=>{},editReply:m=>m});
    assert.match(message,/Reference/);
    const track=queue.shift();
    assert.equal(await text(track.openSource(t.signal)),'abcdefghijk');
  }
  assert.equal(streams.mock.callCount(),3);
});
