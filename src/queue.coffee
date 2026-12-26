import {MessageFlags} from 'discord.js'
import {LRUCache} from 'lru-cache'
import {queueCard,trackLabel,link} from './views.js'
import {addModal} from './panel.js'

changed = 'Queue changed. Review it and try again.'
expired = 'This page expired. Use /queue to open a new one.'
refuse = (i,content) ->
  payload = {content,flags:MessageFlags.Ephemeral,allowedMentions:{parse:[]}}
  if i.deferred then i.followUp(payload) else i.reply(payload)
render = (s,state,view,page,selection,notice) ->
  state.revision = s.queueRevision
  queueCard s,view,page,selection,notice,"#{state.id}:#{state.turn.toString(36)}"

export openQueue = (i,s,view='queue',selection) ->
  # Ephemeral messages can disappear without a delete event. Bound the number
  # of live pages and keep only their identities, revisions and active writes.
  pages = s.panel.pages ?= new LRUCache max:1024
  state = {id:crypto.randomUUID()[...12],user:i.user.id,turn:0}
  pages.set state.id,state
  try
    result = await i.reply {...render(s,state,view,0,selection),flags:MessageFlags.Ephemeral,withResponse:true}
    state.message ?= result?.resource?.message?.id
    result
  catch err
    pages.delete state.id
    throw err

export consumeQueueAdd = (i,s,id,token) ->
  state = s.panel.pages?.get id
  return false unless state?.user is i.user.id and token and state.modal is token
  return false if i.message and i.message.id isnt state.message
  state.modal = undefined
  true

export browseQueue = (i,s,makeTrack,stillListening) ->
  [,,,id,issued,view,page,action,key] = i.customId.split ':'
  return i.deferUpdate() unless view in ['queue','held','history'] and i.message?.flags?.has(MessageFlags.Ephemeral)
  state = s.panel.pages?.get id
  return refuse(i,expired) unless state?.user is i.user.id and i.message.id and (not state.message or state.message is i.message.id)
  state.message ?= i.message.id
  find = (id) ->
    tracks = if view is 'history' then s.history else s.queue
    tracks.find (t) -> t.id is id and (view isnt 'held' or t.batch?.held)
  gone = if view is 'held' then 'That track is no longer on hold.' else 'That track has left the queue.'
  current = -> issued is state.turn.toString(36)
  stale = -> refuse i,if action in ['remove','promote','retry'] and not find(key) then gone else changed
  # Allow rapid navigation while an earlier selection is loading, but never
  # let an older menu replace a newer Add form or use its action buttons.
  browsing = action in [undefined,'tab','refresh','select','done']
  return stale() unless current() or browsing and not state.modal
  if action is 'add'
    previousModal = state.modal
    token = state.modal = crypto.randomUUID()[...12]
    modal = addModal s.panel,false
    modal.custom_id = "k7:#{s.panel.instance}:submit:queue:#{id}:#{token}"
    try return await i.showModal modal
    catch err
      state.modal = previousModal if state.modal is token
      throw err
  if action is 'done'
    {turn,modal} = state
    await i.deferUpdate()
    return unless s.panel.pages.peek(id) is state and state.turn is turn and state.modal is modal
    s.panel.pages.delete id
    await state.writing.catch(->) if state.writing
    return i.deleteReply().catch(->)

  previous = state.writing
  mutating = action in ['clear','shuffle','remove','promote','retry','replay']
  if mutating
    # Discord can reject an expired interaction. Do not consume the buttons
    # or change a shared queue until the acknowledgement succeeds. Whichever
    # click still owns this turn can then commit without another await.
    form = state.modal
    await i.deferUpdate()
    await previous.catch(->) if previous
    return unless s.panel.pages.peek(id) is state
    return stale() unless current() and state.modal is form

  state.modal = undefined
  turn = ++state.turn
  if action is 'select'
    selection = i.values[0]
    entry = find selection
    links = entry.issue if entry?.batch?.held and entry.issue?.artist and not entry.issue.links
  deferred = mutating or previous or links
  if deferred and not mutating
    await i.deferUpdate()
    return unless state.turn is turn and s.panel.pages.peek(id) is state
    await s.panel.loadLinks links if links and stillListening()
    await previous.catch(->) if previous
    return unless state.turn is turn and s.panel.pages.peek(id) is state
  if not stillListening()
    s.panel.pages.delete id
    payload = {content:'Open Queue again from K7’s voice channel.',components:[],embeds:[]}
    return if deferred then i.editReply(payload) else i.update(payload)

  if action in ['clear','shuffle'] and state.revision isnt s.queueRevision
    notice = changed
  else switch action
    when 'select'
      notice = 'That track is no longer here.' unless find selection
    when 'confirm' then selection = 'confirm'
    when 'clear'
      notice = if s.clearQueue() then 'Queue cleared.' else 'Queue empty.'
    when 'shuffle'
      page = 0
      notice = if count = s.shuffle() then "Shuffled #{count} tracks." else 'Add at least two upcoming tracks.'
    when 'remove','promote','retry'
      entry = find key
      if not entry or view is 'history'
        notice = gone
      else if action isnt 'remove' and Boolean(entry.batch?.held) isnt (action is 'retry')
        notice = changed
      else
        verb = switch
          when action is 'remove' then 'Removed'
          when s.resumeUntil then 'Queued for reconnect'
          when s.current then 'Up next'
          else 'Loading'
        s.remove key,action isnt 'remove'
        notice = "#{verb} · #{trackLabel(entry)}"
    when 'replay'
      entry = s.history.find (t) -> t.id is key
      if entry
        label = s.playLabel()
        ok = s.enqueue {...makeTrack(link(entry) or entry.name),name:entry.name,requestedBy:i.user.id}
        notice = if ok then "#{label} · #{trackLabel(entry)}" else 'Queue full.'
      else notice = 'That track has left the history.'

  payload = render s,state,view,page,selection,notice
  write = state.writing = Promise.resolve(if deferred then i.editReply(payload) else i.update(payload))
  try await write
  finally state.writing = undefined if state.writing is write
