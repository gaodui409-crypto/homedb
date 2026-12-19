import { createHash } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { get, head, put } from '@vercel/blob'
import { isAuthorizationValid } from '@/lib/auth-token'
import { DEFAULT_DATA } from '@/lib/default-data'
import { navDataSchema, salvageNavData } from '@/lib/nav-schema'
import type { NavData } from '@/lib/types'

const BLOB_KEY = 'nav-data.json'
const DATA_SOURCE_HEADER = 'X-Nav-Data-Source'
const DATA_ETAG_HEADER = 'X-Nav-Data-Etag'
const FALLBACK_ETAG_PREFIX = 'sha256:'
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const

type DataSource = 'stored' | 'missing' | 'disabled'

function isBlobConfigured(): boolean {
  return !!process.env.BLOB_READ_WRITE_TOKEN
}

function computeFallbackEtag(raw: string): string {
  return `${FALLBACK_ETAG_PREFIX}${createHash('sha256').update(raw).digest('hex')}`
}

function isWeakEtag(etag: string): boolean {
  return /^W\//i.test(etag.trim())
}

function extractRawBlobEtag(result: {
  blob?: { etag?: string } | null
  headers?: { get?: (name: string) => string | null } | null
}): string {
  const blobEtag = result.blob?.etag?.trim()
  if (blobEtag) return blobEtag
  const headerEtag = result.headers?.get?.('etag')?.trim()
  if (headerEtag) return headerEtag
  return ''
}

async function resolveEtagViaHead(urlOrPathname: string): Promise<string | null> {
  if (typeof head !== 'function') return null
  try {
    const meta = await head(urlOrPathname)
    const etag = meta?.etag?.trim()
    return etag && !isWeakEtag(etag) ? etag : null
  } catch {
    return null
  }
}

async function resolveStrongBlobEtag(
  result: {
    blob?: { etag?: string; url?: string } | null
    headers?: { get?: (name: string) => string | null } | null
  },
  fallbackPathname: string
): Promise<string | null> {
  const raw = extractRawBlobEtag(result)
  if (raw && !isWeakEtag(raw)) {
    return raw
  }
  return resolveEtagViaHead(result.blob?.url || fallbackPathname)
}

function isConditionalWriteConflict(error: unknown, isCreateOnly: boolean): boolean {
  if (!(error instanceof Error)) return false
  const ctorName = error.constructor?.name ?? ''
  if (
    ctorName === 'BlobPreconditionFailedError' ||
    ctorName === 'BlobNotFoundError' ||
    error.name === 'BlobPreconditionFailedError' ||
    error.name === 'BlobNotFoundError' ||
    /precondition failed|etag mismatch|requested blob does not exist/i.test(
      error.message
    )
  ) {
    return true
  }
  if (
    isCreateOnly &&
    /already exists|overwrite|precondition/i.test(error.message)
  ) {
    return true
  }
  return false
}

function dataResponse(
  data: NavData,
  source: DataSource,
  initialized: boolean,
  storage: 'local' | 'blob',
  etag: string | null = null
) {
  const headers: Record<string, string> = {
    ...NO_STORE_HEADERS,
    [DATA_SOURCE_HEADER]: source,
  }
  if (etag) {
    headers[DATA_ETAG_HEADER] = etag
  }
  return NextResponse.json(
    { ...data, initialized, storage, ...(etag ? { etag } : {}) },
    { headers }
  )
}

export async function GET(request: NextRequest) {
  if (!isAuthorizationValid(request.headers.get('Authorization'))) {
    return NextResponse.json({ error: '请先登录' }, { status: 401, headers: NO_STORE_HEADERS })
  }

  try {
    if (!isBlobConfigured()) {
      return dataResponse({ groups: DEFAULT_DATA }, 'disabled', false, 'local')
    }

    const result = await get(BLOB_KEY, {
      access: 'private',
      useCache: false,
      headers: { 'accept-encoding': 'identity' },
    })

    if (!result) {
      return dataResponse({ groups: DEFAULT_DATA }, 'missing', false, 'blob')
    }
    if (result.statusCode !== 200) {
      throw new Error(`Unexpected Blob response: ${result.statusCode}`)
    }

    const response = new Response(result.stream)
    const rawText = await response.text()
    const recovered = salvageNavData(JSON.parse(rawText))
    if (!recovered) {
      throw new Error('Stored Blob payload is unrecoverable')
    }
    const etag =
      (await resolveStrongBlobEtag(result, BLOB_KEY)) || computeFallbackEtag(rawText)
    return dataResponse({ groups: recovered.groups }, 'stored', true, 'blob', etag)
  } catch (error) {
    console.error('Error reading from Blob:', error)
    return NextResponse.json(
      { error: '读取云端数据失败' },
      { status: 503, headers: NO_STORE_HEADERS }
    )
  }
}

