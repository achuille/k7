import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import test from 'node:test';
import { clearLimits, guarded, otherCut, rankSongs, recordingMatch, searchLimited } from '../dist/discovery.js';
import { PublicAudio } from '../dist/external.js';
import { bandcampAlbums, bandcampMatches } from '../dist/bandcamp-search.js';
import { searchCatalog } from '../dist/catalog-search.js';
import { RecordingMemory } from '../dist/memory.js';
import { matchRelease } from '../dist/releases.js';
import { rankAlbums } from '../dist/albums.js';
import { MusicSession } from '../dist/session.js';
import { refreshExtractor } from '../dist/update.js';

const record = {artist:'Ninajirachi',title:'Fuck My Computer',name:'Ninajirachi — Fuck My Computer',duration:190,catalogUrl:'https://www.deezer.com/track/1'};
const youtube = 'https://www.youtube.com/watch?v=aaaaaaaaaaa';
const cloud = {artist:'Ninajirachi',title:'Fuck My Computer',duration:190.6,url:'https://soundcloud.com/ninajirachi/fuck-my-computer'};
const playing = (url,_signal,describe) => { describe?.({sourcePage:url,duration:190}); return Readable.from([url]); };

test('an age-restricted YouTube recording continues with the same song on SoundCloud', async t => {
  const audio = new PublicAudio('stub');
  audio.candidates = async () => [{...record,url:youtube,provider:'music'}];
  audio.catalogs = [async () => [],async item => { assert.equal(item.title,record.title); return [cloud]; }];
  audio.openResolved = (url,...rest) => { if (url === youtube) throw Error('LOGIN_REQUIRED'); return playing(url,...rest); };
  const seen = {};
  const track = audio.fromCatalog(record);
  assert.equal(await text(track.openSource(t.signal,d => Object.assign(seen,d))),cloud.url);
  assert.equal(seen.name,record.name);
  // The next request for this catalog entry needs no search at all.
  audio.candidates = () => assert.fail('unexpected search');
  audio.catalogs = [audio.candidates];
  assert.equal(await text(audio.fromCatalog(record).openSource(t.signal)),cloud.url);
});

test('a stale remembered page is dropped and searched again', async t => {
  const audio = new PublicAudio('stub');
  audio.memory.remember(record.catalogUrl,{url:youtube,duration:190});
  const next = youtube.replace('aaaaaaaaaaa','bbbbbbbbbbb');
  audio.candidates = async () => [{...record,url:next,provider:'music'}];
  audio.openResolved = (url,...rest) => { if (url === youtube) throw Error('removed'); return playing(url,...rest); };
  assert.equal(await text(audio.fromCatalog(record).openSource(t.signal)),next);
  assert.equal(audio.memory.get(record.catalogUrl).url,next);
});

test('a saved Music page still tries the same video without a fresh search during a provider outage',async t=>{
  const music=youtube.replace('www.','music.'),calls=[];
  const provider={stream(_ctx,row){calls.push(row.video);throw Error('offline')}};
  const audio=new PublicAudio('stub',provider);
  audio.memory.remember(record.catalogUrl,{url:music,duration:190});
  let queries=0;
  audio.recordings=async()=>{queries++;return []};
  audio.openResolved=(url,...args)=>{calls.push(url);return playing(url,...args)};
  assert.equal(await text(audio.fromCatalog(record).openSource(t.signal)),youtube);
  assert.deepEqual(calls,['aaaaaaaaaaa',youtube]);
  assert.equal(queries,0);
  assert.deepEqual(audio.memory.get(record.catalogUrl),{url:youtube,duration:190});
});

test('two transports for one video are tried at most once despite duplicate candidate pages',async t=>{
  const calls=[];
  const provider={stream(_ctx,row){calls.push(row.video);throw Error('unavailable')}};
  const audio=new PublicAudio('stub',provider);
  audio.memory.remember(record.catalogUrl,{url:youtube,duration:record.duration});
  audio.recordings=async()=>[{...record,url:youtube}];
  audio.openResolved=url=>{calls.push(url);throw Error('unavailable')};
  const direct={url:youtube.replace('www.','music.'),duration:record.duration,ytm:{kind:'track',video:'aaaaaaaaaaa'}};
  await assert.rejects(text(audio.fromCatalog({...record,direct}).openSource(t.signal)),{code:'K7_SOURCE'});
  assert.deepEqual(calls,['aaaaaaaaaaa',youtube]);
});

