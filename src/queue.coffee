import {ComponentType,MessageFlags,TextInputStyle} from 'discord.js'
import {LRUCache} from 'lru-cache'
import {queuePage,trackLabel,link,row} from './views.js'
import {filtered,queryLimit,queueMatch} from './queue-filter.js'
import {addModal} from './panel.js'

changed = 'Queue changed. Review it and try again.'
expired = 'This page expired. Use /queue to open a new one.'
refuse = (i,content) ->
  payload = {content,flags:MessageFlags.Ephemeral,allowedMentions:{parse:[]}}
  if i.deferred then i.followUp(payload) else i.reply(payload)
render = (s,state,options) ->
  queuePage s,{...options,scope:"#{state.id}:#{state.turn.toString(36)}"}

listModal = (action,custom_id,{view,pages,filters}) ->
  search = action is 'find'
  title: if not search then 'Go to page' else if view is 'held' then 'Find held tracks' else 'Find in queue'
  custom_id: custom_id
  components: [row {type:ComponentType.TextInput,style:TextInputStyle.Short,
    custom_id:(if search then 'query' else 'page'),required:not search,
    label:(if search then 'Title or artist · blank clears the text' else "Page number (1–#{pages})"),
    max_length:(if search then queryLimit else 3),value:(filters.query if search)}]

export openQueue = (i,s,view='queue',selection) ->
  # Ephemeral messages can disappear without a delete event. Bound the number
  # of live pages. Retain the displayed controls, never a copy of the queue.
  pages = s.panel.pages ?= new LRUCache max:1024
  state = {id:crypto.randomUUID()[...12],user:i.user.id,turn:0,issued:0,confirmed:0,forms:0,revision:s.queueRevision}
  {card,display} = render s,state,{view,selection}
  result = await i.reply {...card,flags:MessageFlags.Ephemeral,withResponse:true}
  state.display = display
  state.message = result?.resource?.message?.id ? result?.interaction?.responseMessageId
  pages.set state.id,state unless s.closed
  result

export claimQueueAdd = (i,s,id,token) ->
  state = s.panel.pages?.get id
  form = state?.modal
  return unless state?.user is i.user.id and token and form?.token is token and not form.claimed
  return if i.message and i.message.id isnt state.message
  # Reserve a submission synchronously to reject duplicates. A failed
  # acknowledgement can release only this form, never a later replacement.
  form.claimed = true
  valid: -> s.panel.pages.peek(id) is state and state.modal is form
  finish: (acknowledged) ->
    if acknowledged then form.token = undefined else form.claimed = false

