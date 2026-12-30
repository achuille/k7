import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { setTimeout as wait } from 'node:timers/promises';
import { rankSongs, sameEdition, recordingMatch, catalogMatch, otherCut } from '../dist/discovery.js';
import { autocomplete, suggestions } from '../dist/suggestions.js';
import { ReplayCache } from '../dist/replay.js';
import { PublicAudio } from '../dist/external.js';
import { mixFrame, FRAME_BYTES } from '../dist/mixer.js';

const song=(title,url,rank,provider='music')=>({artist:'Jane Remover',title,url,provider,rank,duration:321,official:true});
const edit=song('Census Designated (Radio Edit)','edit',0);
const album=song('Census Designated','album',7,'video');
const official=song('Jane Remover - Census Designated (Official Audio)','audio',1,'video');
const namesake={...song('Census Designated','other',1),artist:'Other Artist'};
const clip=song('Jane Remover - Census Designated (Official Video)','clip',0,'video');

test('film and game soundtracks accept the full album prefix only for a matching artist and cut',()=>{
  const wanted=song('Closing','album',0);
  const video=song('Workshop 2 Official Closing','upload',0,'video');
  for(const type of ['Original Game Soundtrack','Original Motion Picture Soundtrack','Original Soundtrack']){
    const record={...wanted,album:'Workshop 2 ('+type+')'};
    assert.equal(recordingMatch(record,video),3);
    assert.equal(recordingMatch(record,{...video,duration:280}),0);
    assert.equal(recordingMatch(record,{...video,artist:'Another Band'}),0);
    assert.notEqual(recordingMatch({...record,album:record.album+' [Expanded Edition]'},video),3);
  }
});

test('duration and credits cannot override conflicting release, mix or channel labels',()=>{
  const version=label=>song('Title'+(label?' ('+label+')':''),label,0);
  for(const [a,b] of [['2011 Remaster','2015 Remaster'],['','2015 Remaster'],['Remastered 2009','Remaster 2018'],
    ['Remastered in 2009','2018 Remaster'],['2024 Mix','2006 Mix'],['2012 Version','2013 Version'],
    ['Mono','Stereo'],['Clean','Explicit'],['','Clean']]){
    const wanted=version(a),other=version(b);
    assert.equal(catalogMatch(wanted,other),false,b);
    assert.equal(sameEdition(wanted,other),false,b);
    assert.equal(recordingMatch(wanted,other),0,b);
    assert.equal(otherCut(wanted,{...other,duration:328}),false,b);
  }
  const wanted={...version(''),album:'Album (Remastered 2011)'};
  assert.ok(recordingMatch(wanted,version('2011 Remaster'))>=2);
  assert.ok(sameEdition(version('2011 Remaster'),version('Remastered 2011')));
  assert.ok(catalogMatch(version('2011 Remaster'),version('2011 Remaster')));
  assert.equal(recordingMatch(version('2011 Remaster'),version('Remastered 2011')),3);
  assert.equal(recordingMatch(wanted,version('2008 Remaster')),0);
  assert.equal(recordingMatch(wanted,{...version(''),album:'Album (2018 Remaster)'}),0);
  assert.ok(recordingMatch(version('Mono'),version('Mono'))>=2);
});

test('a version note cannot stand in for the title of a symbolic recording',()=>{
  for(const [a,b] of [['♥','†'],['!','?'],['∞','+'],['🌒','🌕']]){
    for(const suffix of ['',' (Clean)',' (2012 Mix)',' (2019 Remaster)']){
      const request=song(a+suffix,'selected',0);
      const copy=title=>song(title+suffix,'other',1);
      assert.equal(recordingMatch(request,copy(b)),0);
      assert.equal(catalogMatch(request,copy(b)),false);
      assert.equal(sameEdition(request,copy(b)),false);
      assert.ok(recordingMatch(request,copy(a))>=2);
    }
  }
});

test('Census Designated keeps the artist and excludes same-length edits and pitch changes',()=>{
  const results=[edit,namesake,album,official,clip];
  for (const q of ['census designated','census designated de jane remover','Census Designated — Jane Remover','jane remover census designated']) {
    assert.ok(['audio','album'].includes(rankSongs(q,results)[0]?.url),q);
  }
  assert.deepEqual(rankSongs('census designated',[edit,namesake]),[]);
  assert.equal(rankSongs('jane remover census designated radio edit',results)[0]?.url,'edit');
  assert.equal(sameEdition(album,edit),false);
  assert.equal(sameEdition(album,official),true);
  assert.equal(sameEdition(album,namesake),false);
  for(const name of ['Radio Edit','12 Mix','Pitch Up','Sped Up','Slowed','Live','Cover','Lullaby Version','Club Mix','DJ Edit']){
    assert.deepEqual(rankSongs('Jane Remover Census Designated',[song('Census Designated ('+name+')','x',0)]),[],name);
  }
});

