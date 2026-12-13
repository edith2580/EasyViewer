import { platformStorage } from '@/services/storage/platformAdapter'
import { t } from '@/i18n'

/**
 * Background queue for book-file transfers of WebDAV sync: uploads of library books, downloads of
 * books read on other devices, and deletions of server files of books deleted on every device.
 *
 * Jobs run strictly one at a time, in the order they were queued, with a short pause between them,
 * so the app never opens a burst of connections (HTTPS-inspecting software and some NAS units
 * cope badly with that). A failed job stays at the head of the queue and the whole queue pauses
 * for a growing while (the cause, e.g. the network, usually affects every job). The queue is saved,
 * so unfinished work continues after the app restarts.
 */

export type TransferKind = 'upload' | 'download' | 'delete'

export interface TransferJob {
  /** `<kind>:<key>`: the same transfer is never queued twice. */
  id: string
  kind: TransferKind
  /** syncKey (upload/download) or server file name (delete). */
  key: string
  title: string
  /** upload: the local book. */
  bookId?: string
  queuedAt: number
  attempts: number
  lastError?: string
}

export interface TransferEvent {
  kind: TransferKind
  title: string
  ok: boolean
  message: string
  at: number
}

/** A job that can never succeed (book removed, file gone…): it is dropped instead of retried. */
export class PermanentTransferError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PermanentTransferError'
  }
}

/** Timing; tests shorten it. */
export const transferQueueTiming = {
  /** Pause between two transfers. */
  gapMs: 1_500,
  /** How soon to look again when transfers may not run yet (a sync is running, …). */
  waitMs: 3_000,
  /** Pause after a failure: this, doubling with each failure in a row, up to `backoffMaxMs`. */
  backoffBaseMs: 30_000,
  backoffMaxMs: 10 * 60_000
}

const MAX_HISTORY = 8

export interface TransferQueueState {
  jobs: TransferJob[]
  current: TransferJob | null
  /** Until when (ms) the queue pauses after a failure; 0 when not paused. */
  pausedUntil: number
  lastError: string
  /** Most recent finished transfers, newest first. */
  history: TransferEvent[]
}

export interface TransferQueueOptions {
  storageKey: string
  /** Does the job; returns a short success note. Throw `PermanentTransferError` to drop it. */
  run: (job: TransferJob) => Promise<string>
  /** Whether transfers may run now (a sync server is set up, no sync is running, …). */
  canRun: () => boolean
  /** Called after every state change, with a copy of the state. */
  onChange: (state: TransferQueueState) => void
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sanitizeJobs(raw: unknown): TransferJob[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: TransferJob[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const job = item as Partial<TransferJob>
    if (job.kind !== 'upload' && job.kind !== 'download' && job.kind !== 'delete') continue
    if (typeof job.key !== 'string' || !job.key || job.key.length > 300) continue
    const id = `${job.kind}:${job.key}`
    if (seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      kind: job.kind,
      key: job.key,
      title: typeof job.title === 'string' ? job.title.slice(0, 300) : job.key,
      ...(typeof job.bookId === 'string' ? { bookId: job.bookId } : {}),
      queuedAt: typeof job.queuedAt === 'number' ? job.queuedAt : Date.now(),
      attempts: typeof job.attempts === 'number' ? job.attempts : 0,
      ...(typeof job.lastError === 'string' ? { lastError: job.lastError.slice(0, 1000) } : {})
    })
  }
  return out
}

