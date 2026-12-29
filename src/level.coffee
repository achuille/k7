import {scheduler} from 'node:timers/promises'
import {samples} from './mixer.js'

export BLOCK_FRAMES = 20 # 400 ms

# ITU-R BS.1770-4 K-weighting at 48 kHz, two interleaved biquad states.
export class TrackLevel
  constructor: -> Object.assign this, k: new Float64Array(8), energy: 0, blocks: 0, desired: 1, gain: 1
  measure: (frames) ->
    power = pairs = 0
    for frame from frames
      pairs += frame.length / 4
      for value,i in samples frame
        c = (i & 1) * 4
        x = value / 32768
        s = 1.53512485958697 * x + @k[c]
        @k[c] = -2.69169618940638 * x + 1.69065929318241 * s + @k[c + 1]
        @k[c + 1] = 1.19839281085285 * x - 0.73248077421585 * s
        y = s + @k[c + 2]
        @k[c + 2] = -2 * s + 1.99004745483398 * y + @k[c + 3]
        @k[c + 3] = s - 0.99007225036621 * y
        power += y * y
    power /= pairs
    return if power < 0.000035 or power < @energy * 0.1
    @energy += (power - @energy) / Math.min(++@blocks, 40)
    # Target -16 LUFS after master gain, with up to 12 dB of boost.
    db = -14 + 0.691 - 10 * Math.log10(@energy)
    @desired = 10 ** (Math.max(-15, Math.min(12, db)) / 20)
    @gain = @desired if @blocks is 1
  apply: (frame, owned) ->
    # FFmpeg hands us disjoint frames. Callers with shared PCM keep their input.
    out = if owned and not (frame.byteOffset & 1) then frame else Buffer.allocUnsafe frame.length
    output = samples out
    input = if out is frame then output else samples frame
    start = @gain
    @gain += (@desired - start) * (if @desired < start then 0.12 else 0.012)
    slope = (@gain - start) / output.length
    for value,i in input
      sample = value * (start + ((i & ~1) + 2) * slope)
      over = Math.abs(sample) - 26500
      sample = Math.sign(sample) * (26500 + 6200 * over / (6200 + over)) if over > 0
      output[i] = Math.round sample
    out

export levelFrames = (source, resource) ->
  level = new TrackLevel
  block = []
  flush = ->
    level.measure block
    yield level.apply(part,resource?) for part in block
    block.length = 0
  for await frame from source when block.push(frame) is BLOCK_FRAMES
    yield from flush()
    await scheduler.yield()
  yield from flush() if block.length
  resource.complete = true if resource
  return
