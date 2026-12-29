import {test} from 'node:test';
import {getEventListeners} from 'node:events';
import assert from 'node:assert/strict';
import {rankSongs} from '../dist/discovery.js';
import {VoiceStatus} from '../dist/status.js';
import {VoicePanel} from '../dist/panel.js';

const lips={artist:'Jane Remover',title:'lips',provider:'music',rank:0,duration:197,url:'https://www.youtube.com/watch?v=d6PVeU7abgA'};
test('a one-letter artist typo accepts an exact title in either order, without relaxing edition checks',()=>{
  const results=[lips,{...lips,artist:'Another Jane',title:'Lipz',rank:1,url:'other'}];
  for(const query of ['Jane Removvr — Lips','Lips — Jane Removvr','Jane Remover — Lips','Jane Removvr - Lips']){
    assert.deepEqual(rankSongs(query,results).map(x=>x.url),[lips.url],query);
  }
  for(const other of [{artist:'Other Artist'},{artist:'Jane Remover',title:'lips (remix)'},{title:'Lines'},{title:'lips (radio edit)'},{artist:'Jane Remover Tribute'}]){
    assert.deepEqual(rankSongs('Jane Removvr — Lips',[{...lips,...other}]),[]);
  }
});

test('missing channel status enables playback status and stop clears it', async()=>{
  const writes=[];
  const rest={get:async()=>({}), put:async(route,{body})=>writes.push(body.status)};
  const session={current:{name:'Jane Remover — lips'},player:{state:{status:'playing'}}};
  const status=new VoiceStatus({id:'1',client:{rest}},session);
  assert.equal(await status.start(),true);
  session.player.state.status='idle';
  await status.sync();
  status.observe('');
  assert.equal(status.enabled,true);
  session.closed=true;
  await status.sync();
  assert.deepEqual(writes,['♫ Jane Remover — lips',null]);
});

test('only the main player uploads the CD and later edits reuse it',()=>{
  const session={current:{...lips,id:'123',name:'Jane Remover — lips'},queue:[],player:{state:{status:'playing'}}};
  const panel=session.panel=new VoicePanel({},session);
  panel.cover={name:'k7-123.gif',data:Buffer.from('GIF89a')};
  const card=panel.payload();
  assert.equal(card.embeds[0].thumbnail.url,'attachment://k7-123.gif');
  assert.equal(card.files.length,1);
  panel.uploaded=panel.cover;
  panel.message={embeds:[{thumbnail:{url:'https://cdn.discordapp.com/attachments/k7-123.gif'}}]};
  assert.equal(panel.payload().files,undefined);
  assert.equal(panel.payload().embeds[0].thumbnail.url,'attachment://k7-123.gif');
  assert.equal(card.embeds[0].image,undefined);
  assert.equal(panel.payload().embeds.length,1);
});

import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { PublicAudio } from '../dist/external.js';
import { directAudio } from '../dist/youtube.js';
const meta={id:'d6PVeU7abgA',title:'lips',artist:'Jane Remover',duration:196,filesize:6,url:'https://test.googlevideo.com/videoplayback'};
test('direct playback validates the full audio response and video ID before playback',async t=>{
  let details;
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response('abcdef',{status:206,headers:{
    'content-length':'6','content-type':'audio/webm','content-range':'bytes 0-5/6'}}));
  for (const bad of [{id:'differentID'},{title:'lips (preview)'},{duration:0},{duration:9000},{is_live:true},{has_drm:true},{url:'https://example.net'}]) {
    await assert.rejects(text(directAudio({...meta,...bad},lips.url,t.signal)));
  }
  assert.equal(fetch.mock.callCount(),0);
  assert.equal(await text(directAudio(meta,lips.url,t.signal,d=>{details=d;})),'abcdef');
  assert.equal(details.sourcePage,lips.url);
  assert.equal(details.name,'Jane Remover — lips');
  fetch.mock.mockImplementation(async()=>new Response('abc',{status:206,headers:{
    'content-length':'3','content-type':'audio/webm','content-range':'bytes 0-2/6'}}));
  await assert.rejects(text(directAudio(meta,lips.url,t.signal)));
});

