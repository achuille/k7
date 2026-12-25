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
  return offline = {sessions,handleCommand};
}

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
  const album={id:722106551,title:'Revengeseekerz',artist:{name:'Jane Remover'}};
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    if(u.hostname==='itunes.apple.com') return Response.json({results:[]});
    if(u.pathname==='/search/album') return Response.json({data:[album]});
    assert.equal(u.pathname,'/album/722106551');
    const data=['TWICE REMOVED','Psychoboost'].map((title,i)=>({title,artist:album.artist,id:21+i,duration:239}));
    return Response.json({...album,tracks:{data},nb_tracks:data.length});
  });
  const query='jane remover revenge';
  const base={guild,guildId:guild.id,user:{id:'me'},channel:{id:'text'},channelId:'text',commandName:'album'};
  const [choice]=await handleCommand({...base,isAutocomplete:()=>true,options:{getFocused:()=>query},respond:c=>c});
  assert.equal(choice.name,'Revengeseekerz — Jane Remover');
  for(const value of [choice.value,query]){
    const reply=await handleCommand({...base,isAutocomplete:()=>false,isChatInputCommand:()=>true,
      options:{getString:name=>name==='query'?value:null},deferReply:async()=>{},editReply:m=>m});
    assert.match(reply,/Revengeseekerz.*2 tracks/);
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
  assert.equal(calls.mock.callCount(),2);
});

test('diagnostic stays private to the listener and never discloses a private URL or error',async t=>{
  const {sessions,handleCommand}=await offlineBot(t);
  const {ChannelType,MessageFlags}=await import('discord.js');
  const channel={type:ChannelType.GuildVoice,id:'voice'};
  const guild={id:'stats',available:true,voiceStates:{cache:new Map([['me',{channel,channelId:'voice'}]])}};
  const base={guild,guildId:guild.id,user:{id:'me'},channel:{id:'text'},channelId:'text',commandName:'diagnostic',
    isAutocomplete:()=>false,isChatInputCommand:()=>true,reply:m=>m};
  const session={channelId:'voice',connection:{state:{status:'ready'}},player:{state:{status:'idle'}},
    stats:{finished:4,recovered:2,failed:3,skipped:1,stalls:2,disconnects:1,lookupFailures:1},
    panel:{follow:()=>assert.fail('do not move the public panel')},
    queue:[{batch:{held:true},name:'private',issue:{reason:'Incomplete audio',url:'https://private.example'}}]};
  sessions.set(guild.id,session);
  const payload=await handleCommand(base);
  assert.equal(payload.flags,MessageFlags.Ephemeral);
  assert.match(payload.content,/4 finished/);
  assert.match(payload.content,/2 recovered/);
  assert.match(payload.content,/1 on hold/);
  assert.doesNotMatch(payload.content,/private/);
  assert.deepEqual(payload.files,[]);
  const option=commands.get('diagnostic').options[0];
  assert.equal(option.name,'albums');
  assert.ok(!option.required);
  base.options={getBoolean:name=>name==='albums'};
  session.albumLog={report:user=>user==='me'?'{"albums":[]}':undefined};
  const report=await handleCommand(base);
  assert.equal(report.flags,MessageFlags.Ephemeral);
  assert.equal(report.files[0].name,'k7-albums.json');
  assert.deepEqual(JSON.parse(report.files[0].attachment.toString()),{albums:[]});
  channel.id='other';
  const denied=await handleCommand(base);
  assert.deepEqual(denied.files,[]);
  assert.equal(denied.flags,MessageFlags.Ephemeral);
  assert.match(denied.content,/voice channel/);
  assert.doesNotMatch(denied.content,/finished/);
});
