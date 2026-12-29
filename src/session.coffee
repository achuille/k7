import shuffle from 'lodash/shuffle.js'
import {entersState, VoiceConnectionStatus as Voice, VoiceConnectionDisconnectReason as Disconnect} from '@discordjs/voice'
import {Mixer} from './mixer.js'
import {openAudio, crossfade, prepareDecoder, stopStandby} from './audio.js'
import {searchResumeAt} from './discovery.js'
import {cancelRequests} from './requests.js'
import {QUEUE_LIMIT,interruptible,within} from './metadata.js'

HISTORY_KEYS = ['id','name','artist','title','album','release','cover','sourcePage','externalUrl','permalink','catalogUrl','requestedBy','duration','ytm']
held = (entry) -> Boolean entry?.batch?.held
activeFirst = (a,b) -> held(a) - held(b)
retryAt = (entry) ->
  return Infinity unless held(entry) and entry.retryAt?
  if entry.problemCode is 'K7_SEARCH' then Math.max(entry.retryAt,searchResumeAt()) else entry.retryAt
failureText = new Map [
  ['K7_MATCH','No matching recording']
  ['K7_DURATION','Wrong track length']
  ['K7_SEARCH','Search temporarily limited']
  ['K7_SHORT','Incomplete audio']
  ['K7_STALL','Audio stalled']
  ['K7_DECODE','Invalid audio file']
]
problemFor = (track,code) ->
  track.problemCode = code
  track.problem = failureText.get(code) or 'Audio source unavailable'
