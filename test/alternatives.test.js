import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { PublicAudio } from '../dist/external.js';

test('artist requests try another song before forwarding any audio', async t => {
  const provider = new PublicAudio(process.execPath);
  const seen = [];
  provider.search = query => Readable.from((async function* () {
    seen.push(query);
    if (seen.length === 1) throw Error('unavailable');
    yield 'audio';
  })());
  const track = provider.fromSearch('Jane Remover — Magic I Want U',['Jane Remover — Census Designated']);
  assert.equal(await text(track.openSource(t.signal)), 'audio');
  assert.deepEqual(seen,['Jane Remover — Magic I Want U','Jane Remover — Census Designated']);
});

test('a late read failure cannot splice a second song into a started track', async t => {
  const provider = new PublicAudio(process.execPath);
  const seen = [];
  provider.search = async function* (query) {
    seen.push(query);
    yield Buffer.from('first');
    throw Error('connection lost');
  };
  const entry = provider.fromSearch('first', ['second']);
  await assert.rejects(text(entry.openSource(t.signal)), /connection lost/);
  assert.deepEqual(seen, ['first']);
});
