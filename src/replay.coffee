import {Readable} from 'node:stream'
import {LRUCache} from 'lru-cache'
maxEntrySize = 8*1024*1024
block = 64*1024
export class ReplayCache extends LRUCache
  constructor: -> super {max:128,maxSize:2*maxEntrySize,maxEntrySize,ttl:600000,ttlAutopurge:true}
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
        # A tiny view may otherwise pin a large network buffer for ten minutes.
        chunks = null if meta?.filesize>maxEntrySize or size+chunk.length>maxEntrySize
        offset = 0
        while chunks and offset<chunk.length
          start = size % block
          chunks.push Buffer.allocUnsafeSlow(block) unless start
          n = Math.min block-start,chunk.length-offset
          chunks.at(-1).set chunk.subarray(offset,offset+n),start
          offset += n
          size += n
        yield chunk
      if size and chunks and not signal.aborted and meta?.sourcePage and meta.duration>0
        chunks.push Buffer.from(chunks.pop().subarray(0,last)) if last = size % block
        entries.set key,{chunks,details:{...meta}},{size}
      return
    Readable.from copy(this),{objectMode:false,signal}
