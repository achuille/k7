import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {autocomplete,exactChoice,suggestedAlbum} from '../dist/suggestions.js';
import {complete} from '../dist/requests.js';

const listener = (commandName='album',guildId='room') => ({commandName,guildId,user:{id:'me'},respond:rows=>rows});
const album = {id:101,artist:{name:'Studio'},title:'Rivière',nb_tracks:4,record_type:'album'};
const response = () => Response.json({results:[],data:[album]});

test('only an outstanding interaction retains its 2.3 second deadline',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const i=listener(), started=Promise.withResolvers();
  const fast=await complete(i,null,signal=>signal);
  const stalled=complete(i,null,signal=>{
    started.resolve(signal);
    return new Promise(()=>{});
  });
  const slow=await started.promise;
  t.mock.timers.tick(2299);
  assert.equal(slow.aborted,false);
  t.mock.timers.tick(1);
  assert.deepEqual(await stalled,[]);
  assert.equal(slow.aborted,true);
  assert.equal(fast.aborted,false);
});

test('a known release answers on the next turn without a second typing delay or network call',async t=>{
  const fetch = t.mock.method(globalThis,'fetch',async()=>response());
  const i = listener();
  const [first] = await autocomplete(i,'album Studio Rivière',false);
  assert.equal(first.value,'https://www.deezer.com/album/101');
  let done = false;
  const again = autocomplete(i,'album studio riviere',false).then(rows=>{done=true;return rows});
  await tick();
  await tick();
  const immediate = done;
  assert.deepEqual((await again)[0],first);
  assert.equal(immediate,true);
  assert.equal(fetch.mock.callCount(),2);
});

test('a fresh input releases a stalled autocomplete without losing its new selection',async t=>{
  const started = Promise.withResolvers(), slow = Promise.withResolvers();
  const replies = [];
  const i = {...listener(),respond:rows=>replies.push(rows)};
  t.mock.method(globalThis,'fetch',async input=>{
    if (decodeURIComponent(String(input)).includes('Waiting')) {
      started.resolve();
      await slow.promise;
    }
    return response();
  });
  const first = autocomplete(i,'album Waiting Room',false);
  await started.promise;
  const second = autocomplete(i,'album Rivière Studio',false);
  await tick();
  await tick();
  const released = replies.length;
  slow.resolve();
  await Promise.all([first,second]);
  assert.equal(released,1);
  assert.equal(replies.length,2);
  assert.deepEqual(replies[0],[]);
  assert.equal(suggestedAlbum(i,'album Rivière Studio'),replies[1][0].value);
  assert.equal(suggestedAlbum(listener('album','other'),'album Rivière Studio'),undefined);
});

test('an empty mixed result is retried immediately after a provider recovers',async t=>{
  let online = false;
  t.mock.method(globalThis,'fetch',async input=>{
    const url = new URL(input);
    const data = online && url.pathname==='/search/track'
      ? [{artist:{name:'Studio'},title:'Zephyr',id:111,duration:234}] : [];
    return Response.json({results:[],data});
  });
  assert.equal(await exactChoice('Studio Zephyr'),undefined);
  online = true;
  assert.equal(await exactChoice('Studio Zephyr'),'https://www.deezer.com/track/111');
});

test('one listener switching slash commands keeps the first result of each prompt',async t=>{
  const albumRequest=listener('album','prompts'), playRequest=listener('play','prompts');
  t.mock.method(globalThis,'fetch',async()=>response());
  const query='album Studio Rivière';
  const [picked]=await autocomplete(albumRequest,query,false);
  assert.equal(suggestedAlbum(playRequest,query),undefined);
  await autocomplete(playRequest,'x',false);
  assert.equal(suggestedAlbum(albumRequest,query),picked.value);
  await autocomplete(albumRequest,'album x',false);
  assert.equal(suggestedAlbum(albumRequest,query),undefined);
});

test('fast catalog replies leave no delayed fallback timers running',async t=>{
  const timers=()=>process.getActiveResourcesInfo().filter(type=>type==='Timeout').length;
  const before=timers();
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    const query=url.searchParams.get('q');
    const data=query?[{id:210,artist:{name:'Studio'},title:query.slice(7),duration:181}]:[];
    return Response.json({data,results:[]});
  });
  for (let n=0;n<12;n++)
    assert.equal(await exactChoice('Studio Number '+n),'https://www.deezer.com/track/210');
  assert.ok(timers()<=before);
});