test('direct playback falls back on the exact same video, never after cancellation or partial playback',async t=>{
  const provider=new PublicAudio(process.execPath);
  provider.youtube={resolve:async()=>meta};
  const seen=[];
  provider.open=url=>{seen.push(url);return Readable.from(['backup']);};
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:403}));
  assert.equal(await text(provider.youtubeStream(lips.url,t.signal)),'backup');
  assert.equal(fetch.mock.callCount(),1,'a fresh 403 should not cost another full lookup');
  const controller=new AbortController();
  fetch.mock.mockImplementation(async()=>{controller.abort();throw Error();});
  await assert.rejects(text(provider.youtubeStream(lips.url,controller.signal)));
  fetch.mock.mockImplementation(async()=>new Response('abc',{status:200,headers:{
    'content-length':'6','content-type':'audio/webm'}}));
  await assert.rejects(text(provider.youtubeStream(lips.url,t.signal)),/Incomplete audio/);
  assert.deepEqual(seen,[lips.url]);
});

test('a guest recording cannot replace a solo album track with the same title',async t=>{
  const original={...lips,artist:'Ninajirachi',title:'iPod Touch (Radio Edit)',duration:208,url:'https://www.youtube.com/watch?v=SXoQHp2cQQc'};
  const guest={...original,title:'iPod Touch',provider:'video',official:true,duration:215,url:'https://www.youtube.com/watch?v=WkLMsQHLFtk'};
  const renderer={playlistItemData:{videoId:'SXoQHp2cQQc'},flexColumns:['iPod Touch (Radio Edit)','Ninajirachi'].map((text,i)=>({
    musicResponsiveListItemFlexColumnRenderer:{text:{runs:i?[{text},{text:' • '},{text:'I Love My Computer'},{text:' • '},{text:'3:28'}]:[{text}]}}
  }))};
  t.mock.method(globalThis,'fetch',async url=>{
    if(String(url).includes('itunes.apple.com'))return Response.json({results:[{
      artistName:'Ninajirachi',trackName:original.title,collectionName:'I Love My Computer',trackTimeMillis:206067}]});
    if(String(url).includes('music.youtube.com'))return Response.json({contents:[{musicResponsiveListItemRenderer:renderer}]});
    return Response.json({contents:[{videoRenderer:{title:{simpleText:guest.title},videoId:'WkLMsQHLFtk',lengthText:{simpleText:'3:35'},
      ownerText:{simpleText:'Ninajirachi - Topic'}}}]});
  });
  const a=new PublicAudio(process.execPath);
  const hits=await a.candidates('Ninajirachi iPod Touch',t.signal);
  assert.equal(hits[0].url,original.url);
  assert.ok(!hits.some(x=>x.url===guest.url));
});

import {YouTubeResolver} from '../dist/youtube.js';
test('a prediction shares only the same video and cancellation frees its request',async t=>{
  const y=new YouTubeResolver(),calls=[];
  t.after(()=>y.close());
  y.lookup=(id,signal)=>new Promise(resolve=>{
    calls.push({id,resolve});
    signal.addEventListener('abort',()=>resolve(null),{once:true});
  });
  const prediction=y.resolve(lips.url,true);
  const controller=new AbortController();
  assert.equal(y.resolve(lips.url,false,controller.signal),prediction);
  controller.abort();
  const url='https://www.youtube.com/watch?v=A2VpR8HahKc';
  const other=y.resolve(url,false,t.signal);
  assert.equal(await prediction,null);
  calls[1].resolve({id:'A2VpR8HahKc'});
  assert.equal((await other).id,'A2VpR8HahKc');
  assert.deepEqual(calls.map(c=>c.id),['d6PVeU7abgA','A2VpR8HahKc']);
  assert.equal(y.resolve(url).id,'A2VpR8HahKc');
  const job=y.resolve(lips.url);
  calls[2].resolve({id:'incorrectId'});
  assert.equal(await job,null);
});

