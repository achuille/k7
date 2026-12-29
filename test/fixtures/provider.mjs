// Exercise transport framing independently of Python and network services.
import {createInterface} from 'node:readline';
import {setImmediate as tick} from 'node:timers/promises';

function packet(id, bytes) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(id);
  header.writeUInt32BE(bytes.length,4);
  return Buffer.concat([header,bytes]);
}
const reply = (seq,result)=>packet(0,Buffer.from(JSON.stringify({seq,result})));

for await (const line of createInterface({input:process.stdin})) {
  const {seq,op,item,value} = JSON.parse(line);
  switch(op) {
    case 'stream': {
      const buf = packet(seq,Buffer.alloc(65536,item.fill));
      // Split header and payload at arbitrary byte boundaries.
      for (const [a,b] of [[0,2],[2,5],[5,11],[11]]) {
        process.stdout.write(buf.subarray(a,b));
        await tick();
      }
      break;
    }
    case 'next':
      process.stdout.write(Buffer.concat([packet(seq,Buffer.from([0,10,255])),reply(seq,true)]));
      break;
    case 'invalid': {
      const invalid = Buffer.alloc(8);
      invalid.writeUInt32BE(0xffffffff,4);
      process.stdout.write(invalid);
      break;
    }
    case 'fail': process.exit(1); break;
    case 'cancel': case 'hang': break;
    default: process.stdout.write(reply(seq,value));
  }
}
