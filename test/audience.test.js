import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {MusicSession} from '../dist/session.js';
import {inRequestOrder} from '../dist/requests.js';

function room(t,status='playing'){
  t.mock.timers.enable({apis:['setTimeout']});
  const c=Object.assign(new EventEmitter(),{
    state:{status:'ready'},subscribe(){},destroy(){this.state.status='destroyed'}
  });
  const s=new MusicSession(c,'voice',()=>{});
  let listening=true;
  s.hasAudience=()=>listening;
  s.current={id:'one',name:'First'};
  s.controller=new AbortController();
  // Exercise the session state machine without starting a decoder or a voice clock.
  const state={status,resource:{metadata:s.current,playbackDuration:13860}};
  Object.defineProperty(s.player,'state',{get:()=>state});
  const transition=next=>{
    const before={...state};
    state.status=next;
    s.player.emit('stateChange',before,state);
    return true;
  };
  s.player.stop=()=>true;
  s.player.pause=()=>state.status==='playing'&&transition('paused');
  s.player.unpause=()=>state.status==='paused'&&transition('playing');
  s.load=()=>assert.fail('unexpected load in an empty channel');
  t.after(()=>s.close());
  return {s,state,transition,presence:value=>{listening=value;s.audienceChanged()}};
}

test('the last listener leaving pauses once and returning resumes the same position',t=>{
  const {s,state,presence}=room(t);
  const resource=state.resource;
  presence(false);
  assert.equal(state.status,'paused');
  t.mock.timers.tick(85000);
  presence(false);
  presence(true);
  assert.equal(state.status,'playing');
  assert.equal(state.resource,resource);
  assert.equal(resource.playbackDuration,13860);
  t.mock.timers.tick(125000);
  assert.ok(!s.closed);
});

test('a manual pause survives listener changes',t=>{
  const {s,state,presence}=room(t,'paused');
  presence(false);
  t.mock.timers.tick(12000);
  presence(true);
  assert.equal(state.status,'paused');
  assert.ok(!s.closed);
});

test('buffering that finishes after everyone leaves waits before the first frame',t=>{
  const {s,state,transition,presence}=room(t,'buffering');
  presence(false);
  transition('playing');
  assert.equal(state.status,'paused');
  assert.equal(s.firstAudioAt,undefined);
  presence(true);
  assert.equal(state.status,'playing');
  assert.ok(s.firstAudioAt);
});

test('Discord buffering can transition straight into an automatic pause without timing out',async t=>{
  const c=Object.assign(new EventEmitter(),{
    state:{status:'ready'},subscribe(){},destroy(){this.state.status='destroyed'}
  });
  const s=new MusicSession(c,'voice',()=>{});
  t.after(()=>s.close());
  const playStream=new PassThrough({objectMode:true});
  const song={id:'a',name:'First'};
  s.load=metadata=>({metadata,playStream,controller:new AbortController(),playbackDuration:0});
  s.queue.push(song);
  const pending=s.advance();
  assert.equal(s.player.state.status,'buffering');
  s.audienceChanged();
  playStream.emit('readable');
  await pending;
  assert.equal(s.player.state.status,'paused');
  assert.equal(s.player.state.resource.metadata,song);
  assert.equal(s.player.listenerCount('playing'),0);
  s.hasAudience=()=>true;
  s.audienceChanged();
  assert.equal(s.player.state.status,'playing');
  assert.equal(s.player.state.resource.playbackDuration,0);
  assert.equal(s.stats.failed,0);
});

test('empty rooms release resources in two minutes even if the player is paused',t=>{
  const {s,presence}=room(t,'paused');
  const {signal}=s.controller;
  presence(false);
  t.mock.timers.tick(115000);
  presence(false);
  assert.ok(!s.closed);
  t.mock.timers.tick(5000);
  assert.ok(s.closed);
  assert.ok(signal.aborted);
  assert.equal(s.connection.state.status,'destroyed');
});

test('an empty room never advances to the next item and stop cancels pending work',async t=>{
  const {s,presence}=room(t);
  presence(false);
  s.queue.push({id:'two',name:'Second'});
  const task=inRequestOrder(s,()=>new Promise(()=>{}),()=>assert.fail('stale request'));
  await Promise.resolve();
  assert.ok(s.skip());
  await Promise.resolve();
  assert.equal(s.current,undefined);
  assert.equal(s.queue.length,1);
  s.close();
  await assert.rejects(task,{name:'AbortError'});
  assert.equal(s.pendingMusic,undefined);
});