RETRY_MS = 45000
# Late transport errors can outlive a session. No closure over the player.
ignoreTransportError = ->
export class MusicSession
  constructor: (@connection, @channelId, @onClose, @changed = ->) ->
    Object.assign this, player: new Mixer(@connection), queue: [], history: [], hasAudience: -> false
    @intros = new Map()
    @stats = {finished:0,recovered:0,skipped:0,failed:0,stalls:0,disconnects:0}
    @voiceEvents =
      [Voice.Disconnected]: @recoverConnection
      [Voice.Ready]: @voiceReady
      stateChange: ({status:before},{status:after}) =>
        return @close() if after is Voice.Destroyed
        if after isnt Voice.Ready
          @stats.disconnects++ if before is Voice.Ready
          @watchVoice()
        @changed()
    @connection.on name,fn for name,fn of @voiceEvents
    @connection.on 'error',ignoreTransportError
    # Let the caller attach the player panel before rejoin emits stateChange.
    if @connection.state.status is Voice.Disconnected then queueMicrotask @recoverConnection
    else @watchVoice() unless @connection.state.status is Voice.Ready
    @player.on 'buffer', (empty) =>
      @stats.stalls++ if empty
      @changed()
    @player.on 'stateChange', ({resource, status: previous}, {status}) =>
      return if @closed
      @changed()
      if status is 'paused' and previous is 'playing'
        resource?.metadata?.report? resource.playbackDuration,false,false
      if status is 'idle'
        return unless @current and resource?.metadata is @current
        # FFmpeg can finish several seconds ahead of the actual Opus output.
        drained = resource.complete and resource.playbackDuration and not resource.playStream.readableLength
        @current.retried = resource.retried
        problemFor @current,(if resource.stalled then 'K7_STALL' else 'K7_SHORT') unless drained
        outcome = if drained and previous isnt 'buffering' then 'finished' else 'recording'
        return @finish @current,outcome,false,resource
      return unless status is 'playing'
      return if @emptyRoom and @pauseForAbsence()
      @firstAudioAt ?= performance.now()
      @prime()

  # Keep a single deadline per event, including while Discord changes states.
  later: (key,ms,callback) ->
    this[key] ?= setTimeout((=>
      this[key] = undefined
      callback()
    ),ms).unref()
  cancelTimers: (keys...) ->
    this[key] = clearTimeout(this[key]) for key in keys when this[key]
    return
  pauseForAbsence: ->
    return false unless @current and @player.state.status is 'playing'
    @pausedForAbsence = @current if @player.pause()
  waitForAudience: -> @later 'idleTimer',120000,=>
    if @hasAudience() then @audienceChanged() else @close()
  audienceChanged: ->
    return if @closed
    @emptyRoom = not @hasAudience()
    if @emptyRoom
      @cancelTimers 'retryTimer'
      @pauseForAbsence()
      @waitForAudience()
    else
      @cancelTimers 'idleTimer'
      resume = @current and @current is @pausedForAbsence
      @pausedForAbsence = undefined
      @player.unpause() if resume
      @advance() unless @current
    @changed()

  watchVoice: -> @later 'voiceTimer',20000,@close unless @closed
  voiceReady: =>
    @cancelTimers 'voiceTimer','rejoinTimer'
    @rejoins = 0
  recoverConnection: =>
    return if @closed or @connection.state.status isnt Voice.Disconnected
    {reason,closeCode} = @connection.state
    return @close() if reason is Disconnect.Manual
    @watchVoice()
    return if closeCode in [4014,4021,4022] or @rejoinTimer
    # A rejected gateway payload can leave the connection in Disconnected
    # without another event. Never send a second join during a handshake.
    return if @rejoins >= 4
    @rejoins = (@rejoins or 0)+1
    try accepted = @connection.rejoin()
    catch then @close()
    if accepted is false and not @closed and @connection.state.status is Voice.Disconnected and @rejoins < 4
      @later 'rejoinTimer',1000 * 2**(@rejoins-1),@recoverConnection
  # events.once (used by entersState) also rejects on a recoverable 'error'.
  waitForVoice: (signal) ->
    ready = Promise.withResolvers()
    @connection.once Voice.Ready,ready.resolve
    interruptible signal,(-> ready.promise),(=> @connection.off Voice.Ready,ready.resolve)
  # Only the head can participate in a crossfade. The second intro is
  # independently decoded and survives promotion or failure of its predecessor.
  releaseIntro: (entry,consume=false) ->
    return unless intro = @intros.get entry
    @intros.delete entry
    unless @intros.size
      @cancelTimers 'introTimer'
      stopStandby @warming if @warming and not consume
      @warming = undefined
    clearTimeout intro.deadline
    @prepared = undefined if @prepared is intro
    if consume then intro else intro.controller.abort()
  takeIntro: (track) ->
    if track then return @releaseIntro track,true
    @releaseIntro entry for entry from @intros.keys()
    return
  failedIntro: (entry) ->
    # Leave one fresh attempt for the foreground, including after a timeout.
    @player.state.resource?.failedIntros?.add entry
    @releaseIntro entry
  describe: (entry,details) ->
    return if @closed or (entry isnt @current and entry not in @queue)
    Object.assign entry,details
    @changed()
  load: (entry,defer) ->
    controller = new AbortController()
    describe = (details) => @describe entry,details unless controller.signal.aborted
    onFailure = (failed,err) =>
      return @failedIntro entry if @intros.get(entry) is failed
      return unless @controller is controller
      problemFor entry,err?.code
      @finish entry,'recording'
    trim = if entry is @current and not @history.length then 60 else 30
    resource = openAudio entry,controller,onFailure,{trim,describe,defer}
    resource.mix = (frame) => @mix resource, frame
    resource.transition = =>
      return unless @active(resource) and @connection.state.status is Voice.Ready
      if @prepared?.playStream.readableLength and @prepared.metadata is @queue[0]
        entry.retried = resource.retried
        @finish entry, 'finished', true
    resource
  active: (resource) -> resource is @player.state.resource and not resource.controller.signal.aborted
  prime: ->
    upcoming = @queue[...2].filter (entry) -> not held entry
    # Swapping the two decoders is free until a crossfade consumes samples.
    displaced = @prepared and @prepared.metadata isnt upcoming[0]
    for [entry,intro] from @intros
      @releaseIntro entry if entry not in upcoming or (intro.playbackDuration and entry isnt upcoming[0])
    return unless upcoming.length and @current and not @closed and @player.state.status is 'playing'
    {resource} = @player.state
    failed = resource.failedIntros ?= new WeakSet()
    defer = displaced and @intros.size < upcoming.length and not resource.complete and @current.duration*1000 > resource.playbackDuration+3000
    if defer
      # Wait for the last move. A skip consumes the chosen stream immediately.
      @warming = prepareDecoder() if @introTimer and not upcoming[0].window and not failed.has(upcoming[0])
      @cancelTimers 'introTimer'
      @later 'introTimer',120,=>
        @warming = undefined
        @intros.get(entry)?.playStream.read(0) for entry in @queue[...2]
    for entry in upcoming when not (@intros.has(entry) or failed.has(entry))
      @prefetch entry,defer
    @prepared = @intros.get upcoming[0]
  prefetch: (entry,defer) ->
    intro = @load entry,defer
    @intros.set entry,intro
    intro.deadline = setTimeout((=>
      return if intro.playbackDuration or intro.playStream.readableLength
      @failedIntro entry if @intros.get(entry) is intro
    ),27000).unref()
  mix: (resource, frame) ->
    return frame unless resource.complete and @active(resource) and (next = @queue[0])
    left = resource.playStream.readableLength+1
    intro = @prepared
    return frame unless left <= 100 and intro?.metadata is next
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
    return 'Play' if not @current and (not @queue.length or held @queue[0])
    if next then 'Playing next' else 'Queued'
  resumeBatch: (id) ->
    next = @queue[0]
    return false if @closed or @current or not held(next) or next.id isnt id
    Object.assign next.batch, held:false, failures:0
    @queueChanged()
  enqueue: (track, notify, next = false) -> @enqueueMany [track], notify, next
  moveNext: (id) -> @remove id, true
  clearQueue: ->
    pending = cancelRequests this
    (@queue.splice(0).length > 0 or pending) and @queueChanged()
  queueChanged: ->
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
    excess = @queue.length + tracks.length - QUEUE_LIMIT
    return false if excess>0 and (excess>QUEUE_LIMIT or excess>@queue.filter(held).length)
    if tracks.length > 1
      catalog = Boolean(collection) or tracks.every (t) -> t.externalUrl or (t.artist and t.title and t.catalogUrl)
      batch = {failures:0,catalog}
    if collection?.kind is 'album'
      release = {name:collection.title or collection.name,year:collection.year,count:collection.total or tracks.length}
    entries = tracks.map (track) -> {...track,release:release or track.release,batch,notify,id:crypto.randomUUID()}
    @queue[if next then 'unshift' else 'push'] ...entries
    @queueChanged()
  shuffle: ->
    return false if @queue.length < 2
    @queue = shuffle @queue
    @queueChanged()
  remove: (id, requeue = false) ->
    return if @closed or (index = @queue.findIndex (entry) -> entry.id is id) < 0
    [entry] = @queue.splice index, 1
    if requeue
      entry.batch = {catalog:true,failures:0,automatic:entry.batch.automatic} if held entry
      @queue.unshift entry
    @queueChanged()
    entry

  advance: ->
    return if @closed or @current
    @cancelTimers 'retryTimer'
    return @waitForAudience() if @emptyRoom
    @cancelTimers 'idleTimer'
    if not @queue.length or held @queue[0]
      @scheduleRetry()
      @waitForAudience() unless @hasAudience()
      return
    track = @queue.shift()
    track.problem = track.problemCode = track.retryAt = track.issue = undefined
    Object.assign this, current: track, failure: undefined, firstAudioAt: undefined
    resource = @takeIntro(track) ? @load(track)
    {signal} = @controller = resource.controller
    @changed()
    try
      deadline = within 30000,signal
      await @waitForVoice deadline unless @connection.state.status is Voice.Ready
      return if signal.aborted or @current isnt track
      @player.play resource
      await entersState @player, 'playing', deadline if @player.state.status is 'buffering'
    catch
      return if signal.aborted or @current isnt track
      track.problem = if @connection.state.status is Voice.Ready then 'Playback timed out' else 'Voice connection failed'
      @finish track, if @connection.state.status is Voice.Ready then 'recording' else 'voice'
  nextRetry: (track) ->
    return Infinity unless @hasAudience()
    return retryAt(track) if track
    Math.min ...@queue.map(retryAt)
  scheduleRetry: ->
    earliest = @nextRetry()
    return unless Number.isFinite earliest
    @later 'retryTimer',Math.max(0,earliest-Date.now()),=>
      return if @closed or @current or not @hasAudience()
      # Split out only the due tracks. Keep other failures available for manual retry.
      now = Date.now()
      due = @queue.filter (entry) -> retryAt(entry) <= now
      return @scheduleRetry() unless due.length
      for group from Map.groupBy(due,(entry) -> entry.batch).values()
        batch = {catalog:true,automatic:true,failures:0}
        entry.batch = batch for entry in group
      @queueChanged()
  deferRecording: (track,batch,problem) ->
    # The current track already passed admission, even if the queue just filled.
    retry = batch.retry
    retry = batch.retry = {held:true,catalog:true,failures:0,automatic:batch.automatic} unless retry?.held
    retry.failures++
    delay = Date.now()+RETRY_MS unless batch.automatic or track.problemCode in ['K7_MATCH','K7_DURATION']
    Object.assign track,batch:retry,id:crypto.randomUUID(),issue:problem,retryAt:delay
    @queue.push track
  finish: (track, outcome, seamless = false, resource = @player?.state?.resource) ->
    return unless track and track is @current
    track.report? resource.playbackDuration,outcome is 'finished',false if resource?.metadata is track and resource.playbackDuration
    batch = track.batch
    if outcome in ['recording','voice']
      @stats.failed++
      track.failedBefore = true
      {name,artist,title,duration} = track
      problem = {name,reason:track.problem or 'Couldn’t play',url:track.catalogUrl or track.externalUrl}
      Object.assign problem,{artist,title,duration} unless track.ytm?.originalOnly
      batch ?= {catalog:true,failures:0}
      batch.failures++
      batch.problem = problem
      notify = not batch.notified
      batch.notified = true
      # A missing recording says nothing about the next item in a catalog list.
      deferred = batch.catalog or outcome is 'voice'
      @deferRecording track,batch,problem if deferred
      # On repeated failures give another request a turn, preserving both lists.
      other = batch.failures >= 2 and @queue.some (entry) -> entry.batch isnt batch and not held entry
      if other or (not deferred and batch.failures >= 3)
        batch.held = true unless deferred
        yieldToOthers = (a,b) -> activeFirst(a,b) or (a.batch is batch) - (b.batch is batch)
        @queue.sort if deferred then yieldToOthers else activeFirst
        @takeIntro() if @prepared and (held(@queue[0]) or @prepared.metadata isnt @queue[0])
    else
      @rememberTrack()
      @stats[outcome]++
      @stats.recovered++ if outcome is 'finished' and (track.failedBefore or track.retried)
      batch.failures = 0 if batch
    Object.assign this, current: undefined, pausedForAbsence:undefined, failure: problem
    @controller.abort()
    if seamless then @advance()
    else
      @player.stop true
      @changed()
      track.notify? track.name,track if notify
      queueMicrotask => @advance()
    true
  skip: -> @finish @current, 'skipped'
  close: =>
    return if @closed
    @current?.report? resource.playbackDuration,false,false if (resource = @player?.state?.resource)?.playbackDuration
    Object.assign this, closed: true, current: undefined, pausedForAbsence:undefined
    @connection.off name,fn for name,fn of @voiceEvents
    cancelRequests this
    @cancelTimers 'voiceTimer','rejoinTimer','idleTimer','retryTimer','introTimer'
    @takeIntro()
    @queue.length = 0
    @changed()
    @controller?.abort()
    @player.stop true
    @connection.destroy() unless @connection.state.status is Voice.Destroyed
    @onClose()
