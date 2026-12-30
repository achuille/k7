import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {text} from 'node:stream/consumers';
import {matchRelease,releaseTrack} from '../dist/releases.js';
import {collectionRequest,resolveCollection} from '../dist/collections.js';
import {PublicAudio} from '../dist/external.js';

const artist='River Boy', name='Cult of the Lamb (Original Soundtrack)';
const album=()=>({artist,name,total:2,tracks:['Praise the Lamb','Start a Cult'].map((title,i)=>({
  name:artist+' — '+title, artist, title, album:name, duration:[360.889,299.077][i],catalogUrl:'https://music.apple.com/fr/song/'+i
}))});
const field=text=>({runs:[{text}]});
const columns=(...names)=>names.map(value=>({musicResponsiveListItemFlexColumnRenderer:{text:field(value)}}));
function row(title,id,duration,owner=artist){
  return {musicResponsiveListItemRenderer:{
    playlistItemData:{videoId:id},flexColumns:columns(title,owner),
    fixedColumns:[{musicResponsiveListItemFixedColumnRenderer:{text:field(duration)}}]
  }};
}
const first=row('Cult of the Lamb [Official] - Praise the Lamb','PoH5hC5PzSQ','6:01');
const second=row('Start a Cult','NXXyIYXmu_M','4:59');
const bonus=row('Bonus','abcdefghijk','2:00');

test('accepts the ordered soundtrack prefix of a longer artist playlist only',()=>{
  const a=album();
  assert.equal(matchRelease(a,[first,second,bonus],true).length,2);
  assert.equal(matchRelease(a,[first,second,bonus]),undefined);
  for(const rows of [[first],[second,first],[first,first],[first,{}],
    [first,row('Start a Cult','NXXyIYXmu_M','0:30')],
    [first,row('Start a Cult','NXXyIYXmu_M','4:59','Tribute Band')],
    [first,row('Start a Cult (Radio Edit)','NXXyIYXmu_M','4:59')],
    [first,row('Start a Cult','bad/url','4:59')]])
    assert.equal(matchRelease(a,rows,true),undefined);
});

test('a same-position song still needs the correct symbolic title and edition',()=>{
  const a=album();
  a.tracks[1].title='† (2011 Remaster)';
  const check=title=>matchRelease(a,[first,row(title,'NXXyIYXmu_M','4:59')]);
  assert.equal(check('♥ (2011 Remaster)'),undefined);
  assert.equal(check('† (2015 Remaster)'),undefined);
  assert.ok(check('† (2011 Remaster)'));
});

test('a Deezer title cut inside a decorated word can match only the same album slot',()=>{
  const a=album();
  const title='A\u0301'.repeat(62)+' musts';
  assert.equal(title.length,130);
  const full=(title+'\u0323hine').normalize('NFC');
  Object.assign(a.tracks[1],{title,duration:299,catalogUrl:'https://www.deezer.com/track/27'});
  const check=(name=full,duration='4:59',owner=artist,playlist=false)=>
    matchRelease(a,[first,row(name,'NXXyIYXmu_M',duration,owner)],playlist)?.[1];
  assert.equal(check()?.title,full);
  for(const name of [title+'Live',full+' (Remix)',full+' Live',full+' 2',full.replace('Á','B')])
    assert.equal(check(name),undefined);
  assert.equal(check(full,'5:01'),undefined);
  assert.equal(check(full,'4:59','Tribute Band'),undefined);
  assert.equal(check(full,'4:59',artist,true),undefined);
  a.tracks[1].catalogUrl='https://music.apple.com/fr/song/27';
  assert.equal(check(),undefined);
  Object.assign(a.tracks[1],{title:'Short',catalogUrl:'https://www.deezer.com/track/27'});
  assert.equal(check('Shorter'),undefined);
});

test('one lookup serves the whole album and skips wrong editions and owners',async t=>{
  const a=album();
  a.name='Original';
  const calls=[];
  const result=(id,title,owner)=>({musicResponsiveListItemRenderer:{
    navigationEndpoint:{browseEndpoint:{browseId:id}},flexColumns:columns(title,'Album • '+owner+' • 2022')
  }});
  t.mock.method(globalThis,'fetch',async(url,{body})=>{
    const {query,browseId}=JSON.parse(body);
    calls.push(query||browseId);
    return Response.json({contents:query?[
      result('MPREwrong','Original (Deluxe)',artist),result('MPREother','Original','Other Artist'),
      result('MPREright','Original',artist)
    ]:{musicShelfRenderer:{contents:[first,second]}}});
  });
  const player=new PublicAudio('stub');
  player.candidates=async()=>assert.fail('unexpected individual search');
  player.openResolved=(url,signal,describe)=>{
    describe({sourcePage:url,duration:url.endsWith('SQ')?361:299});
    return Readable.from([url]);
  };
  const tracks=a.tracks.map((track,i)=>player.fromCatalog(track,a,i));
  assert.deepEqual(calls,[]);
  const urls=await Promise.all(tracks.map(track=>text(track.openSource(t.signal))));
  assert.deepEqual(urls,['https://www.youtube.com/watch?v=PoH5hC5PzSQ','https://www.youtube.com/watch?v=NXXyIYXmu_M']);
  assert.deepEqual(calls,['River Boy Original','MPREright']);
});

