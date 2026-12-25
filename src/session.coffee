import shuffle from 'lodash/shuffle.js'
import {entersState, VoiceConnectionStatus as Voice} from '@discordjs/voice'
import {Mixer} from './mixer.js'
import {openAudio, crossfade} from './audio.js'
import {QUEUE_LIMIT} from './collections.js'
import {within, searchResumeAt} from './discovery.js'

HISTORY_KEYS = ['id', 'name', 'sourcePage', 'externalUrl', 'permalink', 'catalogUrl', 'requestedBy', 'duration']
held = (entry) -> Boolean entry?.batch?.held
activeFirst = (a,b) -> held(a) - held(b)
failureText = new Map [
  ['K7_MATCH','No matching recording']
  ['K7_DURATION','Wrong track length']
  ['K7_SEARCH','Search temporarily limited']
  ['K7_SOURCE','Audio source unavailable']
  ['K7_SHORT','Incomplete audio']
  ['K7_DECODE','Invalid audio file']
]
RETRY_MS = 45000
export class MusicSession
  constructor: (@connection, @channelId, @onClose, @changed = ->) ->
    Object.assign this, player: new Mixer(@connection), queue: [], history: [], hasAudience: -> false
    @connection.on(Voice.Disconnected, @recoverConnection).on 'stateChange', @changed
    @connection.on(Voice.Destroyed, @close).on 'error', @close
    @player.on('buffer', @changed).on 'stateChange', ({resource, status: previous}, {status}) =>
      @changed()
      if status is 'idle'
        failed = not resource?.complete or previous is 'buffering'
        return @finish resource?.metadata, (if failed then 'recording' else false)
      return unless status is 'playing'
      @firstAudioAt ?= performance.now()
      @prime()

  recoverConnection: =>
    return if @recovering or @closed
    try @connection.rejoin() if @connection.state.status is Voice.Disconnected and @connection.state.closeCode isnt 4014
    catch then return @close()
    @recovering = entersState(@connection,Voice.Ready,15000).catch(@close).finally => @recovering = null
  takeIntro: (track) ->
    clearTimeout @primeTimer
    [intro,@prepared] = [@prepared,undefined]
    return intro if track and intro?.metadata is track
    intro?.controller.abort()
  load: (entry) ->
    onFailure = (failed,err) =>
      if @prepared is failed then @takeIntro()
      else if @controller is failed.controller
        entry.problemCode = err?.code
        entry.problem = failureText.get(err?.code) or 'Audio source unavailable'
        @finish entry, 'recording'
    trim = if entry is @current and not @history.length then 60 else 30
    resource = openAudio entry, new AbortController, onFailure, {trim}
    resource.mix = (frame) => @mix resource, frame
    resource.transition = =>
      return unless @active(resource) and @connection.state.status is Voice.Ready
      @finish entry, false, true if @prepared?.playStream.readableLength and @prepared.metadata is @queue[0]
    resource
  active: (resource) -> resource is @player.state.resource and not resource.controller.signal.aborted
  prime: ->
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
  clearQueue: -> Boolean(@queue.splice(0).length) and @queueChanged()
  queueChanged: ->
    @queue.sort activeFirst if @queue.some held
    @prime()
    @changed()
    @advance() unless @current
    true
  enqueueMany: (tracks, notify, next = false) ->
    return false if @closed or not tracks.length or @queue.length + tracks.length > QUEUE_LIMIT
    if tracks.length > 1
      catalog = tracks.every (t) -> t.externalUrl or (t.artist and t.title and t.catalogUrl)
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
    return false if @queue.length < 2
    @queue = shuffle @queue
    @queueChanged()
  remove: (id, requeue = false) ->
    return if @closed or (index = @queue.findIndex (entry) -> entry.id is id) < 0
    [entry] = @queue.splice index, 1
    if requeue
      Object.assign entry.batch, held:false, failures:0 if held entry
      @queue.unshift entry
    @queueChanged()
    entry

  advance: ->
    return if @closed or @current
    clearTimeout @idleTimer
    clearTimeout @retryTimer
    if not @queue.length or held @queue[0]
      @scheduleRetry()
      @idleTimer = setTimeout((=> @close() unless @hasAudience()), 120000) unless @hasAudience()
      return
    track = @queue.shift()
    track.problem = track.problemCode = track.retryAt = track.issue = undefined
    Object.assign this, current: track, failure: undefined, firstAudioAt: undefined
    resource = @takeIntro(track) ? @load(track)
    {signal} = @controller = resource.controller
    @changed()
    try
      deadline = within 30000,signal
      await entersState @connection, Voice.Ready, within(20000,signal) unless @connection.state.status is Voice.Ready
      return if signal.aborted or @current isnt track
      @player.play resource
      await entersState @player, 'playing', deadline unless @player.state.status is 'playing'
    catch
      return if signal.aborted or @current isnt track
      track.problem = if @connection.state.status is Voice.Ready then 'Playback timed out' else 'Voice connection failed'
      @finish track, if @connection.state.status is Voice.Ready then 'recording' else 'voice'
  scheduleRetry: ->
    return unless @hasAudience()
    due = (entry) ->
      return Infinity unless held(entry) and entry.retryAt?
      if entry.problemCode is 'K7_SEARCH' then Math.max(entry.retryAt,searchResumeAt()) else entry.retryAt
    earliest = Math.min ...@queue.map(due)
    return unless Number.isFinite earliest
    @retryTimer = setTimeout((=>
      return if @closed or @current or not @hasAudience()
      # Split out only the due tracks. Keep other failures available for manual retry.
      groups = new Map()
      now = Date.now()
      for entry in @queue when due(entry) <= now
        batch = entry.batch
        groups.set(batch,{catalog:true,automatic:true,failures:0}) unless groups.has batch
        entry.batch = groups.get batch
      if groups.size then @queueChanged() else @scheduleRetry()
    ),Math.max(0,earliest-Date.now())).unref()
  deferRecording: (track,batch,problem) ->
    return if @queue.length >= QUEUE_LIMIT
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
  finish: (track, failed = false, seamless = false) ->
    return unless track and track is @current
    @rememberTrack() unless failed
    batch = track.batch
    if failed
      {name,artist,title,duration} = track
      problem = {name,artist,title,duration,reason:track.problem or 'Couldn’t play',url:track.catalogUrl or track.externalUrl}
      batch ?= {catalog:true,failures:0} if failed is 'recording'
    if batch
      if failed
        batch.failures++
        batch.problem = problem
        # A missing recording says nothing about the next item in a catalog list.
        if batch.catalog and failed is 'recording'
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
  skip: -> @finish @current
  close: =>
    return if @closed
    Object.assign this, closed: true, current: undefined
    clearTimeout @idleTimer
    clearTimeout @retryTimer
    @takeIntro()
    @queue.length = 0
    @changed()
    @controller?.abort()
    @player.stop true
    @connection.destroy() unless @connection.state.status is Voice.Destroyed
    @onClose()
