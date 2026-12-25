import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MusicSession} from '../dist/session.js';
import {QUEUE_LIMIT} from '../dist/collections.js';

// Exercise the real queue and its terminal events without opening a stream.
function makeSession(){
  const session=Object.assign(Object.create(MusicSession.prototype),{
    queue:[],stats:{finished:0,skipped:0,failed:0,recovered:0},
    advance(){},prime(){},changed(){},player:{stop(){}}
  });
  return session;
}

for(const outcome of ['recording','voice']){
  test('an accepted track survives a '+outcome+' failure even when the queue has filled up',()=>{
    const s=makeSession();
    const track=s.current={name:'Blanka',problemCode:'K7_SOURCE'};
    s.controller=new AbortController();
    assert.ok(s.enqueueMany(Array.from({length:QUEUE_LIMIT},(_,i)=>({name:String(i)}))));
    assert.equal(s.enqueue({name:'excess'}),false);
    s.finish(track,outcome);
    assert.equal(s.queue.at(-1),track);
    assert.ok(track.batch.held);
    assert.equal(s.queue.length,QUEUE_LIMIT+1);
    assert.equal(s.enqueue({name:'excess'}),false);
    assert.equal(s.queue[0].name,'0');
    assert.equal(s.stats.failed,1);
  });
}

test('a full album on hold leaves room for another album without losing a track',()=>{
  const s=makeSession();
  const waiting=Array.from({length:QUEUE_LIMIT},(_,i)=>({name:'held '+i,batch:{held:true,catalog:true}}));
  s.queue.push(...waiting);
  const album=Array.from({length:QUEUE_LIMIT},(_,i)=>({name:'new '+i}));
  assert.equal(s.enqueueMany(album,undefined,false,{kind:'album'}),true);
  assert.equal(s.queue.length,2*QUEUE_LIMIT);
  assert.deepEqual(s.queue.slice(0,QUEUE_LIMIT).map(t=>t.name),album.map(t=>t.name));
  assert.deepEqual(s.queue.slice(QUEUE_LIMIT),waiting);
  assert.equal(s.enqueue({name:'overflow'}),false);
  assert.equal(s.clearQueue(),true);
  assert.equal(s.queue.length,0);
});
