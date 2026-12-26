import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {ChannelType, MessageFlags} from 'discord.js';
import {attachPlayer} from '../dist/player.js';
import {MusicSession} from '../dist/session.js';
import {VoicePanel} from '../dist/panel.js';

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