test('a chosen suggestion can also move to another verified copy', async t => {
  const audio = new PublicAudio('stub');
  audio.catalogs = [async () => [cloud]];
  audio.openResolved = (url,...rest) => { if (url === youtube) throw Error('blocked'); return playing(url,...rest); };
  const link = {service:'YouTube',url:youtube};
  assert.equal(await text(await audio.fromLink(link,record).openSource(t.signal)),cloud.url);
  // Without verified details, an explicit link never turns into something else.
  audio.catalogs = [() => assert.fail('unexpected search')];
  await assert.rejects(async () => text(await audio.fromLink(link).openSource(t.signal)),/blocked/);
});

test('fallback copies need the same song, length and version', () => {
  const song = (artist,title,duration=190) => ({artist,title,duration,url:'x',provider:'soundcloud'});
  assert.equal(recordingMatch(record,song('Ninajirachi','Fuck My Computer')),3);
  assert.equal(recordingMatch({...record,title:'Fuck My Computer (feat. A, B & C) [2009 Remaster]'},song('Ninajirachi','Fuck My Computer')),2);
  assert.equal(recordingMatch({...record,artist:'Guest',albumArtist:'Ninajirachi'},song('Ninajirachi','Fuck My Computer')),2);
  assert.equal(recordingMatch(record,song('uploader','Ninajirachi - Fuck My Computer (Official Audio)')),1);
  for (const other of [song('Ninajirachi','Fuck My Computer (Frost Children Remix)'),song('Ninajirachi','Fuck My Computer',30),
    song('Ninajirachi','Fuck My Computer (Live)'),song('Ninajirachi','Fuck My Computer (Instrumental)'),song('uploader','Fuck My Computer'),
    song('uploader','Ninajirachi - Fuck My Computer (slowed)'),song('uploader','Ninajirachi - Fuck My Computer Ruined'),song('Ninajirachi','Fuck My Computer (Part 2)')])
    assert.equal(recordingMatch(record,other),0,other.title);
  assert.equal(recordingMatch({...record,title:'Fuck My Computer (Live)'},song('Ninajirachi','Fuck My Computer')),0);
});

test('album interludes and long tracks are valid while open searches stay bounded', () => {
  const short = {artist:'Aphex Twin',title:'Aussois',duration:13,url:'a',provider:'music',rank:0,official:true};
  assert.deepEqual(rankSongs('Aphex Twin — Aussois',[short]),[]);
  assert.equal(rankSongs('Aphex Twin — Aussois',[short],{known:13})[0].url,'a');
  const long = {...short,artist:'Sleep',title:'Dopesmoker',duration:3809};
  assert.equal(rankSongs('Sleep — Dopesmoker',[long],{known:3809}).length,1);
});

test('one greyed-out row leaves a gap instead of discarding the whole album', () => {
  const field = value => ({runs:[{text:value}]});
  const names = ['One','Two','Three','Four','Five'];
  const rows = names.map((title,i) => ({musicResponsiveListItemRenderer:{playlistItemData:{videoId:'aaaaaaaaaa'+i},
    ...(i === 2 && {musicItemRendererDisplayPolicy:'MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT'}),
    flexColumns:[title,'Band'].map(v => ({musicResponsiveListItemFlexColumnRenderer:{text:field(v)}})),
    fixedColumns:[{musicResponsiveListItemFixedColumnRenderer:{text:field('0:1'+i)}}]}}));
  const songs = matchRelease({artist:'Band',name:'Album',tracks:names.map((title,i) => ({artist:'Band',title,duration:10+i}))},rows);
  assert.deepEqual(songs.map(Boolean),[true,true,false,true,true]);
});

