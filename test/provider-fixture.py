"""Feed synthetic PCM through the real provider's ranged HTTP reader."""
import asyncio
import io
import sys
import wave
from pathlib import Path
from unittest.mock import patch
from aiohttp import web

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'provider'))
import worker


async def run():
    data = io.BytesIO()
    with wave.open(data, 'wb') as sound:
        sound.setparams((2, 2, 48000, 0, 'NONE', ''))
        for value in (0, 2048, 0, 1024, 1024, 1024, 1024, 1024):
            sound.writeframes(value.to_bytes(2, 'little') * 96000)
    wav = data.getvalue()

    async def serve(request):
        start, end = request.headers['Range'][6:].split('-')
        start, end = int(start), min(int(end), len(wav)-1)
        return web.Response(status=206, body=wav[start:end+1], headers={
            'Content-Range': f'bytes {start}-{end}/{len(wav)}'})

    app = web.Application()
    app.router.add_get('/', serve)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, '127.0.0.1', 0)
    await site.start()

    async def fake_format(self, key):
        assert key == 'abcdefghijk'
        return {'url': f'http://127.0.0.1:{runner.addresses[0][1]}/', 'ext': 'wav'}

    async def fake_search(_, mode, query):
        assert mode == 'track' and query == 'oversized'
        return ['a' * 1024] * (16 * 1024)

    with (patch.object(worker.Provider, '_get_stream_format', fake_format),
          patch.object(worker, 'search', fake_search)):
        await worker.main()


asyncio.run(run())
