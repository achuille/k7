import test from 'node:test';
import assert from 'node:assert/strict';
import {collectionRequest,resolveCollection} from '../dist/collections.js';
import {MusicSession} from '../dist/session.js';

test('album and playlist imports preserve explicit single-track links',()=>{
  assert.equal(collectionRequest('https://music.apple.com/fr/album/x/123?i=456'),undefined);
  assert.equal(collectionRequest('https://music.youtube.com/watch?v=abcdefghijk&list=PLabc'),undefined);
  assert.equal(collectionRequest('https://music.youtube.com/playlist?list=PLabc').provider,'extractor');
  assert.equal(collectionRequest('https://soundcloud.com/a/sets/b').provider,'extractor');
  assert.equal(collectionRequest('album Census Designated Jane Remover').provider,'album search');
});

test('imported tracks, pasted links and suggestions carry the same edition, artwork and duration',async t=>{
  const {catalogSong,identifyExternalLink}=await import('../dist/collections.js');
  const {songMatches,cachedSong}=await import('../dist/catalog-search.js');
  const artist='Workshop',title='Small Hours',album='Windows (2021 Remaster)';
  const apple={trackId:89521,artistName:artist,trackName:title,trackTimeMillis:122000,kind:'song',
    collectionName:album,artworkUrl100:'https://is1.mzstatic.com/cover/{w}x{h}.{f}'};
  const deezer={id:89522,artist:{name:artist},title,duration:122,album:{title:album,cover_medium:'https://cdn.example/cover.jpg'}};
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    if(url.hostname==='itunes.apple.com') return Response.json({results:[apple]});
    if(url.pathname.startsWith('/album/'))return Response.json({title:album,nb_tracks:1,tracks:{data:[deezer]}});
    return Response.json(url.pathname.startsWith('/track/')?deezer:{data:[deezer]});
  });
  const links=['https://music.apple.com/fr/album/89523','https://www.deezer.com/album/89524'];
  const imported=await Promise.all(links.map(async url=>(await resolveCollection(collectionRequest(url))).tracks[0]));
  for(const row of imported){
    const direct=await catalogSong(identifyExternalLink(row.catalogUrl),t.signal);
    assert.deepEqual(row,direct);
    assert.equal(row.duration,122);
    assert.equal(row.album,album);
  }
  assert.ok(imported[0].cover.endsWith('/300x300.jpg'));
  const matches=await songMatches(artist+' '+title,t.signal);
  assert.ok(matches.length);
  for(const hit of matches) assert.deepEqual(cachedSong(hit.url),imported.find(row=>row.catalogUrl===hit.url));
});

test('Apple album import orders discs and tracks',async t=>{
  t.mock.method(globalThis,'fetch',async()=>Response.json({results:[{collectionName:'Album'},...[2,1].map(n=>({kind:'song',trackNumber:1,discNumber:n,artistName:'Artist',trackName:String(n)}))]}));
  const result=await resolveCollection(collectionRequest('https://music.apple.com/fr/album/test/123'));
  assert.deepEqual(result.tracks.map(t=>t.name),['Artist — 1','Artist — 2']);
});

test('insert next preserves album order and refuses an oversized batch atomically',()=>{
  const session=Object.assign(Object.create(MusicSession.prototype),{queue:[{name:'old'}],prime(){},changed(){},advance(){}});
  assert.equal(session.enqueueMany([{name:'one'},{name:'two'}],()=>{},true),true);
  assert.equal(session.enqueueMany(Array(200).fill({name:'x'}),()=>{}),false);
  assert.deepEqual(session.queue.map(t=>t.name),['one','two','old']);
});

import {parseApple,parseSpotify} from '../dist/collections.js';
import {PublicAudio} from '../dist/external.js';
import {text} from 'node:stream/consumers';
import {Readable} from 'node:stream';

test('Spotify imports per-song permalinks, ignores episodes, limits artists and drops tracking',()=>{
  const id='2noRn2Aes5aoNVsU6iWThc';
  const base='https://open.spotify.com/';
  const request=collectionRequest('artist '+base+'intl-fr/artist/'+id+'?si=abc');
  assert.equal(request.url,base+'artist/'+id);
  const song={uri:'spotify:track:'+id,title:'Census Designated',subtitle:'Jane Remover',duration:320100};
  const entity={title:'Census Designated',trackList:[{...song,uri:'spotify:episode:'+id},...Array(12).fill(song)]};
  const html='<script id="__NEXT_DATA__">'+JSON.stringify({props:{pageProps:{state:{data:{entity}}}}})+'</script>';
  const list=parseSpotify(html,'playlist');
  assert.equal(list.tracks.length,12);
  assert.equal(list.tracks[0].catalogUrl,base+'track/'+id);
  assert.equal(list.tracks[0].duration,320.1);
  assert.equal(parseSpotify(html,'artist').tracks.length,10);
});

