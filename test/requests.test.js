import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlayRequest } from '../dist/requests.js';
import { rankSongs } from '../dist/discovery.js';

test('play next keeps the position separate from the music search', () => {
  for (const [value, slash] of [['play next Kraftwerk Autobahn', false], ['next Kraftwerk Autobahn', true]]) {
    assert.deepEqual(parsePlayRequest(value, slash), { query: 'Kraftwerk Autobahn', next: true });
  }
  assert.deepEqual(parsePlayRequest('Next to Me', true), { query: 'Next to Me', next: false });
  assert.equal(parsePlayRequest('https://youtu.be/ZX83_kg_n5c').query, 'https://youtu.be/ZX83_kg_n5c');
});

test('release search accepts the artist and track in either order and ignores unrequested remixes', () => {
  const song = {provider:'music', title:'Autobahn',artist:'Kraftwerk',url:'album',rank:0,duration:283};
  const remix = {...song,title:'Kraftwerk - Autobahn (remix)',artist:'Another artist',url:'remix'};
  for (const query of ['Kraftwerk Autobahn', 'Autobahn — Kraftwerk']) {
    assert.equal(rankSongs(query, [remix, song])[0].url, song.url);
    assert.deepEqual(rankSongs(query, [remix]), []);
  }
});

test('Bandcamp rejects a preview-sized response before emitting audio', async t => {
  const { buffer } = await import('node:stream/consumers');
  const { bandcampAudio } = await import('../dist/bandcamp.js');
  const player = { artist:'Kraftwerk', current:{id:123}, trackinfo:[{ track_id:123, title:'Autobahn',
    title_link:'/track/autobahn', duration:283, file:{ 'mp3-128':'https://t4.bcbits.com/stream/music/mp3-128/123' } }] };
  const page = '<div data-tralbum="' + JSON.stringify(player).replaceAll('"','&quot;') + '">';
  t.mock.method(globalThis,'fetch',async (input,{redirect}) => {
    assert.equal(redirect,'error');
    if(new URL(input).hostname==='kraftwerk.bandcamp.com')return new Response(page);
    return new Response('preview', {headers:{'content-type':'audio/mpeg','content-length':String(30*16000)}});
  });
  const {resolveCollection,collectionRequest}=await import('../dist/collections.js');
  const album=await resolveCollection(collectionRequest('https://kraftwerk.bandcamp.com/album/autobahn'),t.signal);
  assert.equal(album.tracks[0].duration,283);
  assert.equal(album.tracks[0].url,'https://kraftwerk.bandcamp.com/track/autobahn');
  let selected = false;
  await assert.rejects(buffer(bandcampAudio('https://kraftwerk.bandcamp.com/track/autobahn',t.signal,()=>{selected=true})), /Incomplete/);
  assert.equal(selected,false);
});

test('artist-only play prefers a track by the artist to a tribute', () => {
  const song = {provider:'music', title:'Bozo bozo bozo',artist:'underscores',duration:500,rank:0,url:'album'};
  const other = {...song,title:'underscores Tribute',artist:'Another Artist',url:'tribute'};
  assert.equal(rankSongs('underscores', [other,song])[0].url,song.url);
  assert.deepEqual(rankSongs('underscores', [other]),[]);
});

import {inRequestOrder} from '../dist/requests.js';
test('concurrent searches start immediately, enqueue in order and recover after errors',async()=>{
  const session={}, seen=[];
  const gate=Promise.withResolvers();
  const add=resolve=>inRequestOrder(session,resolve,value=>seen.push(value));
  const first=add(()=>gate.promise);
  const second=add(()=>{seen.push('lookup');return 'second'});
  const third=assert.rejects(add(()=>{throw Error('offline')}),/offline/);
  const fourth=add(()=>'fourth');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(seen,['lookup']);
  gate.resolve('first');
  await Promise.all([first,second,third,fourth]);
  assert.deepEqual(seen,['lookup','first','second','fourth']);
  assert.equal(session.pendingMusic,undefined);
});

test('slow link captions never hold up a later queue operation', async()=>{
  const session={}, caption=Promise.withResolvers(), queue=[];
  const first=inRequestOrder(session,()=>1,track=>{queue.push(track);return caption.promise});
  const second=inRequestOrder(session,()=>2,track=>queue.push(track));
  await new Promise(resolve=>setImmediate(resolve));
  try {
    assert.deepEqual(queue,[1,2]);
    assert.equal(session.pendingMusic,undefined);
  } finally {caption.resolve('Track one')}
  assert.deepEqual(await Promise.all([first,second]),['Track one',2]);
});

test('a lookup ignoring cancellation cannot hold the next request or enqueue its late answer',async t=>{
  const session={}, seen=[];
  const gate=Promise.withResolvers();
  let signal;
  const first=inRequestOrder(session,s=>{signal=s;return gate.promise},v=>seen.push(v),40);
  const second=inRequestOrder(session,()=>2,v=>seen.push(v));
  const failure=assert.rejects(first,{name:'TimeoutError'});
  const fallback=setTimeout(()=>gate.resolve(1),450);
  t.after(()=>clearTimeout(fallback));
  await Promise.all([failure,second]);
  assert.ok(signal.aborted);
  gate.resolve(1);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(seen,[2]);
  assert.equal(session.pendingMusic,undefined);
});

test('finished searches release deadlines even while an earlier request is still pending',async()=>{
  const session={}, seen=[], signals=[];
  const gate=Promise.withResolvers();
  const first=inRequestOrder(session,()=>gate.promise,v=>seen.push(v));
  const rest=Array.from({length:32},(_,n)=>inRequestOrder(session,signal=>{
    signals.push(signal);
    return n;
  },v=>seen.push(v),25));
  await new Promise(resolve=>setTimeout(resolve,55));
  gate.resolve(-1);
  await Promise.all([first,...rest]);
  assert.deepEqual(seen,Array.from({length:33},(_,i)=>i-1));
  assert.ok(signals.every(signal=>!signal.aborted));
  assert.equal(session.pendingMusic,undefined);
});

test('clearing while a request is loading cancels the entire pending batch and accepts new requests',async()=>{
  const {MusicSession}=await import('../dist/session.js');
  const s=Object.assign(Object.create(MusicSession.prototype),{queue:[],queueChanged:()=>true});
  const gate=Promise.withResolvers(),seen=[];
  const add=lookup=>inRequestOrder(s,lookup,v=>seen.push(v));
  const a=assert.rejects(add(()=>gate.promise),{name:'AbortError'});
  const b=assert.rejects(add(()=>2),{name:'AbortError'});
  await new Promise(resolve=>setImmediate(resolve));
  try{
    assert.ok(s.clearQueue());
    await add(()=>3);
    await Promise.all([a,b]);
    assert.equal(s.clearQueue(),false);
  }finally{gate.resolve(1)}
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(seen,[3]);
});
