import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough,Readable} from 'node:stream';
import {text} from 'node:stream/consumers';
import {setImmediate as tick,setTimeout as delay} from 'node:timers/promises';
import {raceAudio,playMatch} from '../dist/youtube.js';

const good = (signal,describe)=>{
  describe({name:'Winner'});
  return Readable.from(['first','second']);
};
const play = async match=>{
  const details=[];
  assert.equal(await text(playMatch(match,row=>details.push(row.name))),'firstsecond');
  assert.deepEqual(details,['Winner']);
};

test('a stalled losing readable is destroyed even if it ignores the supplied abort signal',async t=>{
  const ignored=new PassThrough();
  t.after(()=>ignored.destroy());
  const winner=await raceAudio(t.signal,[[()=>ignored,5],[good]]);
  await play(winner);
  assert.ok(ignored.destroyed);
});

test('a source returning after cancellation cannot keep a pipe open',async t=>{
  const open=Promise.withResolvers(), source=new PassThrough();
  t.after(()=>source.destroy());
  const winner=await raceAudio(t.signal,[[()=>open.promise,5],[good]]);
  open.resolve(source);
  await tick();
  await play(winner);
  assert.ok(source.destroyed);
});

test('a zero-byte response cannot commit the transport or publish its metadata',async t=>{
  const empty=async function*(signal,describe){
    describe({name:'Empty'});
    yield Buffer.alloc(0);
  };
  await play(await raceAudio(t.signal,[[empty,500],[good]]));
});

test('a faulty cleanup from a losing iterator cannot override a successful recording',async t=>{
  for (const close of [()=>({done:true}),()=>{throw Error('cleanup failed')}]) {
    const source={[Symbol.asyncIterator](){return this},next:()=>new Promise(()=>{}),return:close};
    await play(await raceAudio(t.signal,[[()=>source,5],[good]]));
  }
});

test('a late rejection cannot start a second hedge ahead of its own deadline',async t=>{
  const calls=[];
  const first=async()=>{calls.push(1);await delay(12);throw Error('slow')};
  const second=async(...args)=>{calls.push(2);await delay(30);return good(...args)};
  const unexpected=()=>{calls.push(3);throw Error('unexpected')};
  await play(await raceAudio(t.signal,[[first,5],[second,250],[unexpected]]));
  assert.deepEqual(calls,[1,2]);
});

test('all failures keep duration, temporary limits and missing matches distinct',async t=>{
  for(const [codes,code] of [
    [[], 'K7_SOURCE'],
    [['K7_MATCH','K7_MATCH'],'K7_MATCH'],
    [['K7_MATCH','K7_SEARCH'],'K7_SEARCH'],
    [['K7_SEARCH','K7_DURATION','K7_MATCH'],'K7_DURATION'],
    [['K7_SEARCH','K7_TIMEOUT'],'K7_SOURCE']
  ]){
    const jobs=codes.map(c=>[()=>{throw Object.assign(Error(),{code:c})}]);
    await assert.rejects(raceAudio(t.signal,jobs),{code});
  }
});
