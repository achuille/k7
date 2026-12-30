import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick,setTimeout as wait} from 'node:timers/promises';
import {catalogSong,collectionRequest,identifyExternalLink,pageTitle,resolveCollection} from '../dist/collections.js';
import {searchCatalog} from '../dist/catalog-search.js';
import {autocomplete} from '../dist/suggestions.js';
import {fetchJson} from '../dist/metadata.js';

const artist={name:'North River'};
const album={id:2145,title:'Some Record',nb_tracks:2,record_type:'album',artist};
const song={id:33435,artist,title:'First',duration:240};
const details={...album,tracks:{data:[song,{...song,id:33436,title:'Second'}]}};
const address=id=>'https://www.deezer.com/album/'+id;
const track=identifyExternalLink('https://www.deezer.com/track/33435');

test('JSON metadata counts decoded bytes and cancels oversized responses with a false length',async t=>{
  let cancelled=0,reads=0;
  const chunk=Buffer.alloc(1024*1024,65);
  t.mock.method(globalThis,'fetch',async()=>new Response(new ReadableStream({
    pull(c){if(++reads>20)c.close();else c.enqueue(chunk)},
    cancel(){cancelled++}
  }),{headers:{'content-type':'application/json','content-length':'32'}}));
  await assert.rejects(fetchJson('https://example.invalid/',t.signal),/too large/);
  assert.equal(cancelled,1);
  assert.ok(reads<=14);
});

test('JSON metadata accepts a UTF-8 BOM and characters split over multiple chunks',async t=>{
  const data={title:'À fond 🐈',artist:'夜'};
  const raw=Buffer.from('\ufeff'+JSON.stringify(data));
  t.mock.method(globalThis,'fetch',async()=>new Response(new ReadableStream({
    start(c){for(const byte of raw)c.enqueue(Uint8Array.of(byte));c.close()}
  })));
  assert.deepEqual(await fetchJson('https://example.invalid/',t.signal),data);
});

test('a burst of requests for the same album, song or caption only loads each once',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    calls.push(u.pathname);
    await tick();
    switch(u.pathname){
      case '/album/2145':return Response.json(details);
      case '/track/33435':return Response.json(song);
      case '/oembed':return Response.json({title:song.title,author_name:artist.name});
      default:assert.fail('unexpected metadata request');
    }
  });
  const burst=fn=>Promise.all(Array.from({length:20},fn));
  const albums=await burst(()=>resolveCollection(collectionRequest(address(2145))));
  const singles=await burst(()=>catalogSong(track));
  const caption=identifyExternalLink('https://music.youtube.com/watch?v=abcdefghijk');
  const captions=await burst(()=>pageTitle(caption));
  assert.ok(albums.every(a=>a.tracks.length===2));
  assert.ok(singles.every(s=>s.title===song.title));
  assert.ok(captions.every(c=>c.title===song.title));
  singles[0].name='changed';
  assert.notEqual(singles[1].name,'changed');
  assert.notEqual((await catalogSong(track)).name,'changed');
  assert.equal((await pageTitle(caption)).title,song.title);
  assert.deepEqual(calls,['/album/2145','/track/33435','/oembed']);
});

test('a quick suggestion and a full search share only the common catalog requests',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    const q=u.searchParams.get('q')??u.searchParams.get('term');
    calls.push(q);
    await tick();
    return Response.json({data:q==='North River'?[album]:[],results:[]});
  });
  const query='North River Some';
  const [quick,full]=await Promise.all([true,false].map(flag=>searchCatalog('album',query,t.signal,false,flag)));
  assert.deepEqual(quick,[]);
  assert.equal(full[0].title,album.title);
  assert.equal(calls.filter(q=>q===query).length,2);
  assert.equal(calls.length,4);
});