test('a refusing or silent search host is paused and reported as such', async t => {
  t.after(clearLimits);
  let calls = 0;
  const refuse = () => { calls++; throw Object.assign(Error('no'),{status:403}); };
  await assert.rejects(guarded('one',t.signal,refuse),{status:403});
  await assert.rejects(guarded('one',t.signal,refuse),{code:'K7_SEARCH'});
  assert.equal(calls,1);
  assert.ok(searchLimited());
  const audio = new PublicAudio('stub');
  audio.candidates = async () => [];
  await assert.rejects(text(audio.fromCatalog(record).openSource(t.signal)),{code:'K7_SEARCH'});
  clearLimits();
  await assert.rejects(text(audio.fromCatalog(record).openSource(t.signal)),{code:'K7_MATCH'});
});

test('a refusal that arrives after the caller gave up still pauses the host', async t => {
  t.after(clearLimits);
  clearLimits();
  let calls = 0;
  const late = () => { calls++; return delay(80).then(() => { throw Object.assign(Error('no'),{status:403}); }); };
  await assert.rejects(guarded('slow',AbortSignal.timeout(20),late),{name:'TimeoutError'});
  assert.ok(!searchLimited());
  await delay(120);
  assert.ok(searchLimited());
  await assert.rejects(guarded('slow',t.signal,late),{code:'K7_SEARCH'});
  assert.equal(calls,1);
});

test('a short budget never pauses a healthy host, unanswered requests do', async t => {
  t.after(clearLimits);
  clearLimits();
  const slow = () => delay(60).then(() => 'late');
  for (let i=0;i<5;i++) await assert.rejects(guarded('quick',AbortSignal.timeout(10),slow),{name:'TimeoutError'});
  await delay(100);
  assert.equal(await guarded('quick',t.signal,slow),'late');
  assert.ok(!searchLimited());
  let answer;
  const hang = () => new Promise(done => { answer = done; });
  for (let i=0;i<2;i++) guarded('mute',AbortSignal.timeout(10),hang).catch(() => {});
  await delay(2100);
  await assert.rejects(guarded('mute',t.signal,hang),{code:'K7_SEARCH'});
  answer('ok');
  await delay(5);
  assert.equal(await guarded('mute',t.signal,() => 'back'),'back');
});

test("an album missing from both catalogs is found on the artist's own Bandcamp page", async t => {
  const name = 'Lift Your Skinny Fists Like Antennas to Heaven';
  const page = site => `https://${site}.bandcamp.com/album/lift-your-skinny-fists`;
  const row = (site,extra) => ({type:'a',name,band_name:'Godspeed You Black Emperor!',item_url_path:page(site),...extra});
  t.mock.method(globalThis,'fetch',async input => String(input).includes('bandcamp.com')
    ? Response.json({auto:{results:[row('compressedalbums'),row('godspeedyoublackemperor'),row('godspeedyoublackemperor',{type:'t'})]}})
    : Response.json({data:[],results:[]}));
  assert.equal((await bandcampAlbums('godspeed you black emperor',t.signal)).length,1);
  const [hit] = await searchCatalog('album','godspeed you black emperor lift your skinny fists',t.signal);
  assert.equal(hit.url,page('godspeedyoublackemperor'));
});

test('a Bandcamp Music storefront can add a subtitle without losing its exact artist and album', async t => {
  const url = site => `https://${site}.bandcamp.com/album/disk-drive-ambient`;
  const row = site => ({type:'a',name:'Disk Drive Ambient',band_name:'John Oestmann Music R+D',item_url_path:url(site)});
  t.mock.method(globalThis,'fetch',async input => new URL(input).hostname === 'bandcamp.com'
    ? Response.json({auto:{results:['someone','johnoestmannmusic-fans','johnoestmannmusic'].map(row)}})
    : Response.json({data:[],results:[]}));
  for (const q of ['John Oestmann Disk Drive Ambient','Disk Drive Ambient John Oestmann Music R+D']) {
    const hits = await searchCatalog('album',q,t.signal);
    assert.deepEqual(hits.map(hit=>hit.url),[url('johnoestmannmusic')]);
  }
  for (const q of ['Disk Drive Ambient','Oestmann Disk Drive Ambient','Other John Oestmann Disk Drive','John Oestmann Covers'])
    assert.deepEqual(await bandcampAlbums(q,t.signal),[]);
});

