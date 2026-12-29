import {interruptible} from './metadata.js'
import {scheduler} from 'node:timers/promises'

lookupWithin = (job,ms,lookup) ->
  timer = setTimeout (-> job.abort new DOMException('Search timed out.','TimeoutError')),ms
  try await interruptible job.signal, -> lookup job.signal
  catch err
    job.abort err
    throw err
  finally clearTimeout timer

# Answer superseded interactions promptly, even if a catalog ignores cancellation.
turns = new Map()
export promptKey = ({guildId,user,commandName}) -> "#{guildId}:#{user.id}:#{commandName}"
export complete = (i,uncached,lookup) ->
  key = promptKey i
  previous = turns.get key
  previous?.abort()
  turns.set key,turn = new AbortController()
  try
    await lookupWithin turn,2300,(signal) ->
      if uncached? then await scheduler.wait (if previous or uncached.length<5 then 120 else 45),{signal}
      else await scheduler.yield()
      signal.throwIfAborted()
      lookup signal
  catch then [] if turns.get(key) is turn
  finally turns.delete key if turns.get(key) is turn

# Accept Music Assistant's public item identifiers and the bare links people
# paste into Discord. Only map known formats to the existing HTTPS parser.
linkedQuery = (text) ->
  [,prefix='',item] = /^((?:album|playlist|artiste?)\s+)?(.*)$/is.exec text
  item = item[1...-1] if /^<(?:https:\/\/|ytmusic_free(?:--|:))[^<>\s]+>$/i.test item
  if /^ytmusic_free(?:--|:)/i.test item
    resource = item.replace /^ytmusic_free(?:--[\da-z][\w-]{0,63})?:\/\//i,''
    if match = /^track\/([\w-]{11}(?:@\d{0,6}-\d{0,6})?)$/i.exec resource
      item = "https://music.youtube.com/watch?v=#{match[1]}"
    else if match = /^playlist\/([\w-]{2,102})$/i.exec resource
      id = match[1].replace /^VL/,''
      throw Error 'Invalid Music Assistant link.' unless 2<=id.length<=100
      throw Error 'Paste a public playlist link.' if id in ['LM','SE','RDPN','ytmusic_free_uploads']
      item = "https://music.youtube.com/playlist?list=#{id}"
    else throw Error 'Invalid Music Assistant link.'
  else if /^(?:(?:www\.|m\.|music\.)?youtube\.com|youtu\.be)\//i.test item
    item = 'https://'+item
  prefix+item

export parsePlayRequest = (text,slash=false) ->
  query = text.trim()
  bare = slash and not query.includes(' — ') and not /^next to\b/i.test(query)
  next = /^(play\s+)?next\s+(.+)$/is.exec query
  if next and (bare or next[1]) then {query:linkedQuery(next[2].trim()),next:true} else {query:linkedQuery(query),next:false}
export cancelRequests = (session) ->
  return false unless batch = session.pendingMusic
  session.pendingMusic = undefined
  reason = new DOMException 'Playback stopped.','AbortError'
  job.abort reason for job from batch.jobs
  true

export inRequestOrder = (session,lookup,commit,timeout=12000) ->
  refresh = -> session.panel?.update() unless session.current or session.closed
  batch = session.pendingMusic ?= {jobs:new Set()}
  batch.jobs.add job = new AbortController()
  task = Promise.resolve().then -> lookupWithin job,timeout,lookup
  turn = Promise.allSettled [batch.done,task]
  # Carry only completion to the next request, never a chain of album results.
  batch.done = turn.then(->)
  refresh()
  [,result] = await turn
  batch.jobs.delete job
  session.pendingMusic = undefined if session.pendingMusic is batch and not batch.jobs.size
  refresh()
  job.signal.throwIfAborted()
  throw result.reason if result.status is 'rejected'
  commit result.value
