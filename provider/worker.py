"""K7's local provider host. Framed replies on stdout, no listening socket."""
import asyncio
import json
import logging
import os
import re
import sqlite3
import struct
import sys
from contextlib import aclosing, closing
from itertools import count, islice
from pathlib import Path

import aiohttp
import ytmusic_free as ytm
from music_assistant_models.enums import MediaType
from host import use_cache

TYPES = ('track', 'album', 'artist', 'playlist', 'podcast')
TRACKS = ('track', 'podcast_episode')


class InvalidTrim(ValueError):
    pass


class Provider(ytm.YoutubeMusicFreeProvider):
    def _parse_album(self, album_obj, album_id=None):
        album = super()._parse_album(album_obj, album_id)
        album.k7_count = self._parse_playlist_track_count(album_obj) or len(album_obj.get('tracks') or [])
        return album

    async def _attach_album_years(self, tracks):
        # Album listings already carry their year. Avoid a lookup per song.
        pass

    def _collection_track(self, row, position):
        # Preserve the slot of an unavailable public song when its identity
        # is intact. This synthetic ID must never reach the stream endpoint.
        if self._authenticated or not row.get('title') or not row.get('artists'):
            raise ytm.InvalidDataError('No public recording metadata')
        if re.fullmatch(r'\[?(?:private|deleted) video\]?', row['title'], re.I):
            raise ytm.InvalidDataError('Unidentified recording')
        tagged = dict(row, videoId=f'catalog-only-{position}', isAvailable=False)
        track = self._parse_track(tagged, position)
        if not track.duration:
            raise ytm.InvalidDataError('No recording length')
        return track

    def _warn_library_error(self, context, err):
        # MA logs failed ratings and returns None even when the write failed.
        # Discord needs an explicit failure instead of a false confirmation.
        if context.startswith('set_favorite '):
            raise err
        super()._warn_library_error(context, err)

    async def _purge_legacy_auth_file(self):
        # K7 has never owned Music Assistant's legacy auth file.
        pass


class Accounts:
    def __init__(self, session):
        self.session = session
        self.instances = {}
        self.serial = count()
        path = Path(os.getenv('K7_YTM_CONFIG', '/config/ytmusic.json'))
        self.config = json.loads(path.read_text()) if path.is_file() else {}

    async def load(self, owner, profile):
        options = dict(self.config.get('settings', {}))
        # A global setting must never sign public requests in.
        options.update(auth_type='none', cookie_header='')
        if profile:
            entry = self.config.get('accounts', {}).get(owner, {}).get(profile)
            if not entry or not entry.get('cookie_header'):
                raise PermissionError
            options.update(entry, auth_type='cookie')
        p = Provider(f'ytmusic_free--{next(self.serial)}', self.session, options)
        p.profile_key = json.dumps([owner, profile])
        await p.handle_async_init()
        if profile and not p._authenticated:
            raise PermissionError
        return p

    async def get(self, req):
        profile = req.get('profile', '')
        key = (req['owner'] if profile else '', profile)
        if key not in self.instances:
            def loaded(task):
                if task.cancelled() or task.exception():
                    self.instances.pop(key, None)
            task = self.instances[key] = asyncio.create_task(self.load(*key))
            task.add_done_callback(loaded)
        return await asyncio.shield(self.instances[key])


def item(obj):
    kind, key = obj.media_type.value, obj.item_id
    artists = ', '.join(a.name for a in getattr(obj, 'artists', []) if a.name)
    title = ' '.join(filter(None, [obj.name, getattr(obj, 'version', None)]))
    name = f'{artists} — {title}' if artists else title
    data = dict(kind=kind, key=key, title=title, artist=artists, name=name,
                duration=getattr(obj, 'duration', None))
    if kind == 'album':
        data.update(year=obj.year, count=getattr(obj, 'k7_count', None))
    elif kind == 'track' and (year := getattr(getattr(obj, 'album', None), 'year', None)):
        data['albumYear'] = year
    if kind == 'track' and key.startswith('catalog-only-'):
        return dict(data, catalogOnly=True)
    if kind in TRACKS:
        video, start, end = ytm._split_track_id(ytm._split_episode_id(key)[1])
        if not re.fullmatch(r'[\w-]{11}', video, re.ASCII):
            raise ValueError
        data.update(video=video, start=start, end=end)
    return data