test('an edition missing from the stores falls back to the usual album', async t => {
  t.mock.method(globalThis,'fetch',async input => String(input).includes('deezer')
    ? Response.json({data:[{id:7,title:'channel ORANGE',artist:{name:'Frank Ocean'},nb_tracks:17,record_type:'album'}]})
    : Response.json({results:[]}));
  const [hit] = await searchCatalog('album','frank ocean channel orange deluxe',t.signal);
  assert.equal(hit.url,'https://www.deezer.com/album/7');
});

test('a Deezer quota answer is retried, and a tribute never replaces the album', async t => {
  let calls = 0;
  const row = (id,title,name) => ({id,title,artist:{name},nb_tracks:12,record_type:'album'});
  const tribute = row(1,"Lullaby Renditions of Beyoncé's Lemonade",'Rockabye Baby!');
  t.mock.method(globalThis,'fetch',async input => {
    if (!String(input).includes('deezer')) return Response.json({results:[]});
    return Response.json(calls++ ? {data:[tribute,row(2,'Lemonade','Beyoncé')]} : {error:{type:'Exception',message:'Quota limit exceeded',code:4}});
  });
  const [hit] = await searchCatalog('album','beyonce lemonade',t.signal);
  assert.equal(hit.url,'https://www.deezer.com/album/2');
  assert.equal(calls,2);
  assert.deepEqual(rankAlbums('beyonce lemonade',[{artist:'Rockabye Baby!',title:tribute.title,format:'album',rank:0}]),[]);
});

test("the artist's own upload is accepted when a gapless track is cut elsewhere", () => {
  const item = {artist:'Pink Floyd',title:'Time',album:'The Dark Side of the Moon',duration:422};
  const official = {artist:'Pink Floyd',title:'Time',duration:414,provider:'music'};
  assert.equal(recordingMatch(item,official),0);
  assert.ok(otherCut(item,official));
  for (const wrong of [{title:'Time (Live)'},{duration:380},{artist:'Tribute Band'},{title:'Money'},{provider:'video'}])
    assert.ok(!otherCut(item,{...official,...wrong}));
});

test('a live note worded differently still names the same recording', () => {
  const item = {artist:'Fela Kuti',title:'Mistake (Live At the Berlin Jazz Festival in 1978)',duration:886.9};
  const song = {artist:'Fela Kuti',title:'Mistake (Live At the Berlin Jazz Festival - 1978)',duration:887};
  assert.equal(recordingMatch(item,song),2);
  for (const title of ['Mistake (Live At the Berlin Jazz Festival - 1979)','Zombie (Live At the Berlin Jazz Festival - 1978)','Mistake','Mistake (Live in Paris 1978)'])
    assert.equal(recordingMatch(item,{...song,title}),0,title);
});