test('autocomplete is bounded even when all providers hang and responds to every key',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async url=>{calls.push(new URL(url).hostname);return new Promise(()=>{});});
  const replies=[];
  const request={guildId:'g',user:{id:'u'},respond:c=>replies.push(c)};
  const start=performance.now();
  await Promise.all(['pop','popl','popli','poplif','poplife'].map(q=>autocomplete(request,q,false)));
  assert.equal(replies.length,5);
  assert.deepEqual(calls.sort(),['api.deezer.com','itunes.apple.com','music.youtube.com','www.youtube.com']);
  assert.equal(replies.at(-1)[0].value,'poplife');
  assert.ok(performance.now()-start<1050);
});

test('partial provider replies can be used without waiting for a stalled search',async t=>{
  const videoRenderer={title:{simpleText:'Single'},lengthText:{simpleText:'4:00'},videoId:'ABCDEFGHIJK',
    ownerText:{simpleText:'Artist - Topic'}};
  t.mock.method(globalThis,'fetch',async url=>url.includes('music.') ? new Promise(()=>{}) : Response.json({contents:[{videoRenderer}]}));
  const result=await suggestions('guild','single artist');
  assert.ok(result[0].value.endsWith('ABCDEFGHIJK'));
});

test('a failed or truncated recording never switches services',async t=>{
  const provider=new PublicAudio('stub');
  const lookup=t.mock.method(globalThis,'fetch',async()=>{throw Error('unexpected network request')});
  for (const duration of [30,200,321]) {
    provider.openResolved=(url,signal,describe)=>{
      assert.equal(url,album.url);
      describe({...album,duration});
      return Readable.from(['abc']);
    };
    const source=buffer(provider.search('Jane Remover Census Designated',t.signal,null,false,[album]));
    if(duration===321) assert.equal((await source).toString(),'abc');
    else await assert.rejects(source,/matching official recording/);
  }
  provider.openResolved=()=>{throw Error('unavailable')};
  await assert.rejects(buffer(provider.search('title',t.signal,null,false,[album])), /unavailable/);
  assert.equal(lookup.mock.callCount(),0);
});

test('replays are keyed by URL, bounded, and never cache a canceled or failed download',async t=>{
  const cache=new ReplayCache();
  const data=Buffer.alloc(1024*1024,23);
  const meta={sourcePage:'page',duration:321};
  const ctrl=new AbortController();
  const stream=cache.capture('aborted',Readable.from((async function*(){yield data;await wait(20);yield data;})()),ctrl.signal,meta);
  for await (const chunk of stream){ctrl.abort();break;}
  assert.equal(cache.get('aborted',t.signal),undefined);
  await assert.rejects(buffer(cache.capture('broken',Readable.from((async function*(){yield data;throw Error('offline');})()),t.signal,meta)));
  assert.equal(cache.get('broken',t.signal),undefined);
  for (const id of ['one','two','three']) {
    await buffer(cache.capture(id,Readable.from(Array(7).fill(data)),t.signal,meta));
  }
  assert.equal(cache.get('one',t.signal),undefined);
  assert.equal((await buffer(cache.get('two',t.signal))).length,7*data.length);
  assert.equal(cache.calculatedSize,14*data.length);
});

test('optimized mixer keeps exactly the signed PCM of the scalar reference',()=>{
  const tone=Buffer.alloc(FRAME_BYTES+1).subarray(1);
  for (let i=0;i<tone.length;i+=2) tone.writeInt16LE((i*37)%65536-32768,i);
  const mixed=mixFrame(tone);
  for(let i=0;i<tone.length;i+=2) assert.equal(mixed.readInt16LE(i),Math.round(tone.readInt16LE(i)*0.8)||0);
});

test('a replay owns only the bytes played, even if a source reuses its larger buffer',async t=>{
  const cache=new ReplayCache(),storage=Buffer.alloc(1024*1024);
  const sizes=[3,65535,65536,4099,350001,13];
  const expected=Buffer.concat(sizes.map((size,i)=>Buffer.alloc(size,i+1)));
  async function* source(){
    for (const [i,size] of sizes.entries()){
      storage.fill(i+1,19,19+size);
      yield storage.subarray(19,19+size);
    }
  }
  for await (const _ of cache.capture('track',source(),t.signal,{sourcePage:'demo',duration:90})) {}
  storage.fill(0);
  const bytes=await buffer(cache.get('track',t.signal));
  assert.equal(bytes.length,expected.length);
  assert.ok(bytes.equals(expected));
  assert.equal(cache.calculatedSize,expected.length);
});

