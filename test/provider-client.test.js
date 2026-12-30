import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {buffer} from 'node:stream/consumers';
import {ProviderClient} from '../dist/provider.js';

function setup(t) {
  const previous = process.env.K7_PYTHON;
  process.env.K7_PYTHON = process.execPath;
  const client = new ProviderClient(fileURLToPath(new URL('fixtures/provider.mjs',import.meta.url)));
  t.after(()=>{
    client.close();
    if (previous) process.env.K7_PYTHON = previous;
    else delete process.env.K7_PYTHON;
  });
  return client;
}
const unavailable = {code:'K7_SOURCE'};

test('binary audio preserves fragmentation and isolates a paused listener from other jobs',{timeout:5000}, async t=>{
  const client = setup(t);
  const a = client.stream({}, {fill:97}, t.signal);
  await once(a,'readable',{signal:t.signal});
  assert.equal(a.readableLength,65536);
  const value = 'a\nb — édition 𐐷';
  const [b,reply] = await Promise.all([buffer(client.stream({}, {fill:98}, t.signal)),client.call({op:'echo',value})]);
  assert.equal(reply,value);
  assert.deepEqual(b,Buffer.concat([Buffer.alloc(65536,98),Buffer.from([0,10,255])]));
  assert.equal(client.jobs.size,1);
  assert.deepEqual(await buffer(a),Buffer.concat([Buffer.alloc(65536,97),Buffer.from([0,10,255])]));
  assert.equal(client.jobs.size,0);
});

test('the idle timer only releases a worker with no active streams and restarts on demand',{timeout:5000}, async t=>{
  const client = setup(t);
  t.mock.timers.enable({apis:['setTimeout']});
  await client.call({op:'echo',value:true});
  const first = client.child;
  const stream = client.stream({}, {fill:7}, t.signal);
  await once(stream,'readable',{signal:t.signal});
  t.mock.timers.tick(30*60000);
  assert.equal(client.child,first);
  await buffer(stream);
  const closed = once(first,'close');
  t.mock.timers.tick(30*60000);
  assert.equal(client.child,undefined);
  await closed;
  assert.equal(await client.call({op:'echo',value:42}),42);
  assert.notEqual(client.child,first);
});

test('idle warmup expires sooner outside voice, even after the last room closes',async t=>{
  const client=setup(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const tick=ms=>t.mock.timers.tick(ms);
  await client.call({op:'echo',value:true});
  const child=client.child;
  tick(119999);
  assert.equal(client.child,child);
  client.updateIdle(true);
  tick(599999);
  assert.equal(client.child,child);
  const stream=client.stream({}, {fill:9}, t.signal);
  await once(stream,'readable',{signal:t.signal});
  client.updateIdle(false);
  tick(600000);
  assert.equal(client.child,child);
  await buffer(stream);
  tick(119999);
  assert.equal(client.child,child);
  const closed=once(child,'close');
  tick(1);
  assert.equal(client.child,undefined);
  await closed;
});

test('excess work and oversized requests never take down the shared worker',{timeout:5000},async t=>{
  const client = setup(t);
  const pending = Array.from({length:32},()=>{
    const controller = new AbortController();
    const result = assert.rejects(client.call({op:'hang'},controller.signal),{name:'AbortError'});
    return {controller,result};
  });
  assert.equal(client.jobs.size,32);
  await assert.rejects(client.call({op:'echo',value:1}),unavailable);
  assert.equal(client.jobs.size,32);
  for (const {controller} of pending) controller.abort();
  await Promise.all(pending.map(entry=>entry.result));
  assert.equal(client.jobs.size,0);
  const first = client.child;
  await assert.rejects(client.call({op:'echo',value:'𐐷'.repeat(17000)}),unavailable);
  assert.equal(await client.call({op:'echo',value:2}),2);
  assert.equal(client.child,first);
});

test('background searches leave room for playback under load',{timeout:5000},async t=>{
  const client = setup(t);
  const controllers = Array.from({length:24},()=>new AbortController());
  const work = Promise.allSettled(controllers.map(c=>client.call({op:'hang'},c.signal)));
  try {
    await assert.rejects(client.call({op:'search',query:'demo'}),unavailable);
    const audio = await buffer(client.stream({}, {fill:23},t.signal));
    assert.equal(audio.length,65539);
  } finally {
    controllers.forEach(c=>c.abort());
    await work;
  }
});

test('a crashed or malformed worker releases callers and permits a fresh request',{timeout:5000},async t=>{
  const client = setup(t);
  for (const op of ['fail','invalid']) {
    await Promise.all([assert.rejects(client.call({op:'hang'}),unavailable),assert.rejects(client.call({op}),unavailable)]);
    assert.equal(client.jobs.size,0);
    assert.equal(await client.call({op:'echo',value:'ready'}),'ready');
  }
});