test('native player needs no worker, expires cached metadata and rejects unavailable audio',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']});
  const y=new YouTubeResolver();
  t.after(()=>y.close());
  const videoDetails={videoId:meta.id,title:'lips',author:'Jane Remover - Topic',lengthSeconds:'196'};
  const format={itag:140,url:meta.url,contentLength:'3181351',mimeType:'audio/mp4',approxDurationMs:'196420'};
  const payload={videoDetails,playabilityStatus:{status:'OK'},streamingData:{adaptiveFormats:[format]}};
  let body=payload;
  const calls=t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(JSON.parse(opts.body).videoId,meta.id);
    return Response.json(body);
  });
  const first=await y.resolve(lips.url);
  assert.equal(first.id,meta.id);
  assert.equal(first.filesize,3181351);
  assert.equal(y.resolve(lips.url),first);
  t.mock.timers.tick(180001);
  assert.equal((await y.resolve(lips.url)).id,meta.id);
  assert.equal(calls.mock.callCount(),2);
  for(const patch of [{playabilityStatus:{status:'LOGIN_REQUIRED'}},{adSlots:[{}]},
    {videoDetails:{...videoDetails,videoId:'A2VpR8HahKc'}},{videoDetails:{...videoDetails,isLiveContent:true}},
    ...[{drmFamilies:['widevine']},{approxDurationMs:'30000'},{audioTrack:{audioIsDefault:false}}].map(change=>({
      streamingData:{adaptiveFormats:[{...format,...change}]}}))]){
    y.close();
    body={...payload,...patch};
    assert.equal(await y.resolve(lips.url),null);
  }
});

import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {discFor,renderDisc} from '../dist/artwork.js';
import {skipMessage} from '../dist/views.js';

test('GIF encoder produces a looping disc with multiple frames',async t=>{
  const data=await renderDisc(readFileSync(new URL('../icon.png',import.meta.url)),t.signal);
  assert.equal(data.subarray(0,6).toString(),'GIF89a');
  assert.ok(data.includes(Buffer.from('NETSCAPE2.0')));
  const probe=execFileSync('ffprobe',['-v','error','-count_frames','-show_entries','stream=nb_read_frames,codec_name,width,height','-of','json','pipe:0'],{input:data});
  const [stream]=JSON.parse(probe).streams;
  assert.deepEqual([stream.codec_name,stream.width,stream.height,Number(stream.nb_read_frames)],['gif',160,160,48]);
});

test('only identical artwork URLs reuse a disc across rooms, never just a song name',async t=>{
  const image=readFileSync(new URL('../icon.png',import.meta.url));
  const seen=[];
  t.mock.method(globalThis,'fetch',async (url,{redirect})=>{
    assert.equal(redirect,'error');
    seen.push(url.href);
    return new Response(image,{headers:{'content-type':'image/png'}});
  });
  const [a,b]=['a','b'].map(id=>'https://is1-ssl.mzstatic.com/image/'+id+'.png');
  const [first,second,again]=await Promise.all([
    discFor({name:'Same title',artwork:a},t.signal),
    discFor({name:'Same title',artwork:b},t.signal),
    discFor({name:'Different song on that album',cover:a},t.signal)
  ]);
  assert.ok(first?.length && second?.length);
  assert.deepEqual(seen,[a,b]);
  assert.equal(first,again);
});

test('untrusted, oversized and non-image covers never reach the renderer',async t=>{
  const cancelled=[];
  const attempts=t.mock.method(globalThis,'fetch',async url=>{
    const big=url.pathname==='/big';
    const body=new ReadableStream({
      start(controller){controller.enqueue(new Uint8Array(big?4*1024*1024+1:2))},
      cancel(){cancelled.push(url.pathname)}
    });
    return new Response(body,{headers:{'content-type':big?'image/png':'text/html'}});
  });
  const track={name:'Cover',cover:'https://is1-ssl.mzstatic.com.example/test',artwork:'https://f4.bcbits.com/big'};
  assert.equal(await discFor(track,t.signal),undefined);
  assert.equal(await discFor({...track,artwork:'https://f4.bcbits.com/not-an-image'},t.signal),undefined);
  assert.equal(attempts.mock.callCount(),2);
  assert.deepEqual(cancelled,['/big','/not-an-image']);
});