test('very short clips cannot fill the replay cache with unbounded entries and timers',async()=>{
  const cache=new ReplayCache();
  for(let i=0;i<256;i++){
    const key='source-'+i,signal=new AbortController().signal;
    await buffer(cache.capture(key,[Buffer.alloc(256,i)],signal,{duration:0.02,sourcePage:key}));
  }
  assert.equal(cache.size,128);
  assert.equal(cache.calculatedSize,128*256);
  const {signal}=new AbortController();
  assert.equal(cache.get('source-0',signal),undefined);
  assert.deepEqual(await buffer(cache.get('source-255',signal)),Buffer.alloc(256,255));
  cache.clear();
});

test('a known oversized recording never enters the replay cache, even on early EOF',async t=>{
  const cache=new ReplayCache();
  const packet=Buffer.alloc(65536,55);
  const meta={sourcePage:'demo',duration:650,filesize:12*1024*1024};
  const stream=cache.capture('long',Readable.from([packet]),t.signal,meta);
  assert.deepEqual(await buffer(stream),packet);
  assert.equal(cache.has('long'),false);
  assert.equal(cache.calculatedSize,0);
});

test('unfinished replays share a budget and running out never interrupts playback',async t=>{
  const cache=new ReplayCache(), packet=Buffer.alloc(1024*1024,23);
  const meta={sourcePage:'demo',duration:300};
  for(const fail of [true,false]){
    const ready=Promise.withResolvers(), release=Promise.withResolvers();
    let active=0;
    async function* source(){
      for(let i=0;i<8;i++)yield packet;
      if(++active===2)ready.resolve();
      await release.promise;
      if(fail)throw Error('offline');
    }
    const tasks=['left','right'].map(async key=>{
      let n=0;
      for await(const part of cache.capture(key,source(),t.signal,meta))n+=part.length;
      return n;
    });
    await ready.promise;
    const extra=await buffer(cache.capture('extra',[packet],t.signal,meta));
    release.resolve();
    assert.deepEqual(extra,packet);
    assert.equal(cache.has('extra'),false);
    if(fail)await Promise.all(tasks.map(p=>assert.rejects(p,/offline/)));
    else assert.deepEqual(await Promise.all(tasks),[8*packet.length,8*packet.length]);
  }
  assert.equal(cache.calculatedSize,16*packet.length);
});

test('finishing an exact artist and title can reuse an album suggestion without another lookup',async t=>{
  const { discover, rememberSuggestion }=await import('../dist/discovery.js');
  const song={artist:'Aphex Twin',title:'Windowlicker',rank:0,provider:'music',videoType:'MUSIC_VIDEO_TYPE_ATV',url:'first'};
  const network=t.mock.method(globalThis,'fetch',async()=>Response.json({contents:[]}));
  rememberSuggestion(song);
  for(const q of ['Aphex Twin Windowlicker','Windowlicker — Aphex Twin']) assert.deepEqual(await discover(q),[song]);
  assert.equal(network.mock.callCount(),0);
  for(const q of ['Windowlicker','Aphex Twin Windowlicker edit','Aphex Twon Windowlicker']) assert.deepEqual(await discover(q),[]);
  rememberSuggestion({...song,url:'second'});
  assert.deepEqual(await discover('Aphex Twin Windowlicker'),[]);
});

import { instant } from '../dist/discovery.js';