def library_trims(p, video=None, key=None):
    """YouTube saves only the bare video id. Keep explicit saved cuts per profile."""
    path = os.getenv('K7_YTM_TRIMS')
    if not path:
        return {}
    with closing(sqlite3.connect(path)) as db, db:
        db.execute('CREATE TABLE IF NOT EXISTS cuts (profile, video, item, PRIMARY KEY(profile,video))')
        if not video:
            return dict(db.execute('SELECT video,item FROM cuts WHERE profile=?', (p.profile_key,)))
        if key and '@' in key:
            db.execute('INSERT OR REPLACE INTO cuts VALUES (?,?,?)', (p.profile_key, video, key))
        else:
            db.execute('DELETE FROM cuts WHERE profile=? AND video=?', (p.profile_key, video))


@use_cache(60, max_items=None)
async def library(p, mode):
    if mode == 'home':
        return [dict(kind='shelf', key=row.item_id, name=row.name) for row in await p.recommendations()]
    if mode == 'uploads':
        return [item(t) for t in await p.get_playlist_tracks(ytm.UPLOADS_PLAYLIST_ID)]
    kind = mode.removeprefix('library_')
    if kind not in TYPES:
        raise ValueError
    cuts = await asyncio.to_thread(library_trims, p) if kind == 'track' else {}
    rows = []
    async for obj in getattr(p, 'get_library_' + kind + 's')():
        if key := cuts.get(obj.item_id):
            _, start, end = ytm._split_track_id(key)
            obj = p._apply_trim(obj, key, start, end)
        rows.append(item(obj))
    return rows


async def search(p, mode, query):
    if mode.startswith('library_') or mode in ('uploads', 'home'):
        if not p._authenticated:
            raise PermissionError
        rows = await library(p, mode)
        term = query.casefold()
        return list(islice((r for r in rows if term in r['name'].casefold()), 25)) if term else rows[:25]
    if not query:
        return []
    kind = {'radio': 'track', 'releases': 'artist'}.get(mode, mode)
    if kind not in TYPES:
        raise ValueError
    results = await p.search(query, [MediaType(kind)], limit=20)
    match = p._parse_youtube_url(query)
    first = match[0] if match else kind
    buckets = dict.fromkeys((first, kind))
    return [item(t) for name in buckets for t in getattr(results, name + 's')]


async def children(p, mode, obj):
    key, kind = obj['key'], obj['kind']
    if kind == 'shelf':
        rows = await p.get_recommendation_items(key)
    elif kind == 'artist':
        rows = (await p.get_artist_albums(key) if mode == 'releases'
                else (await p.get_artist_toptracks(key))[:10])
    elif kind == 'album':
        rows = await p.get_album_tracks(key)
    elif kind == 'playlist':
        rows = await p.get_playlist_tracks(key)
    elif kind == 'podcast':
        rows = [t async for t in p.get_podcast_episodes(key)]
    elif mode == 'radio' and kind == 'track':
        rows = await p.get_similar_tracks(key, limit=25)
    else:
        return []
    return [item(t) for t in rows if t.media_type.value in (*TYPES, 'podcast_episode')]


