import { ApiError } from '../errors.ts'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Several OVH APIs (DNS zone records, mail redirections, …) are eventually
 * consistent: a GET issued right after a mutating call can still reflect the
 * pre-mutation state for a moment. Polls `check` with backoff instead of
 * trusting the very next read — gives up silently after the last attempt so
 * a slow propagation never turns into a hard error (the caller's own reload
 * will still pick up the change eventually).
 */
export async function waitUntilReflected(check: () => Promise<boolean>, attempts = 5, delayMs = 400): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await check()) return
    await sleep(delayMs * (attempt + 1))
  }
}

/** OVH's "409 Conflict" for a resource that still has an async task in flight (e.g. "This element is already being processed") — not the 409s that waiting won't solve, such as an offer's limit. */
function isTaskConflict(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'ovh_http_409' && /process|pending|task/i.test(error.message)
}

/**
 * Creating, updating or deleting one of these OVH resources kicks off an
 * internal task; a further mutation on the *same* resource issued before
 * that task settles is rejected with a 409 ("This element is already being
 * processed: <id>") — most visibly when a record is deleted right after
 * being created. That task can still be running well beyond any reasonable
 * number of retries (observed outlasting 5 attempts with backoff), so
 * retrying here isn't worth it: this only rewords OVH's own message —
 * already carrying the identifier — into something that tells the user it's
 * worth trying again shortly, instead of retrying blindly. Every other
 * failure (validation, auth, "not found") passes through unchanged.
 */
export async function explainConflict<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (!isTaskConflict(error) || !(error instanceof ApiError)) throw error
    const reworded = error.message.replace(/already being processed/i, 'currently being processed by OVH').replace(/\.?$/, '')
    throw new ApiError(`${reworded}. Try again later.`, 'ovh_task_conflict')
  }
}

/**
 * Chained mutations on the same OVH resource family (e.g. several redirections
 * sharing one `from`) hit the 409 above while the previous task is still
 * running. Unlike a user-initiated retry-later, a batch we drive ourselves can
 * simply wait for the task to settle: retries `action` with a growing delay
 * for as long as it fails with that conflict, then surfaces the last error.
 */
export async function retryWhileProcessing<T>(action: () => Promise<T>, attempts = 8, delayMs = 1000): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await action()
    } catch (error) {
      const conflict = error instanceof ApiError && (error.code === 'ovh_task_conflict' || error.code === 'ovh_http_409')
      if (!conflict || attempt >= attempts) throw error
      await sleep(delayMs * attempt)
    }
  }
}

export type WaitOptions = {
  attempts?: number
  delayMs?: number
  /** How many reads in a row must agree: 2 when the only signal is a resource's own state, which can still show the *previous* settled state right after the change was accepted. */
  consecutive?: number
}

const DEFAULT_WAIT: Required<WaitOptions> = { attempts: 60, delayMs: 2000, consecutive: 1 }
const MAX_FAILED_READS = 3

/** Thrown by a `waitFor` check to report that the change itself failed, as opposed to a read that didn't go through. */
export class TaskFailedError extends ApiError {}

/**
 * Polls `check` until it returns true (→ `true`) or the attempts run out
 * (→ `false`, never an error: the caller's own reload still picks the change
 * up later). The change is already accepted by then, so a read that fails
 * mustn't look like the change failed (a caller could apply it twice): a few
 * in a row just end the wait. Only a `TaskFailedError` is let through.
 */
export async function waitFor(check: () => Promise<boolean>, options: WaitOptions = {}): Promise<boolean> {
  const { attempts, delayMs, consecutive } = { ...DEFAULT_WAIT, ...options }
  let settled = 0
  let failed = 0
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(delayMs)
    try {
      settled = (await check()) ? settled + 1 : 0
      failed = 0
    } catch (error) {
      if (error instanceof TaskFailedError) throw error
      settled = 0
      if (++failed >= MAX_FAILED_READS) return false
    }
    if (settled >= consecutive) return true
  }
  return false
}

/** Result of a mutation OVH processes in the background: `waited: false` means it was accepted but isn't known to be finished (the caller asked not to wait, or it outlasted the wait). */
export type MutationResult = { taskId?: number | undefined; waited: boolean }

export function isStillProcessing(result: unknown): result is MutationResult {
  return typeof result === 'object' && result !== null && 'waited' in result && result.waited === false
}