test('a numbered work can use one artist listing only if the whole performance lines up',async t=>{
  const name='Bach: The Book of Pieces, BWV 123', work='The Book of Pieces, BWV 123';
  const tracks=Array.from({length:5},(_,i)=>({artist,title:work+': Piece '+i+' in D sharp',duration:66.125+i}));
  const album={name,artist,total:tracks.length,tracks};
  const base='https://riverboy.bandcamp.com';
  const listing=tracks.map((t,i)=>({title:t.title.split(': ')[1],duration:t.duration,title_link:'/track/piece-'+i}));
  listing[1].title='Piece 1 in E flat';
  let pages=0;
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    if(url.hostname==='bandcamp.com')return Response.json({auto:{results:[
      {type:'a',band_name:artist,name:'Book of Pieces, BWV 123 (piano)',item_url_path:base+'/album/pieces'}
    ]}});
    if(url.origin!==base)return Response.json({contents:[]});
    pages++;
    const data={artist,current:{title:'Book of Pieces, BWV 123 (piano)'},trackinfo:listing};
    return new Response(`<div data-tralbum="${JSON.stringify(data).replaceAll('"','&quot;')}">`);
  });
  const check=patch=>releaseTrack({...album,tracks:tracks.map((s,i)=>i===1?{...s,...patch}:s)},1,t.signal);
  for(const patch of [{duration:69},{artist:'Cover Band'},{title:work+': Piece 1 live'},
    {title:work+': Piece 10 in E flat'},{title:'Other book: Piece 1 in E flat'}])
    assert.equal(await check(patch),undefined);
  const found=await Promise.all(tracks.map((_,i)=>releaseTrack(album,i,t.signal)));
  assert.deepEqual(found.map(r=>r?.url),listing.map(s=>base+s.title_link));
  assert.equal(pages,1);
});

test('a blocked album stream falls back before the first byte',async t=>{
  const a=album();
  t.mock.method(globalThis,'fetch',async(url,{body})=>Response.json({contents:JSON.parse(body).query?
    {lockupViewModel:{contentId:'PLA-UYFK3Q5SJ4pVNjHKSuP2G1RULJ5GUP',metadata:{lockupMetadataViewModel:{
      title:{content:'Cult of the Lamb COMPLETE Original Soundtrack'},
      metadata:{contentMetadataViewModel:{metadataRows:[{metadataParts:[{text:{content:artist}}]}]}}
    }}}}:{musicPlaylistShelfRenderer:{contents:[first,second,bonus]}}}));
  const player=new PublicAudio('stub');
  const seen=[];
  player.candidates=async()=>[{...a.tracks[0],url:'backup'}];
  player.openResolved=url=>{
    seen.push(url);
    if(url!=='backup') throw Error('unavailable');
    return Readable.from(['ok']);
  };
  assert.equal(await text(player.fromCatalog(a.tracks[0],a,0).openSource(t.signal)),'ok');
  assert.deepEqual(seen,['https://www.youtube.com/watch?v=PoH5hC5PzSQ','backup']);
});

test('explicit album requests ignore a highlighted song and Deezer uses metadata only',async t=>{
  const url='https://music.apple.com/fr/album/album/123?i=456';
  assert.equal(collectionRequest(url),undefined);
  assert.equal(collectionRequest('album '+url).value,'123');
  assert.equal(collectionRequest('https://deezer.com.example.org/album/123'),undefined);
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(String(url),'https://api.deezer.com/album/123?limit=201');
    return Response.json({title:name,artist:{name:artist},nb_tracks:2,tracks:{data:[
      {title:'Praise the Lamb',artist:{name:artist},id:456,duration:361,preview:'https://example.org/preview'}
    ]}});
  });
  const result=await resolveCollection(collectionRequest('https://www.deezer.com/fr/album/123?foo=1'));
  assert.equal(result.tracks[0].duration,361);
  assert.equal(result.tracks[0].catalogUrl,'https://www.deezer.com/track/456');
  assert.equal(result.tracks[0].preview,undefined);
  assert.equal(await releaseTrack(result,0,t.signal),undefined);
});

test('fallback keeps remasters and radio edits separate from the original',async()=>{
  const {catalogMatch}=await import('../dist/discovery.js');
  const original={artist:'Kraftwerk',title:'The Robots',duration:373};
  const remaster={...original,title:'The Robots (2009 Remaster)'};
  assert.ok(catalogMatch({...original,album:'The Man-Machine (Remastered)'},remaster));
  assert.equal(catalogMatch({...original,album:'The Man-Machine (2020 Remaster)'},remaster),false);
  assert.equal(catalogMatch(original,remaster),false);
  assert.equal(catalogMatch(original,{...original,title:'The Robots (Radio Edit)'}),false);
});

test('two servers can share an edition when the first requester skips during identification',async t=>{
  const a=album();
  a.name='Shared Edition';
  const started=Promise.withResolvers(), answer=Promise.withResolvers();
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,{body})=>{
    const {query,browseId}=JSON.parse(body);
    calls.push(query||browseId);
    if(query){
      started.resolve();
      await answer.promise;
      return Response.json({contents:[{musicResponsiveListItemRenderer:{
        navigationEndpoint:{browseEndpoint:{browseId:'MPREshared'}},
        flexColumns:columns(a.name,'Album • '+artist+' • 2026')
      }}]});
    }
    return Response.json({contents:{musicShelfRenderer:{contents:[first,second]}}});
  });
  const firstRoom=new AbortController();
  const skip=assert.rejects(releaseTrack(a,0,firstRoom.signal),{name:'AbortError'});
  const keep=releaseTrack(a,1,t.signal);
  await started.promise;
  firstRoom.abort();
  answer.resolve();
  await skip;
  assert.equal((await keep)?.url,'https://www.youtube.com/watch?v=NXXyIYXmu_M');
  assert.equal((await releaseTrack(a,0,t.signal))?.url,'https://www.youtube.com/watch?v=PoH5hC5PzSQ');
  assert.deepEqual(calls,['River Boy Shared Edition','MPREshared']);
});
