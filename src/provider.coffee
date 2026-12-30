import {spawn} from 'node:child_process'
import {Readable} from 'node:stream'
import {fileURLToPath} from 'node:url'

worker = fileURLToPath new URL('../provider/worker.py',import.meta.url)
unavailable = -> Object.assign Error('Provider unavailable.'),code:'K7_SOURCE'
providerError = (code) ->
  switch code
    when 'account' then Error 'Check your YouTube Music profile.'
    when 'trim' then Error 'Invalid YouTube trim.'
    else unavailable()

# Python writes a pair of unsigned big-endian integers: request ID and byte count.
# ID zero carries a JSON reply. Other IDs carry raw audio for one listener.
export class ProviderClient
  constructor: (@script = worker) ->
    @jobs = new Map()
    @serial = 0
  start: ->
    return @child if @child
    {PATH,HOME,K7_YTM_TRIMS,K7_YTM_CONFIG} = process.env
    child = @child = spawn process.env.K7_PYTHON or 'python3',[@script],
      env:{PATH,HOME,K7_YTM_TRIMS,K7_YTM_CONFIG,PYTHONDONTWRITEBYTECODE:'1'}
      stdio:['pipe','pipe','ignore']
    fail = => @close() if @child is child
    child.on('error',fail).on('exit',fail)
    child.stdin.on 'error',fail
    header = null
    child.stdout.on('error',fail).on('end',fail).on 'readable', =>
      try
        while @child is child
          header ?= child.stdout.read 8
          return unless header
          id = header.readUInt32BE()
          size = header.readUInt32BE 4
          return fail() unless 0 < size <= 16*1024*1024
          return unless data = child.stdout.read size
          return fail() unless data.length is size
          header = null
          if id then @jobs.get(id)?.push data
          else
            {seq,error,result} = JSON.parse data
            @jobs.get(seq)?.finish (providerError(error) if error),result
      catch then fail()
    child
  # Keep a warm fallback between tracks, but release the worker sooner when
  # the last room closes. Streams (including paused intros) always take priority.
  updateIdle: (connected = @connected) ->
    @connected = connected
    clearTimeout @idle
    return if @jobs.size or not @child
    @idle = setTimeout(@close,if connected then 600000 else 120000).unref()
  close: =>
    clearTimeout @idle
    child = @child
    @child = undefined
    child?.stdin.destroy()
    child?.stdout.destroy()
    child?.kill()
    job.finish unavailable() for job from @jobs.values()
    return
  request: (data,signal,done,push) ->
    signal?.throwIfAborted()
    # Keep eight of the worker's slots for audio and controls during search bursts.
    limit = if data.op in ['search','children'] then 24 else 32
    throw unavailable() if @jobs.size >= limit
    loop
      seq = @serial = @serial % 0xffffffff + 1
      break unless @jobs.has seq
    line = JSON.stringify({...data,seq})+'\n'
    throw unavailable() if Buffer.byteLength(line) > 65536
    child = @start()
    clearTimeout @idle
    send = (op) => child.stdin.write JSON.stringify({op,seq})+'\n' if @jobs.has seq
    finish = (err,result) =>
      return unless @jobs.delete seq
      signal?.removeEventListener 'abort',abort
      @updateIdle() if @child is child and not @jobs.size
      done err,result
    cancel = (err) ->
      send 'cancel'
      finish err
    abort = -> cancel signal.reason
    signal?.addEventListener 'abort',abort,once:true
    @jobs.set seq,{finish,push}
    child.stdin.write line
    {cancel,next:-> send 'next'}
  call: (data,signal=AbortSignal.timeout(15000)) ->
    new Promise (resolve,reject) =>
      @request data,signal,(err,result) -> if err then reject err else resolve result
  stream: (context,item,signal) ->
    pending = false
    source = new Readable read: ->
      if pending
        pending = false
        job.next()
    finish = (err) -> if err then source.destroy err else source.push null
    job = @request {...context,item,op:'stream'},signal,finish,(chunk) ->
      if source.push(chunk) then job.next() else pending = true
    source.once 'close', -> job.cancel()
    source
export provider = new ProviderClient()
