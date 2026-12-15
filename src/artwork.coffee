import {run} from './bandcamp.js'
import {LRUCache} from 'lru-cache'
import {isHttps} from './discovery.js'
import {Agent,request} from 'undici'

# Paint the grooves once and share a palette across all 48 frames.
export renderDisc = (image, signal, youtube = false) ->
  size = if youtube then 'min(iw,ih)*if(between(a,1.30,1.36),0.75,1)' else 'min(iw,ih)'
  radius = 'hypot(X-79.5,Y-79.5)'
  metal = for channel, i in ['r', 'g', 'b']
    light = "170+45*cos(PI*ld(0))+38*cos(5*atan2(Y-80,X-80)+#{2*i})"
    "#{channel}='st(0,#{radius});if(between(ld(0),16,74),#{channel}(X,Y),#{light})'"
  filters = ["crop='#{size}':out_w,scale=150:150,format=gbrap,pad=160:160:5:5",
    "geq=#{metal.join(':')}:a='255*between(#{radius},10,79)'"
    'loop=47:1:0,setpts=N*0.08/TB,rotate=2*PI*n/48:c=none'
    'split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=bayer']
  args = ['-n', '12', 'ffmpeg', '-v', 'error', '-threads', '1', '-filter_complex_threads', '1', '-protocol_whitelist', 'pipe',
    '-f', 'image2pipe', '-i', 'pipe:0', '-filter_complex', filters.join(','), '-loop', '0', '-f', 'gif', 'pipe:1']
  job = run 'nice', args, {encoding: 'buffer', timeout: 6000, maxBuffer: 1600000, signal}
  job.child.stdin.on('error', ->).end image
  (await job).stdout

covers = new LRUCache max: 6
images = new Agent maxResponseSize: 4 * 1024 * 1024
allowed = /(^|\.)(googleusercontent\.com|mzstatic\.com|spotifycdn\.com|scdn\.co|ytimg\.com|sndcdn\.com|bcbits\.com|vimeocdn\.com)$/
disc = ({cover, sourcePage, externalUrl, name, artwork}, signal) ->
  key = cover or sourcePage or externalUrl or name
  return cached if cached = covers.get key
  id = URL.parse(sourcePage)?.searchParams.get('v')
  for url in [cover, artwork, (id and "https://i.ytimg.com/vi/#{id}/hqdefault.jpg")] when url
    host = URL.parse url
    continue unless isHttps(host) and allowed.test(host.hostname)
    try
      {body,headers,statusCode} = await request host,{signal,dispatcher:images}
      unless statusCode is 200 and headers['content-type']?.startsWith('image/')
        await body.dump()
        continue
      data = await renderDisc Buffer.from(await body.arrayBuffer()), signal, host.hostname.endsWith('ytimg.com')
      covers.set key, data
      return data
    catch then signal.throwIfAborted()
  return

serial = Promise.resolve()
export discFor = (track, signal) -> serial = serial.catch(->).then -> disc(track, signal)
