import {Routes} from 'discord.js'
import {playbackState} from './views.js'
export class VoiceStatus
  constructor: (@channel,@session) -> @watch()
  watch: ->
    return if @started
    @watched?.off? 'ready',@ready
    @watched = @session.connection
    return unless @watched?.once
    if @watched.state.status is 'ready' then queueMicrotask @ready
    else @watched.once 'ready',@ready
  ready: =>
    return if @session.closed or @session.resumeUntil or @session.connection isnt @watched
    @started = true
    @watched = undefined
    @start().catch(->)
  observe: (status) ->
    return if (status or null) in [@written,@inFlight]
    Object.assign this, enabled:false,foreign:status,written:undefined,inFlight:undefined,timer:clearTimeout(@timer)
  update: ->
    if @watched and (@session.closed or @watched isnt @session.connection)
      @watched.off? 'ready',@ready
      @watched = undefined
    return unless @enabled and (not @timer or @session.closed)
    clearTimeout @timer
    @timer = setTimeout((=> @sync().catch(->)),(if @session.closed then 0 else 200)).unref()
  start: ->
    {status} = await @channel.client.rest.get Routes.channel(@channel.id)
    return false if @session.closed or @session.resumeUntil or @enabled or status or @foreign
    @enabled = true
    @sync()
  toggle: ->
    return (if await @start() then 'Track status on.' else 'Channel status already in use.') unless @enabled
    @enabled = false
    await @sync()
    'Track status off.'
  sync: ->
    @timer = clearTimeout @timer
    await @busy.catch(->) while @busy
    {current,closed} = @session
    icon = {'Now playing':'♫ ',Paused:'⏸ ',Buffering:'Buffering · ',Reconnecting:'Reconnecting · '}[playbackState(@session)]
    status = if @enabled and not closed and not @session.resumeUntil and current and icon then (icon+current.name.replace(/[\r\n]/g,' '))[...200].toWellFormed() else null
    return @enabled if status is (@written ? null)
    @inFlight = status
    try
      await (@busy = @channel.client.rest.put Routes.channelVoiceStatus(@channel.id),body:{status})
      @written = status if @inFlight is status
      @enabled
    catch err
      @enabled = false
      throw err
    finally @inFlight = @busy = undefined
