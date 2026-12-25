import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MusicSession} from '../dist/session.js';
import {QUEUE_LIMIT} from '../dist/collections.js';
import {AlbumLog,recordOutcome} from '../dist/album-log.js';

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

const release={kind:'album',artist:'Ninajirachi',name:'I Love My Computer',total:12};
const song={requestedBy:'listener',title:'Battery Death',duration:198};
const row=(s)=>JSON.parse(s.albumLog.report(song.requestedBy)).albums[0];

test('a short decode, a duration overwrite, an undrained stream or a skip cannot certify a track',()=>{
  const s=makeSession();
  s.enqueueMany([song],undefined,false,release);
  const track=s.queue[0];
  track.describe({duration:8,sourcePage:'https://private.example/link'});
  const data={complete:true,decodedMs:8000,playbackDuration:8000,playStream:{readableLength:0}};
  recordOutcome(track,'finished',data);
  assert.equal(row(s).verified,0);
  assert.equal(row(s).tracks[0].expectedMs,198000);
  assert.equal(row(s).tracks[0].status,'unverified');
  data.decodedMs=data.playbackDuration=198200;
  data.playStream.readableLength=1;
  recordOutcome(track,'finished',data);
  assert.equal(row(s).verified,0);
  data.playStream.readableLength=0;
  data.playbackDuration=8000;
  recordOutcome(track,'finished',data);
  assert.equal(row(s).verified,0);
  data.playbackDuration=198200;
  recordOutcome(track,'skipped',data);
  assert.equal(row(s).verified,0);
  assert.equal(row(s).tracks[0].status,'skipped');
});

test('retrying a held track updates its original album position once, even after reordering',async()=>{
  const s=makeSession();
  s.enqueueMany([song,{...song,title:'Sing Good',duration:160}],undefined,false,release);
  const track=s.queue[0];
  s.connection={state:{status:'ready'}};
  s.player.state={status:'playing'};
  s.player.play=()=>{};
  s.takeIntro=()=>null;
  s.load=()=>({controller:new AbortController(),playStream:{readableLength:0}});
  await MusicSession.prototype.advance.call(s);
  track.problemCode='arbitrary private text';
  s.finish(track,'recording');
  assert.equal(row(s).tracks[0].status,'failed');
  assert.equal(row(s).tracks[0].lastFailure,'recording');
  assert.equal(s.queue.at(-1),track);
  s.moveNext(track.id);
  await MusicSession.prototype.advance.call(s);
  assert.equal(row(s).tracks[0].status,'in_progress');
  Object.assign(s.currentResource,{complete:true,decodedMs:198200,playbackDuration:198200});
  s.finish(track,'finished');
  s.clearQueue();
  const album=row(s);
  assert.equal(album.verified,1);
  assert.equal(album.total,12);
  assert.deepEqual(album.tracks.map(t=>[t.number,t.status,t.attempts,t.failures]),[[1,'finished',2,1],[2,'removed',0,0]]);
  assert.equal(album.tracks[0].recovered,true);
  assert.equal(album.tracks[0].outputMs,198200);
  assert.doesNotMatch(s.albumLog.report('listener'),/arbitrary|listener"|https:/);
});

test('reports are scoped to one listener and contain no playback URLs, even in titles',()=>{
  const s=makeSession();
  s.enqueueMany([song],undefined,false,release);
  s.enqueueMany([{...song,title:'https://private.example',requestedBy:'other'}],undefined,false,{...release,name:'www.private.example'});
  assert.equal(s.albumLog.report('absent'),undefined);
  const report=s.albumLog.report('other');
  assert.doesNotMatch(report,/private|Battery Death|I Love My Computer|other/);
  assert.equal(JSON.parse(report).albums.length,1);
  s.remove(s.queue[0].id);
  assert.equal(row(s).tracks[0].status,'removed');
});

test('the per-session limit evicts entire requests and retains long albums intact',()=>{
  const log=new AlbumLog();
  for(let i=0;i<10;i++) log.add({...release,name:String(i),total:101},Array.from({length:101},()=>({...song})));
  const {albums}=JSON.parse(log.report('listener'));
  assert.equal(albums.length,9);
  assert.equal(albums[0].album,'1');
  assert.ok(albums.every(a=>a.tracks.length===101 && a.verified===0));
});
