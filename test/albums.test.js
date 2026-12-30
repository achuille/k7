import assert from 'node:assert/strict';
import test from 'node:test';
import {librarySearch, resolveCollection, collectionRequest} from '../dist/collections.js';
import {autocomplete} from '../dist/suggestions.js';

function catalogs(t, rows, apple=[]){
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    if(url.hostname==='itunes.apple.com') return Response.json({results:apple});
    const data=rows.map(([name,title,nb_tracks=12,record_type='album'],i)=>({
      artist:{name},title,id:100+i,nb_tracks,record_type
    }));
    return Response.json({data});
  });
}
async function first(q,signal){
  const [hit]=await librarySearch('album',q,signal);
  return hit?.value.split('/').pop();
}

test('album intent prioritizes a full release over a single, EP, tribute and deluxe edition',async t=>{
  catalogs(t,[
    ['Aster','Origins',1,'single'],['Aster','Origins (Deluxe)'],['Aster','Origins',4,'ep'],
    ['Aster','Origins'],['Someone','Aster Origins',1,'single'],['Aster','Origins Live']
  ]);
  for(const q of ['aster','aster orig','origins aster','aster origins','origins'])
    assert.equal(await first(q,t.signal),'103',q);
  assert.equal(await first('aster origins deluxe',t.signal),'101');
  assert.equal(await first('aster origins live',t.signal),'105');
  assert.equal(await first('aster origins ep',t.signal),'102');
  assert.equal(await first('aster origins single',t.signal),'100');
});

test('acronyms, track counts, release years and numeric titles have separate meanings',async t=>{
  catalogs(t,[['Example Artist','Another Long Title 2'],['Example Artist','Another Long Title 20'],
    ['Example Artist','Another Long Title 2 (Remixes)']],[
    {artistName:'Example Artist',collectionName:'Coast',releaseDate:'2008-05-01',collectionId:61,trackCount:10},
    {artistName:'Example Artist',collectionName:'Coast',releaseDate:'2020-05-01',collectionId:62,trackCount:11}
  ]);
  for(const q of ['example artist alt 2','ALT 2 example artist','example artist another long title 2'])
    assert.equal(await first(q,t.signal),'100',q);
  assert.equal(await first('example artist coast 2020',t.signal),'62');
  assert.equal(await first('example artist coast 1995',t.signal),undefined);
  assert.equal(await first('example artist alt 3',t.signal),undefined);
});

test('a short artist and a partial title outrank a song named after the artist',async t=>{
  catalogs(t,[['Unknown','Kendrick Lamar (Good Kid)',1,'single'],
    ['Kendrick Lamar','good kid, m.A.A.d city (Deluxe)'],['Kendrick Lamar','good kid, m.A.A.d city']]);
  assert.equal(await first('kendrick good kid',t.signal),'102');
  assert.equal(await first('good kid kendrick',t.signal),'102');
});

test('a fresh album query can recover by searching the artist when the full query has no hits',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    const q=u.searchParams.get('q')||u.searchParams.get('term');
    calls.push(q);
    const rows=q==='Ocean Test'?[{id:12,title:'Gardens',artist:{name:'Ocean Test'},nb_tracks:13}]:[];
    return Response.json({data:rows,results:[]});
  });
  assert.equal(await first('Ocean Test gard',t.signal),'12');
  assert.ok(calls.length<=4);
  assert.equal(await first('Ocean Test helicopter',t.signal),undefined);
});

test('Deezer requests every page-sized album up to the queue limit, preserving repeated tracks',async t=>{
  const tracks=Array.from({length:42},(_,i)=>({id:i||1,title:String(i),artist:{name:'Example'},duration:90}));
  t.mock.method(globalThis,'fetch',async input=>{
    const limit=Number(new URL(input).searchParams.get('limit'))||25;
    return Response.json({title:'Example',nb_tracks:42,tracks:{data:tracks.slice(0,limit)}});
  });
  const result=await resolveCollection(collectionRequest('https://www.deezer.com/album/4501'));
  assert.deepEqual(result.tracks.map(t=>t.title),tracks.map(t=>t.title));
});

test('Apple song counts exclude extras and use all discs',async t=>{
  const rows=[{collectionName:'Two discs',trackCount:4},
    {kind:'music-video',trackNumber:4},...[2,1,1].map((discNumber,i)=>({kind:'song',trackNumber:i===2?2:1,discNumber,
    discCount:2,trackName:String(i),trackCount:discNumber===2?1:2,artistName:'Example',trackId:i+1}))];
  t.mock.method(globalThis,'fetch',async()=>Response.json({results:rows}));
  const result=await resolveCollection(collectionRequest('https://music.apple.com/fr/album/4455'));
  assert.equal(result.total,3);
  assert.deepEqual(result.tracks.map(t=>t.title),['1','2','0']);
});

