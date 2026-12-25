# Bounded, session-only playback records. Do not retain track objects, links,
# raw exceptions, or the playback queue in the report.
text = (value) ->
  return null unless typeof value is 'string' and not /(?:https?:\/\/|www\.)/i.test(value)
  value[...200].toWellFormed()
ms = (seconds) -> if Number.isFinite(seconds) and seconds > 0 then Math.round(seconds * 1000) else null

export class AlbumLog
  constructor: ->
    @requests = []
    @size = 0
  add: (collection,entries) ->
    owner = entries[0]?.requestedBy
    return unless owner and entries.every (e) -> e.requestedBy is owner
    tracks = entries.map (entry,i) ->
      entry.result =
        number: i+1
        title: text(entry.title or entry.name)
        artist: text(entry.artist)
        expectedMs: ms(entry.duration)
        status: 'queued'
        attempts: 0
        failures: 0
    @requests.push {owner,album:text(collection.name),artist:text(collection.artist),total:collection.total or tracks.length,tracks}
    @size += tracks.length
    @size -= @requests.shift().tracks.length while @size > 1000
  report: (user) ->
    albums = for {owner,album,artist,total,tracks} in @requests when user is owner
      verified = tracks.filter((t) -> t.status is 'finished').length
      {album,artist,total,verified,tracks}
    return unless albums.length
    JSON.stringify {version:1,scope:'K7 player output in this session. Listener reception is unknown.',albums},null,2

export recordOutcome = (entry,outcome,resource,code) ->
  return unless row = entry.result
  row.decodedMs = resource?.decodedMs or 0
  row.outputMs = resource?.playbackDuration or 0
  row.status = outcome
  if outcome in ['recording','voice']
    row.failures++
    row.lastFailure = code
    row.status = 'failed'
  else if outcome is 'finished'
    row.recovered = Boolean row.failures or resource?.retried
    # Compare against the original request, before source metadata changed.
    # Player clock time includes filler packets. Resource output counts PCM frames.
    tolerance = Math.min 2000, row.expectedMs * 0.1
    drained = resource?.complete and row.outputMs and not resource.playStream.readableLength
    matches = (value) -> value > 0 and Math.abs(value-row.expectedMs) <= tolerance
    unless drained and row.expectedMs and matches(row.decodedMs) and matches(row.outputMs)
      row.status = 'unverified'