test('only the last listener cancels an empty catalog search, including on an immediate retry',async t=>{
  const signals=[], late=Promise.withResolvers();
  t.mock.method(globalThis,'fetch',async (_, {signal})=>{
    const old=signals.push(signal)<=2;
    if(old)await late.promise;
    return Response.json({data:[{...album,title:'Landing',id:old?2101:2102}],results:[]});
  });
  const find=signal=>searchCatalog('album','North River Landing',signal);
  const a=new AbortController(), b=new AbortController();
  const pending=[find(a.signal),find(b.signal)];
  await tick();
  a.abort();
  assert.deepEqual(signals.map(s=>s.aborted),[false,false]);
  b.abort();
  const retry=find(t.signal);
  await tick();
  late.resolve();
  await Promise.all(pending);
  assert.equal((await retry)[0].url,address(2102));
  assert.deepEqual(signals.map(s=>s.aborted),[true,true,false,false]);
});

test('leaving a shared lookup releases just that listener and the last cancellation frees its slot',async t=>{
  const pending=[];
  t.mock.method(globalThis,'fetch',async (url,{signal})=>{
    const gate=Promise.withResolvers();
    pending.push({signal,gate});
    return gate.promise;
  });
  const get=(id,c)=>resolveCollection(collectionRequest(address(id)),c.signal);
  const first=new AbortController(), second=new AbortController();
  const skip=get(2146,first), keep=get(2146,second);
  await tick();
  const stopped=assert.rejects(skip,{name:'AbortError'});
  first.abort();
  await tick();
  assert.equal(pending.length,1);
  assert.equal(pending[0].signal.aborted,false);
  pending[0].gate.resolve(Response.json({...details,id:2146}));
  await stopped;
  assert.equal((await keep).tracks.length,2);
  const last=new AbortController();
  const cancelled=assert.rejects(get(2147,last),{name:'AbortError'});
  await tick();
  last.abort();
  await cancelled;
  assert.ok(pending[1].signal.aborted);
  const retry=get(2147,second);
  await tick();
  assert.equal(pending.length,3);
  pending[2].gate.resolve(Response.json({...details,id:2147}));
  assert.equal((await retry).tracks.length,2);
  pending[1].gate.resolve(Response.json({...details,id:2147,title:'stale'}));
  await tick();
  assert.equal((await get(2147,second)).name,album.title);
});

test('a failed shared lookup never poisons the next request',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{
    ++calls;
    await tick();
    return calls===1?new Response(null,{status:503}):Response.json({...details,id:2148});
  });
  const request=collectionRequest(address(2148));
  const failed=await Promise.allSettled([resolveCollection(request),resolveCollection(request)]);
  assert.ok(failed.every(r=>r.status==='rejected'));
  assert.equal((await resolveCollection(request)).tracks.length,2);
  assert.equal(calls,2);
});

test('partial track lists retry in ten seconds while complete albums remain warm',async t=>{
  let now=performance.now(),calls=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.method(globalThis,'fetch',async()=>{
    const data=++calls===1?[song]:details.tracks.data;
    return Response.json({...details,id:54551,tracks:{data}});
  });
  const request=collectionRequest(address(54551));
  const count=async delta=>{
    now+=delta;
    await wait(5); // Release the LRU clock's single-tick snapshot.
    return (await resolveCollection(request,t.signal)).tracks.length;
  };
  assert.equal(await count(0),1);
  assert.equal(await count(9900),1);
  assert.equal(calls,1);
  assert.equal(await count(200),2);
  assert.equal(await count(89000),2);
  assert.equal(calls,2);
  assert.equal(await count(1200),2);
  assert.equal(calls,3);
});

