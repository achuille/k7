import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick,setTimeout as wait} from 'node:timers/promises';
import {autocomplete,exactChoice,suggestedAlbum} from '../dist/suggestions.js';
import {collectionRequest,resolveCollection} from '../dist/collections.js';
import {complete} from '../dist/requests.js';

const listener = (commandName='album',guildId='room') => ({commandName,guildId,user:{id:'me'},respond:rows=>rows});
const album = {id:101,artist:{name:'Studio'},title:'Rivière',release_date:'1997-09-11',nb_tracks:4,record_type:'album'};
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

test('a missing release date does not cause repeated failed lookups or hide the count',async t=>{
  const partial={...album,id:309,title:'Unknown',release_date:null};
  const fetch=t.mock.method(globalThis,'fetch',async input=>{
    if(new URL(input).pathname==='/album/309')return new Response(null,{status:503});
    return Response.json({results:[],data:[partial]});
  });
  const i=listener();
  for(let n=0;n<2;n++){
    const [hit]=await autocomplete(i,'album Studio Unknown',false);
    assert.equal(hit.name,'Unknown — Studio  [4 tracks]');
  }
  assert.equal(fetch.mock.callCount(),3);
});

test('pasting an album into play or album shows the same release details',async t=>{
  const url='https://www.deezer.com/album/332';
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({...album,id:332,
    tracks:{data:[{id:1,title:'First',artist:album.artist,duration:123}]}}));
  for (const cmd of ['play','album']){
    const [choice]=await autocomplete(listener(cmd),cmd==='play'?url:'album '+url,false);
    assert.deepEqual(choice,{name:'Album · Rivière — Studio  [1997 · 4 tracks]',value:url});
  }
  assert.equal(fetch.mock.callCount(),1);
});

test('a slower artist page fills the Bandcamp year and count once for both commands',async t=>{
  const url='https://johnoestmannmusic.bandcamp.com/album/disk-drive-ambient';
  const query='John Oestmann Disk Drive Ambient', artist='John Oestmann Music R+D', title='Disk Drive Ambient';
  let pages=0;
  t.mock.method(globalThis,'fetch',async(input,{signal})=>{
    if(new URL(input).hostname==='bandcamp.com')
      return Response.json({auto:{results:[{type:'a',name:title,band_name:artist,item_url_path:url}]}});
    if(String(input)!==url)return Response.json({data:[],results:[]});
    pages++;
    await wait(410,null,{signal});
    const data={artist,current:{title,release_date:'01 Jun 2026 00:00:00 GMT'},
      trackinfo:['DDA01','DDA02','DDA03','goals.txt'].map((title,i)=>({title,title_link:'/track/'+i}))};
    return new Response(`<div data-tralbum="${JSON.stringify(data).replaceAll('"','&quot;')}">`);
  });
  const [picked]=await autocomplete(listener(),'album '+query);
  assert.deepEqual(picked,{name:title+' — '+artist+'  [2026 · 4 tracks]',value:url});
  const [mixed]=await autocomplete(listener('play'),query);
  assert.deepEqual(mixed,{...picked,name:'Album · '+picked.name});
  assert.equal(await exactChoice(query,t.signal),url);
  assert.equal((await resolveCollection(collectionRequest(url),t.signal)).total,4);
  assert.equal(pages,1);
});

test('refining an album keeps only the matching preview and reuses it on submit',async t=>{
  const ready=Promise.withResolvers(), release=Promise.withResolvers(), calls=[];
  const artist={name:'Paper Planes'};
  const rows=['Solar','Summer'].map((title,i)=>({artist,title,id:610+i,nb_tracks:1,record_type:'album'}));
  t.mock.method(globalThis,'fetch',async(input,{signal})=>{
    const path=new URL(input).pathname;
    if(path.startsWith('/search'))return Response.json({results:[],data:rows});
    calls.push({path,signal});
    if(calls.length===2)ready.resolve();
    await release.promise;
    return Response.json({...rows[1],release_date:'1991-04-03',
      tracks:{data:[{id:614,title:'First',artist,duration:185}]}});
  });
  const i=listener(), query='album Paper Planes Summer';
  const old=autocomplete(i,'album Paper Planes S',false);
  await ready.promise;
  const latest=autocomplete(i,query,false);
  assert.deepEqual(await old,[]);
  assert.deepEqual(calls.map(c=>[c.path,c.signal.aborted]),[['/album/610',true],['/album/611',false]]);
  release.resolve();
  const [picked]=await latest;
  assert.equal(picked.name,'Summer — Paper Planes  [1991 · 1 track]');
  assert.equal(suggestedAlbum(i,query),picked.value);
  const album=await resolveCollection(collectionRequest(query),t.signal,picked.value);
  assert.equal(album.url,picked.value);
  assert.equal(album.tracks[0].title,'First');
  assert.equal(calls.length,2);
});