async def dispatch(p, req):
    op, mode = req['op'], req.get('mode')
    if op == 'ready':
        return ytm.__version__
    if op == 'search':
        return await search(p, mode, req['query'])
    if op == 'children':
        return await children(p, mode, req['item'])
    obj = req['item']
    key, kind = obj['key'], obj['kind']
    if op == 'get' and kind in (*TYPES, 'podcast_episode'):
        if kind == 'track' and obj.get('trim'):
            _, start, end = ytm._split_trim_spec('v ' + obj['trim'])
            if start is None and end is None:
                raise InvalidTrim
            key = ytm._encode_track_id(key, start, end)
        return item(await getattr(p, 'get_' + kind)(key))
    if op == 'played':
        await p.on_played(MediaType(kind), key, req['complete'], req['seconds'],
                          is_playing=req['playing'])
        return True
    if not p._authenticated or kind not in TYPES[:4]:
        raise PermissionError
    await p._ensure_uploads_known(MediaType(kind))
    if p._is_upload_item(key, MediaType(kind)):
        return False
    if op in ('like', 'dislike') and kind == 'track':
        await p.set_favorite(key, MediaType.TRACK, op == 'like')
        result = True
    elif op == 'add':
        result = await p.library_add(await getattr(p, 'get_' + kind)(key))
    elif op == 'remove':
        result = await p.library_remove(key, MediaType(kind))
    else:
        raise ValueError
    if result:
        if kind == 'track':
            video, _, _ = ytm._split_track_id(key)
            await asyncio.to_thread(library_trims, p, video, key if op in ('like', 'add') else None)
        await p.mass.cache.clear()
    return result


def emit(seq, chunk=None, **fields):
    # Reserve stream 0 for JSON controls. Audio never passes through base64.
    if chunk is None:
        chunk = json.dumps(dict(seq=seq, **fields), ensure_ascii=False, separators=(',', ':')).encode()
        seq = 0
    # Reject a single bad reply before the shared reader sees an invalid header.
    if not 0 < len(chunk) <= 16 * 1024 * 1024:
        raise ValueError
    out = sys.stdout.buffer
    out.write(struct.pack('!II', seq, len(chunk)))
    out.write(chunk)
    out.flush()


async def serve(accounts, req, credit):
    seq = req['seq']
    try:
        p = await accounts.get(req)
        if req['op'] != 'stream':
            emit(seq, result=await dispatch(p, req))
            return
        obj = req['item']
        if obj['kind'] not in TRACKS or obj.get('catalogOnly'):
            raise ValueError
        details = await p.get_stream_details(obj['key'], MediaType(obj['kind']))
        async with aclosing(p.get_audio_stream(details)) as stream:
            # Wait before reading. The next chunk may start a new 1 MiB range.
            while await credit.wait():
                credit.clear()
                if (chunk := await anext(stream, None)) is None:
                    break
                emit(seq, chunk=chunk)
        emit(seq, result=True)
    except InvalidTrim:
        emit(seq, error='trim')
    except PermissionError:
        emit(seq, error='account')
    except Exception as exc:
        # Never pass exception messages, request headers or CDN links to Discord.
        emit(seq, error=type(exc).__name__)


async def main():
    logging.disable(logging.CRITICAL)
    reader = asyncio.StreamReader()
    loop = asyncio.get_running_loop()
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    jobs = {}
    # A queue can hold a prefetched range for minutes. Time only network I/O.
    timeout = aiohttp.ClientTimeout(connect=35, sock_read=35)
    async with aiohttp.ClientSession(cookie_jar=aiohttp.DummyCookieJar(), timeout=timeout) as session:
        accounts = Accounts(session)
        async for line in reader:
            req = json.loads(line)
            seq, op = req['seq'], req['op']
            if op == 'cancel':
                if job := jobs.pop(seq, None):
                    job[0].cancel()
            elif op == 'next':
                if seq in jobs:
                    jobs[seq][1].set()
            elif len(jobs) >= 32:
                emit(seq, error='busy')
            else:
                credit = asyncio.Event()
                credit.set()
                task = asyncio.create_task(serve(accounts, req, credit))
                jobs[seq] = task, credit
                task.add_done_callback(lambda _, n=seq: jobs.pop(n, None))
        for task, _ in jobs.values():
            task.cancel()


if __name__ == '__main__':
    asyncio.run(main())
