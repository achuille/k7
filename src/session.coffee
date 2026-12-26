import shuffle from 'lodash/shuffle.js'
import {LRUCache} from 'lru-cache'
import {entersState, VoiceConnectionStatus as Voice, VoiceConnectionDisconnectReason as Disconnect} from '@discordjs/voice'
import {Mixer} from './mixer.js'
import {openAudio, crossfade} from './audio.js'
import {QUEUE_LIMIT} from './collections.js'
import {within, searchResumeAt} from './discovery.js'

HISTORY_KEYS = ['id', 'name', 'sourcePage', 'externalUrl', 'permalink', 'catalogUrl', 'requestedBy', 'duration']
held = (entry) -> Boolean entry?.batch?.held
activeFirst = (a,b) -> held(a) - held(b)
retryAt = (entry) ->
  return Infinity unless held(entry) and entry.retryAt?
  if entry.problemCode is 'K7_SEARCH' then Math.max(entry.retryAt,searchResumeAt()) else entry.retryAt
failureText = new Map [
  ['K7_MATCH','No matching recording']
  ['K7_DURATION','Wrong track length']
  ['K7_SEARCH','Search temporarily limited']
  ['K7_SOURCE','Audio source unavailable']
  ['K7_SHORT','Incomplete audio']
  ['K7_STALL','Audio stalled']
  ['K7_DECODE','Invalid audio file']
]
RETRY_MS = 45000
VOICE_TIMEOUT = 20000
QUEUE_GRACE = 5 * 60 * 1000
transportSession = (connection) -> connection.state.networking?.state?.connectionOptions?.sessionId
# Only retain identifiers. A cancelled join can still produce its first
# confirmation before the leave, even while there is no player in the guild.
class VoiceHistory extends LRUCache
  constructor: -> super max:64
  retire: (id) -> @set id,Date.now()+QUEUE_GRACE if id
  # Distinct keys preserve repeated cancelled joins to the same channel.
  # Confirmed session IDs and pending replies share one 64-entry budget.
  expect: (channelId) -> @set {channelId},Date.now()+VOICE_TIMEOUT
  lateArrival: ({channelId,sessionId},requested) ->
    return true if channelId isnt requested and sessionId and @peek(sessionId) > Date.now()
    for key from @rkeys() when key.channelId is channelId and @peek(key) > Date.now()
      @delete key
      @retire sessionId
      return true
    false
  confirmed: ->
    @delete key for key in Array.from(@keys()) when key.channelId

