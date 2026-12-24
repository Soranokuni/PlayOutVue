// Small helpers for driving the real Aether window and the real engine. Node 24, no packages.
import net from 'node:net'

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function until(what, seconds, probe, every = 250) {
  const end = Date.now() + seconds * 1000
  let last
  while (Date.now() < end) {
    try {
      const value = await probe()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(every)
  }
  throw new Error(`Gave up after ${seconds} s waiting for ${what}${last ? ` (${last.message})` : ''}`)
}

/** One AMCP connection. Replies come back in order, so commands are queued. */
export class Amcp {
  static async open(port = 5250, host = '127.0.0.1') {
    const amcp = new Amcp()
    amcp.socket = net.connect(port, host)
    amcp.buffer = ''
    amcp.waiting = []
    amcp.socket.setEncoding('utf8')
    amcp.socket.on('data', (chunk) => {
      amcp.buffer += chunk
      amcp.drain()
    })
    amcp.socket.on('error', (error) => amcp.waiting.splice(0).forEach((w) => w.reject(error)))
    await new Promise((resolve, reject) => {
      amcp.socket.once('connect', resolve)
      amcp.socket.once('error', reject)
    })
    return amcp
  }
  drain() {
    while (this.waiting.length) {
      const first = this.buffer.indexOf('\r\n')
      if (first < 0) return
      const status = this.buffer.slice(0, first)
      const code = Number(status.slice(0, 3))
      let end = first + 2
      let body = ''
      if (code === 200) {
        const stop = this.buffer.indexOf('\r\n\r\n', first)
        if (stop < 0) return
        body = this.buffer.slice(end, stop)
        end = stop + 4
      } else if (code === 201 || code === 400) {
        const stop = this.buffer.indexOf('\r\n', end)
        if (stop < 0) return
        body = this.buffer.slice(end, stop)
        end = stop + 2
      }
      this.buffer = this.buffer.slice(end)
      this.waiting.shift().resolve({ code, status, body })
    }
  }
  send(command) {
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject })
      this.socket.write(`${command}\r\n`)
    })
  }
  async json(command) {
    const reply = await this.send(command)
    if (reply.code !== 201) throw new Error(`${command}: ${reply.status}`)
    return JSON.parse(reply.body)
  }
  close() {
    this.socket.destroy()
  }
}

/** The page of a WebView2 or Chrome started with --remote-debugging-port. */
export class Page {
  static async open(port, match = () => true) {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const target = targets.find((t) => t.type === 'page' && match(t))
    if (!target) throw new Error('no page yet')
    const page = new Page()
    page.pending = new Map()
    page.id = 0
    page.listeners = []
    page.ws = new WebSocket(target.webSocketDebuggerUrl)
    page.ws.onmessage = ({ data }) => {
      const message = JSON.parse(data)
      if (!message.id) return page.listeners.forEach((l) => l(message))
      const wait = page.pending.get(message.id)
      page.pending.delete(message.id)
      if (message.error) wait.reject(new Error(message.error.message))
      else wait.resolve(message.result)
    }
    await new Promise((resolve, reject) => {
      page.ws.onopen = resolve
      page.ws.onerror = () => reject(new Error('cannot attach to the page'))
    })
    return page
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      this.pending.set(++this.id, { resolve, reject })
      this.ws.send(JSON.stringify({ id: this.id, method, params }))
    })
  }
  /** Runs a function in the page. Arguments and result travel as JSON. */
  async run(fn, ...args) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression: `(${fn})(...${JSON.stringify(args)})`,
      awaitPromise: true,
      returnByValue: true,
    })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }
  close() {
    this.ws.close()
  }
}
