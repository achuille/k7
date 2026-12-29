import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {setImmediate as tick} from 'node:timers/promises';
import {Client, Collection, Events} from 'discord.js';
import {getGlobalDispatcher, setGlobalDispatcher} from 'undici';
import {commands} from '../dist/commands.js';
import {provider} from '../dist/provider.js';
import {RecordingMemory} from '../dist/memory.js';

test('Home Assistant starts offline, keeps the registered commands and saves recording links on shutdown',async t=>{
  const original=fs.readFileSync, dispatcher=getGlobalDispatcher();
  const before=new Set(process.listeners('SIGTERM'));
  const keys=['K7_PYTHON','K7_YTM_TRIMS','K7_MEMORY','K7_YTM_WARM','MUSIC_CATALOG_FILE','DISCORD_TOKEN',
    'SOUNDCLOUD_CLIENT_ID','SOUNDCLOUD_CLIENT_SECRET'];
  const env=new Map(keys.map(k=>[k,process.env[k]]));
  delete process.env.MUSIC_CATALOG_FILE;
  t.after(async()=>{
    t.mock.restoreAll();
    syncBuiltinESMExports();
    const active=getGlobalDispatcher();
    setGlobalDispatcher(dispatcher);
    if(active!==dispatcher)await active.close();
    for(const [key,value] of env)if(value===undefined)delete process.env[key];else process.env[key]=value;
  });
  t.mock.method(fs,'readFileSync',(path,...args)=>{
    if(path==='/data/options.json')return JSON.stringify({discord_token:'offline',update_extractor:false});
    if(path==='/data/recordings.json')return '[]';
    assert.ok(!String(path).startsWith('/data/'));
    return original(path,...args);
  });
  syncBuiltinESMExports();
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:204}));
  const login=t.mock.method(Client.prototype,'login',async()=>{});
  const save=t.mock.method(RecordingMemory.prototype,'save',()=>{});
  const call=t.mock.method(provider,'call',async()=> '1.7.1');
  const close=t.mock.method(provider,'close');
  const create=t.mock.fn();
  const log=t.mock.method(console,'log',()=>{});
  await import('../dist/ha.js');
  const {client,sessions}=await import('../dist/bot.js');
  t.after(()=>client.destroy());
  assert.equal(login.mock.callCount(),1);
  assert.equal(login.mock.calls[0].arguments[0],'offline');
  assert.equal(process.env.DISCORD_TOKEN,undefined);
  assert.equal(process.env.K7_PYTHON,'/opt/k7-venv/bin/python');
  assert.equal(process.env.K7_YTM_TRIMS,'/data/ytmusic-cuts.sqlite');
  assert.equal(process.env.K7_MEMORY,'/data/recordings.json');
  assert.equal(fetch.mock.callCount(),4);
  for(const {arguments:[url,options]} of fetch.mock.calls){
    assert.match(url,/^https:\/\/(music|www)\.youtube\.com\/generate_204$/);
    assert.equal(options.redirect,'error');
  }
  const emojis=new Collection(Array.from({length:19},(_,id)=>[id,{name:'k7_'+id}]));
  emojis.set(20,{name:'another_application_icon'});
  client.emit(Events.ClientReady,{guilds:{cache:new Map([['a',{}],['b',{}]])},
    application:{id:'offline',commands:{create},emojis:{fetch:async()=>emojis},
      client:{rest:{get:async()=>[...commands.values()]}}}});
  await tick();
  assert.ok(log.mock.calls.some(c=>c.arguments[0]==='K7 icons' && c.arguments[1]===19));
  assert.equal(create.mock.callCount(),0);
  assert.deepEqual(call.mock.calls.map(c=>c.arguments[0]),[{op:'ready'}]);
  const [shutdown]=process.listeners('SIGTERM').filter(fn=>!before.has(fn));
  assert.ok(shutdown);
  for(const signal of ['SIGINT','SIGTERM'])process.off(signal,shutdown);
  const leave=t.mock.fn();
  sessions.set('a',{close:leave});
  sessions.set('b',{close:leave});
  shutdown();
  assert.equal(leave.mock.callCount(),2);
  assert.equal(close.mock.callCount(),1);
  assert.equal(save.mock.callCount(),1);
});
