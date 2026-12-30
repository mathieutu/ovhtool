import { getSystemErrorMap } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import ovh, { type OvhRawClient } from 'ovh'
import type { Endpoint, Profile } from './config.ts'
import { ApiError } from './errors.ts'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

export type OvhClient = {
  request: <T>(method: HttpMethod, path: string, params?: Record<string, unknown>) => Promise<T>
}

export type BootstrapCredentials = {
  endpoint: Endpoint
  appKey: string
  appSecret: string
}

/**
 * Full client (appKey + appSecret + consumerKey), used by every command once a
 * profile is authenticated.
 */
export function createOvhClient(profile: Profile): OvhClient {
  return buildClient({ ...profile })
}

/**
 * "Bootstrap" client without a consumerKey, used only by `auth setup` to
 * request a new consumerKey via /auth/credential.
 */
export function createBootstrapOvhClient(credentials: BootstrapCredentials): OvhClient {
  return buildClient(credentials)
}

function buildClient(options: BootstrapCredentials & { consumerKey?: string }): OvhClient {
  return wrapOvhClient(ovh(options))
}

/** Waits before trying a read again, in milliseconds. */
const RETRY_DELAYS = [500, 2000]
/** Too many requests, or a gateway that couldn't reach the API. */
const PASSING_STATUSES = [429, 502, 503, 504]

/** Reads cut short by a passing failure are tried again. Writes never are: OVH may have applied them before the connection dropped. */
export function wrapOvhClient(raw: Pick<OvhRawClient, 'requestPromised'>, retryDelays = RETRY_DELAYS): OvhClient {
  return {
    async request<T>(method: HttpMethod, path: string, params?: Record<string, unknown>): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        try {
          return (await raw.requestPromised(method, path, params)) as T
        } catch (error) {
          const { status, failure } = readOvhError(error)
          const isPassing = status === undefined || PASSING_STATUSES.includes(status)
          if (method !== 'GET' || !isPassing || attempt >= retryDelays.length) throw failure
          await sleep(retryDelays[attempt])
        }
      }
    },
  }
}

/**
 * The `ovh` package rejects with `{ error, message }`. If OVH answered, `error`
 * is the HTTP status and `message` its explanation, if any. If not, there is no
 * message, and `error` is a system error number (negative), an Error or a text.
 */
function readOvhError(raw: unknown): { status?: number; failure: ApiError } {
  const { error, message } = (raw && typeof raw === 'object' && !(raw instanceof Error) ? raw : { error: raw }) as { error?: unknown; message?: unknown }
  if (typeof error === 'number' && error > 0) {
    return { status: error, failure: new ApiError(typeof message === 'string' && message ? message : `OVH answered with HTTP status ${error}`, `ovh_http_${error}`) }
  }
  return { failure: new ApiError(`No usable answer from OVH: ${describeFailure(error)}`, 'ovh_unreachable') }
}

function describeFailure(error: unknown): string {
  if (typeof error === 'number') {
    const [name, description] = getSystemErrorMap().get(error) ?? [`system error ${error}`]
    return description ? `${description} (${name})` : name
  }
  if (error instanceof Error) return error.message || (error as NodeJS.ErrnoException).code || error.name
  return typeof error === 'string' && error ? error.replace(/^\[OVH\] /, '') : 'unknown error'
}

/** Same client, with at most `max` requests in flight: listing a whole account takes one call per mail account and redirection. */
export function limitConcurrency(client: OvhClient, max: number): OvhClient {
  let active = 0
  const waiting: (() => void)[] = []
  return {
    async request(method, path, params) {
      // A finished request hands its slot over directly, so `active` never exceeds `max`.
      if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve))
      else active++
      try {
        return await client.request(method, path, params)
      } finally {
        const next = waiting.shift()
        if (next) next()
        else active--
      }
    },
  }
}
