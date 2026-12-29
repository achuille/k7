import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {Readable} from 'node:stream'
import {MAX_SECONDS,within} from './discovery.js'
import {fetchHtml,sharedMetadata} from './metadata.js'
execute = promisify execFile
export run = (binary,args,options) -> execute binary,args,{killSignal:'SIGKILL',...options}
entities = {'&quot;': '"', '&#39;': "'", '&amp;': '&'}

export bandcampPage = (page, signal) -> sharedMetadata "page:#{page}",signal,(scope) ->
  html = await fetchHtml page,within(7000,scope),'error',3
  attr = /\bdata-tralbum="([^"]+)"/.exec(html)?[1] or throw Error 'Bandcamp player unavailable.'
  JSON.parse attr.replace(/&quot;|&#39;|&amp;/g, (m) -> entities[m])

export bandcampAudio = (page, signal, describe) ->
  stream = ->
    data = await bandcampPage page, signal
    track = data.trackinfo?.find (t) -> t.track_id is data.current?.id
    media = URL.parse track?.file?['mp3-128']
    unless /^https:\/\/[a-z\d-]+\.bcbits\.com\/stream\//.test(media?.href) and 0 < track.duration <= MAX_SECONDS
      throw Error 'No full Bandcamp stream.'
    res = await fetch media, {signal, redirect: 'error'}
    expected = track.duration * 16000
    # The embedded cover adds a fixed amount. Only a short file is incomplete.
    extra = Number(res.headers.get('content-length')) - expected
    unless res.ok and res.headers.get('content-type')?.startsWith('audio/mpeg') and -Math.max(4096, expected * 0.015) <= extra <= 2 * 1024 * 1024
      await res.body?.cancel()
      throw Error 'Incomplete Bandcamp stream.'
    artwork = "https://f4.bcbits.com/img/a#{data.art_id}_10.jpg" if Number.isSafeInteger data.art_id
    describe? {name: "#{data.artist} — #{track.title}", title:track.title, artist:data.artist, sourcePage:page, duration:track.duration, resolving:false, artwork}
    yield from Readable.fromWeb(res.body)
  Readable.from stream(), objectMode: false
