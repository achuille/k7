import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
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