test('recording memory survives a restart and keeps public pages only', async t => {
  const dir = await mkdtemp(join(tmpdir(),'k7-memory-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const file = join(dir,'recordings.json');
  const memory = new RecordingMemory(file);
  memory.remember('a',{url:youtube,duration:190});
  memory.remember('b',{url:'https://rr1.googlevideo.com/videoplayback?sig=1',duration:190});
  await memory.save();
  assert.ok(!(await readFile(file,'utf8')).includes('googlevideo'));
  assert.deepEqual(new RecordingMemory(file).get('a'),{url:youtube,duration:190});
  await writeFile(file,'broken');
  assert.equal(new RecordingMemory(file).get('a'),undefined);
});

test('recording saves are ordered and the last save survives immediate shutdown', async t => {
  const dir = await mkdtemp(join(tmpdir(),'k7-memory-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const file = join(dir,'recordings.json');
  const memory = new RecordingMemory(file);
  for(let i=0;i<5000;i++) memory.remember(String(i),{url:youtube,duration:190});
  const before = memory.save();
  assert.ok(before instanceof Promise,'disk I/O must release the voice loop');
  await new Promise(resolve => setImmediate(resolve));
  memory.forget('1');
  memory.remember('0',{url:youtube,duration:212});
  memory.remember('new',{url:youtube,duration:120});
  await Promise.all([before,memory.save()]);
  const fresh = new RecordingMemory(file);
  fresh.remember('last',{url:youtube,duration:204});
  assert.equal(fresh.get('1'),undefined);
  assert.equal(fresh.get('2'),undefined,'evict the least recent after a restart');
  assert.equal(fresh.get('0').duration,212);
  assert.equal(fresh.get('new').duration,120);
  assert.equal((await stat(file)).mode & 0o777,0o600);
  await assert.rejects(stat(file+'.tmp'),{code:'ENOENT'});
});

test('simultaneous streams use separate folders and clean them', {skip:process.platform === 'win32'}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'k7-parallel-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const binary = join(dir,'extractor');
  // Like yt-dlp, keep each segment under a fixed name before writing it out.
  await writeFile(binary,`#!${process.execPath}
const fs=require('fs'),id=process.argv.at(-1).split('/').pop();
fs.writeFileSync('--Frag1',id);
setTimeout(()=>{process.stdout.write(fs.readFileSync('--Frag1','utf8')+' '+process.cwd());},150);
`,{mode:0o700});
  const audio = new PublicAudio(binary);
  const out = await Promise.all(['one','two','three'].map(id => text(audio.openResolved('https://soundcloud.com/a/'+id,t.signal))));
  assert.deepEqual(out.map(s => s.split(' ')[0]),['one','two','three']);
  await new Promise(resolve => setTimeout(resolve,100));
  for (const line of out) await assert.rejects(stat(line.split(' ')[1]),{code:'ENOENT'});
});

test('a cover act naming the artist in its title ranks below the artist', () => {
  const rows = [{artist:'The Dreamer Piano',title:"NewJeans 'Get Up'",rank:0,format:'ep'},{artist:'NewJeans',title:"NewJeans 2nd EP 'Get Up'",rank:1,format:'ep'}];
  assert.equal(rankAlbums('newjeans get up',rows)[0].artist,'NewJeans');
});

function retrySession(t) {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const resumed=[];
  const session=Object.assign(Object.create(MusicSession.prototype),{
    queue:[],hasAudience:()=>true,changed(){},prime(){},
    advance(){while(this.queue.length&&!this.queue[0].batch.held) resumed.push(this.queue.shift());}
  });
  const defer=(batch,name,code)=>{
    const track={name,problemCode:code};
    session.deferRecording(track,batch,{name,reason:code});
    return track;
  };
  return {session,resumed,defer};
}

test('temporary failures get one automatic second pass across batches, missing songs do not', t => {
  const {session,resumed,defer}=retrySession(t);
  const album={};
  defer({},'Absent','K7_MATCH');
  defer(album,'Wrong','K7_DURATION');
  defer(album,'A','K7_SOURCE');
  defer(album,'B','K7_SHORT');
  defer({},'C','K7_SOURCE');
  session.scheduleRetry();
  t.mock.timers.tick(45000);
  assert.deepEqual(resumed.map(t=>t.name),['A','B','C']);
  assert.deepEqual(session.queue.map(t=>t.name),['Absent','Wrong']);
  assert.equal(resumed[0].batch,resumed[1].batch);
  assert.notEqual(resumed[1].batch,resumed[2].batch);
  for(const entry of resumed) session.deferRecording(entry,entry.batch,entry.issue);
  session.scheduleRetry();
  t.mock.timers.tick(1000000);
  assert.equal(resumed.length,3);
  assert.equal(session.queue.length,5);
});

test('retry waits out a provider pause and requires a listener',async t=>{
  const {session,resumed,defer}=retrySession(t);
  clearLimits();
  t.after(clearLimits);
  await assert.rejects(guarded('limited',t.signal,async()=>{throw Object.assign(Error(),{status:429});}));
  defer({},'Paused','K7_SEARCH');
  session.scheduleRetry();
  t.mock.timers.tick(45000);
  assert.equal(resumed.length,0);
  session.hasAudience=()=>false;
  t.mock.timers.tick(20000);
  assert.equal(resumed.length,0);
  session.hasAudience=()=>true;
  session.scheduleRetry();
  t.mock.timers.tick(1000);
  assert.equal(resumed[0].name,'Paused');
});

test('the extractor switches only to a newer version that starts', async t => {
  const dir = await mkdtemp(join(tmpdir(),'k7-update-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const {mkdir} = await import('node:fs/promises');
  const make = version => async target => {
    await mkdir(join(target,'bin'),{recursive:true});
    const file = join(target,'bin','yt-dlp');
    await writeFile(file,`#!/bin/sh\necho ${version}\n`,{mode:0o700});
    return file;
  };
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; });
  process.env.PATH = join(await make('2026.12.06')(join(dir,'old')),'..')+':'+before;
  const env = {PATH:'base'};
  assert.equal(await refreshExtractor(dir,{install:make('2026.12.06'),env}),'2026.12.06');
  assert.equal(await refreshExtractor(dir,{install:make('broken'),env}),'2026.12.06');
  assert.equal(await refreshExtractor(dir,{install:async () => { throw Error('offline'); },env}),undefined);
  assert.equal(env.PATH,'base');
  assert.equal(await refreshExtractor(dir,{install:make('2027.1.2'),env}),'2027.1.2');
  assert.match(env.PATH,/bin:base$/);
});

test('daily extractor checks skip reinstalling the same build and verify an upgrade',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'k7-refresh-'));
  const before=process.env.PATH;
  t.after(async()=>{ process.env.PATH=before; await rm(dir,{recursive:true,force:true}); });
  process.env.PATH=dir+':'+before;
  await writeFile(join(dir,'yt-dlp'),'#!/bin/sh\necho 2026.09.04\n',{mode:0o700});
  // Fake both the venv and pip. No real package installation or external network.
  await writeFile(join(dir,'python3'),`#!/bin/sh
    test "$1 $2" = "-m venv" || exit 1
    mkdir -p "$3/bin"
    cat > "$3/bin/pip" <<'STUB'
#!/bin/sh
echo '#!/bin/sh' > "$(dirname "$0")/yt-dlp"
echo 'echo 2026.10.1' >> "$(dirname "$0")/yt-dlp"
chmod 700 "$(dirname "$0")/yt-dlp"
STUB
    chmod 700 "$3/bin/pip"`,{mode:0o700});
  const root=join(dir,'updates');
  const env={PATH:'original'};
  let version;
  const requests=t.mock.method(globalThis,'fetch',async(url,{signal,redirect})=>{
    assert.equal(String(url),'https://pypi.org/pypi/yt-dlp/json');
    assert.equal(signal.aborted,false);
    assert.equal(redirect,'error');
    return Response.json({info:{version}});
  });
  for(version of ['2026.9.4','2026.8.15','2026.12.20rc1',undefined]){
    assert.equal(await refreshExtractor(root,{env}),'2026.09.04');
    assert.equal(env.PATH,'original');
    await assert.rejects(stat(root),{code:'ENOENT'});
  }
  version='2026.10.1';
  assert.equal(await refreshExtractor(root,{env}),version);
  assert.ok(env.PATH.startsWith(root+'/'));
  assert.equal(requests.mock.callCount(),5);
});