export class MusicSession
  constructor: (@connection, @channelId, @onClose, @changed = (->), @departures = new VoiceHistory()) ->
    Object.assign this, player: new Mixer(@connection), queue: [], history: [], hasAudience: -> false
    @stats = {finished:0,recovered:0,skipped:0,failed:0,stalls:0,disconnects:0}
    @bindVoice()
    @player.on 'buffer', (empty) =>
      return if @closed or @resumeUntil
      @stats.stalls++ if empty
      @changed()
    @player.on 'stateChange', ({resource, status: previous}, {status}) =>
      return if @closed or @resumeUntil
      @changed()
      if status is 'idle'
        return unless @current and resource?.metadata is @current and resource.controller is @controller
        # FFmpeg can finish several seconds ahead of the actual Opus output.
        drained = resource.complete and resource.playbackDuration and not resource.playStream.readableLength
        @current.retried = resource.retried
        if resource?.stalled
          Object.assign resource.metadata,problemCode:'K7_STALL',problem:failureText.get('K7_STALL')
        else if not drained
          Object.assign resource.metadata,problemCode:'K7_SHORT',problem:failureText.get('K7_SHORT')
        return @finish resource.metadata, (if drained and previous isnt 'buffering' then 'finished' else 'recording')
      return unless status is 'playing'
      @firstAudioAt ?= performance.now()
      @prime()

  bindVoice: ->
    @voiceSessionId = transportSession @connection
    @awaitingJoin = not @voiceSessionId and @connection.state.status isnt Voice.Ready
    @voiceListeners = [
      [Voice.Destroyed,@close], [Voice.Signalling,@watchVoice], [Voice.Connecting,@watchVoice]
      [Voice.Disconnected,@recoverConnection], [Voice.Ready,@voiceReady]
      ['error', => @watchVoice() unless @connection.state.status is Voice.Ready]
      ['stateChange', (before,after) =>
        @stats.disconnects++ if before.status is Voice.Ready and after.status not in [Voice.Ready,Voice.Destroyed]
        @changed()
      ]
    ]
    @connection.on event,handler for [event,handler] in @voiceListeners
    # Let the caller attach the player panel before rejoin emits stateChange.
    if @connection.state.status is Voice.Disconnected then queueMicrotask @recoverConnection
    else @watchVoice() unless @connection.state.status is Voice.Ready
  clearHandshake: ->
    clearTimeout @voiceTimer
    clearTimeout @rejoinTimer
    @voiceTimer = @rejoinTimer = @voiceDeadline = @movingFrom = undefined
    @rejoins = 0
  releaseVoice: (successor) ->
    @clearHandshake()
    @idleTimer = clearTimeout @idleTimer
    @retryTimer = clearTimeout @retryTimer
    @takeIntro()
    @controller?.abort()
    @controller = undefined
    @player.stop true
    return unless @voiceListeners
    if @awaitingJoin
      @departures.expect @channelId
    else
      id = @voiceSessionId or transportSession(@connection)
      @departures.retire id
    @retiredVoice = {id,until:@resumeUntil} if @resumeUntil
    @voiceSessionId = undefined
    @connection.off event,handler for [event,handler] in @voiceListeners
    @voiceListeners = undefined
    # joinVoiceChannel may move the existing guild connection. Its new
    # subscriber owns it now, so retiring this player must not disconnect it.
    return if @connection is successor
    @connection.on 'error', -> # Ignore late errors from the retired connection.
    unless @connection.state.status is Voice.Destroyed
      try @connection.destroy()
      catch
        # The gateway may already be gone. Still retire local subscriptions.
        @connection.destroy(false) unless @connection.state.status is Voice.Destroyed

  waitForMove: (@movingFrom) ->
    # A reused connection can still be Ready in the previous channel. Wait
    # for the gateway to confirm the new channel before playing anything.
    @voiceSessionId = undefined
    @awaitingJoin = true
    @watchVoice()
  # One deadline across all steps of a handshake, even if Discord keeps changing states.
  watchVoice: =>
    return if @closed or @voiceTimer
    @voiceDeadline = Math.min Date.now()+VOICE_TIMEOUT,@resumeUntil or Infinity
    @voiceTimer = setTimeout(@interruptVoice,@voiceDeadline-Date.now()).unref()
  interruptVoice: =>
    return if @closed
    return @close() if @voiceBlocked or not (@current or @queue.length or @requestTail)
    # Keep accepted requests but release the decoder, preload and transport.
    # A failed manual join never extends the original grace period.
    unless @resumeUntil
      @interruptedAt = @player.state.resource?.playbackDuration
      @resumeUntil = Date.now()+QUEUE_GRACE
      @resumeTimer = setTimeout(@close,QUEUE_GRACE).unref()
    @reconnecting = false
    @touchQueue()
    @releaseVoice()
    @connection = undefined
    @changed()
  reconnect: (join) ->
    return false if @closed or not @resumeUntil or @reconnecting
    if Date.now() >= @resumeUntil
      @close()
      return false
    connection = join()
    return false if connection.state.status is Voice.Destroyed
    try connection.subscribe @player
    catch err
      connection.destroy()
      throw err
    @connection = connection
    @reconnecting = true
    @touchQueue()
    @bindVoice()
    @voiceReady() if connection.state.status is Voice.Ready
    @changed()
    true
  confirmJoin: (id) ->
    @departures.confirmed() if @awaitingJoin
    @awaitingJoin = false
    @voiceSessionId = id if id
  voiceReady: =>
    return if @movingFrom
    @clearHandshake()
    @voiceBlocked = false
    @confirmJoin @voiceSessionId or transportSession(@connection)
    unless @reconnecting
      @advance() unless @current
      return
    return @close() if Date.now() >= @resumeUntil
    return @interruptVoice() unless @hasAudience()
    @retiredVoice.until = Date.now()+VOICE_TIMEOUT if @retiredVoice
    clearTimeout @resumeTimer
    @resumeUntil = @resumeTimer = @interruptedAt = @reconnecting = undefined
    if @current
      # Reopen the interrupted entry once, ahead of any later requests.
      Object.assign @current, id:crypto.randomUUID(), warmed:false
      @queue.unshift @current
      @current = undefined
    @advance()
    @changed()
  voiceStateUpdate: (before,after) ->
    # A gateway session can change without a channel change. The leave packet
    # identifies its own session even if discord.js already cached a newer join.
    if after.channelId
      # An outstanding reply is relevant only before a newer confirmation.
      # Once confirmed, even a move back to a previous channel is a real move.
      return if (@awaitingJoin or not @connection) and @departures.lateArrival after,@channelId
      return if after.channelId is @movingFrom
      return @close() if after.channelId isnt @channelId
      @confirmJoin after.sessionId if @connection
      if @movingFrom
        @movingFrom = undefined
        @voiceReady() if @connection.state.status is Voice.Ready
        @changed()
      return
    return if @movingFrom and before.channelId is @movingFrom
    id = after.sessionId or before.sessionId
    return unless id or before.channelId
    retired = @retiredVoice
    if id
      # The current identity takes precedence if Discord reused an ID. A
      # tagged old leave must not consume a later transport's acknowledgement.
      return @close() if id is @voiceSessionId
      if @departures.peek(id) > Date.now()
        @retiredVoice = undefined if id is retired?.id
        return
      return if @voiceSessionId
      return @close() if retired?.id
    @retiredVoice = undefined
    # An adapter may omit session IDs. Only one acknowledgement is expected.
    # Check live membership when possible, without racing a subsequent restart.
    if retired and Date.now() <= retired.until
      return if @resumeUntil or not after.guild.voiceStates?.fetch
      {connection,voiceSessionId} = this
      try state = await after.guild.voiceStates.fetch('@me',force:true)
      catch err
        # A missing state confirms removal. An unavailable API cannot do so.
        return unless err.status is 404
      return if @closed or @connection isnt connection or @voiceSessionId isnt voiceSessionId
      return if state?.channelId is @channelId
    @close()
  recoverConnection: =>
    return if @closed or @connection?.state.status isnt Voice.Disconnected
    {reason,closeCode} = @connection.state
    return @close() if reason is Disconnect.Manual
    @watchVoice()
    @voiceBlocked = true if closeCode in [4014,4021,4022]
    return if @voiceBlocked or @rejoinTimer
    # A rejected gateway payload can leave the connection in Disconnected
    # without another event. Never send a second join during a handshake.
    @rejoins ?= 0
    return if @rejoins >= 4
    @rejoins++
    try accepted = @connection.rejoin channelId:@channelId
    catch then return @interruptVoice()
    if accepted is false and not @closed and @connection.state.status is Voice.Disconnected and @rejoins < 4
      @rejoinTimer = setTimeout((=>
        @rejoinTimer = undefined
        @recoverConnection()
      ),1000 * 2**(@rejoins-1)).unref()
  # events.once (used by entersState) also rejects on a recoverable 'error'.
  waitForVoice: (signal) ->
    new Promise (resolve,reject) =>
      ready = ->
        signal.removeEventListener 'abort',cancel
        resolve()
      cancel = =>
        @connection.off Voice.Ready,ready
        reject signal.reason
      signal.throwIfAborted()
      @connection.once Voice.Ready,ready
      signal.addEventListener 'abort',cancel,once:true
  takeIntro: (track) ->
    @primeTimer = clearTimeout @primeTimer
    [intro,@prepared] = [@prepared,undefined]
    return intro if track and intro?.metadata is track
    intro?.controller.abort()
  load: (entry) ->
    onFailure = (failed,err) =>
      if @prepared is failed
        # A failed preload must not trigger the same lookup on the next 20 ms tick.
        current = @player.state.resource
        current.primedFor = entry if current
        @takeIntro()
      else if @controller is failed.controller
        entry.problemCode = err?.code
        entry.problem = failureText.get(err?.code) or 'Audio source unavailable'
        @finish entry, 'recording'
    trim = if entry is @current and not @history.length then 60 else 30
    resource = openAudio entry, new AbortController, onFailure, {trim}
    resource.mix = (frame) => @mix resource, frame
    resource.transition = =>
      return unless @active(resource) and @connection.state.status is Voice.Ready
      if @prepared?.playStream.readableLength and @prepared.metadata is @queue[0]
        entry.retried = resource.retried
        @finish entry, 'finished', true
    resource
  active: (resource) -> resource is @player.state.resource and not resource.controller.signal.aborted
  prime: ->
    return if @resumeUntil
    next = @queue[0]
    return if next and @prepared?.metadata is next
    @takeIntro() if @prepared
    return if held next
    {status, resource} = @player.state
    return unless next and @current and not @closed and status is 'playing'
    if next.warmed
      return if resource.primedFor is next
      return unless resource.complete or (@current.duration or Infinity) * 1000 - resource.playbackDuration <= 15000
      resource.primedFor = next
    next.warmed = true
    intro = @prepared = @load next
    @primeTimer = setTimeout((=> @takeIntro() if @prepared is intro and not (intro.playbackDuration or intro.downloaded and intro.playStream.readableLength)),30000).unref()
  mix: (resource, frame) ->
    return frame unless @active(resource) and (next = @queue[0])
    @prime() unless @prepared or resource.primedFor is next
    left = resource.playStream.readableLength+1
    intro = @prepared
    return frame unless resource.complete and left <= 100 and intro?.metadata is next
    return frame if intro.controller.signal.aborted or intro.playStream.readableLength <= left
    # Keep both tracks intact if either fits entirely inside the two-second fade.
    return frame if resource.playbackDuration + (left-1)*20 <= 2000
    return frame if intro.playbackDuration + intro.playStream.readableLength*20 <= 2000
    start = intro.playbackDuration * 48
    intro.playbackDuration += 20
    crossfade frame, intro.playStream.read(), start, start + left * 960

  rememberTrack: ->
    return unless @firstAudioAt and @current
    @history.unshift Object.fromEntries HISTORY_KEYS.map (key) => [key, @current[key]]
    @history.splice 20
  playLabel: (next) ->
    return 'Queued for reconnect' if @resumeUntil
    return 'Play' if not @current and (not @queue.length or held @queue[0])
    if next then 'Playing next' else 'Queued'
  resumeBatch: (id) ->
    next = @queue[0]
    return false if @closed or @resumeUntil or @current or not held(next) or next.id isnt id
    Object.assign next.batch, held:false, failures:0
    @queueChanged()
  enqueue: (track, notify, next = false) -> @enqueueMany [track], notify, next
  moveNext: (id) -> @remove id, true
  clearQueue: -> Boolean(@queue.splice(0).length) and @queueChanged()
  # Invalidate actions on a whole queue when its contents or playback change.
  touchQueue: -> @queueRevision = (@queueRevision ? 0) + 1
  queueChanged: ->
    @touchQueue()
    @failure = undefined unless @queue.length
    @queue.sort activeFirst if @queue.some held
    @prime()
    @changed()
    @advance() unless @current
    true
  enqueueMany: (tracks, notify, next = false, collection) ->
    return false if @closed or not tracks.length
    # Reserve one full queue for new requests when earlier entries are on hold.
    # Keep memory bounded without silently deleting any accepted entry.
    occupied = @queue.length - Math.min(QUEUE_LIMIT, @queue.filter(held).length)
    return false if occupied + tracks.length > QUEUE_LIMIT
    if tracks.length > 1
      catalog = collection?.kind is 'album' or tracks.every (t) -> t.externalUrl or (t.artist and t.title and t.catalogUrl)
      batch = {failures:0,catalog}
    entries = tracks.map (track) =>
      entry = {...track,batch,notify,id:crypto.randomUUID()}
      entry.describe = (details) =>
        Object.assign entry,details
        @changed() unless @closed
      entry
    @queue[if next then 'unshift' else 'push'] ...entries
    @queueChanged()
  shuffle: ->
    ready = @queue.filter (entry) -> not held entry
    return false if @closed or ready.length < 2
    @queue = shuffle(ready).concat @queue.filter(held)
    @queueChanged()
    ready.length
  remove: (id, requeue = false) ->
    return if @closed or (index = @queue.findIndex (entry) -> entry.id is id) < 0
    [entry] = @queue.splice index, 1
    if requeue
      entry.batch = {catalog:true,failures:0,automatic:entry.batch.automatic} if held entry
      @queue.unshift entry
    @queueChanged()
    entry

  advance: ->
    return if @closed or @resumeUntil or @current or @movingFrom
    @idleTimer = clearTimeout @idleTimer
    @retryTimer = clearTimeout @retryTimer
    return if @stats.disconnects and @connection.state.status isnt Voice.Ready
    if not @queue.length or held @queue[0]
      @scheduleRetry()
      unless @hasAudience()
        # A request to move this idle player can still be resolving. Wait for
        # its decision, but never let an old timer close a newly occupied room.
        check = =>
          return if @idleTimer isnt timer or @hasAudience()
          return transfer.then(check) if transfer = @pendingMove?()
          @close()
        timer = @idleTimer = setTimeout check,120000
      return
    track = @queue.shift()
    @touchQueue()
    track.problem = track.problemCode = track.retryAt = track.issue = undefined
    Object.assign this, current: track, failure: undefined, firstAudioAt: undefined
    resource = @takeIntro(track) ? @load(track)
    {signal} = @controller = resource.controller
    @changed()
    try
      deadline = within 30000,signal
      await @waitForVoice signal unless @connection.state.status is Voice.Ready
      return if signal.aborted or @current isnt track
      @player.play resource
      await entersState @player, 'playing', deadline unless @player.state.status is 'playing'
    catch
      return if signal.aborted or @current isnt track
      track.problem = if @connection.state.status is Voice.Ready then 'Playback timed out' else 'Voice connection failed'
      @finish track, if @connection.state.status is Voice.Ready then 'recording' else 'voice'
  nextRetryEntry: ->
    best = Infinity
    for entry in @queue
      at = retryAt entry
      if at < best
        best = at
        first = entry
    first
  nextRetry: (track) ->
    return Infinity if @resumeUntil or not @hasAudience()
    retryAt(track or @nextRetryEntry())
  scheduleRetry: ->
    earliest = @nextRetry()
    return unless Number.isFinite earliest
    @retryTimer = setTimeout((=>
      return if @closed or @resumeUntil or @current or not @hasAudience()
      return if @connection and @connection.state.status isnt Voice.Ready
      # Let a new request finish before retrying an older failure.
      return @requestTail.then(=> @advance()) if @requestTail
      # Split out only the due tracks. Keep other failures available for manual retry.
      groups = new Map()
      now = Date.now()
      for entry in @queue when retryAt(entry) <= now
        batch = entry.batch
        groups.set(batch,{catalog:true,automatic:true,failures:0}) unless groups.has batch
        entry.batch = groups.get batch
      if groups.size then @queueChanged() else @scheduleRetry()
    ),Math.max(0,earliest-Date.now())).unref()
  deferRecording: (track,batch,problem) ->
    # The current track already passed admission, even if the queue just filled.
    unless batch.retry?.held
      batch.retry = {held:true,catalog:true,failures:0,automatic:batch.automatic}
    retry = batch.retry
    retry.failures++
    track.issue = problem
    track.retryAt = undefined
    unless batch.automatic or track.problemCode in ['K7_MATCH','K7_DURATION']
      track.retryAt = Date.now()+RETRY_MS
    Object.assign track,batch:retry,id:crypto.randomUUID(),warmed:false
    @queue.push track
    # Give another request a turn during a run of failures, preserving both lists.
    if batch.failures >= 2 and @queue.some (entry) -> entry.batch isnt batch and not held entry
      @queue.sort (a,b) -> activeFirst(a,b) or (a.batch is batch) - (b.batch is batch)
      @takeIntro() if @prepared and @prepared.metadata isnt @queue[0]
  finish: (track, outcome, seamless = false) ->
    return if @resumeUntil or not track or track isnt @current
    @touchQueue()
    failed = outcome in ['recording','voice']
    if failed
      @stats.failed++
      track.failedBefore = true
    else
      @rememberTrack()
      if outcome is 'skipped' then @stats.skipped++
      else
        @stats.finished++
        @stats.recovered++ if track.failedBefore or track.retried
    batch = track.batch
    if failed
      {name,artist,title,duration} = track
      problem = {name,artist,title,duration,reason:track.problem or 'Couldn’t play',url:track.catalogUrl or track.externalUrl}
      batch ?= {catalog:true,failures:0}
    if batch
      if failed
        batch.failures++
        batch.problem = problem
        # A missing recording says nothing about the next item in a catalog list.
        if batch.catalog or outcome is 'voice'
          @deferRecording track,batch,problem
        else if batch.failures >= 3 or (batch.failures >= 2 and @queue.some (entry) -> entry.batch isnt batch and not held entry)
          batch.held = true
          @queue.sort activeFirst
          @takeIntro() if @prepared?.metadata.batch is batch
      else batch.failures = 0
    Object.assign this, current: undefined, failure: problem
    @controller.abort()
    if seamless then @advance()
    else
      @player.stop true
      @changed()
      if failed and not batch?.notified
        if batch then batch.notified = true
        track.notify? track.name, track
      queueMicrotask => @advance()
    true
  skip: -> @finish @current, 'skipped'
  close: (successor) =>
    return if @closed
    Object.assign this, closed: true, current: undefined
    @resumeTimer = clearTimeout @resumeTimer
    @retiredVoice = undefined
    @resumeUntil = @reconnecting = undefined
    @queue.length = 0
    @releaseVoice successor
    @changed()
    @onClose()
