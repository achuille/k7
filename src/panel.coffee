import {listeningLinks} from './catalog-search.js'
import {ComponentType,TextInputStyle} from 'discord.js'
import {discFor} from './artwork.js'
import {playerCard,addLinks,row} from './views.js'
export class VoicePanel
  constructor: (@channel,@session) ->
    Object.assign this,instance:crypto.randomUUID()[...12],retries:0,placement:0
  # Rank accepted placements by command arrival. Confirming the same channel
  # also supersedes an earlier search whose result is still outstanding.
  follow: (channel,order = @placement + 1) ->
    return false if not channel or order < @placement
    @placement = order
    if @channel.id isnt channel.id
      @channel = channel
      @bump true
    true
  bump: (immediate=false) ->
    clearTimeout @bumpTimer
    return if @session.closed
    return @bumpTimer = setTimeout((=> @bump true),420).unref() unless immediate
    @revision = Symbol()
    @update()
  show: (@notice,@noticeFor) ->
    clearTimeout @returnTimer
    @returnTimer = setTimeout((=> @show()),8000).unref() if @notice
    @update true
  loadCover: (track) ->
    request = @coverRequest = new AbortController()
    data = await discFor(track,AbortSignal.any([request.signal,AbortSignal.timeout(10500)])).catch(->)
    return if request.signal.aborted or not data or @session.current isnt track
    @cover = {data,name:"k7-#{track.id}.gif"}
    @update()
  loadLinks: (issue) ->
    return unless issue?.artist and issue.title and issue.duration and not issue.links
    issue.loadingLinks ?= listeningLinks(issue,AbortSignal.timeout(1600)).catch(-> [])
    issue.links = await issue.loadingLinks
    delete issue.loadingLinks
    @update() if issue.links.length and not @session.closed
  update: (immediate=false) ->
    {closed,current,player,resumeUntil} = @session
    if closed
      @pages?.clear()
      [@timer,@tick,@bumpTimer,@returnTimer].forEach clearTimeout
      @timer = @tick = @bumpTimer = @returnTimer = undefined
    if closed or resumeUntil or @entry isnt current
      @coverRequest?.abort()
      @coverRequest = @cover = undefined
      @entry = current
    @loadCover current if not closed and not resumeUntil and current and not @coverRequest and player.state.status is 'playing'
    return @dirty = true if @running
    return @render() if closed
    clearTimeout @timer if immediate
    @timer = setTimeout(@render,(if immediate or not @message then 0 else 150)) if immediate or not @timer
  payload: (replace=false) ->
    card = playerCard(this)
    {current,queue,pendingMusic,failure,closed} = @session
    unless closed or @session.resumeUntil or current or pendingMusic
      issue = if queue[0]?.batch?.held then queue[0].issue or queue[0].batch.problem else failure
      if issue
        @loadLinks issue
        addLinks card,issue
    # A skipped-to track can fail or finish before the notice times out.
    card.content = (if not @session.resumeUntil and @noticeFor is (current?.id or 'end') then @notice) or null
    card.components = [] if @session.closed
    card.embeds[0].thumbnail = {url:"attachment://#{@cover.name}"} if @cover
    if @cover isnt @uploaded or @cover and (replace or not @message)
      card.attachments = []
      card.files = [{attachment:@cover.data,name:@cover.name}] if @cover
    card
  render: =>
    return if @running
    [@timer,@tick].forEach clearTimeout
    Object.assign this,timer:undefined,tick:undefined,running:true,dirty:false
    {channel,session,cover,message:previous,revision} = this
    replace = not previous or @published isnt revision
    try
      if session.closed
        @message = undefined
        return await previous?.delete()
      payload = @payload replace
      key = JSON.stringify [payload.content,payload.embeds,payload.components]
      return if not replace and key is @publishedCard and cover is @uploaded
      message = await (if replace then channel.send(payload) else previous.edit(payload))
      return replace and message.delete().catch(->) if channel isnt @channel or session.closed
      Object.assign this,{message,published:revision,publishedCard:key,uploaded:cover,retries:0}
      previous?.delete().catch(->) if replace
    catch err
      return if session.closed
      if cover and @cover is cover and err.code in [40005,50013,50035] then @cover = undefined
      else if err.code is 10008 and not replace then @message = undefined
      else
        console.warn 'K7 panel unavailable.',err.code or err.name
        delay = 1000*2**(++@retries) if @retries<4
        return
      @dirty = true
    finally
      @running = false
      if @dirty then @update()
      else if not session.closed and (delay or session.player.state.status is 'playing')
        @tick = setTimeout((=> @update()),delay ? 12000).unref()
export addModal = (panel,next,prefill,album=false) ->
  action = if album then 'album' else if next then 'next' else 'add'
  adding = panel.session?.current
  custom_id: "k7:#{panel.instance}:submit:#{action}"
  title: if album then (if adding then 'Add album' else 'Play album') else if next then 'Play next' else if adding then 'Add to queue' else 'Play'
  components: [row {type:ComponentType.TextInput,custom_id:'query',style:TextInputStyle.Short,
    label:(if album then 'Album name or link' else 'Song, album, artist or link'),
    placeholder:(if album then 'Jane Remover Revengeseekerz' else if next then 'Aphex Twin Xtal' else 'Jane Remover Census Designated'),
    max_length:2048,required:true,value:(prefill?[...200] unless album)}]