test('the player follows text commands and skip names both recordings',async()=>{
  let deleted=0,posted=0;
  const session={current:{...lips,name:'Jane Remover — lips',sourcePage:lips.url},queue:[{name:'Jane Remover — Census Designated',catalogUrl:'https://music.apple.com/fr/song/123'}],player:{state:{status:'paused'}}};
  const panel=new VoicePanel({id:'first'},session);
  panel.message={delete:async()=>deleted++};
  panel.follow({id:'second',send:async payload=>{posted++;return payload}});
  clearTimeout(panel.timer);
  await panel.render();
  assert.equal(deleted,1);assert.equal(posted,1);
  assert.equal(panel.message.embeds[0].url,lips.url);
  assert.equal(panel.message.components[0].components[1].label,'Skip to Jane Remover — Census Designated');
  assert.equal(skipMessage(session.current,session.queue[0]),'Skipped [Jane Remover — lips](<'+lips.url+'>) → [Jane Remover — Census Designated](<https://music.apple.com/fr/song/123>)');
  assert.match(skipMessage(session.current),/End of queue/);
});

test('direct stream follows only CDN redirects for the same recording and refreshes one expired URL',async t=>{
  const provider=new PublicAudio(process.execPath);
  let resolves=0;
  provider.youtube={resolve:()=>({...meta,url:meta.url+'?id=abc&n='+(++resolves)})};
  const calls=[];
  const request=t.mock.method(globalThis,'fetch',async(url,{redirect})=>{
    assert.equal(redirect,'manual');
    calls.push(url.href);
    if(calls.length===1)return new Response(null,{status:403});
    if(calls.length===2)return Response.redirect('https://cdn.googlevideo.com/video?id=abc');
    return new Response('abcdef',{headers:{'content-type':'audio/webm','content-length':'6'}});
  });
  assert.equal(await text(provider.youtubeStream(lips.url,t.signal)),'abcdef');
  assert.equal(resolves,2);assert.equal(calls.length,3);
  for(const location of ['https://unrelated.example/video?id=abc','https://cdn.googlevideo.com/video?id=def']){
    request.mock.mockImplementation(async()=>Response.redirect(location));
    await assert.rejects(text(directAudio({...meta,url:meta.url+'?id=abc'},lips.url,t.signal)),/No direct audio|Recording changed/);
  }
});

test('typing keeps the latest prediction and a failed signed URL cannot be used again',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const y=new YouTubeResolver(), sent=[];
  y.lookup=async id=>{sent.push(id);return id===meta.id?meta:{id};};
  t.after(()=>y.close());
  const other='https://www.youtube.com/watch?v=A2VpR8HahKc';
  const {autocomplete}=await import('../dist/suggestions.js');
  const i={guildId:'g',user:{id:'u'},respond:()=>{}};
  await Promise.all([other,lips.url].map(value=>autocomplete(i,value,false,y)));
  await y.resolve(lips.url);
  await autocomplete(i,other,false,y);
  await y.resolve(other);
  assert.deepEqual(sent,[meta.id,'A2VpR8HahKc']);
  assert.equal(y.resolve(lips.url),meta);
  y.invalidate(meta);
  await y.resolve(lips.url);
  assert.equal(sent.length,3);
});