test('a late album beats a fast single in autocomplete',async t=>{
  t.mock.method(globalThis,'fetch',async input=>{
    if(new URL(input).hostname==='itunes.apple.com')
      return Response.json({results:[{collectionId:981,artistName:'Flora',collectionName:'Sunrise - Single',trackCount:1}]});
    await new Promise(resolve=>setTimeout(resolve,150));
    return Response.json({data:[{id:912,title:'Sunrise',artist:{name:'Flora'},nb_tracks:11,record_type:'album'}]});
  });
  assert.equal(await first('flora sunri',t.signal),'912');
});

test('a typed abbreviation stays scoped to an artist and a requested edition',async t=>{
  catalogs(t,[['Alpha','Random Access Memories (Deluxe)'],['Beta','Random Access Memories'],['Alpha','Random Access Memories']]);
  assert.equal(await first('Alpha RAM deluxe',t.signal),'100');
  assert.equal(await first('Alpha RAM',t.signal),'102');
  assert.equal(await first('Gamma RAM',t.signal),undefined);
});

test('typing can reuse strong cached matches while both catalogs are slow', async t=>{
  const q='Future Echo';
  const hit={artist:{name:q},title:'Emerald',id:685,nb_tracks:13};
  t.mock.method(globalThis,'fetch',async input=>{
    const params=new URL(input).searchParams;
    if((params.get('q')||params.get('term'))!==q) return new Promise(()=>{});
    return Response.json({data:[hit],results:[]});
  });
  assert.equal(await first(q,t.signal),'685');
  assert.equal(await first(q+' Emerald',AbortSignal.timeout(250)),'685');
});

test('a fast deluxe reissue cannot displace the exact album already found while typing',async t=>{
  const artist='Moon Bay', term=artist+' Coast', late=Promise.withResolvers();
  const base={artistName:artist,collectionName:'Coast',collectionId:690,trackCount:10,releaseDate:'2003-01-01'};
  const deluxe={artist:{name:artist},title:'Coast (Deluxe)',id:691,nb_tracks:15,release_date:'2020-01-01'};
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    if(url.searchParams.get('term')===term)await late.promise;
    return Response.json({data:[deluxe],results:[base]});
  });
  assert.equal(await first(artist+' Coas',t.signal),'690');
  try{
    const choices=await librarySearch('album',term,t.signal);
    assert.deepEqual(choices.map(c=>c.name),[
      'Coast — Moon Bay  [2003 · 10 tracks]','Coast (Deluxe) — Moon Bay  [2020 · 15 tracks]']);
  }finally{late.resolve()}
});

test('one user submitting the exact suggested search keeps the album shown before a late result',async t=>{
  const q='album Low Lights Sun';
  const request={guildId:'g',user:{id:'listener'},commandName:'album',respond:choices=>choices};
  const late=Promise.withResolvers();
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    if(u.hostname==='itunes.apple.com'){
      await late.promise;
      return Response.json({results:[{collectionId:789,collectionName:'Sun',artistName:'Low Lights',trackCount:10}]});
    }
    const album={title:'Sunset',artist:{name:'Low Lights'},id:786,nb_tracks:12};
    if(u.pathname==='/search/album') return Response.json({data:[album]});
    assert.equal(u.pathname,'/album/786');
    return Response.json({...album,tracks:{data:[{id:2,title:'First',artist:album.artist,duration:190}]}});
  });
  const [shown]=await autocomplete(request,q,false);
  late.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  const {suggestedAlbum}=await import('../dist/suggestions.js');
  assert.equal(suggestedAlbum(request,q),shown.value);
  assert.equal(suggestedAlbum({...request,user:{id:'b'}},q),undefined);
  assert.equal(suggestedAlbum(request,q+'rise'),undefined);
  const album=await resolveCollection(collectionRequest(q),t.signal,suggestedAlbum(request,q));
  assert.equal(album.url,shown.value);
});

test('a colon in the album name is not a URL and single-character searches stay in albums',async t=>{
  assert.deepEqual(collectionRequest('album TRON: Legacy'),{provider:'album search',value:'TRON: Legacy'});
  catalogs(t,[['Example','X']]);
  const request={guildId:'g',user:{id:'c'},commandName:'album',respond:c=>c};
  const [choice]=await autocomplete(request,'album X',false);
  assert.match(choice.name,/^X — Example/);
});

test('symbolic titles stay distinct and a reissue cannot stand in for the base album',async t=>{
  catalogs(t,[['Example Band','Example Band'],['Example Band','A Cross The World Live']],[
    {artistName:'Example Band',collectionName:'Example Band',collectionId:871,trackCount:10},
    {artistName:'Example Band',collectionName:'† (Anniversary Edition)',collectionId:872,trackCount:15}
  ]);
  assert.equal(await first('example band †',t.signal),'871');
  assert.equal(await first('example band cross anniversary',t.signal),'872');
  assert.equal(await first('example band heart',t.signal),undefined);
});

test('Apple album suggestions separate catalog year and count from the title',async t=>{
  catalogs(t,[],[{artistName:'Bear',collectionName:'Forest',collectionId:79,trackCount:16,releaseDate:'2004-01-03'}]);
  const [choice]=await librarySearch('album','bear forest',t.signal);
  assert.equal(choice.name,'Forest — Bear  [2004 · 16 tracks]');
});

