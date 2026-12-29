import {run} from './bandcamp.js'
import {LRUCache} from 'lru-cache'
import {isHttps} from './discovery.js'
import {readBody} from './metadata.js'

# Paint the grooves once and share a palette across all 48 frames.
export renderDisc = (image, signal, youtube = false) ->
  size = if youtube then 'min(iw,ih)*if(between(a,1.30,1.36),0.75,1)' else 'min(iw,ih)'
  radius = 'hypot(X-79.5,Y-79.5)'
  # Preserve the cover art between an orange hub and a dark vinyl rim.
  rim = for channel, i in ['r', 'g', 'b']
    vinyl = [22,19,32][i]
    hub = [255,84,41][i]
    gold = [255,218,101][i]
    edge = "if(between(ld(0),75,76),#{gold},#{vinyl}+24*pow(cos(atan2(Y-80,X-80)+0.7),10))"
    "#{channel}='st(0,#{radius});if(lt(ld(0),14),#{hub},if(lt(ld(0),70),#{channel}(X,Y),#{edge}))'"
  filters = ["crop='#{size}':out_w,scale=140:140,format=gbrap,pad=160:160:10:10",
    "geq=#{rim.join(':')}:a='255*between(#{radius},7,79)'"
    'loop=47:1:0,setpts=N*0.08/TB,rotate=2*PI*n/48:c=none'
    'split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=bayer']
  args = ['-n', '12', 'ffmpeg', '-v', 'error', '-threads', '1', '-filter_complex_threads', '1', '-protocol_whitelist', 'pipe',
    '-f', 'image2pipe', '-i', 'pipe:0', '-filter_complex', filters.join(','), '-loop', '0', '-f', 'gif', 'pipe:1']
  job = run 'nice', args, {encoding: 'buffer', timeout: 6000, maxBuffer: 1600000, signal}
  job.child.stdin.on('error', ->).end image
  (await job).stdout

covers = new LRUCache max:6,ttl:600000,ttlAutopurge:true
allowed = /(^|\.)(googleusercontent\.com|mzstatic\.com|spotifycdn\.com|scdn\.co|ytimg\.com|sndcdn\.com|bcbits\.com|vimeocdn\.com)$/
disc = ({cover, sourcePage, artwork}, signal) ->
  signal.throwIfAborted()
  id = URL.parse(sourcePage)?.searchParams.get('v')
  for url in [cover, artwork, (id and "https://i.ytimg.com/vi/#{id}/hqdefault.jpg")] when url
    host = URL.parse url
    continue unless isHttps(host) and allowed.test(host.hostname)
    return cached if cached = covers.get host.href
    try
      res = await fetch host,{signal,redirect:'error'}
      unless res.status is 200 and res.headers.get('content-type')?.startsWith('image/')
        await res.body?.cancel()
        continue
      data = await renderDisc await readBody(res,4), signal, host.hostname.endsWith('ytimg.com')
      covers.set host.href, data
      return data
    catch then signal.throwIfAborted()
  return

serial = Promise.resolve()
export discFor = (track,signal) ->
  result = serial.then -> disc track,signal
  serial = result.then (->),(->)
  result