import {firstDirectAudio} from '../dist/youtube.js';
function fullAudio() {
  return new Response('abcdef',{status:206,headers:{
    'content-length':'6','content-type':'audio/mp4','content-range':'bytes 0-5/6'}});
}
test('AAC starts without bringing up the other player and a refused URL stays on the same ID',async t=>{
  const provider=new PublicAudio(process.execPath);
  const seen=[];
  provider.youtube={resolve:async url=>{seen.push(url);return meta;}};
  provider.open=(url,signal,describe)=>{
    seen.push(url);
    describe({title:'backup'});
    return Readable.from(['abcdef']);
  };
  const request=t.mock.method(globalThis,'fetch',async()=>fullAudio());
  const titles=[];
  const play=()=>text(provider.youtubeStream(lips.url,t.signal,d=>titles.push(d.title)));
  assert.equal(await play(),'abcdef');
  assert.deepEqual(seen,[lips.url]);
  request.mock.mockImplementation(async url=>url.search ? fullAudio() : new Response(null,{status:403}));
  assert.equal(await play(),'abcdef');
  assert.deepEqual(seen,Array(3).fill(lips.url));
  assert.deepEqual(titles,['lips','backup']);
});

test('a stalled transport loses the race and cannot append bytes or replace the title',async t=>{
  let loser;
  t.mock.method(globalThis,'fetch',async(url,{signal})=>{
    if (url.search) return fullAudio();
    loser=signal;
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  });
  const result=await firstDirectAudio(lips.url,t.signal,{resolve:()=>meta},
    (signal,describe)=>directAudio({...meta,url:meta.url+'?alt',title:'second'},lips.url,signal,describe),5);
  assert.equal(loser.aborted,true);
  assert.equal(result.details.title,'second');
  assert.equal(result.first.toString()+await text(result.stream),'abcdef');
});

test('skip interrupts both outstanding metadata requests and suppresses fallback',async()=>{
  const ready=Promise.withResolvers();
  const controller=new AbortController();
  const signals=[];
  const player={resolve:(_url,_spec,signal)=>{
    signals.push(signal);
    if(signals.length===2) ready.resolve();
    return new Promise(resolve=>signal.addEventListener('abort',()=>resolve(null),{once:true}));
  }};
  const pending=firstDirectAudio(lips.url,controller.signal,player,signal=>player.resolve(lips.url,false,signal),1);
  await ready.promise;
  controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
  assert.ok(signals.every(s=>s.aborted));
});

test('one CLI attempt on direct failure and no switch after a partial track',async t=>{
  const provider=new PublicAudio(process.execPath);
  provider.youtube={resolve:async()=>meta};
  let cli=0;
  provider.open=url=>{assert.equal(url,lips.url);cli++;return Readable.from(['backup']);};
  const request=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:403}));
  assert.equal(await text(provider.youtubeStream(lips.url,t.signal)),'backup');
  assert.equal(request.mock.callCount(),1);
  request.mock.mockImplementation(async()=>new Response('abc',{headers:{'content-type':'audio/mp4','content-length':'6'}}));
  await assert.rejects(text(provider.youtubeStream(lips.url,t.signal)),/Incomplete audio/);
  assert.equal(cli,1);
});

import {frames as pcmFrames} from '../dist/audio.js';
import {FRAME_BYTES} from '../dist/mixer.js';
test('only initial digital zeros on YouTube are shortened, preserving quiet onsets and pauses',async()=>{
  const silent=Buffer.alloc(FRAME_BYTES);
  const quiet=Buffer.from(silent);
  quiet.writeInt16LE(1,FRAME_BYTES-2);
  const trim=(frames,sourcePage=lips.url)=>Array.fromAsync(pcmFrames(frames,1,{sourcePage}));
  const music=[quiet,silent,silent,silent,quiet];
  assert.deepEqual(await trim([silent,...music]),music);
  assert.deepEqual(await trim([...Array(23).fill(silent),...music]),music);
  assert.deepEqual(await trim([...Array(42).fill(silent),...music]),[...Array(12).fill(silent),...music]);
  const first=frames=>Array.fromAsync(pcmFrames(frames,1,{sourcePage:lips.url},60));
  assert.deepEqual(await first([...Array(49).fill(silent),...music]),music);
  assert.deepEqual(await first([...Array(64).fill(silent),...music]),[...Array(4).fill(silent),...music]);
  const intro=[silent,silent,silent,...music];
  assert.deepEqual(await trim(intro,'https://soundcloud.com/artist/song'),intro);
});

