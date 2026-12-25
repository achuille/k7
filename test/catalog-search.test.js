import assert from 'node:assert/strict';
import test from 'node:test';
import { suggestions } from '../dist/suggestions.js';
import { rankSongs, rankedChoices } from '../dist/discovery.js';
import { collectionRequest, resolveCollection, librarySearch } from '../dist/collections.js';

const artist = 'Jane Remover';
const title = 'Revengeseekerz';
const album = {id:722106551, artist:{name:artist}, title};
const url = 'https://www.deezer.com/album/722106551';
const response = data => Response.json(data);

test('partial album query finds the exact release despite an empty Apple response, including on submit', async t => {
  const calls = [];
  t.mock.method(globalThis,'fetch',async input=>{
    const u = new URL(input);
    calls.push(u.pathname);
    if(u.hostname==='itunes.apple.com') return response({results:[]});
    if(u.pathname==='/search/album') return response({data:[
      {...album,id:1,title:'Frailty'}, {...album,id:2,artist:{name:'Someone else'}},album
    ]});
    assert.equal(u.pathname,'/album/722106551');
    return response({...album,nb_tracks:1,tracks:{data:[{id:12,artist:album.artist,title:'TWICE REMOVED',duration:239}]}});
  });
  const result = await suggestions('room','album jane remover revenge');
  assert.deepEqual(result,[{name:title+' — '+artist,value:url}]);
  const list = await resolveCollection(collectionRequest('album Jane Remover revenge'));
  assert.equal(list.tracks[0].title,'TWICE REMOVED');
  assert.equal(list.url,url);
  assert.equal(calls.length,3);
});

test('one stalled catalog cannot hide a valid artist, and the selected link imports unique tracks', async t=>{
  t.mock.method(globalThis,'fetch',async input=>{
    const u = new URL(input);
    if(u.hostname==='itunes.apple.com') return new Promise(()=>{});
    if(u.pathname==='/search/artist') return response({data:[{name:'Not the artist',id:101},{name:artist,id:123}]});
    assert.equal(u.pathname,'/artist/123/top');
    const song = {title:'Lips',artist:album.artist,id:124,album:{title:'Album'},duration:197};
    return response({data:[song,song,{...song,id:125,title:'Lips (Remix)'}]});
  });
  const [choice] = await librarySearch('artist','jane remov',AbortSignal.timeout(600));
  assert.equal(choice.name,artist);
  const list = await resolveCollection(collectionRequest('artist '+choice.value));
  assert.equal(list.kind,'artist');
  assert.deepEqual(list.tracks.map(t=>t.title),['Lips','Lips (Remix)']);
});

test('album ranking handles reversed words, typos and accents, merges equivalent editions and keeps deluxe separate',async t=>{
  t.mock.method(globalThis,'fetch',async input=>new URL(input).hostname==='itunes.apple.com'
    ?response({results:[{collectionId:42,artistName:artist,collectionName:title}]})
    :response({data:[{...album,title:title+' (Deluxe)',id:322},album]}));
  for (const q of ['revengeseekerz jane removre','Jàne Remover Revengeseekerz']){
    const hits=await librarySearch('album',q,t.signal);
    assert.deepEqual(hits.map(t=>t.value),['https://music.apple.com/fr/album/42','https://www.deezer.com/album/322']);
  }
  assert.deepEqual(await librarySearch('album','jane remover another record',t.signal),[]);
});

test('artist and exact song beat a higher-ranked partial title and unrelated suggestions',()=>{
  const results=['Lips are sealed','An unrelated track','Lips','Lips (Sped Up)'].map((title,i)=>({
    artist,title,url:'track'+i,provider:'music',rank:i*3,duration:190
  }));
  for (const q of ['jane remover lips','lips jane remover']){
    assert.equal(rankSongs(q,results)[0].title,'Lips');
    assert.deepEqual([...new Set(rankedChoices(q,results).map(s=>s.title))],['Lips','Lips are sealed']);
  }
});

test('a failed source yields a direct listening link for the same recording only',async t=>{
  const {listeningLinks} = await import('../dist/catalog-search.js');
  const track={artist:'Ninajirachi & Cannelle',title:'Fuck Mon Ordinateur',duration:185.47,
    url:'https://music.apple.com/fr/song/6834948909'};
  const result={artist:{name:'Ninajirachi'},title:track.title,duration:185,id:4414901921};
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    if(u.hostname==='itunes.apple.com') return response({results:[]});
    if(u.pathname==='/track/4414901921') return response({...result,contributors:[{name:'Ninajirachi'},{name:'Cannelle'}]});
    return response({data:[{...result,id:2,duration:30},{...result,id:3,title:track.title+' (Remix)'},result]});
  });
  const links=await listeningLinks(track,t.signal);
  assert.deepEqual(links,[{label:'Deezer',url:'https://www.deezer.com/track/4414901921'}]);
  assert.deepEqual(await listeningLinks({...track,artist:'Ninajirachi & Other'},t.signal),[]);
  assert.deepEqual(await listeningLinks({...track,duration:190},t.signal),[]);
});