test('shutdown cancels an active extractor installation without changing the working path',{timeout:6000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'k7-install-'));
  const before=process.env.PATH,started=Promise.withResolvers();
  const watch=({process:child})=>child.once('spawn',()=>{
    if(child.spawnfile==='python3')started.resolve(child);
  });
  subscribe('child_process',watch);
  t.after(async()=>{
    unsubscribe('child_process',watch);
    process.env.PATH=before;
    await rm(dir,{recursive:true,force:true});
  });
  process.env.PATH=dir+':'+before;
  await writeFile(join(dir,'yt-dlp'),'#!/bin/sh\necho 2026.1.1\n',{mode:0o700});
  await writeFile(join(dir,'python3'),'#!/bin/sh\nexec sleep 1\n',{mode:0o700});
  t.mock.method(globalThis,'fetch',async()=>Response.json({info:{version:'2026.2.1'}}));
  const env={PATH:'original'},controller=new AbortController();
  const pending=refreshExtractor(dir,{env,signal:controller.signal});
  const child=await started.promise;
  const ended=new Promise(resolve=>child.once('close',(_,signal)=>resolve(signal)));
  controller.abort();
  assert.equal(await ended,'SIGKILL');
  assert.equal(await pending,undefined);
  assert.equal(env.PATH,'original');
  assert.equal(await refreshExtractor(dir,{env,signal:controller.signal}),undefined);
});

