// Emails leave one at a time.
//
// Microsoft 365 lets one mailbox hold only a few SMTP connections at once and answers the rest with
// "432 4.3.2 Concurrent connections limit exceeded": that email is then lost. The system writes many emails in the
// same moment (a round of reminders and escalations is one email per person, each sent on its own), so every send
// waits here for the one before it. An email the mail server answered "not now" to (any answer in the 400s) is tried
// again after a pause. A refusal (the 500s) or a server that cannot be reached is not tried again, so one bad
// address or a mail server that is down never holds the others up for long.

interface Job {
  task: () => Promise<unknown>;
  urgent: boolean;
  done: (value: unknown) => void;
  fail: (error: unknown) => void;
}

export interface MailLineOptions {
  /** The pause before the second try, in milliseconds. The third try waits four times as long. */
  retryMs: () => number;
  /** Told when an email is about to be tried again, with the pause in milliseconds. */
  onRetry?: (error: unknown, pauseMs: number) => void;
  /** For tests: how a pause is taken. */
  sleep?: (ms: number) => Promise<void>;
}

/** The mail server said "try again later": an SMTP answer in the 400s. */
export function isTemporary(error: unknown): boolean {
  const code = Number((error as { responseCode?: unknown } | null)?.responseCode);
  return code >= 400 && code < 500;
}

/**
 * A line that runs one send at a time, in the order they came. An urgent one (someone is waiting on the screen for
 * it: a password, a test email) goes ahead of the ones that are not, and is tried again only once.
 */
export function createMailLine(o: MailLineOptions): <T>(task: () => Promise<T>, urgent?: boolean) => Promise<T> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waiting: Job[] = [];
  let busy = false;

  async function attempt(job: Job): Promise<unknown> {
    const first = o.retryMs();
    const pauses = job.urgent ? [first] : [first, first * 4];
    for (let i = 0; ; i++) {
      try {
        return await job.task();
      } catch (e) {
        if (i >= pauses.length || !isTemporary(e)) throw e;
        o.onRetry?.(e, pauses[i]);
        await sleep(pauses[i]);
      }
    }
  }

  async function work(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      for (let job = waiting.shift(); job; job = waiting.shift()) {
        try {
          job.done(await attempt(job));
        } catch (e) {
          job.fail(e);
        }
      }
    } finally {
      busy = false;
    }
  }

  return function send<T>(task: () => Promise<T>, urgent = false): Promise<T> {
    return new Promise<T>((done, fail) => {
      const job: Job = { task, urgent, done: done as (value: unknown) => void, fail };
      // Ahead of the ones that can wait, behind the urgent ones already in the line.
      const at = urgent ? waiting.findIndex((j) => !j.urgent) : -1;
      if (at < 0) waiting.push(job);
      else waiting.splice(at, 0, job);
      void work();
    });
  };
}