test('malformed album fallback data never leaves a rejected job in the shared catalog',async t=>{
  let online=false,bandcamp=0;
  t.mock.method(globalThis,'fetch',async input=>{
    if(new URL(input).hostname==='bandcamp.com'){
      bandcamp++;
      return Response.json({auto:{results:[
        {name:987,band_name:'K7',type:'a',item_url_path:'https://k7.bandcamp.com/album/something'}
      ]}});
    }
    return Response.json({data:online?[{title:'Something',id:1651,artist:{name:'K7'},record_type:'album'}]:[],results:[]});
  });
  const search=()=>searchCatalog('album','K7 Something',AbortSignal.timeout(600),true);
  assert.deepEqual(await search(),[]);
  assert.equal(bandcamp,1);
  online=true;
  assert.equal((await search())[0]?.title,'Something');
});

test('a late store can improve the cache without changing an artist list already shown',async t=>{
  const late=Promise.withResolvers();
  t.mock.method(globalThis,'fetch',async input=>new URL(input).hostname==='itunes.apple.com'
    ?late.promise:Response.json({data:[{name:'Isolated Artist Tribute',id:22767}]}));
  const term='Isolated Artist';
  const shown=await searchCatalog('artist',term,t.signal);
  assert.deepEqual(shown.map(t=>t.artist),['Isolated Artist Tribute']);
  late.resolve(Response.json({results:[{artistName:term,artistId:58201}]}));
  const fresh=await searchCatalog('artist',term,t.signal,true);
  assert.equal(fresh[0].artist,term);
  assert.equal(fresh.length,2);
  assert.deepEqual(shown.map(t=>t.artist),['Isolated Artist Tribute']);
});

function partialAlbum(t,id,alternate,delay=0){
  const name='Coast '+id;
  const record={collectionId:id,artistName:artist.name,collectionName:name,trackCount:3};
  const release={...album,id:id+1,title:name,nb_tracks:3};
  const first=[1,3].map(n=>({kind:'song',trackNumber:n,trackId:id*10+n,artistName:artist.name,
    trackName:'Part '+n,trackTimeMillis:190000,trackCount:3}));
  const full=[1,2,3].map(n=>({id:id*10+n,title:'Part '+n,artist,duration:190}));
  t.mock.method(globalThis,'fetch',async (input,params)=>{
    const u=new URL(input);
    if(u.pathname==='/search')return Response.json({results:[record]});
    if(u.pathname==='/search/album'){
      if(delay)await wait(delay);
      return Response.json({data:[release]});
    }
    if(u.pathname==='/lookup')return Response.json({results:[record,...first]});
    assert.equal(u.pathname,'/album/'+release.id);
    return alternate({...release,tracks:{data:full}},params.signal);
  });
  return artist.name+' '+name;
}

test('a short album listing can recover the complete ordered edition from a known peer',async t=>{
  let requests=0;
  const q=partialAlbum(t,8910,record=>{requests++;return Response.json(record)});
  const [hit]=await searchCatalog('album',q,t.signal,true);
  const direct=collectionRequest(hit.url);
  const typed=collectionRequest('album '+q);
  const lists=await Promise.all([direct,typed,direct].map(r=>resolveCollection(r,t.signal)));
  for(const list of lists){
    assert.deepEqual(list.tracks.map(t=>t.title),['Part 1','Part 2','Part 3']);
    assert.equal(list.url,address(8911));
  }
  assert.equal(requests,1);
});

test('a late match from the second catalog can still repair a partial album',async t=>{
  const q=partialAlbum(t,8952,record=>Response.json(record),220);
  const result=await resolveCollection(collectionRequest('album '+q),t.signal);
  assert.deepEqual(result.tracks.map(t=>t.title),['Part 1','Part 2','Part 3']);
  assert.equal(result.url,address(8953));
});

test('clicking the first suggestion can use the second catalog already in flight',async t=>{
  const q=partialAlbum(t,8958,record=>Response.json(record),220);
  const [hit]=await searchCatalog('album',q,t.signal,false,true);
  const result=await resolveCollection(collectionRequest(hit.url),t.signal);
  assert.equal(result.tracks.length,3);
  assert.equal(result.url,address(8959));
});

