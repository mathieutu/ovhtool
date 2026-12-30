import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import type { MailGraphLoader } from '../commands/mailGraph.ts'
import { ValidationError, toOvhtoolError } from '../errors.ts'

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

export type MailGraphServer = { url: string; server: Server }

/**
 * Serves the mail graph page, read-only and on the loopback interface only.
 * The graph is whatever `loader` knows at the time: the page asks again while
 * it's still loading.
 */
export async function serveMailGraph(loader: MailGraphLoader, port = 0): Promise<MailGraphServer> {
  const page = readFileSync(new URL('./mailGraph.html', import.meta.url), 'utf8')

  const server = createServer(async (request, response) => {
    const send = (status: number, type: string, body: string) => response.writeHead(status, { ...HEADERS, 'Content-Type': `${type}; charset=utf-8` }).end(body)
    const json = (status: number, data: unknown) => send(status, 'application/json', JSON.stringify(data))

    // Another site resolving its own name to 127.0.0.1 (DNS rebinding) would otherwise be able to read every address.
    const { port: actualPort } = server.address() as AddressInfo
    if (!isOwnHost(request.headers.host, actualPort)) return send(403, 'text/plain', 'Forbidden')

    // Browsers send Origin with every POST: another site must not be able to trigger a reload.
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
    return send(404, 'text/plain', 'Not found')
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'EADDRINUSE' ? new ValidationError(`Port ${port} is already in use.`, 'port_in_use') : error))
    server.listen(port, HOST, resolve)
  })
  return { server, url: `http://${HOST}:${(server.address() as AddressInfo).port}/` }
}