test('a late exact album outranks an early partial title from another catalog',async t=>{
  t.mock.method(globalThis,'fetch',async input=>{
    if(new URL(input).hostname==='itunes.apple.com')
      return Response.json({results:[{collectionId:988,artistName:'Flume',collectionName:'Skin Companion EP I',trackCount:4}]});
    await new Promise(resolve=>setTimeout(resolve,190));
    return Response.json({data:[{id:989,title:'Skin',artist:{name:'Flume'},nb_tracks:16,record_type:'album'}]});
  });
  assert.equal(await first('flume skin',t.signal),'989');
});

test('a shorter clean release is labelled and its expanded edition stays above unrelated albums',async t=>{
  const artist='Example Collective',title='Enter the Hall (36 Chambers)';
  catalogs(t,[[artist,title+' [Expanded Edition]',15],[artist,title,9],
    ['Example Collective Meets Another','Enter the Hall Revisited',14]],
    [{artistName:artist,collectionName:title,collectionId:681,collectionExplicitness:'cleaned',trackCount:9}]);
  const hits=await librarySearch('album','example collective enter the hall',t.signal);
  assert.match(hits[0].name,/Clean/);
  assert.match(hits[1].name,/Expanded Edition/);
  assert.match(hits[1].name,/15 tracks/);
});

test('edition details survive long titles and distinguish reissues without guessing a date',async()=>{
  const {albumLabel}=await import('../dist/albums.js');
  const {albumRows}=await import('../dist/catalog-search.js');
  const name=albumLabel('🎧'.repeat(100),{year:'2023-08-03',count:11,clean:true});
  assert.ok(name.length<=100 && name.isWellFormed());
  assert.match(name,/…  \[2023 · 11 tracks · Clean\]$/);
  assert.equal(albumLabel('Blue',{year:'unknown',count:1}),'Blue  [1 track]');
  const a={key:'blue',apple:true,year:'1999',count:12};
  const b={...a,year:'2020'};
  const c={key:'blue',apple:false,count:12};
  assert.deepEqual(albumRows([a,b,c]).map(r=>r.year),['1999','2020',undefined]);
  assert.deepEqual(albumRows([c,a]).map(r=>r.year),['1999']);
  assert.equal(albumRows([a,c])[0].verifyCount,false);
  assert.equal(albumRows([{...a,clean:true}])[0].verifyCount,true);
  assert.equal(albumRows([a,{...c,count:11}])[0].verifyCount,true);
});

test('visible albums share bounded lookups, including results below the first two',async t=>{
  const artist={name:'Twin Birds'};
  const albums=Array.from({length:6},(_,i)=>({id:71001+i,artist,title:'Summer '+i,nb_tracks:2}));
  let calls=0,active=0,peak=0;
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    if(url.hostname==='itunes.apple.com') return Response.json({results:[]});
    if(url.pathname==='/search/album') return Response.json({data:albums});
    const album=albums.find(a=>url.pathname==='/album/'+a.id);
    calls++;
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setImmediate(resolve));
    active--;
    return Response.json({...album,release_date:'2021-10-11',tracks:{data:[
      {id:123,title:'One',artist,duration:190},{id:124,title:'Two',artist,duration:180}
    ]}});
  });
  const i={guildId:'g',user:{id:'u'},commandName:'album',respond:c=>c};
  const query='album twin birds summer';
  const choices=await autocomplete(i,query,false);
  assert.equal(choices.length,6);
  assert.ok(choices.every(c=>c.name.endsWith('  [2021 · 2 tracks]')));
  assert.deepEqual(await autocomplete(i,query,false),choices);
  assert.equal((await resolveCollection(collectionRequest(choices[4].value),t.signal)).year,'2021');
  assert.equal(calls,6);
  assert.ok(peak<=3);
});

test('conflicting totals use the actual Apple audio list and reuse it on selection',async t=>{
  const apple={artistName:'Twin Suns',collectionName:'Horizon',collectionId:88981,
    releaseDate:'2018-03-01',collectionExplicitness:'cleaned',trackCount:4};
  let lookups=0;
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    if(url.pathname==='/search/album')return Response.json({data:[{id:88982,artist:{name:'Twin Suns'},
      title:'Horizon',nb_tracks:2,release_date:'2018-03-01'}]});
    if(url.pathname==='/search')return Response.json({results:[apple]});
    assert.equal(url.pathname,'/lookup');
    lookups++;
    return Response.json({results:[apple,...[1,2,3].map(n=>({kind:'song',trackNumber:n,
      artistName:'Twin Suns',trackName:'Song '+n,trackId:89300+n,trackCount:3}))]});
  });
  const i={guildId:'g',user:{id:'u'},commandName:'album',respond:c=>c};
  const query='album twin suns horizon';
  const choices=await autocomplete(i,query,false);
  const picked=choices.find(c=>c.value.endsWith('/88981'));
  assert.equal(picked.name,'Horizon — Twin Suns  [2018 · 3 tracks · Clean]');
  assert.equal((await resolveCollection(collectionRequest(picked.value),t.signal)).total,3);
  assert.deepEqual(await autocomplete(i,query,false),choices);
  assert.equal(lookups,1);
});