test('song suggestions use another catalog when primary metadata is missing, with no preview URLs', async t=>{
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    if(u.hostname.endsWith('youtube.com')) return response({contents:[]});
    if(u.hostname==='itunes.apple.com') return response({results:[]});
    const song={artist:{name:'Sega Bodega'},title:'daddy',duration:196,id:640667832,preview:'https://example.com/preview'};
    return response({data:[{...song,id:4,title:'daddy (Nightcore)'},song]});
  });
  const hits=await suggestions('room','Sega Bddega Daddy');
  assert.equal(hits.length,1);
  assert.equal(hits[0].value,'https://www.deezer.com/track/640667832');
  assert.match(hits[0].name,/daddy.*Sega Bodega/);
});

test('an unavailable album still imports the same named release from another catalog',async t=>{
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    if(u.hostname==='itunes.apple.com') return response({results:[{collectionId:90,artistName:'underscores',collectionName:'Wallsocket'}]});
    const release={id:1234,title:'Wallsocket',artist:{name:'underscores'}};
    if(u.pathname==='/search/album') return response({data:[{...release,id:1235,title:"Wallsocket (Director's Cut)"},release]});
    assert.equal(u.pathname,'/album/1234');
    return response({...release,nb_tracks:1,tracks:{data:[{artist:release.artist,id:124,title:'Cops and robbers',duration:240}]}});
  });
  const list=await resolveCollection(collectionRequest('album underscores Wallsocket'));
  assert.equal(list.name,'Wallsocket');
  assert.equal(list.tracks.length,1);
  assert.equal(list.url,'https://www.deezer.com/album/1234');
});

test('Discord shows matching service links only on the failed recording', async t=>{
  const {VoicePanel}=await import('../dist/panel.js');
  const issue={artist:'Jane Remover',title:'Psychoboost',duration:244.6,name:'Jane Remover — Psychoboost',
    url:'https://music.apple.com/fr/song/123',reason:'Audio source unavailable'};
  t.mock.method(globalThis,'fetch',async input=>new URL(input).hostname==='itunes.apple.com'
    ?response({results:[]})
    :response({data:[{id:3262183061,title:issue.title,artist:{name:issue.artist},duration:244}]}));
  const session={failure:issue,queue:[],player:{state:{status:'idle'}}};
  const panel=new VoicePanel({},session);
  session.panel=panel;
  panel.update=()=>{};
  await panel.loadLinks(issue);
  const links=()=>panel.payload().components.flatMap(row=>row.components.filter(b=>b.url));
  assert.deepEqual(links().map(b=>b.url),['https://www.deezer.com/track/3262183061']);
  session.failure=undefined;
  assert.deepEqual(links(),[]);
});

test('a raw album retry from autocomplete keeps exactly one command prefix', async t=>{
  const {autocomplete}=await import('../dist/suggestions.js');
  t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:503}));
  const request={guildId:'g',user:{id:'u'},commandName:'album',respond:choices=>choices};
  const [choice]=await autocomplete(request,'album missing catalog',false);
  assert.equal(choice.value,'missing catalog');
  request.commandName='play';
  const [play]=await autocomplete(request,'album missing catalog',false);
  assert.equal(play.value,'album missing catalog');
});

test('typing a title over successive Discord events only requests metadata for the final text',async t=>{
  const calls=[], replies=[];
  const {autocomplete}=await import('../dist/suggestions.js');
  const i={guildId:'typing',user:{id:'me'},commandName:'play',respond:c=>replies.push(c)};
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    calls.push([u.hostname,u.searchParams.get('q')||u.searchParams.get('term')]);
    return response({results:[],data:[{id:821,artist:{name:'Example'},title:'Sunbeam',duration:185}]});
  });
  const pending=[];
  for(const q of ['Example Su','Example Sun','Example Sunbeam']){
    pending.push(autocomplete(i,q,false));
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  await Promise.all(pending);
  assert.deepEqual(calls.sort(),[['api.deezer.com','Example Sunbeam'],['itunes.apple.com','Example Sunbeam']]);
  assert.equal(replies.length,3);
  assert.deepEqual(replies.slice(0,2),[[],[]]);
  assert.equal(replies[2][0].value,'https://www.deezer.com/track/821');
});

test('catalog durations admit real interludes and long pieces but exclude previews',async t=>{
  const {songMatches}=await import('../dist/catalog-search.js');
  t.mock.method(globalThis,'fetch',async()=>response({results:[],data:[
    {artist:{name:'Example'},title:'Opener',duration:12,id:12},
    {artist:{name:'Example'},title:'Opener (Preview)',duration:8,id:8},
    {artist:{name:'Example'},title:'Suite',duration:2460,id:2460}
  ]}));
  for(const [title,seconds] of [['Opener',12],['Suite',2460]]){
    const hits=await songMatches('Example '+title,t.signal,true);
    assert.deepEqual(hits.map(h=>h.duration),[seconds]);
  }
});

test('Video can be the exact catalog title without turning a clip request into a song',async t=>{
  const {songMatches}=await import('../dist/catalog-search.js');
  const video={artist:{name:'Jane Remover'},title:'Video',duration:523,id:529};
  t.mock.method(globalThis,'fetch',async()=>response({results:[],data:[video,{...video,id:530,title:'Other'}]}));
  const hits=await suggestions('room','Jane Remover Video');
  assert.equal(hits[0].value,'https://www.deezer.com/track/529');
  assert.deepEqual(await songMatches('Jane Remover Other clip',t.signal,true),[]);
});
