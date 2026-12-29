import {Encoder} from '@evan/opus'
import {AudioPlayer} from '@discordjs/voice'

export FRAME_BYTES = 3840 # 20 ms, stereo, 48 kHz, signed 16-bit
export OPUS_SILENCE = Buffer.from [0xf8, 0xff, 0xfe]
silence = Buffer.alloc FRAME_BYTES
export createEncoder = ->
  encoder = new Encoder channels: 2, sample_rate: 48000, application: 'audio'
  Object.assign encoder, bitrate: 128000, complexity: 5

export samples = (buffer) ->
  buffer = Buffer.from buffer if buffer.byteOffset & 1
  new Int16Array buffer.buffer, buffer.byteOffset, buffer.length / 2

master = (music, pcm) ->
  return silence unless music
  out = samples pcm
  input = samples music
  out[i] = Math.round(input[i] * 0.8) for i in [0...out.length] by 1
  pcm

export mixFrame = (music) -> master music, Buffer.allocUnsafe FRAME_BYTES

# One transport clock and Opus encoder across seamless transitions.
export class Mixer extends AudioPlayer
  constructor: (connection) ->
    super behaviors: maxMissedFrames: 1500
    @pcm = Buffer.allocUnsafe FRAME_BYTES
    connection.subscribe this
    @on 'error', ->
    @on 'idle', => @encoder = undefined
  play: (resource) ->
    {playStream: stream} = resource
    misses = 0
    super.play Object.assign resource,
      silencePaddingFrames: 0, started: stream.readableLength > 0, readable: true
      ended: stream.destroyed or (stream.readableEnded and not stream.readableLength)
      read: =>
        finished = resource.complete or stream.readableEnded
        frame = stream.read() if finished or not @state.rebuffering or stream.readableLength >= 30
        if frame
          resource.playbackDuration += 20
          if resource.playbackDuration % 30000 is 0
            resource.metadata?.report? resource.playbackDuration,false,true
          misses = 0
          @emit 'buffer', @state.rebuffering = false if @state.rebuffering
          @encoder ?= createEncoder()
          frame = resource.mix frame if resource.mix
          packet = @encoder.encode master frame, @pcm
          return Buffer.from packet.buffer,packet.byteOffset,packet.byteLength
        unless finished
          @emit 'buffer', @state.rebuffering = true if ++misses is 3 and resource.mix
          # Ten seconds of missing frames, leaving twenty seconds before the hard stop.
          resource.interruptStall?() if misses is 500
          resource.stalled = true if misses >= @behaviors.maxMissedFrames
          return null
        resource.transition?()
        return @state.resource?.read() ? null unless @state.resource is resource
        resource.readable = false
        OPUS_SILENCE
    return
