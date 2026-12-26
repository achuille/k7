export parsePlayRequest = (text,slash=false) ->
  query = text.trim()
  bare = slash and not query.includes(' — ') and not /^next to\b/i.test(query)
  next = /^(play\s+)?next\s+(.+)$/is.exec query
  if next and (bare or next[1]) then {query:next[2].trim(),next:true} else {query,next:false}

# Several requests can be searching before a new voice channel is admitted.
# Let subsequent requests queue behind them on the new player as well.
export admitRequests = (pending,session) ->
  pending.admitted = session
  session.requestTail = pending.requestTail
  session.pendingMusic = pending.pendingMusic

export inRequestOrder = (session,lookup,commit,startQuietly=false) ->
  # Reserve the turn immediately. Public searches can be acknowledged in
  # either order, so each announces and clears only its own pending work.
  refresh = (s) -> s.panel?.update() unless s.current or s.closed
  announced = false
  showSearch = ->
    return if announced
    announced = true
    active = session.admitted or session
    active.pendingMusic = (active.pendingMusic ? 0) + 1
    refresh active if active.pendingMusic is 1
  turn = session.requestTail = Promise.allSettled [session.requestTail,Promise.resolve().then(-> lookup showSearch)]
  showSearch() unless startQuietly
  [,result] = await turn
  session = session.admitted or session
  session.requestTail = undefined if session.requestTail is turn
  if announced and --session.pendingMusic is 0
    session.pendingMusic = undefined
    refresh session
  throw result.reason if result.status is 'rejected'
  commit result.value