test('a prediction only reads the intro, playback continues at the exact next byte', async t=>{
  const y=new YouTubeResolver();
  t.after(()=>y.close());
  const size=96*1024, data={...meta,filesize:size+6}, ranges=[];
  y.lookup=async()=>data;
  t.mock.method(globalThis,'fetch',async(url,{headers})=>{
    ranges.push(headers.Range);
    const first=ranges.length===1;
    const bytes=first ? Buffer.alloc(size,65) : Buffer.from('second');
    return new Response(bytes,{status:206,headers:{'content-type':'audio/mp4',
      'content-length':String(bytes.length),'content-range':headers.Range.replace('=',' ')+'/'+data.filesize}});
  });
  const result=await y.resolve(lips.url,true);
  await result.prefix;
  assert.deepEqual(ranges,['bytes=0-98303']);
  assert.equal(await text(directAudio(result,lips.url,t.signal)),'A'.repeat(size)+'second');
  assert.deepEqual(ranges,['bytes=0-98303','bytes=98304-98309']);
});

test('if the CDN ignores the intro range restart a full validated stream before output',async t=>{
  const y=new YouTubeResolver(),data={...meta,filesize:100000};
  y.lookup=async()=>data;
  t.after(()=>y.close());
  const requests=t.mock.method(globalThis,'fetch',async()=>new Response('b'.repeat(100000),{
    headers:{'content-type':'audio/mp4','content-length':'100000'}}));
  const result=await y.resolve(lips.url,true);
  assert.equal(await result.prefix,null);
  assert.equal(await text(directAudio(result,lips.url,t.signal)),'b'.repeat(100000));
  assert.equal(requests.mock.callCount(),2);
});

test('an aborted second range never becomes a cached replay',async t=>{
  const provider=new PublicAudio(process.execPath);
  const payload={...meta,filesize:110000,prefix:Promise.resolve(Buffer.alloc(96*1024))};
  provider.youtube={resolve:async()=>payload};
  provider.open=()=>assert.fail('never restart inside a partial stream');
  t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:403}));
  await assert.rejects(text(provider.openResolved(lips.url,t.signal)),/403/);
  assert.equal(provider.replays.get(lips.url,t.signal),undefined);
});

import {prepareDecoder, openAudio, stopStandby} from '../dist/audio.js';
import {once as eventOnce} from 'node:events';
test('the standby decoder is single-use, shares no audio and releases a stale pipe',{timeout:10000},async t=>{
  const child=prepareDecoder();
  const closed=eventOnce(child,'close');
  assert.equal(prepareDecoder(),child);
  const wav=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=1','-f','wav','pipe:1']);
  const controller=new AbortController();
  t.after(()=>controller.abort());
  const audio=openAudio({openSource:()=>Readable.from([wav])},controller,()=>assert.fail('decode'),{pcm:true});
  assert.equal((await Array.fromAsync(audio.playStream)).length,50);
  assert.equal((await closed)[0],0);
  const next=prepareDecoder();
  assert.notEqual(next,child);
  assert.equal((await eventOnce(next,'close'))[1],'SIGKILL');
});

test('shutdown releases an unused decoder without killing its replacement',{timeout:3000},async t=>{
  t.after(()=>stopStandby());
  const first=prepareDecoder();
  const ended=eventOnce(first,'close');
  stopStandby();
  const replacement=prepareDecoder();
  const end=eventOnce(replacement,'close');
  assert.notEqual(replacement,first);
  stopStandby(first);
  assert.equal(replacement.killed,false);
  stopStandby();
  stopStandby();
  assert.equal((await ended)[1],'SIGKILL');
  assert.equal((await end)[1],'SIGKILL');
});

test('skip completes even when the provider ignores cancellation',async () => {
  const request = new AbortController();
  const stuck = {resolve:()=>new Promise(()=>{})};
  const result = firstDirectAudio(lips.url,request.signal,stuck,()=>stuck.resolve(),2000);
  request.abort();
  await assert.rejects(result,{name:'AbortError'});
});