for(const command of ['album','play']){
  test('replacing a stalled /'+command+' stops both searches before any fallback',async t=>{
    const ready=Promise.withResolvers(), finish=Promise.withResolvers(), calls=[];
    t.mock.method(globalThis,'fetch',async(input,{signal})=>{
      calls.push(signal);
      if(calls.length===2)ready.resolve();
      await finish.promise;
      return Response.json({results:[],data:[]});
    });
    const i=listener(command);
    const old=autocomplete(i,(command==='album'?'album ':'')+'Long Empty Query',false);
    await ready.promise;
    const empty=autocomplete(i,'',false);
    assert.deepEqual(await old,[]);
    await empty;
    finish.resolve();
    await tick();
    assert.deepEqual(calls.map(s=>s.aborted),[true,true]);
  });
}

test('a concurrent submit keeps a shared mixed search alive after typing moves on',async t=>{
  const ready=Promise.withResolvers(), finish=Promise.withResolvers();
  const query='Sidewalk Echo', i=listener('play');
  const fetch=t.mock.method(globalThis,'fetch',async(input,{signal})=>{
    ready.resolve();
    await finish.promise;
    signal.throwIfAborted();
    return Response.json({results:[],data:[{id:662,title:'Echo',artist:{name:'Sidewalk'},duration:185}]});
  });
  const old=autocomplete(i,query,false);
  await ready.promise;
  const submit=exactChoice(query,t.signal);
  await autocomplete(i,'',false);
  assert.deepEqual(await old,[]);
  finish.resolve();
  assert.equal(await submit,'https://www.deezer.com/track/662');
  assert.equal(fetch.mock.callCount(),2);
});

test('a displayed match pays the grace period once even if the second catalog is still pending',async t=>{
  const late=Promise.withResolvers(), i=listener(), query='album Studio East';
  const release={...album,id:665,title:'East',nb_tracks:1};
  const fetch=t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    if(url.hostname==='itunes.apple.com'){
      await late.promise;
      return Response.json({results:[]});
    }
    if(url.pathname==='/search/album')return Response.json({data:[release]});
    return Response.json({...release,tracks:{data:[{id:666,title:'First',artist:album.artist,duration:185}]}});
  });
  const [picked]=await autocomplete(i,query,false);
  let loaded, repeated;
  const submit=resolveCollection(collectionRequest(query),t.signal,picked.value).then(a=>loaded=a.url);
  const again=autocomplete(i,query,false).then(([row])=>repeated=row);
  await tick();
  await tick();
  const early=[loaded,repeated];
  late.resolve();
  await Promise.all([submit,again]);
  assert.deepEqual(early,[picked.value,picked]);
  assert.equal(fetch.mock.callCount(),3);
});

test('slow first previews cannot hide cached dates later in the menu',async t=>{
  const artist={name:'Still Lake'};
  const rows=['A','B','C','River'].map((title,i)=>({artist,title,id:670+i,nb_tracks:7}));
  const pending=[];
  t.mock.method(globalThis,'fetch',async(input,{signal})=>{
    const path=new URL(input).pathname;
    if(path.startsWith('/search'))return Response.json({data:rows,results:[]});
    if(path==='/album/673')return Response.json({...rows[3],release_date:'1997-01-01',
      tracks:{data:[{id:679,title:'First',artist,duration:185}]}});
    pending.push(signal);
    return new Promise(()=>{});
  });
  const i=listener();
  const [river]=await autocomplete(i,'album Still Lake River',false);
  assert.match(river.name,/1997 · 7 tracks/);
  const choices=await autocomplete(i,'album Still Lake',false);
  assert.deepEqual(choices[3],river);
  assert.deepEqual(pending.map(s=>s.aborted),[true,true,true]);
});
