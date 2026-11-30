import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { childEnv, pythonBin, pythonDir } from './paths.ts';

/**
 * Client for python/forge_worker.py: JSON Lines over stdio, one request at a time on the
 * Python side, many in flight on ours. Restarts the worker if it dies.
 */
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; op: string; timer: NodeJS.Timeout };

let proc: ChildProcessWithoutNullStreams | null = null;
const pending = new Map<string, Pending>();
let seq = 0;
let stderrTail: string[] = [];

function start(): ChildProcessWithoutNullStreams {
  const script = path.join(pythonDir(), 'forge_worker.py');
  const p = spawn(pythonBin(), ['-I', '-u', script], {
    cwd: pythonDir(),
    env: childEnv({ PYTHONUNBUFFERED: '1' }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = readline.createInterface({ input: p.stdout });
  rl.on('line', (line) => {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // ignore stray output
    }
    const job = pending.get(msg.id);
    if (!job) return;
    pending.delete(msg.id);
    clearTimeout(job.timer);
    if (msg.ok) job.resolve(msg.result);
    else job.reject(new Error(msg.error || `${job.op} failed`));
  });
  p.stderr.on('data', (d: Buffer) => {
    stderrTail.push(d.toString());
    if (stderrTail.length > 50) stderrTail = stderrTail.slice(-50);
  });
  p.on('exit', (code) => {
    proc = null;
    for (const [id, job] of pending) {
      clearTimeout(job.timer);
      job.reject(new Error(`Mesh worker exited (code ${code}). ${stderrTail.join('').slice(-800)}`));
      pending.delete(id);
    }
  });
  return p;
}

export function call<T = any>(op: string, args: Record<string, unknown> = {}, timeoutMs = 10 * 60_000): Promise<T> {
  if (!proc) proc = start();
  const id = `r${++seq}`;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${op} timed out after ${Math.round(timeoutMs / 1000)} s and was stopped.`));
      // the worker runs one job at a time: kill it so the runaway job really stops; it restarts on the next call
      proc?.kill('SIGKILL');
      proc = null;
    }, timeoutMs);
    pending.set(id, { resolve, reject, op, timer });
    proc!.stdin.write(JSON.stringify({ id, op, args }) + '\n');
  });
}

export function stopWorker() {
  proc?.kill();
  proc = null;
}
