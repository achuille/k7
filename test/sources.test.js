import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { buildCatalog, findCatalogTrack, identifyExternalLink } from '../dist/collections.js';
import { AUDIO_FORMATS, PublicAudio } from '../dist/external.js';

const permalink = 'https://soundcloud.com/artiste/titre';
const spotify = 'https://open.spotify.com/track/1xt1TX045OgURfw0MAcVNF';
const apple = 'https://music.apple.com/fr/album/album/1234?i=5678';

test('three link formats resolve to the same pinned track', () => {
  const entry = { titre: 'Titre', createur: 'Artiste', soundcloud: permalink, liens: [spotify, apple] };
  const catalog = buildCatalog([entry]);
  const find = (url) => findCatalogTrack(identifyExternalLink(url), catalog);
  const track = find(permalink);
  assert.deepEqual(track, { name: 'Artiste — Titre', permalink });
  assert.equal(find(`${permalink}/?utm_source=clipboard`), track);
  assert.equal(find(spotify.replace('/track/', '/intl-fr/track/')), track);
  assert.equal(find('https://music.apple.com/us/song/other-name/5678'), track);
  assert.equal(find('https://soundcloud.com/autre/titre'), undefined);
  assert.throws(() => find('https://soundcloud.com.example.org/artiste/titre'));
  assert.throws(() => find('https://soundcloud.com/artiste/sets/album'));
  assert.throws(() => buildCatalog([entry, entry]), /Duplicate link/);
});

test('a pinned catalog link opens the exact public SoundCloud permalink', async t => {
  const instance = new PublicAudio('stub');
  const catalog = buildCatalog([{titre:'Titre',createur:'Artiste',soundcloud:permalink,liens:[spotify]}]);
  const pinned = findCatalogTrack(identifyExternalLink(spotify),catalog);
  instance.open = async function* (target) { yield target; };
  assert.equal(await text(await instance.fromLink(identifyExternalLink(pinned.permalink)).openSource(t.signal)),permalink);
});

test('pinned links reject credentials, other providers and private redirects', () => {
  for (const soundcloud of ['https://user:pass@soundcloud.com/a/b',spotify,'https://soundcloud.com@127.0.0.1/a/b']) {
    assert.throws(() => buildCatalog([{titre:'Titre',createur:'Artiste',soundcloud}]));
  }
});

test('public track links discard playlist parameters', () => {
  const id = 'BaW_jenozKc';
  assert.deepEqual(identifyExternalLink(`https://music.youtube.com/watch?v=${id}&list=RD${id}`), {
    service: 'YouTube Music',
    url: `https://music.youtube.com/watch?v=${id}`,
  });
  assert.equal(identifyExternalLink(`https://youtu.be/${id}?si=share`).url, `https://www.youtube.com/watch?v=${id}`);
  assert.equal(identifyExternalLink('https://artiste.bandcamp.com/track/chanson').service, 'Bandcamp');
  assert.equal(identifyExternalLink('https://player.vimeo.com/video/1234567').url, 'https://vimeo.com/1234567');
  assert.throws(() => identifyExternalLink('https://www.youtube.com/playlist?list=PL123'));
  assert.throws(() => identifyExternalLink('https://www.youtube.com@127.0.0.1/watch?v=BaW_jenozKc'));
  assert.throws(() => identifyExternalLink('https://www.youtube.com/redirect?q=https://127.0.0.1'));
});

test('Spotify and Apple Music use metadata without falling back to a SoundCloud copy', {
  skip: process.platform === 'win32',
}, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'musique-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const binary = join(temp, 'extractor');
  await writeFile(binary, `#!${process.execPath}
const [separator, target] = process.argv.slice(-2);
if (process.argv.includes('--version')) process.exit(0);
if (separator !== '--') process.exit(1);
if (target.startsWith('scsearch')) {
  process.stdout.write(JSON.stringify({entries:[{title:'repli',uploader:'Artist',duration:180,webpage_url:'https://soundcloud.com/artist/repli'}]}));
} else if (process.argv.includes('--no-playlist')) process.stdout.write(target);
else process.exit(1);
`, { mode: 0o700 });
  const extractor = new PublicAudio(binary);

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).startsWith('https://open.spotify.com/')) {
      assert.equal(options.redirect,'manual');
      assert.equal(url,spotify.replace('/track/','/embed/track/'));
      const entity={uri:'spotify:track:'+spotify.split('/').pop(),title:'Titre',artists:[{name:'Artiste'}]};
      const payload={props:{pageProps:{state:{data:{entity}}}}};
      return new Response('<script id="__NEXT_DATA__">'+JSON.stringify(payload)+'</script>');
    }
    assert.equal(options.redirect,'error');
    assert.equal(url.hostname, 'itunes.apple.com');
    assert.equal(url.searchParams.get('id'), '5678');
    assert.equal(url.searchParams.get('country'), 'fr');
    return Response.json({ results: [{ kind: 'song', trackId: 5678, trackName: 'Chanson', artistName: 'Créatrice' }] });
  });
  const searches = [];
  extractor.candidates = async query => {
    searches.push(query);
    if (query === 'repli') return [];
    const [artist,title]=query.split(' — ');
    return [{url:'https://www.youtube.com/watch?v=BaW_jenozKc',artist,title:title||query,duration:180}];
  };
  const play = async (url) => text(await extractor.fromLink(identifyExternalLink(url)).openSource(t.signal));
  assert.equal(await play(spotify), 'https://www.youtube.com/watch?v=BaW_jenozKc');
  assert.equal(await play(apple), 'https://www.youtube.com/watch?v=BaW_jenozKc');
  assert.equal(await text(extractor.fromSearch(' titre & autre ').openSource(t.signal)), 'https://www.youtube.com/watch?v=BaW_jenozKc');
  await assert.rejects(text(extractor.fromSearch('repli').openSource(t.signal)),/No matching official recording/);
  assert.equal(await play('https://soundcloud.com/artist/repli'),'https://soundcloud.com/artist/repli');
  assert.deepEqual(searches,['Artiste — Titre','Créatrice — Chanson','titre & autre','repli']);
});