export browseQueue = (i,s,makeTrack,stillListening) ->
  [,,,id,issued,view,page,action,key] = i.customId.split ':'
  submitted = i.isModalSubmit()
  unless view in ['queue','held','history'] and i.message?.flags?.has(MessageFlags.Ephemeral)
    return if submitted then refuse(i,expired) else i.deferUpdate()
  state = s.panel.pages?.get id
  return refuse(i,expired) unless state?.user is i.user.id and i.message.id and (not state.message or state.message is i.message.id)
  state.message ?= i.message.id
  {display} = state
  {filters} = display
  matches = queueMatch filters
  find = (id) ->
    tracks = if view is 'history' then s.history else s.queue
    tracks.find (t) -> t.id is id and (view isnt 'held' or t.batch?.held) and matches(t)
  gone = ->
    entry = s.queue.find (t) -> t.id is key
    return 'That track is no longer on hold.' if view is 'held' and not entry?.batch?.held
    if entry then 'That track no longer matches these filters.' else 'That track has left the queue.'
  current = -> issued is state.turn.toString(36) and not (action is 'clear' and display.cancelled)
  stale = -> refuse i,if action in ['remove','promote','retry'] and not find(key) then gone() else changed
  if submitted
    return refuse(i,expired) unless current() and state.prompt?.id is i.customId
    action = state.prompt.action
    if action is 'search'
      input = i.fields.getTextInputValue('query') ? ''
      return refuse(i,"Use up to #{queryLimit} characters.") if input.length > queryLimit
      query = input.toWellFormed().trim().replace(/\s+/gu,' ')
    else
      input = (i.fields.getTextInputValue('page') ? '').trim()
      unless /^\d{1,3}$/.test(input) and 1 <= Number(input) <= display.pages
        return refuse(i,"Enter a page number from 1 to #{display.pages}.")
      page = Number(input)-1
  else
    # A click on the visible page can supersede an in-flight selection. An
    # older menu must never restore a retired filter or target a hidden ID.
    browsing = action in [undefined,'tab','refresh','select','deselect','done','mine','reset','locate','results','cancel']
    return stale() unless display.enabled.has(i.customId) and (current() or browsing)
    return stale() if action is 'select' and (i.values?.length isnt 1 or i.values[0] not in display.ids)
    # Cancel belongs to the visible confirmation. Even if both its update and
    # an in-flight navigation fail, a pending Clear must never regain consent.
    display.cancelled = true if action is 'cancel'
  if action in ['add','find','jump']
    return refuse(i,expired) unless stillListening()
    form = {token:crypto.randomUUID()[...12],order:++state.forms}
    if action is 'add'
      modal = addModal s.panel,false
      modal.custom_id = "k7:#{s.panel.instance}:submit:queue:#{id}:#{form.token}"
    else
      form.action = if action is 'find' then 'search' else 'goto'
      form.id = "#{i.customId}:#{form.token}"
      modal = listModal action,form.id,display
    result = await i.showModal modal
    if s.panel.pages.peek(id) is state and stillListening() and not (state.modal?.order > form.order)
      # Add may outlive navigation. Find and Go to page belong only to the
      # displayed turn. A cancelled form leaves the card and its filters alone.
      if action is 'add'
        state.modal = form
        state.prompt = undefined if state.prompt?.order < form.order
      else if current() and not (state.prompt?.order > form.order)
        state.prompt = form
    return result
  if action is 'done'
    # A pending write has not replaced the displayed page. Retire the form
    # as soon as Done succeeds, then let that write settle before deleting.
    {confirmed,modal,prompt} = state
    await i.deferUpdate()
    return unless s.panel.pages.peek(id) is state and state.confirmed is confirmed and state.modal is modal and state.prompt is prompt
    s.panel.pages.delete id
    await state.writing.catch(->) if state.writing
    return i.deleteReply().catch(->)

  previous = state.writing
  mutating = action in ['clear','shuffle','remove','promote','retry','replay']
  if mutating
    # Discord can reject an expired interaction. Do not consume the buttons
    # or change a shared queue until the acknowledgement succeeds. Whichever
    # click still owns this turn can then commit without another await.
    {modal,prompt} = state
    await i.deferUpdate()
    await previous.catch(->) if previous
    return unless s.panel.pages.peek(id) is state
    return stale() unless current() and state.modal is modal and state.prompt is prompt

  # Reserve a distinct turn for each write. Failed navigation can fall back
  # to the last displayed controls. Committed edits retire their old buttons
  # even if the resulting message never arrives.
  turn = state.turn = ++state.issued
  state.confirmed = turn if mutating
  failed = (err) ->
    state.turn = state.confirmed if state.turn is turn
    throw err
  if action is 'select'
    selection = i.values[0]
    entry = find selection
    links = entry.issue if not filtered(filters) and entry?.batch?.held and entry.issue?.artist and not entry.issue.links
  deferred = submitted or mutating or previous or links
  if deferred and not mutating
    try
      await i.deferUpdate()
      await previous.catch(->) if previous
      return unless state.turn is turn and s.panel.pages.peek(id) is state
      # Only a new choice still offered by the same menu can supersede a
      # successful write. Other controls refer to the old card's selection.
      latest = state.display
      if latest isnt display
        sameMenu = latest.view is display.view and latest.page is display.page and latest.filters is filters
        unless action is 'select' and sameMenu and selection in latest.ids
          state.turn = state.confirmed
          return stale()
      if links and stillListening() and find(selection)?.issue is links and entry.batch?.held
        await s.panel.loadLinks links
        return unless state.turn is turn and s.panel.pages.peek(id) is state
    catch err then failed err
  if not stillListening()
    s.panel.pages.delete id
    payload = {content:'Open Queue again from K7’s voice channel.',components:[],embeds:[]}
    return if deferred then i.editReply(payload) else i.update(payload)

  # A neighbor can be on the next page. Keep the route back to the original
  # result while browsing the full queue or acting on an individual track.
  if action in [undefined,'goto','refresh','select','deselect','remove','promote','retry']
    returnTo = display.returnTo
  if action in ['clear','shuffle'] and state.revision isnt s.queueRevision
    notice = changed
  else switch action
    when 'tab'
      filters = if view isnt 'history' and filtered(filters) then {...filters,back:0} else {}
    when 'mine','search'
      filters = {...filters,back:filters.back ? display.page}
      if action is 'mine'
        filters.mine = if filters.mine then undefined else state.user
      else filters.query = query or undefined
      page = if filtered(filters) then 0 else filters.back
      filters = {} unless filtered filters
    when 'reset'
      page = filters.back ? 0
      filters = {}
    when 'locate'
      if find key
        returnTo = {view,page:display.page,filters,selected:key}
        selection = key
        view = 'queue'
        filters = {}
      else notice = gone()
    when 'results'
      {view,page,filters,selected:selection} = display.returnTo
    when 'refresh'
      selection = display.selected unless view is 'history'
    when 'confirm' then selection = 'confirm'
    when 'clear'
      notice = if s.clearQueue() then 'Queue cleared.' else 'Queue empty.'
    when 'shuffle'
      page = 0
      notice = if count = s.shuffle() then "Shuffled #{count} tracks." else 'Add at least two upcoming tracks.'
    when 'remove','promote','retry'
      entry = find key
      if not entry or view is 'history'
        notice = gone()
      else if action isnt 'remove' and Boolean(entry.batch?.held) isnt (action is 'retry')
        notice = changed
      else if action is 'promote' and entry is s.queue[0]
        notice = 'That track is already first in the queue.'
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

  revision = s.queueRevision
  try
    {card:payload,display:next} = render s,state,{view,index:page,selection,notice,filters,returnTo}
    if selection and selection isnt 'confirm' and not next.selected
      payload.content = 'That track is no longer here.'
    if action is 'goto' and next.page isnt page
      payload.content = "The list changed. Showing page #{next.page+1} of #{next.pages}."
    write = state.writing = Promise.resolve(if deferred then i.editReply(payload) else i.update(payload))
    result = await write
    if turn >= state.confirmed
      state.confirmed = turn
      state.turn = Math.max state.turn,turn
      state.revision = revision
      state.display = next
      state.prompt = undefined
    result
  catch err then failed err
  finally state.writing = undefined if state.writing is write
