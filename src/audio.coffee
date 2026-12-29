import {addAbortListener, once} from 'node:events'
import {spawn} from 'node:child_process'
import {Readable, Transform, pipeline} from 'node:stream'
import {BLOCK_FRAMES, levelFrames} from './level.js'
import {FRAME_BYTES, samples} from './mixer.js'
import {MAX_SECONDS,interruptible} from './metadata.js'

FORMATS = 'aac,flac,matroska,mp3,mov,mpegts,ogg,wav'
YOUTUBE = /^https:\/\/(www|music)\.youtube\.com\/watch\?v=/
silence = Buffer.alloc FRAME_BYTES
standby = undefined
ready = -> standby and not standby.killed and standby.exitCode is null and standby.signalCode is null

decoder = (seconds, limit = MAX_SECONDS) ->
  seek = if seconds then ['-ss', String(seconds)] else []
  spawn 'ffmpeg', [
    '-v', 'error', '-nostdin', '-threads', '1', '-protocol_whitelist', 'pipe', '-format_whitelist', FORMATS, '-probesize', '4096', '-analyzeduration', '20000', '-i', 'pipe:0'
    ...seek, '-map', '0:a:0', '-t', String(limit), '-threads', '1', '-ar', '48000', '-ac', '2', '-f', 's16le', 'pipe:1'
  ], stdio: ['pipe', 'pipe', 'ignore']

export stopStandby = (child = standby) ->
  return unless child and standby is child
  standby = undefined
  child.kill 'SIGKILL'

export prepareDecoder = ->
  return standby if ready()
  child = standby = decoder()
  expire = setTimeout(stopStandby,6000,child).unref()
  child.on('error', ->).once 'close', -> clearTimeout expire

feed = (source, child, remaining) ->
  buffer = new Transform
    readableHighWaterMark: 512 * 1024
    transform: (chunk, _, done) -> done (Error('Oversize audio') if (remaining -= chunk.length) < 0),chunk
  pipeline source, buffer, child.stdin, (error) ->
    child.stdout.destroy error if error and error.code not in ['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE']

decode = (resource) ->
  {metadata: track, controller: {signal}} = resource
  bytes = 0
  # A queue entry may be decoded twice. Never share its resume cursor.
  playback = {rejected:new Set()}
  for attempt in [0..4]
    prior = playback.rejected.size
    start = bytes / 192000
    resource.downloaded = false
    resource.retried = true if attempt
    child = source = abort = undefined
    signal.throwIfAborted()
    try
      pending = track.openSource signal, resource.describe, attempt > 0 and not bytes, playback
      if pending.then
        discard = -> pending.then ((stream) -> stream.destroy()), ->
        source = await interruptible signal,(-> pending),discard
      else source = pending
      signal.throwIfAborted()
      offset = track.window?.start or 0
      limit = if track.window?.end then Math.min(MAX_SECONDS,track.window.end-offset) else MAX_SECONDS
      child = if not start and not track.window and ready() then standby else decoder(offset+start,limit-start)
      standby = undefined if child is standby
      abort = addAbortListener signal, -> child.kill 'SIGKILL'
      completed = once(child, 'close').then (([code]) -> code is 0), -> false
      feed source.once('end', -> resource.downloaded = true),child,160 * 1024 * 1024
      # Use the normal truncated-stream recovery at the exact decoded position.
      # Only the active mixer can trigger it, never a paused or prefetched track.
      unless attempt
        resource.interruptStall = ->
          child.stdout.destroy Object.assign(Error('Audio stalled.'),code:'K7_STALL') if bytes and not signal.aborted
      for await chunk from child.stdout
        bytes += chunk.length
        yield chunk
      played = bytes / 192000
      expected = Math.min MAX_SECONDS,track.duration or 0
      # A flat two-second grace period used to accept almost empty interludes.
      tolerance = Math.min 2, expected * 0.1
      return if played > start and await completed and expected - played <= tolerance
      throw Object.assign Error('Invalid audio.'),code:(if played then 'K7_SHORT' else 'K7_DECODE')
    catch error
      # A complete HTTP response can still be an undecodable or incomplete recording.
      track.invalidate?(playback) if not signal.aborted and error.code in ['K7_DECODE','K7_SHORT','K7_STALL']
      # A first packet can be an undecodable response. Only extend retries
      # when the resolver can exclude a new candidate before any PCM played.
      exhausted = attempt >= 4 or (attempt and (bytes or playback.rejected.size is prior))
      throw error if exhausted or signal.aborted or error.code in ['K7_MATCH','K7_SEARCH']
    finally
      resource.interruptStall = undefined
      source?.destroy()
      abort?[Symbol.dispose]()
      child?.kill 'SIGKILL'

export crossfade = (outgoing, incoming, offset = 0, total = outgoing.length / 4) ->
  out = samples mixed = Buffer.allocUnsafe outgoing.length
  next = samples incoming
  span = Math.max 1, total - 1
  for value, i in samples outgoing
    t = (offset + (i >> 1)) / span
    out[i] = Math.round(value * (1 - t) + next[i] * t)
  mixed

export frames = (source, prebuffer = 1, track, trim = 30, resource) ->
  pcm = new Readable read: ->
  for await chunk from source
    pcm.push chunk
    if prebuffer > 1
      # A quick first burst says nothing about the next range. Keep 100 ms
      # beyond the first level block until the source has finished downloading.
      prebuffer = Math.min prebuffer,BLOCK_FRAMES if resource?.downloaded
      continue if pcm.readableLength < prebuffer * FRAME_BYTES
      prebuffer = 1
    while frame = pcm.read FRAME_BYTES
      continue if trim-- > 0 and frame.equals(silence) and YOUTUBE.test(track?.sourcePage)
      trim = 0
      yield frame
  pcm.push null
  while frame = pcm.read FRAME_BYTES
    yield if frame.length < FRAME_BYTES then Buffer.concat([frame], FRAME_BYTES) else frame
  return

export openAudio = (track, controller, onFailure, {trim = 30, describe = track.describe, defer} = {}) ->
  resource = {playbackDuration: 0, describe, metadata: track, complete: false, controller}
  pcm = frames decode(resource), BLOCK_FRAMES+5, track, (if track.window then 0 else trim), resource
  stream = resource.playStream = Readable.from levelFrames(pcm,resource), signal: controller.signal, highWaterMark: 300
  stream.on 'error', (err) -> onFailure resource,err unless controller.signal.aborted
  stream.read 0 unless defer
  resource