test('one guild skipping cannot cancel a shared lookup for another guild',async t=>{
  const y=new YouTubeResolver(),skip=new AbortController();
  t.after(()=>y.close());
  const pending=Promise.withResolvers();
  y.lookup=(_,signal)=>{
    signal.addEventListener('abort',()=>pending.reject(signal.reason),{once:true});
    return pending.promise;
  };
  y.resolve(lips.url,false,skip.signal);
  const remaining=y.resolve(lips.url,false,t.signal);
  skip.abort();
  pending.resolve(meta);
  assert.equal(await remaining,meta);
});

test('predictions leave room for playback and shutdown cancels every outstanding request',async t=>{
  const pending=new Map(), first=new AbortController();
  const y=new YouTubeResolver((id,signal)=>{
    const reply=Promise.withResolvers();
    pending.set(id,{...reply,signal});
    return reply.promise; // A provider can ignore AbortSignal.
  });
  t.after(()=>y.close());
  const url=i=>'https://www.youtube.com/watch?v='+String(i).padStart(11,'0');
  const guesses=Array.from({length:100},(_,i)=>y.resolve(url(i),true));
  assert.ok(pending.size>0 && pending.size<=4);
  const shared=y.resolve(url(0),false,first.signal);
  assert.equal(guesses[0],shared);
  const rooms=[new AbortController(),new AbortController()];
  const started=Array.from({length:12},(_,i)=>y.resolve(url(100+i),false,rooms[i%2].signal));
  const id=url(111).slice(-11);
  pending.get(id).resolve({id});
  assert.deepEqual(await started.pop(),{id});
  first.abort();
  assert.equal(await shared,null);
  y.close();
  assert.ok([...pending.values()].every(job=>job.signal.aborted));
  assert.ok((await Promise.all([...started,...guesses])).every(x=>x==null));
  for(const {signal} of rooms){
    assert.equal(signal.aborted,false);
    assert.equal(getEventListeners(signal,'abort').length,0);
  }
});

test('evicting a speculative intro releases its network stream',async t=>{
  const y=new YouTubeResolver(async id=>({...meta,id,filesize:200000}));
  t.after(()=>y.close());
  const requests=[];
  t.mock.method(globalThis,'fetch',(url,{signal})=>new Promise((resolve,reject)=>{
    requests.push(signal);
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }));
  const predictions=[];
  for(let i=0;i<20;i++) predictions.push(await y.resolve('https://www.youtube.com/watch?v='+String(i).padStart(11,'0'),true));
  assert.ok(requests.length>0);
  assert.ok(requests.filter(s=>!s.aborted).length<=8);
  y.close();
  assert.ok(requests.every(s=>s.aborted));
  await Promise.all(predictions.map(row=>row.prefix));
});

test('unsupported player fields retry once without changing the requested video',async t=>{
  const y=new YouTubeResolver();
  t.after(()=>y.close());
  const calls=t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(JSON.parse(options.body).videoId,meta.id);
    if(url.includes('fields=')) return new Response(null,{status:400});
    return Response.json({videoDetails:{videoId:meta.id,title:'lips',lengthSeconds:'196'},
      playabilityStatus:{status:'OK'},streamingData:{adaptiveFormats:[{
        itag:140,url:meta.url,contentLength:'3181351',mimeType:'audio/mp4',approxDurationMs:'196420'
      }]}});
  });
  assert.equal((await y.resolve(lips.url)).id,meta.id);
  assert.equal(calls.mock.callCount(),2);
});

test('YouTube silence trimming uses the resolved source when the decoder opens lazily',async()=>{
  const track={};
  const zero=Buffer.alloc(FRAME_BYTES), note=Buffer.alloc(FRAME_BYTES,7);
  async function* delayed(){
    track.sourcePage=lips.url;
    yield Buffer.concat([...Array(20).fill(zero),note]);
  }
  assert.deepEqual((await Array.fromAsync(pcmFrames(delayed(),1,track))).map(frame=>frame[0]),[7]);
});