test('Apple Music imports preserve artist, title, duration, song link and cover',()=>{
  const url='https://music.apple.com/fr/album/census-designated/123?i=456';
  const item={subtitleLinks:[{title:'Jane Remover'}],title:'Census Designated',duration:320000,contentDescriptor:{kind:'song',url},
    artwork:{dictionary:{url:'https://is1-ssl.mzstatic.com/image/{w}x{h}.{f}'}}};
  const data={data:[{data:{sections:[{itemKind:'trackLockup',items:[item]}]}}]};
  const html='<script type="application/ld+json">{"name":"French Touch","numTracks":1}</script><script id="serialized-server-data">'+JSON.stringify(data)+'</script>';
  const list=parseApple(html);
  assert.equal(list.name,'French Touch');
  assert.equal(list.tracks[0].name,'Jane Remover — Census Designated');
  assert.equal(list.tracks[0].catalogUrl,url);
  assert.equal(list.tracks[0].duration,320);
  assert.match(list.tracks[0].cover,/300x300.jpg/);
});

test('catalog playback is lazy and excludes previews and incompatible durations',async t=>{
  const player=new PublicAudio(process.execPath);
  const expected={name:'Jane Remover — Census Designated',artist:'Jane Remover',title:'Census Designated',duration:320,catalogUrl:'https://music.apple.com/fr/song/456'};
  const record=player.fromCatalog(expected);
  let queries=0;
  player.candidates=async()=>{queries++;return [30,235,321].map(duration=>({...expected,duration,url:'v'+duration})).concat([{...expected,title:'Census Designated Again',url:'again'},{...expected,artist:'Another artist',url:'other'}])};
  const opened=[];
  player.openResolved=(url,_signal,describe)=>{opened.push(url);describe?.({sourcePage:url,duration:321});return Readable.from(['audio']);};
  assert.equal(queries,0);
  assert.equal(await text(record.openSource(t.signal)),'audio');
  assert.deepEqual(opened,['v321']);
  assert.equal(queries,1);
  player.candidates=async()=>[{duration:235}];
  await assert.rejects(text(player.fromCatalog(expected).openSource(t.signal)),/No matching album recording/);
});

test('playlist redirects stay on Apple Music and only parsed results are cached',async t=>{
  const req=collectionRequest('https://music.apple.com/fr/playlist/pl.test');
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.redirect('https://unrelated.example/playlist/pl.test'));
  await assert.rejects(resolveCollection(req,t.signal));
  assert.equal(fetch.mock.callCount(),1);
  fetch.mock.mockImplementation(async url=>String(url)===req.value?Response.redirect('https://music.apple.com/fr/playlist/title/pl.test'):
    new Response('<script type="application/ld+json">{"name":"Test","track":[{"url":"https://music.apple.com/fr/song/123","name":"Rain"}]}</script>'));
  assert.equal((await resolveCollection(req,t.signal)).name,'Test');
  await resolveCollection(req,t.signal);
  assert.equal(fetch.mock.callCount(),3);
});

import {catalogMatch} from '../dist/discovery.js';
import {pageTitle} from '../dist/collections.js';

test('release matching ignores video labels but rejects a namesake, tribute and alternative take',()=>{
  const record={title:'Census Designated',artist:'Jane Remover',duration:320.3};
  assert.ok(catalogMatch(record,{...record,title:'Jane Remover - Census Designated (Official Audio)',duration:321}));
  for(const other of [{artist:'Jane Remover Experience'},{artist:'Remover'},{title:'Census Designated (Live)'},{title:'Census Designated Again'},{duration:235}]){
    assert.equal(catalogMatch(record,{...record,...other}),false);
  }
});
test('single links use the real oEmbed title without repeating the artist',async t=>{
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(new URL(url).hostname,'www.youtube.com');
    return Response.json({title:'Jane Remover - Census Designated',author_name:'Jane Remover'});
  });
  const result=await pageTitle({url:'https://music.youtube.com/watch?v=A2VpR8HahKc',service:'YouTube Music'},t.signal);
  assert.equal(result.name,'Jane Remover - Census Designated');
});

