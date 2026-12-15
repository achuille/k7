import {Readable} from 'node:stream'
import {LRUCache} from 'lru-cache'
maxEntrySize = 8*1024*1024
export class ReplayCache extends LRUCache
  constructor: -> super {maxSize:2*maxEntrySize,maxEntrySize,ttl:600000,ttlAutopurge:true}
  get: (key,signal,describe) ->
    signal.throwIfAborted()
    return unless item = super key
    describe? {...item.details}
    Readable.from item.chunks,{objectMode:false,signal}
  capture: (key,stream,signal,meta) ->
    copy = (entries) ->
      chunks = []
      size = 0
      for await chunk from stream
        signal.throwIfAborted()
        chunks = null if (size += chunk.length)>maxEntrySize
        chunks?.push chunk
        yield chunk
      entries.set key,{chunks,details:{...meta}},{size} if size and chunks and not signal.aborted and meta?.sourcePage and meta.duration>=32
      return
    Readable.from copy(this),{objectMode:false,signal}
