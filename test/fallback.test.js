import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { clearLimits, guarded, rankSongs, recordingMatch, searchLimited } from '../dist/discovery.js';
import { PublicAudio } from '../dist/external.js';
import { bandcampMatches } from '../dist/bandcamp-search.js';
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
  await assert.rejects(guarded('one',refuse),{status:403});
  await assert.rejects(guarded('one',refuse),{code:'K7_SEARCH'});
  assert.equal(calls,1);
  assert.ok(searchLimited());
  const audio = new PublicAudio('stub');
  audio.candidates = async () => [];
  await assert.rejects(text(audio.fromCatalog(record).openSource(t.signal)),{code:'K7_SEARCH'});
  clearLimits();
  const hang = () => { calls++; throw new DOMException('late','TimeoutError'); };
  for (let i=0;i<3;i++) await assert.rejects(guarded('two',hang),{name:'TimeoutError'});
  await assert.rejects(guarded('two',hang),{code:'K7_SEARCH'});
  clearLimits();
  await assert.rejects(text(audio.fromCatalog(record).openSource(t.signal)),{code:'K7_MATCH'});
});

test('recording memory survives a restart and keeps public pages only', async t => {
  const dir = await mkdtemp(join(tmpdir(),'k7-memory-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const file = join(dir,'recordings.json');
  const memory = new RecordingMemory(file);
  memory.remember('a',{url:youtube,duration:190});
  memory.remember('b',{url:'https://rr1.googlevideo.com/videoplayback?sig=1',duration:190});
  memory.save();
  assert.ok(!(await readFile(file,'utf8')).includes('googlevideo'));
  assert.deepEqual(new RecordingMemory(file).get('a'),{url:youtube,duration:190});
  await writeFile(file,'broken');
  assert.equal(new RecordingMemory(file).get('a'),undefined);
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

test('temporary failures get one automatic second pass, missing songs do not', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const retry = (temporary,automatic) => {
    const resumed = [];
    const next = {id:'x',batch:{held:true,temporary,automatic}};
    const session = {queue:[next],hasAudience:() => true,resumeBatch:id => resumed.push(id)};
    MusicSession.prototype.scheduleRetry.call(session);
    t.mock.timers.tick(60000);
    return resumed;
  };
  assert.deepEqual(retry(true),['x']);
  assert.deepEqual(retry(false),[]);
  assert.deepEqual(retry(true,true),[]);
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

test('Bandcamp accepts the artist or label page and refuses fan pages', async t => {
  const row = (site,band_name,name,album_name) => ({type:'t',band_name,name,album_name,item_url_path:`https://${site}.bandcamp.com/track/x`});
  t.mock.method(globalThis,'fetch',async () => Response.json({auto:{results:[
    row('fanpage','Burial','Archangel','Best of'),row('burial-remixes','Burial','Archangel (Remix)','Untrue'),
    row('hyperdub','Burial','Archangel','Untrue'),row('someone','Cover Band','Archangel','Untrue')]}}));
  const found = await bandcampMatches({artist:'Burial',title:'Archangel',album:'Untrue',duration:240},t.signal);
  assert.deepEqual(found.map(s => s.site),['hyperdub']);
});
