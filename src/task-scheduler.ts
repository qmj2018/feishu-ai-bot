import path from 'node:path';

export const MAX_CONCURRENT_TASKS = 10;
export const MAX_GUESTS_PER_CHAT = 5;
export const MAX_SESSION_TASKS = 3;

interface WaitInfo {
  position: number;
  blocker?: { session: string; waiting: boolean };
}

interface Scope {
  session?: string;
  guestChat?: string;
  guestSession?: string;
  writer?: string;
  signal?: AbortSignal;
  onWait?: (info: WaitInfo) => void;
}
interface Pending {
  scope: Scope;
  start(): void;
  cancel(): void;
}

function overlaps(a: string, b: string) {
  const parent = (dir: string) => dir.endsWith(path.sep) ? dir : dir + path.sep;
  return a === b || a.startsWith(parent(b)) || b.startsWith(parent(a));
}

// One scheduler per bot. Blocked sessions and writers do not occupy a running slot.
export class TaskScheduler {
  private running = new Set<Pending>();
  private waiting: Pending[] = [];
  private closed = false;

  private available(scope: Scope) {
    let guests = 0;
    for (const { scope: other } of this.running) {
      if (scope.guestSession && scope.guestSession === other.guestSession) return false;
      if (scope.guestChat && scope.guestChat === other.guestChat && ++guests >= MAX_GUESTS_PER_CHAT) return false;
      if (scope.writer && other.writer && overlaps(scope.writer, other.writer)) return false;
    }
    return true;
  }

  private drain() {
    while (!this.closed && this.running.size < MAX_CONCURRENT_TASKS) {
      // An earlier root writer must eventually get a turn even if new child writers keep arriving.
      const index = this.waiting.findIndex(({ scope }, i) => this.available(scope)
        && !this.waiting.slice(0, i).some(({ scope: earlier }) =>
          scope.writer && earlier.writer && overlaps(scope.writer, earlier.writer)));
      if (index < 0) break;
      const [job] = this.waiting.splice(index, 1);
      this.running.add(job);
      job.start();
    }
  }

  run(scope: Scope, work: () => Promise<void>): Promise<void> {
    if (this.closed || scope.signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const job: Pending = {
        scope,
        cancel: () => {
          scope.signal?.removeEventListener('abort', job.cancel);
          const index = this.waiting.indexOf(job);
          if (index !== -1) this.waiting.splice(index, 1);
          resolve();
          this.drain();
        },
        start: async () => {
          scope.signal?.removeEventListener('abort', job.cancel);
          try { await work(); resolve(); }
          catch (error) { reject(error); }
          finally { this.running.delete(job); this.drain(); }
        },
      };
      scope.signal?.addEventListener('abort', job.cancel, { once: true });
      this.waiting.push(job);
      this.drain();
      const index = this.waiting.indexOf(job);
      if (index >= 0 && scope.onWait) {
        const conflict = (other: Pending) => scope.writer && other.scope.writer && overlaps(scope.writer, other.scope.writer);
        const active = [...this.running].find(conflict);
        const blocker = active || this.waiting.slice(0, index).find(conflict);
        scope.onWait({ position: index + 1, blocker: blocker && {
          session: blocker.scope.session || '', waiting: !active,
        } });
      }
    });
  }

  close() {
    this.closed = true;
    for (const job of [...this.waiting]) job.cancel();
  }
}
