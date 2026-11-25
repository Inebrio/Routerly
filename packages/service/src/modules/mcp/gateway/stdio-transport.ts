import { spawn, type ChildProcess } from 'node:child_process'
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { MCP_STDIO_MAX_PROCESSES } from '@routerly/shared'

// Our own transport instead of the SDK's StdioClientTransport: that one signals the direct child
// only, so the grandchildren of a launcher (`npx`) would survive. Here every server is the leader
// of its own process group and the whole group is closed.
// Known limit: a process that calls setsid() on purpose leaves the group.

const KILL_AFTER_MS = 2000
const STDERR_TAIL = 1024

/** One entry per running process group. */
const groups = new Set<StdioProcessTransport>()
export const activeStdioProcesses = () => groups.size

export class StdioBusyError extends Error {
  constructor() { super(`Too many local MCP processes running (${MCP_STDIO_MAX_PROCESSES}); try again shortly.`) }
}

/**
 * Runs first and steps aside: `signal-exit` (brought by proper-lockfile) re-raises a signal only
 * when it is the only handler, so a handler that stays registered would keep the service alive.
 */
function onSignal(signal: NodeJS.Signals): void {
  for (const g of groups) g.signal('SIGKILL')
  process.removeListener(signal, onSignal)
  // Nobody else handles this signal: give back the default behaviour (the process ends).
  if (process.listenerCount(signal) === 0) return void process.kill(process.pid, signal)
  // Someone else decides what happens next; stay armed in case the process lives on.
  setImmediate(() => process.prependListener(signal, onSignal))
}
const onExit = () => { for (const g of groups) g.signal('SIGKILL') }
let installed = false
export function installStdioExitHandlers(): void {
  if (installed) return
  installed = true
  process.prependListener('SIGTERM', onSignal)
  process.prependListener('SIGINT', onSignal)
  process.on('exit', onExit)
}

export interface StdioProcessParams {
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
  maxBufferSize: number
}

export class StdioProcessTransport implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  /** Why the transport gave up (spawn failure, oversized output): clearer than "Connection closed". */
  failure: Error | undefined
  stderr = ''
  private child: ChildProcess | undefined
  private closing: Promise<void> | undefined
  private readonly buffer: ReadBuffer

  constructor(private readonly params: StdioProcessParams) {
    this.buffer = new ReadBuffer({ maxBufferSize: params.maxBufferSize })
  }

  start(): Promise<void> {
    // Checked and counted before spawning, with no queue.
    if (groups.size >= MCP_STDIO_MAX_PROCESSES) return Promise.reject(new StdioBusyError())
    installStdioExitHandlers()
    groups.add(this)
    return new Promise((resolve, reject) => {
      const { command, args, env, cwd } = this.params
      let child: ChildProcess
      try {
        child = spawn(command, args, { env, cwd, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
      } catch (err) {
        groups.delete(this)
        this.failure = err as Error
        return reject(err)
      }
      this.child = child
      child.once('spawn', () => resolve())
      child.on('error', (err) => { this.failure = err; reject(err); this.onerror?.(err) })
      child.on('close', () => { void this.close() })
      child.stdin!.on('error', (err) => this.onerror?.(err))
      child.stderr!.on('data', (c: Buffer) => { this.stderr = (this.stderr + c.toString('utf8')).slice(-STDERR_TAIL) })
      child.stdout!.on('data', (chunk: Buffer) => {
        try {
          this.buffer.append(chunk)
        } catch (err) {
          this.failure = err as Error
          this.onerror?.(err as Error)
          void this.close()
          return
        }
        for (;;) {
          try {
            const message = this.buffer.readMessage()
            if (!message) break
            this.onmessage?.(message)
          } catch (err) {
            this.onerror?.(err as Error)
          }
        }
      })
    })
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.child?.stdin
      if (!stdin?.writable) return reject(this.failure ?? new Error('Not connected'))
      stdin.write(serializeMessage(message), (err) => (err ? reject(err) : resolve()))
    })
  }

  /** Signals the whole group. False when nothing of it is left. */
  signal(signal: NodeJS.Signals | 0): boolean {
    const pid = this.child?.pid
    if (!pid) return false
    try { process.kill(-pid, signal); return true } catch { return false }
  }

  /** SIGTERM to the group, SIGKILL to what is still there after 2 s. Safe to call twice. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.signal('SIGTERM')
      const deadline = Date.now() + KILL_AFTER_MS
      while (this.signal(0) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
      this.signal('SIGKILL')
      this.child?.stdin?.destroy()
      this.child?.stdout?.destroy()
      this.child?.stderr?.destroy()
      this.buffer.clear()
      groups.delete(this)
      this.onclose?.()
    })()
    return this.closing
  }
}
