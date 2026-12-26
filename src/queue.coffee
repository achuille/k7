import {MessageFlags} from 'discord.js'
import {queueCard,trackLabel,link} from './views.js'
import {addModal} from './panel.js'
import {lastSearch} from './suggestions.js'

export openQueue = (i,s,view='queue',selection) ->
  i.reply {...queueCard(s,view,0,selection),flags:MessageFlags.Ephemeral}

# Only outstanding link lookups need coordination. Do not retain interactions or
# keep a second copy of the queue for each listener.
pending = new Map()
export browseQueue = (i,s,makeTrack,stillListening) ->
  [,,,view,page,action,key,target] = i.customId.split ':'
  return i.deferUpdate() unless view in ['queue','held','history'] and i.message?.flags?.has(MessageFlags.Ephemeral)
  message = i.message.id
  pending.delete message
  if action is 'done'
    await i.deferUpdate()
    return i.deleteReply().catch(->)
  return i.showModal(addModal(s.panel,false,lastSearch(i.guildId))) if action is 'add'

  changed = 'Queue changed. Review it and try again.'
  find = (id) ->
    tracks = if view is 'history' then s.history else s.queue
    tracks.find (t) -> t.id is id and (view isnt 'held' or t.batch?.held)
  if action in ['clear','shuffle','replay'] and key isnt String(s.queueRevision ? 0)
    notice = changed
  else switch action
    when 'select'
      selection = i.values[0]
      entry = find selection
      if entry?.batch?.held and entry.issue?.artist and not entry.issue.links
        # A newer selection or page always wins over a slow catalog response.
        pending.set message,turn = Symbol()
        try
          await i.deferUpdate()
          await s.panel.loadLinks entry.issue
          return unless pending.get(message) is turn
          unless stillListening()
            return i.editReply {content:'Open Queue again from K7’s voice channel.',components:[],embeds:[]}
          deferred = true
        finally
          pending.delete message if pending.get(message) is turn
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
        notice = if view is 'held' then 'That track is no longer on hold.' else 'That track has left the queue.'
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
      entry = s.history.find (t) -> t.id is target
      if entry
        label = s.playLabel()
        ok = s.enqueue {...makeTrack(link(entry) or entry.name),name:entry.name,requestedBy:i.user.id}
        notice = if ok then "#{label} · #{trackLabel(entry)}" else 'Queue full.'
      else notice = 'That track has left the history.'
  payload = queueCard s,view,page,selection,notice
  if deferred then i.editReply payload else i.update payload