test('yt-dlp excludes SoundCloud previews even when they are the highest bitrate or only format', async t => {
  if (spawnSync('yt-dlp', ['--version']).error?.code === 'ENOENT') return t.skip('yt-dlp unavailable');
  const temp = await mkdtemp(join(tmpdir(), 'k7-formats-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, 'track.json');
  const format = (id, abr) => ({ format_id: id, abr, ext: 'mp3', vcodec: 'none',
    acodec: 'mp3', url: 'https://example.invalid/' + id + '.mp3' });
  const preview = format('http_mp3_0_0_preview', 320);
  async function select(formats) {
    await writeFile(file, JSON.stringify({ id: 'song', title: 'Song', extractor: 'generic',
      extractor_key: 'Generic', webpage_url: 'https://example.invalid/song', formats }));
    return spawnSync('yt-dlp', ['--ignore-config', '--simulate', '--no-check-formats', '--no-warnings',
      '--load-info-json', file, '-f', AUDIO_FORMATS, '--print', 'format_id'], { encoding: 'utf8' });
  }
  assert.equal((await select([preview, format('full', 64)])).stdout.trim(), 'full');
  const unavailable = await select([preview]);
  assert.notEqual(unavailable.status, 0);
  assert.match(unavailable.stderr, /Requested format is not available/);
});

test('a zero-audio search retry advances past an unavailable first recording', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'k7-retry-'));
  t.after(() => rm(temp, {recursive:true, force:true}));
  const binary = join(temp, 'extract');
  await writeFile(binary, `#!${process.execPath}
const args = process.argv;
if (args.includes('--version')) process.exit(0);
if (!args.at(-1).endsWith('secondtrack')) process.exit(1);
process.stdout.write('second full recording');
`, {mode:0o700});
  t.mock.method(globalThis, 'fetch', async () => { throw Error('no match'); });
  const provider = new PublicAudio(binary);
  provider.candidates = async () => ['firstrecord', 'secondtrack'].map(id => ({
    artist:'Example', title:'Song', duration:180, url:'https://www.youtube.com/watch?v=' + id,
  }));
  const track = provider.fromSearch('Example song');
  await assert.rejects(text(track.openSource(t.signal)));
  assert.equal(await text(track.openSource(t.signal, undefined, true)), 'second full recording');
});

test('search retries keep clips out of an audio selection and explicit clips keep their source', async t=>{
  const {Readable}=await import('node:stream');
  const provider=new PublicAudio(process.execPath);
  const album={url:'https://www.youtube.com/watch?v=H9nZgVYxh9M',artist:'Kraftwerk',title:'Autobahn',duration:283,provider:'music'};
  const clip={...album,url:'https://www.youtube.com/watch?v=MZTg2WMb8Ps',title:'Autobahn (Official Video)',provider:'video'};
  const audio={...album,url:'https://www.youtube.com/watch?v=ZX83_kg_n5c',title:'Autobahn (Official Audio)',provider:'video'};
  provider.candidates=async q=>q.endsWith('clip')?[clip,album]:[album,clip,audio];
  t.mock.method(globalThis,'fetch',async()=>{throw Error('offline');});
  provider.openResolved=url=>Readable.from([url]);
  const track=provider.fromSearch('Kraftwerk Autobahn');
  assert.equal(await text(track.openSource(t.signal)),album.url);
  assert.equal(await text(track.openSource(t.signal,undefined,true)),audio.url);
  assert.equal(await text(provider.fromSearch('Kraftwerk Autobahn clip').openSource(t.signal)),clip.url);
});
