"""Private library behaviour with a fake YouTube account, no network."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'provider'))
from worker import Provider, dispatch


class Library(unittest.IsolatedAsyncioTestCase):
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
