import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {buffer} from 'node:stream/consumers';
import {ProviderClient} from '../dist/provider.js';
import {openAudio} from '../dist/audio.js';

test('the real provider delivers parallel streams through FFmpeg and honors a trim',async t=>{
  const client=new ProviderClient(fileURLToPath(new URL('provider-fixture.py',import.meta.url)));
  t.after(()=>client.close());
  assert.equal(await client.call({op:'ready'}),'1.7.1');
  const item={kind:'track',key:'abcdefghijk@1-3'};
  const ctx={profile:''};
  const paused=client.stream(ctx,item,t.signal);
  paused.on('error',()=>{});
  const controller=new AbortController();
  const resource=openAudio({window:{start:1,end:3},duration:2,
    openSource:signal=>client.stream(ctx,item,signal)},controller,()=>{});
  const frames=[];
  for await (const frame of resource.playStream) frames.push(frame);
  assert.equal(frames.length,100);
  assert.ok(frames[0].some(Boolean));
  assert.ok(frames.at(-1).every(v=>!v));
  paused.destroy();
  await new Promise(resolve=>paused.once('close',resolve));
  assert.equal(client.jobs.size,0);
  await assert.rejects(client.call({op:'ready',owner:'unknown',profile:'default'}),/profile/);
});

test('a range held longer than the 35 s network deadline resumes without losing bytes', {timeout:55000}, async t=>{
  const client = new ProviderClient(fileURLToPath(new URL('provider-fixture.py',import.meta.url)));
  t.after(()=>client.close());
  const open = () => client.stream({profile:''},{kind:'track',key:'abcdefghijk'},t.signal);
  const paused = open();
  await once(paused,'readable',{signal:t.signal});
  const reference = await buffer(open());
  assert.equal(reference.length,8*192000+44);
  await delay(37000,undefined,{signal:t.signal});
  assert.equal(await client.call({op:'ready'}),'1.7.1');
  assert.deepEqual(await buffer(paused),reference);
  assert.equal(client.jobs.size,0);
});

test('cancelling a full worker immediately frees its slots for a new listener',{timeout:20000},async t=>{
  const client = new ProviderClient(fileURLToPath(new URL('provider-fixture.py',import.meta.url)));
  t.after(()=>client.close());
  for (let round=0; round<4; round++) {
    const streams = Array.from({length:32},()=>client.stream({profile:''},
      {kind:'track',key:'abcdefghijk'},AbortSignal.timeout(20000)));
    await Promise.all(streams.map(stream=>once(stream,'readable')));
    await assert.rejects(client.call({op:'ready'}),{code:'K7_SOURCE'});
    await Promise.all(streams.map(stream=>{
      const closed = once(stream,'close');
      stream.destroy();
      return closed;
    }));
    assert.equal(client.jobs.size,0);
    assert.equal(await client.call({op:'ready'}),'1.7.1');
  }
});

test('one oversized catalog reply cannot interrupt another server’s audio',{timeout:10000},async t=>{
  const client = new ProviderClient(fileURLToPath(new URL('provider-fixture.py',import.meta.url)));
  t.after(()=>client.close());
  const stream = client.stream({}, {kind:'track',key:'abcdefghijk'}, t.signal);
  stream.on('error',()=>{});
  await once(stream,'readable',{signal:t.signal});
  const child = client.child;
  await assert.rejects(client.call({op:'search',mode:'track',query:'oversized'}),{code:'K7_SOURCE'});
  assert.ok(client.child===child,'only the oversized request may fail');
  assert.equal(await client.call({op:'ready'}),'1.7.1');
  assert.equal((await buffer(stream)).length,8*192000+44);
  assert.equal(client.jobs.size,0);
});
