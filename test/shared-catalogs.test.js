import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {buffer} from 'node:stream/consumers';
import {soundcloudMatches} from '../dist/soundcloud.js';
import {bandcampMatches} from '../dist/bandcamp-search.js';
import {PublicAudio} from '../dist/external.js';
import {provider} from '../dist/provider.js';
import {searchYtm} from '../dist/ytm.js';

const item={artist:'Workshop',title:'Clock',duration:180};
const burst=fn=>Promise.all(Array.from({length:6},fn));

test('concurrent SoundCloud fallbacks share a single extractor and rank every recording independently',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'k7-audio-test-'));
  const path=process.env.PATH;
  t.after(async()=>{process.env.PATH=path;await rm(folder,{recursive:true,force:true})});
  await writeFile(join(folder,'yt-dlp'),`#!${process.execPath}
const entry={uploader:'Workshop',title:'Clock',duration:180,webpage_url:'https://soundcloud.com/workshop/run'+process.pid};
process.stdout.write(JSON.stringify({entries:[entry]}));
`,{mode:0o700});
  process.env.PATH=folder+':'+path;
  const rows=await burst(()=>soundcloudMatches(item,t.signal));
  assert.ok(rows.every(hits=>hits.length===1));
  assert.equal(new Set(rows.map(([hit])=>hit.url)).size,1);
  assert.deepEqual(await soundcloudMatches({...item,duration:50},t.signal),[]);
});

test('one interrupted Bandcamp fallback never discards the other listener or reuses its duration',async t=>{
  const end=Promise.withResolvers();
  const fetch=t.mock.method(globalThis,'fetch',async(input,{signal})=>{
    await end.promise;
    signal.throwIfAborted();
    return Response.json({auto:{results:[{name:'Clock',band_name:'Workshop',type:'t',item_url_path:'https://workshop.bandcamp.com/track/clock'}]}});
  });
  const listener=new AbortController();
  const skip=assert.rejects(bandcampMatches(item,listener.signal),{name:'AbortError'});
  const keep=bandcampMatches({...item,duration:201},t.signal);
  await tick();
  listener.abort();
  end.resolve();
  await skip;
  assert.equal((await keep)[0].duration,201);
  assert.equal((await bandcampMatches(item,t.signal))[0].duration,180);
  assert.equal(fetch.mock.callCount(),1);
});

test('a caption and playback share a public Bandcamp page with independent cancellation',async t=>{
  const {bandcampPage}=await import('../dist/bandcamp.js');
  const {pageTitle}=await import('../dist/collections.js');
  const link={url:'https://synthetic.bandcamp.com/track/fixture',service:'Bandcamp'};
  const start=Promise.withResolvers(),release=Promise.withResolvers();
  const fetch=t.mock.method(globalThis,'fetch',async (input,{signal,redirect})=>{
    assert.equal(String(input),link.url);
    assert.equal(redirect,'error');
    start.resolve();
    await release.promise;
    signal.throwIfAborted();
    const data={artist:'One & Two',current:{title:'Track'}};
    return new Response('<div data-tralbum="'+JSON.stringify(data).replaceAll('&','&amp;').replaceAll('"','&quot;')+'">');
  });
  const selected=new AbortController();
  const caption=pageTitle(link,selected.signal);
  await start.promise;
  const other=bandcampPage(link.url,t.signal);
  selected.abort();
  await assert.rejects(caption,{name:'AbortError'});
  release.resolve();
  assert.equal((await other).artist,'One & Two');
  assert.equal(fetch.mock.callCount(),1);
});

test('an oversized Bandcamp page stops reading even without a content length',async t=>{
  const {bandcampPage}=await import('../dist/bandcamp.js');
  let cancelled=false,read=0;
  t.mock.method(globalThis,'fetch',async ()=>new Response(new ReadableStream({
    pull(controller){
      if(++read>8)return controller.error(Error('unbounded reader'));
      controller.enqueue(new Uint8Array(1024*1024));
    },
    cancel(){cancelled=true;}
  })));
  await assert.rejects(bandcampPage('https://synthetic.bandcamp.com/track/oversized',t.signal),/large/);
  assert.ok(cancelled);
  assert.ok(4<=read && read<=5);
});

test('Bandcamp checks length before fetching a rejected copy and releases a stopped stream',async t=>{
  const player=new PublicAudio('stub');
  const page='https://synthetic.bandcamp.com/track/clock';
  const track={track_id:4,title:'Clock',duration:30,file:{'mp3-128':'https://t4.bcbits.com/stream/sample'}};
  const details={artist:'Workshop',art_id:71,current:{id:4},trackinfo:[track]};
  let downloads=0,stopped=0;
  t.mock.method(globalThis,'fetch',async input=>{
    if(String(input)===page)
      return new Response('<div data-tralbum="'+JSON.stringify(details).replaceAll('"','&quot;')+'">');
    downloads++;
    return new Response(new ReadableStream({
      pull(controller){controller.enqueue(new Uint8Array(4096));},
      cancel(){stopped++;}
    }),{headers:{'content-type':'audio/mpeg','content-length':String(30*16000)}});
  });
  const song={...item,url:page};
  await assert.rejects(buffer(player.openSong(song,t.signal)),{code:'K7_DURATION'});
  assert.equal(downloads,0);
  const seen=[];
  for await (const chunk of player.openSong({...song,duration:30},t.signal,d=>seen.push(d))) {
    assert.ok(chunk.length>0);
    break;
  }
  await tick();
  assert.equal(downloads,1);
  assert.equal(stopped,1);
  assert.equal(seen.length,1);
  assert.equal(seen[0].name,'Workshop — Clock');
  assert.equal(seen[0].artwork,'https://f4.bcbits.com/img/a71_10.jpg');
});

test('the public provider search serves a typed query and several parallel fallback candidates',async t=>{
  const video='123456abcde';
  const call=t.mock.method(provider,'call',async()=>{
    await tick();
    return [{...item,name:'Clock',kind:'track',key:video,video}];
  });
  const player=new PublicAudio('stub',provider);
  const [results,request]=await Promise.all([
    burst(()=>player.providerMatches(item,t.signal)),
    searchYtm('track','Workshop Clock',t.signal)
  ]);
  assert.equal(request.tracks[0].name,'Clock');
  assert.ok(results.every(hits=>hits[0]?.video===video));
  assert.equal(call.mock.callCount(),1);
});
