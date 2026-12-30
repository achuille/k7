"""Private library behaviour with a fake YouTube account, no network."""
import asyncio
import os
import sys
import tempfile
import threading
import unittest
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'provider'))
from host import Cache
from worker import Accounts, Provider, dispatch, item, search, serve


class Library(unittest.IsolatedAsyncioTestCase):
    def test_album_details_from_search(self):
        p = Provider('test', None, {})
        album = p._parse_album(dict(browseId='album', title='Forest', year='2004', trackCount='16 songs'))
        row = item(album)
        self.assertEqual((row['year'], row['count']), (2004, 16))

    async def test_paused_stream_never_starts_an_extra_range(self):
        requests, sent = [], []
        delivered, closed, credit = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def chunks(_):
            try:
                for n in range(3):
                    requests.append(n)
                    yield bytes([n])
            finally:
                closed.set()

        def emitted(seq, chunk):
            sent.append(chunk)
            delivered.set()

        p = SimpleNamespace(get_audio_stream=chunks, get_stream_details=AsyncMock())
        accounts = SimpleNamespace(get=AsyncMock(return_value=p))
        req = dict(seq=1, op='stream', item=dict(kind='track', key='abcdefghijk'))
        with patch('worker.emit', side_effect=emitted):
            task = asyncio.create_task(serve(accounts, req, credit))
            try:
                for n in range(2):
                    credit.set()
                    await asyncio.wait_for(delivered.wait(), 1)
                    delivered.clear()
                    self.assertEqual(sent[-1], bytes([n]))
                    self.assertEqual(requests, list(range(n + 1)))
            finally:
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
                self.assertTrue(closed.is_set())

    async def test_parallel_filters_share_one_library_per_profile(self):
        async def home(label):
            await asyncio.sleep(.01)
            return [SimpleNamespace(item_id=str(n), name=f'{label} № {n}') for n in range(600)]

        one, two = (Provider(key, None, {}) for key in ('one', 'two'))
        for p in (one, two):
            p._authenticated = True
            p.recommendations = AsyncMock(side_effect=partial(home, p.instance_id))
        rows = await asyncio.gather(*(search(p, 'home', q) for p in (one, two) for q in ['', '№', '№ 57', '№ 3']))
        self.assertEqual(len(rows[0]), 25)
        self.assertEqual(rows[2][0]['name'], 'one № 57')
        self.assertEqual(rows[6][0]['name'], 'two № 57')
        for p in (one, two):
            self.assertEqual((await search(p, 'home', '№ 592'))[0]['name'], f'{p.instance_id} № 592')
            p.recommendations.assert_awaited_once()

    async def test_library_change_during_a_slow_read_does_not_restore_stale_rows(self):
        p = Provider('test', None, {})
        p._authenticated = True
        started, release = asyncio.Event(), asyncio.Event()

        async def old():
            started.set()
            await release.wait()
            return [SimpleNamespace(item_id='first', name='Old')]

        p.recommendations = old
        pending = asyncio.create_task(search(p, 'home', ''))
        await started.wait()
        await p.mass.cache.clear()
        p.recommendations = AsyncMock(return_value=[SimpleNamespace(item_id='second', name='New')])
        self.assertEqual((await search(p, 'home', ''))[0]['name'], 'New')
        release.set()
        self.assertEqual((await pending)[0]['name'], 'Old')
        self.assertEqual((await search(p, 'home', ''))[0]['name'], 'New')

    async def test_cancelled_loader_releases_the_next_reader_and_its_lock(self):
        p = Provider('test', None, {})
        p._authenticated = True
        started = asyncio.Event()

        async def stalled():
            started.set()
            await asyncio.Event().wait()

        p.recommendations = stalled
        pending = asyncio.create_task(search(p, 'home', ''))
        await started.wait()
        p.recommendations = AsyncMock(return_value=[SimpleNamespace(item_id='ok', name='Retry')])
        other = asyncio.create_task(search(p, 'home', ''))
        await asyncio.sleep(0)
        pending.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await pending
        self.assertEqual((await asyncio.wait_for(other, 1))[0]['name'], 'Retry')
        self.assertFalse(p.mass.cache.loads)

    async def test_expired_entries_are_freed_and_updated_keys_stay_recent(self):
        cache = Cache()
        await cache.set('large', 'expired', expiration=-1)
        self.assertIsNone(await cache.get('large'))
        self.assertNotIn('large', cache.items)
        for n in range(256):
            await cache.set(n, n, 60)
        await cache.set(0, 'changed', 60)
        await cache.set('new', 1, 60)
        self.assertEqual(await cache.get(0), 'changed')
        self.assertIsNone(await cache.get(1))

    async def test_cancelled_sign_in_does_not_poison_the_next_attempt(self):
        with patch.dict(os.environ, K7_YTM_CONFIG=os.devnull):
            accounts = Accounts(None)
        started, release = asyncio.Event(), asyncio.Event()

        async def failed(*args):
            started.set()
            await release.wait()
            raise PermissionError

        accounts.load = failed
        pending = asyncio.create_task(accounts.get({}))
        await started.wait()
        pending.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await pending
        release.set()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        accounts.load = AsyncMock(return_value='second attempt')
        self.assertEqual(await accounts.get({}), 'second attempt')

    async def test_saved_cut_storage_does_not_block_the_audio_event_loop(self):
        p = Provider('test', None, {})
        p._authenticated = True
        p.get_library_tracks = MagicMock()
        thread = threading.get_ident()

        def read(_):
            self.assertNotEqual(thread, threading.get_ident())
            return {}

        with patch('worker.library_trims', side_effect=read) as storage:
            await search(p, 'library_track', '')
            storage.assert_called_once()

    async def test_public_playlist_link_reuses_one_complete_page(self):
        p = Provider('test', None, {})
        p._ytmusic = Mock()
        songs = [dict(title=name, artists=[dict(name='Demo')], duration_seconds=180,
                      videoId=key) for name, key in [('One', 'abcdefghijk'), ('Two', 'abcdefghijl')]]
        first = dict(id='PLtest', title='Demo', privacy='PUBLIC', trackCount=2, tracks=songs)
        p._ytmusic.get_playlist.return_value = first
        root = await dispatch(p, dict(op='get', item=dict(key='PLtest', kind='playlist')))
        rows = await dispatch(p, dict(op='children', mode='playlist', item=root))
        self.assertEqual([row['video'] for row in rows], [t['videoId'] for t in songs])
        p._ytmusic.get_playlist.assert_called_once_with('PLtest', limit=1)
        self.assertIsNone(await p.mass.cache.get('public_playlist_page'))

        # A cancelled import must not provide stale tracks to a later request.
        await p.mass.cache.clear()
        with patch('host.time') as clock:
            clock.monotonic.return_value = 10
            await p.get_playlist('PLtest')
            clock.monotonic.return_value = 20
            p._ytmusic.get_playlist.return_value = dict(first, tracks=songs[::-1])
            rows = await p.get_playlist_tracks('PLtest')
            self.assertEqual([row.item_id for row in rows], [t['videoId'] for t in reversed(songs)])

    async def test_playlist_preview_never_replaces_other_or_partial_lists(self):
        song = dict(title='One', artists=[dict(name='Demo')], duration_seconds=180, videoId='abcdefghijk')
        first = dict(id='PLtest', title='Demo', privacy='PUBLIC', trackCount=1, tracks=[song])
        for key, auth, changes in [
            ('PLother', False, {}), ('PLtest', True, {}), ('PLtest', False, {'trackCount': 2}),
            ('PLtest', False, {'trackCount': None}), ('PLtest', False, {'privacy': 'PRIVATE'}),
            ('PLtest', False, {'id': None}), ('PLtest', False, {'privacy': 'UNLISTED'}),
        ]:
            with self.subTest(key=key, authenticated=auth, changes=changes):
                p = Provider('test', None, {})
                p._authenticated = auth
                p._ytmusic = Mock()
                full = dict(first, id=key, tracks=[dict(song, title='Two', videoId='abcdefghijl')])
                p._ytmusic.get_playlist.side_effect = [dict(first, **changes), full]
                await p.get_playlist('PLtest')
                rows = await p.get_playlist_tracks(key)
                self.assertEqual([t.item_id for t in rows], ['abcdefghijl'])
                p._ytmusic.get_playlist.assert_called_with(key, limit=None)

    async def test_unavailable_rows_keep_their_places(self):
        p = Provider('test', None, {})
        p._ytmusic = Mock()
        tracks = [dict(title=name, artists=[dict(name='Demo')], duration_seconds=180,
                       videoId=key, isAvailable=bool(key)) for name, key in
                  [('One', 'abcdefghijk'), ('Two', None), ('Three', 'abcdefghijl')]]
        p._ytmusic.get_playlist.return_value = dict(tracks=tracks)
        p._add_playable_greyed_out = AsyncMock(side_effect=RuntimeError())
        p._fetch_album_obj = AsyncMock(return_value=dict(title='Demo', tracks=tracks))
        for kind in ('album', 'playlist'):
            rows = await dispatch(p, dict(op='children', mode=kind, item=dict(key='PLtest', kind=kind)))
            self.assertEqual([row['title'] for row in rows], ['One', 'Two', 'Three'])
            self.assertTrue(rows[1]['catalogOnly'])
            self.assertNotIn('video', rows[1])

    async def test_incomplete_playlist_recovers_only_public_video_ids_in_one_pass(self):
        p = Provider('test', None, {})
        p._ytmusic = Mock()

        def song(key, available=True):
            return dict(title='Lesson '+key, artists=[dict(name='Demo')], duration_seconds=180,
                        videoId=key if available else None, isAvailable=available,
                        thumbnails=[dict(url=f'https://i.ytimg.com/vi/{key}/hqdefault.jpg')])

        first, second, third = 'abcdefghi01', 'abcdefghi02', 'abcdefghi03'
        tracks = [song(first), song(second, False), song(third, False)]
        p._ytmusic.get_playlist.return_value = dict(tracks=tracks, trackCount=5)
        p._get_playlist_tracks_via_ytdlp = AsyncMock(return_value=[
            p._parse_track(song(first)), p._parse_track(song(second))])
        rows = await dispatch(p, dict(op='children', mode='playlist', item=dict(key='PLtest', kind='playlist')))
        self.assertEqual([row.get('video') for row in rows], [first, second, None])
        self.assertTrue(rows[2]['catalogOnly'])
        p._get_playlist_tracks_via_ytdlp.assert_awaited_once()
        self.assertTrue(p._get_playlist_tracks_via_ytdlp.await_args.kwargs['hide_unavailable'])

    async def test_incomplete_private_playlist_stays_private(self):
        p = Provider('test', None, {})
        p._authenticated = True
        p._ytmusic = Mock()
        track = dict(title='One', artists=[dict(name='Demo')], duration_seconds=180, videoId='abcdefghijk')
        p._ytmusic.get_playlist.return_value = dict(tracks=[track], trackCount=3, privacy='PRIVATE')
        p._get_playlist_tracks_via_ytdlp = AsyncMock(return_value=[])
        rows = await p.get_playlist_tracks('PLprivate')
        self.assertEqual([row.item_id for row in rows], ['abcdefghijk'])
        p._get_playlist_tracks_via_ytdlp.assert_not_awaited()

    async def test_saved_cut_and_ratings(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, K7_YTM_TRIMS=folder+'/db'):
            p = Provider('test', None, {})
            p._authenticated = True
            p._library_seen_nonempty = {}
            p._ytmusic = Mock()
            p.profile_key = 'one'
            p._ytmusic.get_library_songs.return_value = [dict(videoId='abcdefghijk', title='Demo',
                artists=[dict(name='Demo', id='abc')], duration_seconds=180)]
            track = dict(kind='track',key='abcdefghijk@10-70')
            lookup = dict(op='search', mode='library_track', query='demo')
            self.assertTrue(await dispatch(p, dict(op='like', item=track)))
            p._ytmusic.rate_song.assert_called_once_with('abcdefghijk','LIKE')
            self.assertEqual((await dispatch(p, lookup))[0]['duration'], 60)
            await p.mass.cache.clear()
            p.profile_key = 'two'
            self.assertEqual((await dispatch(p, lookup))[0]['duration'], 180)
            p.profile_key = 'one'
            self.assertTrue(await dispatch(p, dict(op='dislike', item=track)))
            p._ytmusic.rate_song.assert_called_with('abcdefghijk','DISLIKE')
            self.assertEqual((await dispatch(p, lookup))[0]['duration'], 180)
            p._ytmusic.rate_song.side_effect = ValueError()
            with self.assertRaises(ValueError):
                await dispatch(p, dict(op='like', item=track))


if __name__ == '__main__':
    unittest.main()
