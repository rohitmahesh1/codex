import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

/** A bounded stdio client for local diagnostics and compatibility tests. */
export class RpcClient {
  pending = new Map();
  events = [];
  sequence = 0;
  stderr = '';

  constructor(binary, { args = [], env = {}, cwd } = {}) {
    this.child = spawn(binary, [...args, 'app-server'], {
      cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr.on('data', data => { this.stderr = (this.stderr + data).slice(-12000); });
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      const pending = this.pending.get(message.id);
      if (pending) {
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(Object.assign(new Error(message.error.message), message.error));
        else pending.resolve(message.result);
      } else this.events.push(message);
    });
    const fail = error => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
    };
    this.child.on('error', fail);
    this.child.on('exit', (code, signal) => fail(new Error(`Codex exited (${code ?? signal}): ${this.stderr}`)));
  }

  request(method, params = {}, timeout = 20000) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out: ${this.stderr}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ method, params }) + '\n');
  }

  async event(method, predicate = () => true, timeout = 20000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const index = this.events.findIndex(e => e.method === method && predicate(e.params));
      if (index !== -1) return this.events.splice(index, 1)[0].params;
      if (this.child.exitCode !== null) throw new Error(`Codex exited: ${this.stderr}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`${method} notification timed out: ${this.stderr}`);
  }

  async close() {
    this.lines.close();
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = new Promise(resolve => this.child.once('exit', resolve));
    this.child.stdin.end();
    const terminate = setTimeout(() => this.child.kill('SIGTERM'), 2000);
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(terminate);
    clearTimeout(timer);
  }
}