test('Bandcamp accepts the artist or label page and refuses fan pages', async t => {
  const row = (site,band_name,name,album_name) => ({type:'t',band_name,name,album_name,item_url_path:`https://${site}.bandcamp.com/track/x`});
  t.mock.method(globalThis,'fetch',async () => Response.json({auto:{results:[
    row('fanpage','Burial','Archangel','Best of'),row('burial-remixes','Burial','Archangel (Remix)','Untrue'),
    row('hyperdub','Burial','Archangel','Untrue'),row('someone','Cover Band','Archangel','Untrue')]}}));
  const found = await bandcampMatches({artist:'Burial',title:'Archangel',album:'Untrue',duration:240},t.signal);
  assert.deepEqual(found.map(s => s.site),['hyperdub']);
});

test('a provider ignoring both deadlines cannot keep the search host muted forever',async t=>{
  clearLimits();
  t.after(clearLimits);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:5000});
  const listener=new AbortController(),deadlines=[];
  const held=Array.from({length:2},()=>assert.rejects(
    guarded('unresponsive',listener.signal,scope=>{
      deadlines.push(scope);
      return new Promise(()=>{});
    }),{name:'AbortError'}));
  listener.abort();
  await Promise.all(held);
  t.mock.timers.tick(2500);
  assert.equal(searchLimited(),true);
  t.mock.timers.tick(9499);
  assert.deepEqual(deadlines.map(s=>s.aborted),[false,false]);
  t.mock.timers.tick(1);
  assert.deepEqual(deadlines.map(s=>s.reason.name),['TimeoutError','TimeoutError']);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(searchLimited(),true);
  t.mock.timers.tick(60100);
  assert.equal(searchLimited(),false);
});

test('a successful background search releases its hard deadline immediately',async t=>{
  clearLimits();
  t.after(clearLimits);
  t.mock.timers.enable({apis:['setTimeout']});
  const signal=await guarded('responsive',t.signal,scope=>scope);
  t.mock.timers.tick(12001);
  assert.equal(signal.aborted,false);
  assert.equal(searchLimited(),false);
});

test('two album rows without individual IDs cannot reuse the same remembered video',async t=>{
  const audio=new PublicAudio('stub');
  const url='https://music.apple.com/fr/album/123456789';
  const tracks=['First','Second'].map(title=>({...record,name:title,title,catalogUrl:url}));
  const album={kind:'album',name:'Shared page',artist:record.artist,url,tracks,total:3};
  const pages=[youtube,youtube.replace('aaaaaaaaaaa','bbbbbbbbbbb')];
  audio.recordings=async item=>[{...item,url:pages[tracks.findIndex(t=>t.title===item.title)]}];
  audio.openResolved=playing;
  const heard=[];
  for(const [index,track] of tracks.entries())
    heard.push(await text(audio.fromCatalog(track,album,index).openSource(t.signal)));
  assert.deepEqual(heard,pages);
  assert.equal(audio.memory.get(url),undefined);
});

test('a saved source with an incompatible recording length is rechecked against the current edition',async t=>{
  const audio=new PublicAudio('stub');
  audio.memory.remember(record.catalogUrl,{url:youtube,duration:150});
  const replacement=youtube.replace('aaaaaaaaaaa','bbbbbbbbbbb');
  const urls=[];
  audio.recordings=async()=>[{...record,url:replacement}];
  audio.openResolved=(url,signal,describe)=>{
    urls.push(url);
    describe({sourcePage:url,duration:url===youtube?150:record.duration});
    return Readable.from([url]);
  };
  assert.equal(await text(audio.fromCatalog(record).openSource(t.signal)),replacement);
  assert.deepEqual(urls,[replacement]);
  assert.equal(audio.memory.get(record.catalogUrl).url,replacement);
});