test('identified album audio can start before video search, approximate titles wait for both',async t=>{
  const {discover}=await import('../dist/discovery.js');
  const video=Promise.withResolvers();
  const watchEndpointMusicConfig={musicVideoType:'MUSIC_VIDEO_TYPE_ATV'};
  const watchEndpoint={watchEndpointMusicSupportedConfigs:{watchEndpointMusicConfig}};
  const musicPlayButtonRenderer={playNavigationEndpoint:{watchEndpoint}};
  const song={
    overlay:{musicItemThumbnailOverlayRenderer:{content:{musicPlayButtonRenderer}}},
    playlistItemData:{videoId:meta.id},
    flexColumns:[['lips'],['Jane Remover',' • ','3:16']].map(col=>({
      musicResponsiveListItemFlexColumnRenderer:{text:{runs:col.map(text=>({text}))}}
    }))
  };
  t.mock.method(globalThis,'fetch',async url=>url.includes('music.youtube.com')
    ? Response.json({contents:[{musicResponsiveListItemRenderer:song}]})
    : video.promise.then(()=>Response.json({contents:[]})));
  const exact=discover('Jane Removvr — Lips');
  const uncertain=discover('Jane Remover Lipz');
  const ready=[];
  exact.then(()=>ready.push('exact'));
  uncertain.then(()=>ready.push('uncertain'));
  await new Promise(resolve=>setImmediate(resolve));
  video.resolve();
  assert.deepEqual(ready,['exact']);
  await Promise.all([exact,uncertain]);
  assert.deepEqual(ready,['exact','uncertain']);
});

test('the continuation reuses the validated intro CDN without following the same redirect twice',async t=>{
  const y=new YouTubeResolver();
  t.after(()=>y.close());
  const data={...meta,filesize:96*1024+6,url:meta.url+'?id=abc'};
  y.lookup=async()=>data;
  const hosts=[];
  t.mock.method(globalThis,'fetch',async(url,{headers})=>{
    hosts.push(url.hostname);
    if(url.hostname==='test.googlevideo.com')return Response.redirect('https://edge.googlevideo.com/video?id=abc');
    const [start,end]=headers.Range.slice(6).split('-').map(Number);
    return new Response(Buffer.alloc(end-start+1),{status:206,headers:{'content-type':'audio/mp4',
      'content-length':String(end-start+1),'content-range':headers.Range.replace('=',' ')+'/'+data.filesize}});
  });
  await y.resolve(lips.url,true);
  await data.prefix;
  assert.equal((await text(directAudio(data,lips.url,t.signal))).length,data.filesize);
  assert.deepEqual(hosts,['test.googlevideo.com','edge.googlevideo.com','edge.googlevideo.com']);
});

test('a redirect to an invalid audio response cannot poison the cached URL',async t=>{
  const data={...meta,url:meta.url+'?id=abc'};
  t.mock.method(globalThis,'fetch',async url=>url.hostname==='test.googlevideo.com'
    ? Response.redirect('https://edge.googlevideo.com/video?id=abc') : new Response(null,{status:403}));
  await assert.rejects(text(directAudio(data,lips.url,t.signal)),/403/);
  assert.equal(data.url,meta.url+'?id=abc');
});

test('a stalled CDN gets one same-file retry before the expensive alternate extractor',async t=>{
  const y=new YouTubeResolver();
  t.after(()=>y.close());
  y.lookup=async()=>({...meta});
  const requests=[];
  const backup=t.mock.fn(async()=>null);
  t.mock.method(globalThis,'fetch',async(url,{signal})=>{
    requests.push({url:url.href,signal});
    if(requests.length===2)return fullAudio();
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  });
  const result=await firstDirectAudio(lips.url,t.signal,y,backup);
  assert.equal(result.first.toString()+await text(result.stream),'abcdef');
  assert.equal(result.details.sourcePage,lips.url);
  assert.deepEqual(requests.map(r=>r.url),[meta.url,meta.url]);
  assert.equal(requests[0].signal.aborted,true);
  assert.equal(backup.mock.callCount(),0);
});
