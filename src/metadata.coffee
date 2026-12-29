import {setTimeout as wait} from 'node:timers/promises'
import {addAbortListener} from 'node:events'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
execute = promisify execFile
# execFile applies killSignal to its timeout but can still send SIGTERM on abort.
export run = (binary,args,{signal,input,options...}) ->
  signal?.throwIfAborted()
  job = execute binary,args,{killSignal:'SIGKILL',...options}
  job.child.stdin.on('error', ->).end input if input
  cancel = addAbortListener signal,(-> job.child.kill 'SIGKILL') if signal
  try await job
  finally
    cancel?[Symbol.dispose]()
    signal?.throwIfAborted()

export MAX_SECONDS = 7200
export QUEUE_LIMIT = 200
export checkLength = (n) -> throw Error 'Collection exceeds the 200-track limit.' if n > QUEUE_LIMIT

# Count decoded bytes, including chunked replies and compressed pages.
export readBody = (response,maxMiB) ->
  size = 0
  chunks = for await chunk from response.body
    throw Error 'Response too large.' if (size += chunk.length)>maxMiB*1024*1024
    chunk
  if chunks.length is 1 then chunks[0] else Buffer.concat chunks,size

decoder = new TextDecoder()
readText = (response,limit=12) -> decoder.decode await readBody response,limit

export isHttps = (u) -> u?.protocol is 'https:' and not (u.username or u.password or u.port)
export within = (ms,signal) -> if signal then AbortSignal.any([signal,AbortSignal.timeout(ms)]) else AbortSignal.timeout(ms)
export fetchJson = (url,signal,body,headers={},fields,tries=2) ->
  options = {signal,redirect:'error'}
  Object.assign(options,method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)) if body
  r = await fetch (if fields then url+'&fields='+fields else url),options
  if r.ok
    data = JSON.parse await readText r
    # Deezer reports its short request quota inside a successful answer.
    return data unless data?.error?.code is 4 and String(url).startsWith('https://api.deezer.com/')
    throw Object.assign(Error('Search failed.'),status:429) unless tries
    await wait 700,undefined,{signal}
    return fetchJson url,signal,body,headers,fields,tries-1
  await r.body?.cancel()
  return fetchJson(url,signal,body,headers) if fields and r.status is 400
  throw Object.assign(Error('Search failed.'),status:r.status)

export fetchHtml = (url,signal,redirect='manual',limit=12) ->
  res = await fetch url,{signal,redirect}
  return readText res,limit if res.ok
  await res.body?.cancel()
  if redirect is 'manual' and res.status in [301,302,307,308]
    next = URL.parse res.headers.get('location'),url
    return fetchHtml(next,signal,'error') if next?.origin is 'https://music.apple.com' and next.pathname.includes('/playlist/')
  throw Error 'Collection unavailable.'

# A short head start for a preferred catalog, without a timer left after every hit.
export upTo = (ms,work,signal) ->
  return if signal?.aborted
  timeout = Promise.withResolvers()
  timer = setTimeout timeout.resolve,ms if ms?
  listener = addAbortListener signal,timeout.resolve if signal
  try await Promise.race [work,timeout.promise]
  finally
    clearTimeout timer
    listener?[Symbol.dispose]()

# Some clients keep waiting after an abort. Release the caller even if the
# underlying promise settles late, and always remove the abort listener.
export interruptible = (signal,work,onAbort) ->
  return work() unless signal
  if signal.aborted
    onAbort?()
    throw signal.reason
  cancelled = Promise.withResolvers()
  listener = addAbortListener signal, ->
    cancelled.reject signal.reason
    onAbort?()
  try
    # Observe the operation now, even when cancellation and rejection coincide.
    action = new Promise (resolve) -> resolve work()
    return await Promise.race [cancelled.promise,action]
  finally listener[Symbol.dispose]()

# A background catalog check may finish after the listener leaves. Only an
# interactive deadline needs to keep Node alive. Clear both kinds on success.
export timedLookup = (owner,ms,lookup) ->
  job = owner or new AbortController()
  timer = setTimeout (-> job.abort new DOMException('Search timed out.','TimeoutError')),ms
  timer.unref() unless owner
  try await interruptible job.signal, -> lookup job.signal
  catch err
    job.abort err
    throw err
  finally clearTimeout timer

# Share only public metadata. Each listener keeps an independent deadline.
# A policy can decline a result, keep it, or specify an expiry for partial data.
pending = new Map()
export sharedMetadata = (key,signal,load,cache,keep = (rows) -> Boolean(rows?.length)) ->
  signal?.throwIfAborted()
  return hit if hit = cache?.get key
  unless job = pending.get key
    job = {users:0,controller:new AbortController()}
    pending.set key,job
    job.result = Promise.resolve().then(->
      scope = job.controller.signal
      scope.throwIfAborted()
      result = await load scope
      scope.throwIfAborted()
      if cache and policy = keep result
        cache.set key,result,(policy unless policy is true)
      result
    ).finally ->
      pending.delete key if pending.get(key) is job
  job.users++
  # Detach synchronously so an immediate retry cannot inherit a cancelled
  # job. Successful and failed jobs remove themselves above on settlement.
  release = ->
    if --job.users is 0 and pending.get(key) is job
      pending.delete key
      job.controller.abort()
  await interruptible signal,(-> job.result),release
