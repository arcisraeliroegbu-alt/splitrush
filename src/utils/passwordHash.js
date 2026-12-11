// Password and PIN hashing (bcrypt, same hashes as before) on a small pool of worker threads.
// bcryptjs is plain JavaScript: one hash takes ~250 ms of CPU, and on the main thread a few dozen
// logins at once froze every other request (audit H4: /health took 4.9 s). Here the main thread only
// queues work. At most MAX_QUEUE jobs wait; beyond that the request gets 503 BUSY instead of piling up.
// Workers start on first use and never keep the process alive while idle (tests and shutdown exit cleanly).
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const { AppError } = require('./errors');

const SIZE = Math.max(1, Math.min(4, (os.availableParallelism ? os.availableParallelism() : os.cpus().length) - 1));
const MAX_QUEUE = 200;
const workers = [];      // { worker, busy }
const queue = [];        // { id, op, value, other, resolve, reject }
const pending = new Map();
let nextId = 0;

function spawn() {
  const slot = { worker: new Worker(path.join(__dirname, 'passwordHashWorker.js')), busy: false };
  slot.worker.unref();
  slot.worker.on('message', ({ id, result, error }) => {
    const job = pending.get(id);
    pending.delete(id);
    slot.busy = false;
    slot.worker.unref();
    if (job) (error ? job.reject(new Error(error)) : job.resolve(result));
    pump();
  });
  slot.worker.on('error', (error) => {
    // A crashed worker fails its job and is replaced on the next pump.
    for (const [id, job] of pending) if (job.slot === slot) { pending.delete(id); job.reject(error); }
    workers.splice(workers.indexOf(slot), 1);
    pump();
  });
  workers.push(slot);
  return slot;
}

function pump() {
  while (queue.length) {
    const slot = workers.find((w) => !w.busy) || (workers.length < SIZE ? spawn() : null);
    if (!slot) return;
    const job = queue.shift();
    slot.busy = true;
    slot.worker.ref();                       // keep the process alive until this answer arrives
    job.slot = slot;
    pending.set(job.id, job);
    slot.worker.postMessage({ id: job.id, op: job.op, value: job.value, other: job.other });
  }
}

function run(op, value, other) {
  if (queue.length >= MAX_QUEUE) {
    return Promise.reject(new AppError(503, 'SplitRush is busy right now. Please try again in a moment.', 'BUSY'));
  }
  return new Promise((resolve, reject) => {
    nextId += 1;
    queue.push({ id: nextId, op, value: String(value), other, resolve, reject });
    pump();
  });
}

const hash = (value, rounds = 12) => run('hash', value, rounds);
const compare = (value, hashed) => (typeof hashed === 'string' && hashed ? run('compare', value, hashed) : Promise.resolve(false));

module.exports = { hash, compare, SIZE };
