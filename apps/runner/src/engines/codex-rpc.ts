import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { engineEnv, runnerHome } from '../env.js'

const require = createRequire(import.meta.url)

export const codexHome = () => process.env.CODEX_HOME || join(runnerHome(), 'codex-home')

function codexBin(): string {
  return require.resolve('@openai/codex/bin/codex.js')
}

type Handler = (params: Record<string, unknown>) => void

/** A `codex app-server` over stdio, speaking its JSON-RPC (no "jsonrpc" field). */
export class CodexRpc {
  private proc: ChildProcessWithoutNullStreams
  private nextId = 0
  private waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private handlers = new Map<string, Handler[]>()
  private stderr = ''
  private failure: Error | null = null
  private resolveExit!: (code: number | null) => void
  readonly exited: Promise<number | null>

  constructor(config: Record<string, unknown>, cwd: string) {
    const args = [codexBin(), 'app-server', ...Object.entries(config).flatMap(([k, v]) => ['-c', `${k}=${JSON.stringify(v)}`])]
    mkdirSync(codexHome(), { recursive: true })
    this.proc = spawn(process.execPath, args, {
      cwd,
      env: { ...engineEnv(), CODEX_HOME: codexHome() },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.exited = new Promise((resolve) => { this.resolveExit = resolve })
    const fail = (error: Error) => this.shutdown(error)
    this.proc.on('error', fail)
    this.proc.stdin.on('error', fail)
    this.proc.stdout.on('error', fail)
    this.proc.stderr.on('error', fail)
    this.proc.stderr.on('data', (c: Buffer) => { this.stderr = (this.stderr + c.toString()).slice(-4000) })
    this.proc.once('exit', code => this.shutdown(new Error(`codex app-server exited (${code}): ${this.stderr.slice(-500)}`), code))
    const closed = () => fail(new Error(`codex app-server pipe closed: ${this.stderr.slice(-500)}`))
    this.proc.stdin.once('close', closed)
    this.proc.stdout.once('close', closed)
    createInterface({ input: this.proc.stdout }).on('error', fail).on('close', closed).on('line', line => this.onLine(line))
  }

  private shutdown(error: Error, exitCode?: number | null) {
    if (this.failure) return
    this.failure = error
    for (const w of this.waiting.values()) w.reject(error)
    this.waiting.clear()
    this.resolveExit(exitCode ?? null)
    if (exitCode === undefined && this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill('SIGTERM')
  }

  private onLine(line: string) {
    if (this.failure) return
    let msg: { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } }
    try { msg = JSON.parse(line) }
    catch { return }
    if (msg.method && msg.id !== undefined) {
      this.answerServerRequest(msg.id, msg.method, msg.params ?? {})
      return
    }
    if (msg.method) {
      for (const h of this.handlers.get(msg.method) ?? []) h(msg.params ?? {})
      for (const h of this.handlers.get('*') ?? []) h({ method: msg.method, ...(msg.params ?? {}) })
      return
    }
    if (typeof msg.id === 'number' && this.waiting.has(msg.id)) {
      const w = this.waiting.get(msg.id)!
      this.waiting.delete(msg.id)
      if (msg.error) w.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)))
      else w.resolve(msg.result)
    }
  }

  /**
   * Codex may ask before calling an MCP tool. Our caller enforces its own
   * policy (tool access, live-order confirmation) when it runs the call, so
   * accept those; refuse everything else (shell, file changes).
   */
  private answerServerRequest(id: number | string, method: string, params: Record<string, unknown>) {
    if (method === 'mcpServer/elicitation/request' && params.serverName === 'app') {
      this.send({ id, result: { action: 'accept', content: {}, _meta: null } })
      return
    }
    this.send({ id, error: { code: -32601, message: `${method} is not allowed here` } })
  }

  private send(msg: unknown) {
    if (this.failure) return
    if (!this.proc.stdin.writable) return this.shutdown(new Error('codex app-server stdin is closed'))
    try {
      this.proc.stdin.write(`${JSON.stringify(msg)}\n`, (err) => {
        if (err) this.shutdown(err)
      })
    }
    catch (err) {
      this.shutdown(err instanceof Error ? err : new Error(String(err)))
    }
  }

  call<T = unknown>(method: string, params: unknown): Promise<T> {
    if (this.failure) return Promise.reject(this.failure)
    const id = ++this.nextId
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: v => resolve(v as T), reject })
      this.send({ id, method, params })
    })
  }

  notify(method: string, params?: unknown) {
    this.send({ method, ...(params === undefined ? {} : { params }) })
  }

  on(method: string, handler: Handler) {
    const list = this.handlers.get(method) ?? []
    list.push(handler)
    this.handlers.set(method, list)
  }

  async initialize() {
    await this.call('initialize', { clientInfo: { name: 'ai-trader-runner', version: '1.0.0' }, capabilities: { experimentalApi: true } })
    this.notify('initialized')
  }

  kill() {
    this.shutdown(new Error('codex app-server stopped'))
  }

  get error() { return this.failure }
}