export class TransferQueue {
  private jobs: TransferJob[] = []
  private current: TransferJob | null = null
  private currentRun: Promise<unknown> | null = null
  private pausedUntil = 0
  private lastError = ''
  private history: TransferEvent[] = []
  private failuresInARow = 0
  private running = false
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly opts: TransferQueueOptions) {}

  private loading: Promise<void> | null = null

  /**
   * Restores jobs left from a previous run (once). Jobs queued before that are kept after them, so
   * nothing queued early (e.g. sample books added while the library loads) overwrites saved work.
   */
  load(): Promise<void> {
    if (!this.loading) {
      this.loading = (async () => {
        const saved = sanitizeJobs(await platformStorage.getItem<unknown>(this.opts.storageKey, []))
        const savedIds = new Set(saved.map((job) => job.id))
        this.jobs = [...saved, ...this.jobs.filter((job) => !savedIds.has(job.id))]
        await this.persist()
        this.notify()
      })()
    }
    return this.loading
  }

  /** Queues transfers (an identical transfer already queued is kept, not added again). */
  async enqueue(items: Array<{ kind: TransferKind; key: string; title: string; bookId?: string }>): Promise<number> {
    await this.load()
    let added = 0
    for (const item of items) {
      const id = `${item.kind}:${item.key}`
      if (this.jobs.some((job) => job.id === id) || this.current?.id === id) continue
      this.jobs.push({ id, ...item, queuedAt: Date.now(), attempts: 0 })
      added++
    }
    if (added) {
      await this.persist()
      this.notify()
      this.kick()
    }
    return added
  }

  /** Drops queued jobs (not the one running). */
  async remove(predicate: (job: TransferJob) => boolean): Promise<void> {
    const before = this.jobs.length
    this.jobs = this.jobs.filter((job) => job === this.current || !predicate(job))
    if (this.jobs.length !== before) {
      await this.persist()
      this.notify()
    }
  }

  /** Forgets everything (the sync server changed or was removed). */
  async clear(): Promise<void> {
    this.jobs = this.current ? [this.current] : []
    this.pausedUntil = 0
    this.failuresInARow = 0
    this.lastError = ''
    this.history = []
    await this.persist()
    this.notify()
  }

  /** Ends a pause after failures and starts right away (e.g. after a successful manual sync). */
  resume(): void {
    this.pausedUntil = 0
    this.failuresInARow = 0
    this.notify()
    this.kick()
  }

  /** Resolves once the transfer running now (if any) has finished. */
  async waitForCurrent(): Promise<void> {
    try {
      await this.currentRun
    } catch {
      // The job's own failure is handled by the queue.
    }
  }

  /** Resolves when nothing is queued or running (tests). */
  async whenIdle(timeoutMs = 10_000): Promise<void> {
    const end = Date.now() + timeoutMs
    while ((this.jobs.length || this.running) && Date.now() < end) await sleep(10)
  }

  /** Starts working through the queue (soon, or after `delayMs`). Safe to call any time. */
  kick(delayMs = 0): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.loop()
    }, Math.max(0, delayMs))
  }

  state(): TransferQueueState {
    return {
      jobs: this.jobs.map((job) => ({ ...job })),
      current: this.current ? { ...this.current } : null,
      pausedUntil: this.pausedUntil,
      lastError: this.lastError,
      history: [...this.history]
    }
  }

  private notify() {
    this.opts.onChange(this.state())
  }

  private async persist() {
    await platformStorage.setItem(this.opts.storageKey, this.jobs)
  }

  private record(job: TransferJob, ok: boolean, message: string) {
    this.history = [{ kind: job.kind, title: job.title, ok, message, at: Date.now() }, ...this.history].slice(
      0,
      MAX_HISTORY
    )
  }

  private async loop(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (this.jobs.length) {
        const now = Date.now()
        if (now < this.pausedUntil) {
          this.kick(this.pausedUntil - now)
          return
        }
        if (!this.opts.canRun()) {
          this.kick(transferQueueTiming.waitMs)
          return
        }
        const job = this.jobs[0]
        this.current = job
        this.notify()
        const run = this.opts.run(job)
        this.currentRun = run
        try {
          const note = await run
          this.jobs = this.jobs.filter((j) => j !== job)
          this.failuresInARow = 0
          this.lastError = ''
          this.record(job, true, note)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          if (err instanceof PermanentTransferError) {
            this.jobs = this.jobs.filter((j) => j !== job)
            this.record(job, false, message)
          } else {
            job.attempts++
            job.lastError = message
            this.failuresInARow++
            this.lastError = message
            this.pausedUntil =
              Date.now() +
              Math.min(
                transferQueueTiming.backoffBaseMs * 2 ** (this.failuresInARow - 1),
                transferQueueTiming.backoffMaxMs
              )
          }
        } finally {
          this.current = null
          this.currentRun = null
          await this.persist()
          this.notify()
        }
        if (this.jobs.length && transferQueueTiming.gapMs > 0) await sleep(transferQueueTiming.gapMs)
      }
    } finally {
      this.running = false
    }
  }
}

/** For display: the translated kind ("upload" / "download" / "delete from server"). */
export function transferKindLabel(kind: TransferKind): string {
  return t(`transfer.kind.${kind}`)
}

