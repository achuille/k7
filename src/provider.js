import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('../provider/worker.py', import.meta.url));
const unavailable = () => Object.assign(Error('Provider unavailable.'), {code:'K7_SOURCE'});

// One process for all guilds. A paused track has at most one unread frame
// in the pipe. Other streams and autocomplete have their own request IDs.
export class ProviderClient {
  constructor(script = worker) { this.script = script; }
  jobs = new Map();
  serial = 0;
  start() {
    if (this.child) return this.child;
    const {PATH, HOME, K7_YTM_TRIMS, K7_YTM_CONFIG} = process.env;
    const child = this.child = spawn(process.env.K7_PYTHON || 'python3', [this.script], {
      env:{PATH, HOME, K7_YTM_TRIMS, K7_YTM_CONFIG, PYTHONUNBUFFERED:'1', PYTHONDONTWRITEBYTECODE:'1'},
      stdio:['pipe','pipe','ignore']
    });
    const fail = () => {
      if (this.child !== child) return;
      this.close();
    };
    child.on('error', fail).on('exit', fail);
    child.stdin.on('error', fail);
    createInterface({input:child.stdout}).on('line', line => {
      if (this.child !== child) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return fail(); }
      const job = this.jobs.get(msg.seq);
      if (!job) return;
      if (msg.chunk) return job.push(Buffer.from(msg.chunk, 'base64'));
      if (msg.error) {
        const err = msg.error === 'account' ? Error('Check your YouTube Music profile.')
          : msg.error === 'trim' ? Error('Invalid YouTube trim.') : unavailable();
        return job.finish(err);
      }
      job.finish(null, msg.result);
    });
    return child;
  }
  close() {
    const child = this.child;
    this.child = undefined;
    child?.kill();
    for (const job of this.jobs.values()) job.finish(unavailable());
  }
  request(data, signal, done, push) {
    signal?.throwIfAborted();
    const child = this.start();
    const seq = ++this.serial;
    const send = payload => child.stdin.write(JSON.stringify({...payload, seq})+'\n');
    const finish = (err, result) => {
      if (!this.jobs.delete(seq)) return;
      signal?.removeEventListener('abort', abort);
      done(err, result);
    };
    const cancel = err => {
      if (this.jobs.has(seq)) send({op:'cancel'});
      finish(err);
    };
    const abort = () => cancel(signal.reason);
    signal?.addEventListener('abort', abort, {once:true});
    this.jobs.set(seq, {finish, push});
    send(data);
    return {cancel, next:() => { if (this.jobs.has(seq)) send({op:'next'}); }};
  }
  call(data, signal = AbortSignal.timeout(15000)) {
    return new Promise((resolve,reject) => this.request(data, signal,
      (err,result) => err ? reject(err) : resolve(result)));
  }
  stream(context, item, signal) {
    let pending = false;
    const source = new Readable({read() {
      if (pending) {
        pending = false;
        job.next();
      }
    }});
    const job = this.request({...context, item, op:'stream'}, signal,
      err => err ? source.destroy(err) : source.push(null),
      chunk => {
        if (source.push(chunk)) job.next();
        else pending = true;
      });
    source.once('close', () => job.cancel());
    return source;
  }
}
export const provider = new ProviderClient();