test('soundtrack videos require the album, performer, title and full duration', async()=>{
  const {albumUpload}=await import('../dist/discovery.js');
  const item={artist:'River Boy',title:'Praise the Lamb',album:'Cult of the Lamb (Original Soundtrack)',duration:360.889};
  const upload={artist:'River Boy',title:'Cult of the Lamb [Official] - Praise the Lamb',duration:361,provider:'video'};
  assert.ok(albumUpload(item,upload));
  for(const change of [{artist:'Other'},{duration:30},{duration:365},{title:upload.title+' Remix'},{title:'Other [Official] - Praise the Lamb'}])
    assert.equal(albumUpload(item,{...upload,...change}),false);
});

test('a matched track with a failed stream is distinct from an absent match', async t => {
  const record = {artist:'Ninajirachi & Cannelle',title:'Fuck Mon Ordinateur',duration:185.471};
  const audio = new PublicAudio('stub');
  audio.candidates = async q => q.includes('Cannelle') ? [] : [{...record,artist:'Ninajirachi',duration:186,url:'recording'}];
  audio.openResolved = () => { throw Error('provider-specific private details'); };
  await assert.rejects(text(audio.fromCatalog(record).openSource(t.signal)), {code:'K7_SOURCE',message:'Audio source unavailable.'});
  audio.candidates = async () => [];
  await assert.rejects(text(audio.fromCatalog(record).openSource(t.signal)), {code:'K7_MATCH'});
});

test('single Apple links preserve the album and catalog URL', async t => {
  const {catalogSong} = await import('../dist/collections.js');
  const url = 'https://music.apple.com/fr/song/6834948909';
  t.mock.method(globalThis,'fetch',async () => Response.json({results:[{
    trackId:6834948909, trackName:'Fuck Mon Ordinateur', artistName:'Ninajirachi & Cannelle',
    collectionName:'I Love My Computer, All My Friends Are Inside It', trackTimeMillis:185471
  }]}));
  const result = await catalogSong({id:'6834948909',country:'fr',service:'Apple Music',url},t.signal);
  assert.equal(result.album,'I Love My Computer, All My Friends Are Inside It');
  assert.equal(result.catalogUrl,url);
});

test('Apple artist links import ten distinct recordings across releases without album grouping', async t => {
  const song = (id, title, album='Album', duration=180000) => ({
    trackId:id, kind:'song', artistName:'Artist', trackName:title, collectionName:album, trackTimeMillis:duration
  });
  const songs = [song(1,'Song'), song(2,'Song','Song - Single'), song(3,'Song (Remix)'), song(4,'Song','Live',220000),
    ...Array.from({length:10},(_,i)=>song(i+5,'Track '+i))];
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(new URL(url).pathname,'/lookup');
    return Response.json({results:[{artistName:'Artist'},...songs]});
  });
  const list = await resolveCollection(collectionRequest('https://music.apple.com/fr/artist/artist/2468'));
  assert.equal(list.kind,'artist');
  assert.equal(list.tracks.length,10);
  assert.equal(list.tracks[0].catalogUrl,'https://music.apple.com/fr/song/1');
  assert.deepEqual(list.tracks.slice(0,4).map(s=>s.title),['Song','Song (Remix)','Song','Track 0']);
  assert.ok(list.tracks.at(-1).catalogUrl.endsWith('/11'));
  assert.ok(list.tracks.every(s=>!s.previewUrl && !s.url));
});

test('Deezer top songs also merge reissued singles but keep distinct cuts, mixes and ratings',async t=>{
  const song=(id,title='Song',duration=180,explicit_lyrics=false)=>({
    id,title,duration,explicit_lyrics,artist:{name:'Example'},album:{title:'Album '+id}
  });
  const songs=[song(1),song(2,'Song',181),song(1),song(3,'Song (Remix)'),song(4,'Song',220),
    {...song(23),album:{title:'Album (2022 Remaster)'}},
    song(5,'Song',180,true),song('invalid'),...Array.from({length:10},(_,i)=>song(i+6,'Track '+i))];
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:songs}));
  const list=await resolveCollection(collectionRequest('https://www.deezer.com/artist/891'));
  assert.equal(list.name,'Example');
  assert.equal(list.tracks.length,10);
  assert.deepEqual(list.tracks.map(t=>t.catalogUrl.split('/').pop()),['1','3','4','23','5','6','7','8','9','10']);
});