test('fast start requires a single verified original, with no clip, edit or preview', async t => {
  const title = 'Autobahn';
  const artist = 'Kraftwerk';
  const videoId = 'H9nZgVYxh9M';
  const config = { musicVideoType: 'MUSIC_VIDEO_TYPE_ATV' };
  const row = {
    playlistItemData: { videoId },
    flexColumns: [[title], ['Titre', ' • ', artist]].map(parts => ({
      musicResponsiveListItemFlexColumnRenderer: {text:{runs:parts.map(text => ({text}))}}
    })),
    overlay: {musicItemThumbnailOverlayRenderer: {content: {musicPlayButtonRenderer: {
      playNavigationEndpoint: {watchEndpoint: {watchEndpointMusicSupportedConfigs: {watchEndpointMusicConfig: config}}}
    }}}}
  };
  const contents = [{ musicResponsiveListItemRenderer: row }];
  t.mock.method(globalThis, 'fetch', async () => Response.json({contents}));
  const track = {title, uploader: artist+' - Topic', duration:283, id:videoId};
  let meta = track;
  const resolver = {resolve(url, speculative, signal) {
    assert.equal(url, 'https://www.youtube.com/watch?v='+videoId);
    assert.equal(speculative, false);
    assert.equal(signal, t.signal);
    return meta;
  }};
  const select = (query='Kraftwerk Autobahn') => instant(query, resolver, t.signal);
  assert.equal((await select())[0].duration,283);
  assert.equal((await select('Autobahn — Kraftwerk'))[0].artist,artist);
  assert.equal(await select('Kraftwerk Trans-Europe Express'),undefined);
  for (const change of [{title:'Autobahn (Radio Edit)'}, {uploader:'Cover'}, {duration:30}]) {
    meta = {...track,...change};
    assert.equal(await select(),undefined);
  }
  meta = track;
  contents.push(contents[0]);
  assert.equal(await select(),undefined);
  contents.pop();
  config.musicVideoType = 'MUSIC_VIDEO_TYPE_OMV';
  assert.equal(await select(),undefined);
});

test('an exact fast result starts before a stalled full search and wins just once',async t=>{
  const {PublicAudio} = await import('../dist/external.js');
  const audio = new PublicAudio();
  t.after(()=>{ audio.youtube.close(); });
  const slow = Promise.withResolvers();
  let resolveCount = 0;
  const artist = 'Aphex Twin';
  const title = 'Alberto Balsalm';
  const videoId = '12345678901';
  const watchEndpointMusicConfig = {musicVideoType:'MUSIC_VIDEO_TYPE_ATV'};
  const watchEndpoint = {watchEndpointMusicSupportedConfigs:{watchEndpointMusicConfig}};
  const row = {
    flexColumns:[[title],['Titre',' • ',artist]].map(runs=>({
      musicResponsiveListItemFlexColumnRenderer:{text:{runs:runs.map(text=>({text}))}}
    })),
    playlistItemData:{videoId},
    overlay:{musicItemThumbnailOverlayRenderer:{content:{musicPlayButtonRenderer:{playNavigationEndpoint:{watchEndpoint}}}}}
  };
  t.mock.method(globalThis,'fetch',async url=>{
    if (url.includes('get_search_suggestions')) return Response.json({contents:[{musicResponsiveListItemRenderer:row}]});
    await slow.promise;
    return Response.json({contents:[]});
  });
  audio.youtube.lookup=async id=>{resolveCount++;return {id,title,uploader:artist,duration:210}};
  try {
    const track=await audio.pick(artist+' '+title,AbortSignal.timeout(1000));
    assert.equal(track.externalUrl,'https://www.youtube.com/watch?v='+videoId);
    assert.equal(track.name,artist+' — '+title);
  } finally {slow.resolve()}
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(resolveCount,1);
});

test('artist-only fast start skips a clip and verifies the album artist before committing', async t => {
  const renderer = (id,type,title) => ({musicResponsiveListItemRenderer:{
    playlistItemData:{videoId:id},
    flexColumns:[[title],['Titre',' • ','underscores']].map(parts => ({
      musicResponsiveListItemFlexColumnRenderer:{text:{runs:parts.map(text=>({text}))}}
    })),
    overlay:{musicItemThumbnailOverlayRenderer:{content:{musicPlayButtonRenderer:{
      playNavigationEndpoint:{watchEndpoint:{
        watchEndpointMusicSupportedConfigs:{watchEndpointMusicConfig:{musicVideoType:type}}
      }}
    }}}}
  }});
  t.mock.method(globalThis,'fetch',async()=>Response.json({contents:[
    renderer('6TYsOMYaz6E','MUSIC_VIDEO_TYPE_OMV','Where did you fall'),
    renderer('2viUnNPFuRQ','MUSIC_VIDEO_TYPE_ATV','The fish song')
  ]}));
  let artist='underscores';
  const player={resolve(url) {
    assert.equal(url,'https://www.youtube.com/watch?v=2viUnNPFuRQ');
    return {duration:671,title:'The fish song',uploader:artist+' - Topic'};
  }};
  assert.equal((await instant('underscores',player,t.signal))[0].title,'The fish song');
  artist='Other Artist';
  assert.equal(await instant('underscores',player,t.signal),undefined);
  assert.equal(await instant('underscores Where did you fall',player,t.signal),undefined);
});
