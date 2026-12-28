"""Small subset of the Music Assistant host used by the pinned provider."""
import logging
import re
import time
from collections import OrderedDict
from functools import wraps
from types import SimpleNamespace

from music_assistant_models.enums import AlbumType


class Cache:
    def __init__(self):
        self.items = OrderedDict()

    async def get(self, key, default=None, **_):
        hit = self.items.get(key)
        if hit and hit[0] > time.monotonic():
            self.items.move_to_end(key)
            return hit[1]
        return default

    async def set(self, key, value, expiration, **_):
        self.items[key] = (time.monotonic() + expiration, value)
        if len(self.items) > 256:
            self.items.popitem(last=False)

    async def clear(self, **_):
        self.items.clear()

    async def delete(self, key, **_):
        if key is None:
            self.items.clear()
        else:
            self.items.pop(key, None)


def use_cache(ttl, **_):
    def decorate(fn):
        @wraps(fn)
        async def cached(self, *args, **kwargs):
            key = (fn.__name__, args, tuple(sorted(kwargs.items())))
            cache = self.mass.cache
            result = await cache.get(key)
            if result is None:
                result = await fn(self, *args, **kwargs)
                if result and (not isinstance(result, list) or len(result) <= 500):
                    await cache.set(key, result, ttl)
            return result
        return cached
    return decorate


class MusicProvider:
    name = 'YouTube Music'
    domain = 'ytmusic_free'
    logger = logging.getLogger(domain)

    def __init__(self, instance, session, options):
        self.instance_id = instance
        self.config = SimpleNamespace(get_value=options.get)
        self.mass = SimpleNamespace(http_session=session, cache=Cache(),
                                    music=SimpleNamespace(favorites=True))


async def install_package(_):
    # Dependencies are installed once, at build time.
    pass


def parse_title_and_version(title):
    # Keep performance and edition labels exactly as published.
    return title, ''


def infer_album_type(name, version):
    if re.search(r'\bsoundtrack\b', name, re.I):
        return AlbumType.SOUNDTRACK
    if re.search(r'\blive (at|in|from)\b', name, re.I):
        return AlbumType.LIVE
    return AlbumType.UNKNOWN
