import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';

async function bounded(work, ms) {
  const timeout = Promise.withResolvers();
  const timer = setTimeout(() => timeout.reject(new Error('HTTP fixture timed out')), ms);
  try {
    return await Promise.race([work, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

// A new TCP connection per client. Preserve transport errors such as
// ECONNRESET so the test can distinguish a missing reply from HTTP 500.
function post({ port, secret }, data) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        agent: false,
        method: 'POST',
        headers: { 'x-fixture': secret, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(30000),
      },
      async (res) => {
        try {
          res.setEncoding('utf8');
          let text = '';
          for await (const part of res) text += part;
          if (res.statusCode !== 200) throw new Error('HTTP ' + res.statusCode + ' ' + text);
          resolve(JSON.parse(text));
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(data));
  });
}

export async function start(t, schema, probes = [], periodic = false, mode = 'budget') {
  assert.ok(['budget', 'manual', 'renewal', 'limits'].includes(mode));
  const child = fork(
    new URL('./server.mjs', import.meta.url),
    [schema, periodic ? 'periodic' : 'on-demand', mode],
    { execArgv: [] },
  );
  const exited = once(child, 'exit');
  async function terminate(signal) {
    if (child.exitCode === null && child.signalCode === null) assert.ok(child.kill(signal));
    const [, actual] = await bounded(exited, 5000);
    if (signal === 'SIGKILL') assert.equal(actual, signal);
  }
  const stop = () => terminate('SIGTERM');
  t.after(stop);
  const [endpoint] = await bounded(
    Promise.race([
      once(child, 'message'),
      exited.then(([code, signal]) => {
        throw new Error('Server exited during startup ' + (signal ?? code));
      }),
    ]),
    30000,
  );

  const gates = new Map();
  let nextId = 0;
  child.on('message', ({ id, pid, label, probe }) => {
    if (probe) probes.push(probe);
    else gates.get(id)?.({ pid, label });
  });

  function request(input, { pause, drop = false } = {}) {
    const id = ++nextId;
    const gate = Promise.withResolvers();
    if (pause) gates.set(id, gate.resolve);
    const reply = post(endpoint, { id, input, pause, drop }).finally(() => gates.delete(id));
    // Several clients can lose their sockets before the driver awaits
    // the first rejection. Keep the original promises for assertions.
    reply.then(() => gate.reject(new Error('Checkpoint was never reached')), gate.reject);
    gate.promise.catch(() => {});
    return {
      reply,
      paused: gate.promise,
      release: () => {
        if (child.connected) child.send({ release: id });
      },
    };
  }

  return { pid: child.pid, stop, kill: () => terminate('SIGKILL'), request };
}