export async function POST(request: NextRequest) {
  if (!isAuthorizationValid(request.headers.get('Authorization'))) {
    return NextResponse.json({ error: '请先登录' }, { status: 401, headers: NO_STORE_HEADERS })
  }

  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return NextResponse.json(
      { success: false, error: '数据格式不对' },
      { status: 400, headers: NO_STORE_HEADERS }
    )
  }

  const parsed = navDataSchema.safeParse(rawBody)
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: '数据格式不对' },
      { status: 400, headers: NO_STORE_HEADERS }
    )
  }

  if (!isBlobConfigured()) {
    return NextResponse.json(
      { success: true, local: true, message: 'Blob not configured' },
      { headers: NO_STORE_HEADERS }
    )
  }

  const ifMatch = request.headers.get('If-Match')?.trim() || ''
  const ifNoneMatch = request.headers.get('If-None-Match')?.trim() || ''
  const isCreateOnly = !ifMatch && ifNoneMatch === '*'

  if (!ifMatch && !isCreateOnly) {
    return NextResponse.json(
      { success: false, error: '缺少云端版本校验，请刷新重试' },
      { status: 428, headers: NO_STORE_HEADERS }
    )
  }
  if (ifMatch === '*') {
    return NextResponse.json(
      { success: false, error: '不支持无条件覆盖云端数据' },
      { status: 400, headers: NO_STORE_HEADERS }
    )
  }

  try {
    let effectiveIfMatch: string | undefined = isCreateOnly ? undefined : ifMatch

    if (!isCreateOnly && ifMatch.startsWith(FALLBACK_ETAG_PREFIX)) {
      const current = await get(BLOB_KEY, {
        access: 'private',
        useCache: false,
        headers: { 'accept-encoding': 'identity' },
      })
      if (!current) {
        return NextResponse.json(
          { success: false, conflict: true, error: '云端已有新修改' },
          { status: 412, headers: NO_STORE_HEADERS }
        )
      }
      if (current.statusCode !== 200) {
        throw new Error(`Unexpected Blob response: ${current.statusCode}`)
      }
      const currentRaw = await new Response(current.stream).text()
      if (computeFallbackEtag(currentRaw) !== ifMatch) {
        return NextResponse.json(
          { success: false, conflict: true, error: '云端已有新修改' },
          { status: 412, headers: NO_STORE_HEADERS }
        )
      }
      // Upgrade to the real Blob ETag when available; never pass synthetic "sha256:..." to Vercel Blob x-if-match
      effectiveIfMatch = (await resolveStrongBlobEtag(current, BLOB_KEY)) ?? undefined
    } else if (!isCreateOnly && isWeakEtag(ifMatch)) {
      const strongCurrentEtag = await resolveEtagViaHead(BLOB_KEY)
      const normalizedWeak = ifMatch.replace(/^W\//i, '')
      if (
        !strongCurrentEtag ||
        (strongCurrentEtag !== ifMatch && strongCurrentEtag !== normalizedWeak)
      ) {
        return NextResponse.json(
          { success: false, conflict: true, error: '云端已有新修改' },
          { status: 412, headers: NO_STORE_HEADERS }
        )
      }
      effectiveIfMatch = strongCurrentEtag
    }

    const serialized = JSON.stringify(parsed.data)
    const result = await put(
      BLOB_KEY,
      serialized,
      isCreateOnly
        ? {
            access: 'private',
            addRandomSuffix: false,
            allowOverwrite: false,
          }
        : {
            access: 'private',
            addRandomSuffix: false,
            allowOverwrite: true,
            ...(effectiveIfMatch ? { ifMatch: effectiveIfMatch } : {}),
          }
    )
    const rawPutEtag = result.etag?.trim() || ''
    const nextEtag =
      (rawPutEtag && !isWeakEtag(rawPutEtag) ? rawPutEtag : null) ||
      (await resolveEtagViaHead(result.url || BLOB_KEY)) ||
      computeFallbackEtag(serialized)

    return NextResponse.json(
      { success: true, url: result.url, etag: nextEtag },
      { headers: { ...NO_STORE_HEADERS, [DATA_ETAG_HEADER]: nextEtag } }
    )
  } catch (error) {
    if (isConditionalWriteConflict(error, isCreateOnly)) {
      return NextResponse.json(
        { success: false, conflict: true, error: '云端已有新修改' },
        { status: 412, headers: NO_STORE_HEADERS }
      )
    }
    console.error('Error writing to Blob:', error)
    return NextResponse.json(
      { success: false, error: '云端保存失败' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}