test('a completed two-store suggestion can serve the same full album search',async t=>{
  const q='Winding Lake Sea Green';
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({
    results:[],data:[{...album,id:8956,title:'Sea Green',artist:{name:'Winding Lake'}}]
  }));
  const quick=await searchCatalog('album',q,t.signal,true,true);
  assert.equal(quick[0].url,address(8956));
  assert.deepEqual(await searchCatalog('album',q,t.signal,true),quick);
  assert.equal(fetch.mock.callCount(),2);
});

for(const [id,problem] of ['order','duration','artist','edition','incomplete','unavailable'].entries()){
  test('a partial listing survives a peer with a different or unusable result – '+problem,async t=>{
    let attempts=0;
    const q=partialAlbum(t,8920+id*2,record=>{
      attempts++;
      const {data}=record.tracks;
      if(problem==='order')data.reverse();
      if(problem==='duration')data[2].duration=280;
      if(problem==='artist')data[0].artist={name:'Someone Else'};
      if(problem==='edition')record.title+=' Live';
      if(problem==='incomplete')data.pop();
      if(problem==='unavailable')throw Error('offline');
      return Response.json(record);
    });
    const list=await resolveCollection(collectionRequest('album '+q),t.signal);
    assert.equal(attempts,1);
    assert.deepEqual(list.tracks.map(t=>t.title),['Part 1','Part 3']);
    assert.equal(list.total,3);
  });
}

test('cancellation while checking a partial album never submits a stale listing',async t=>{
  const c=new AbortController();
  const q=partialAlbum(t,8942,()=>{
    c.abort();
    return new Promise(()=>{});
  });
  await assert.rejects(resolveCollection(collectionRequest('album '+q),c.signal),{name:'AbortError'});
});

test('a provider rejecting during immediate cancellation is always observed',async t=>{
  t.mock.method(globalThis,'fetch',async()=>{throw Error('offline')});
  const c=new AbortController();
  const cancelled=assert.rejects(resolveCollection(collectionRequest(address(2149)),c.signal),{name:'AbortError'});
  c.abort();
  await cancelled;
  await tick();
});

test('a same-turn retry after the last listener leaves never inherits a hung request',async t=>{
  const c=new AbortController(),first=Promise.withResolvers();
  const signals=[];
  t.mock.method(globalThis,'fetch',async (url,{signal})=>{
    signals.push(signal);
    if(signals.length===1)return first.promise;
    return Response.json({...details,id:2150});
  });
  const request=collectionRequest(address(2150));
  const abandoned=assert.rejects(resolveCollection(request,c.signal),{name:'AbortError'});
  await tick();
  c.abort();
  const retry=resolveCollection(request,t.signal);
  await tick();
  first.resolve(Response.json({...details,id:2150,title:'Old result'}));
  await abandoned;
  assert.equal((await retry).name,album.title);
  assert.equal(signals.length,2);
  assert.ok(signals[0].aborted);
});

for(const command of ['album','artist']){
  test(command+' autocomplete answers every keystroke but searches only the final text',async t=>{
    const calls=[],responses=[];
    t.mock.method(globalThis,'fetch',async input=>{
      const u=new URL(input);
      calls.push(u.searchParams.get('term')??u.searchParams.get('q'));
      return Response.json({data:[{...album,artist:{name:'Bright Coast'},name:'Bright Coast'}],results:[]});
    });
    const ctx={commandName:command,user:{id:'typing'},guildId:'test',respond:hits=>responses.push(hits)};
    const work=[];
    for (const q of ['B','Br','Bri','Bright','Bright Co','Bright Coast']){
      work.push(autocomplete(ctx,command+' '+q,false));
      await tick();
    }
    await Promise.all(work);
    assert.deepEqual(calls,['Bright Coast','Bright Coast']);
    assert.equal(responses.length,work.length);
    assert.equal(responses.filter(hits=>hits.length).length,1);
    assert.match(responses.at(-1)[0].name,/Bright Coast/);
  });
}
