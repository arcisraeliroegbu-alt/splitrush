// Worker thread for utils/passwordHash: runs bcrypt off the main thread (see that file).
const { parentPort } = require('worker_threads');
const bcrypt = require('bcryptjs');

parentPort.on('message', ({ id, op, value, other }) => {
  try {
    const result = op === 'hash' ? bcrypt.hashSync(value, other) : bcrypt.compareSync(value, other);
    parentPort.postMessage({ id, result });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
