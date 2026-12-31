import { createServer, type IncomingMessage, type Server } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import type { MailGraphLoader } from '../commands/mailGraph.ts'
import { createMailEditor, type MailEditor } from '../commands/mailChange.ts'
import { ValidationError, toOvhtoolError } from '../errors.ts'
import { generatePassword } from '../password.ts'

const HOST = '127.0.0.1'

const HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

/** Whether a Host header names this very server. Browsers leave the port out when it's 80. */
export function isOwnHost(host: string | undefined, port: number): boolean {
  return [HOST, 'localhost'].some((name) => host === `${name}:${port}` || (port === 80 && host === name))
}

/** `token`: what a page must send to read an address at OVH or change it. Only `url` with it in the fragment gives it to the page. */
export type MailGraphServer = { url: string; token: string; server: Server }

const MAX_BODY = 200_000

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    // Read to the end even when it's refused: stopping halfway hangs the next request sent on the same connection.
    if (size <= MAX_BODY) chunks.push(chunk)
  }
  if (size > MAX_BODY) throw new ValidationError('This is too long.', 'too_long')
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof body === 'object' && body !== null) return body as Record<string, unknown>
  } catch {
    // Answered below, like any other body that isn't an object.
  }
  throw new ValidationError('A JSON object is expected.', 'invalid_body')
}

function isToken(given: string | string[] | undefined, token: string): boolean {
  const [a, b] = [Buffer.from(String(given ?? '')), Buffer.from(token)]
  return a.length === b.length && timingSafeEqual(a, b)
}

/** The page's own mistakes, what has changed meanwhile, and what comes from OVH. */
function statusOf(error: unknown): number {
  if (!(error instanceof ValidationError)) return 502
  return error.code === 'stale_state' || error.code === 'busy' ? 409 : 400
}

/**
 * Serves the mail graph page, on the loopback interface only. The graph is
 * whatever `loader` knows at the time: the page asks again while it's still
 * loading. Changes go through `editor`, and need the token (ADR-0015).
 */
export async function serveMailGraph(loader: MailGraphLoader, port = 0, editor: MailEditor = createMailEditor(loader)): Promise<MailGraphServer> {
  const page = readFileSync(new URL('./mailGraph.html', import.meta.url), 'utf8')
  const token = randomBytes(32).toString('base64url')

  /** Those that need the token. */
  const actions: Record<string, (body: Record<string, unknown>) => Promise<unknown>> = {
    'POST /api/address': ({ email }) => editor.read(email),
    'POST /api/preview': ({ email, change, version }) => editor.preview(email, change, version),
    'POST /api/apply': async ({ email, change, version, password, confirmation }) => ({ ...(await editor.apply(email, change, version, { password, confirmation })), graph: loader.graph() }),
    'POST /api/password': async () => ({ password: generatePassword() }),
  }

  const server = createServer(async (request, response) => {
    const send = (status: number, type: string, body: string) => response.writeHead(status, { ...HEADERS, 'Content-Type': `${type}; charset=utf-8` }).end(body)
    const json = (status: number, data: unknown) => send(status, 'application/json', JSON.stringify(data))

    // Another site resolving its own name to 127.0.0.1 (DNS rebinding) would otherwise be able to read every address.
    const { port: actualPort } = server.address() as AddressInfo
    if (!isOwnHost(request.headers.host, actualPort)) return send(403, 'text/plain', 'Forbidden')

    // Browsers send Origin with every POST: another site must not be able to trigger a reload, let alone a change.
    const { origin } = request.headers
    if (origin !== undefined && origin !== `http://${request.headers.host}`) return send(403, 'text/plain', 'Forbidden')

    const route = `${request.method} ${request.url?.split('?')[0]}`
    if (route === 'GET /') return send(200, 'text/html', page)
    if (route === 'GET /api/graph') return json(200, loader.graph())
    if (route === 'POST /api/refresh') {
      try {
        await loader.start()
        return json(200, loader.graph())
      } catch (error) {
        return json(502, { error: toOvhtoolError(error).message })
      }
    }
    const action = Object.hasOwn(actions, route) ? actions[route] : undefined
    if (!action) return send(404, 'text/plain', 'Not found')
    if (!isToken(request.headers['x-ovhtool-token'], token)) {
      return json(403, { error: 'This page is not allowed to make changes. Open it from the link "ovhtool mail graph" printed.', code: 'invalid_token' })
    }
    try {
      return json(200, await action(await readJson(request)))
    } catch (error) {
      const { message, code } = toOvhtoolError(error)
      return json(statusOf(error), { error: message, code })
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'EADDRINUSE' ? new ValidationError(`Port ${port} is already in use.`, 'port_in_use') : error))
    server.listen(port, HOST, resolve)
  })
  return { server, token, url: `http://${HOST}:${(server.address() as AddressInfo).port}/` }
}
