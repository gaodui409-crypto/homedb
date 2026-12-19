// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GET, POST } from '@/app/api/data/route'
import { CORRUPT_BACKUP_KEY, STORAGE_KEY, TOKEN_KEY } from './storage'
import { PENDING_SYNC_KEY } from './sync-policy'
import { useNavStore } from './use-nav-store'
import type { Group } from './types'

const syntheticBlob = vi.hoisted(() => ({
  raw: null as string | null,
  etagCounter: 0,
  etag: '',
  omitPutEtag: false,
  writes: [] as Array<{ groups: Group[]; etag: string }>,
}))

vi.mock('@vercel/blob', () => ({
  get: vi.fn(async () => {
    if (syntheticBlob.raw === null) return null
    return {
      statusCode: 200,
      stream: new Response(syntheticBlob.raw).body,
      blob: { etag: syntheticBlob.etag },
    }
  }),
  head: vi.fn(async () => {
    if (syntheticBlob.raw === null) {
      throw Object.assign(new Error('Blob not found'), { name: 'BlobNotFoundError' })
    }
    return {
      url: 'https://synthetic.invalid/nav-data.json',
      etag: syntheticBlob.omitPutEtag ? '' : syntheticBlob.etag,
    }
  }),
  put: vi.fn(
    async (
      _key: string,
      value: string,
      options?: { allowOverwrite?: boolean; ifMatch?: string }
    ) => {
      if (options?.ifMatch) {
        if (syntheticBlob.raw === null || syntheticBlob.etag !== options.ifMatch) {
          throw Object.assign(
            new Error('Vercel Blob: Precondition failed: ETag mismatch.'),
            { name: 'BlobPreconditionFailedError' }
          )
        }
      } else if (options?.allowOverwrite === false && syntheticBlob.raw !== null) {
        throw new Error('Vercel Blob: This blob already exists')
      }
      syntheticBlob.etagCounter += 1
      syntheticBlob.etag = `etag-v${syntheticBlob.etagCounter}`
      syntheticBlob.raw = value
      syntheticBlob.writes.push({
        groups: (JSON.parse(value) as { groups: Group[] }).groups,
        etag: syntheticBlob.etag,
      })
      return {
        url: 'https://synthetic.invalid/nav-data.json',
        etag: syntheticBlob.omitPutEtag ? undefined : syntheticBlob.etag,
      }
    }
  ),
}))

const sampleGroups: Group[] = [
  {
    id: 'g-vps',
    name: 'VPS',
    order: 0,
    color: '#3B82F6',
    bookmarks: [
      { id: 'b-1', name: 'VPS 01', url: 'https://vps01.example.com', order: 0 },
      { id: 'b-2', name: 'VPS 02', url: 'https://vps02.example.com', order: 1 },
      { id: 'b-3', name: 'VPS 03', url: 'https://vps03.example.com', order: 2 },
    ],
  },
  {
    id: 'g-ai',
    name: 'AI',
    order: 1,
    color: '#10B981',
    bookmarks: [
      { id: 'b-ai-1', name: 'Claude', url: 'https://claude.ai', order: 0 },
    ],
  },
]

function jsonResponse(
  body: unknown,
  headers: Record<string, string> = {},
  status = 200
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

describe('useNavStore', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ groups: sampleGroups }))
    syntheticBlob.omitPutEtag = false
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('maintains manual order without auto-reordering on clicks or pins, and avoids order collisions after deletions', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        { groups: sampleGroups, initialized: false, storage: 'local' },
        { 'X-Nav-Data-Source': 'disabled' }
      )
    )
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => useNavStore())
    await waitFor(() => expect(result.current.syncMode).toBe('local'))

    act(() => {
      for (let i = 0; i < 5; i += 1) {
        result.current.recordClick('b-3')
      }
      result.current.togglePinBookmark('g-vps', 'b-3')
    })

    const vpsBookmarks = result.current.groups[0].bookmarks
    expect(vpsBookmarks.map((b) => b.id)).toEqual(['b-1', 'b-2', 'b-3'])
    expect(vpsBookmarks[2].clicks).toBe(5)
    expect(vpsBookmarks[2].pinned).toBe(true)

    act(() => {
      result.current.deleteBookmark('g-vps', 'b-1')
      result.current.addBookmark('g-vps', 'VPS 04', 'https://vps04.example.com', 'builtin:server', '备用机')
    })

    const afterAdd = result.current.groups[0].bookmarks
    expect(afterAdd.map((b) => ({ name: b.name, order: b.order }))).toEqual([
      { name: 'VPS 02', order: 0 },
      { name: 'VPS 03', order: 1 },
      { name: 'VPS 04', order: 2 },
    ])
    expect(afterAdd[2].icon).toBe('builtin:server')
    expect(afterAdd[2].note).toBe('备用机')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(PENDING_SYNC_KEY)).toBeNull()
  })

  it('moves bookmarks across groups, supports snapshot restore, and imports/exports compatible JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse(
          { groups: sampleGroups, initialized: false, storage: 'local' },
          { 'X-Nav-Data-Source': 'disabled' }
        )
      )
    )

    const { result } = renderHook(() => useNavStore())
    await waitFor(() => expect(result.current.syncMode).toBe('local'))

    const snapshot = structuredClone(result.current.groups)

    act(() => {
      result.current.moveBookmark('g-vps', 'g-ai', 'b-2', 0)
    })

    expect(result.current.groups[0].bookmarks.map((b) => ({ id: b.id, order: b.order }))).toEqual([
      { id: 'b-1', order: 0 },
      { id: 'b-3', order: 1 },
    ])
    expect(result.current.groups[1].bookmarks.map((b) => ({ id: b.id, order: b.order }))).toEqual([
      { id: 'b-2', order: 0 },
      { id: 'b-ai-1', order: 1 },
    ])

    act(() => {
      result.current.restoreGroups(snapshot)
    })
    expect(result.current.groups[0].bookmarks.map((b) => b.id)).toEqual(['b-1', 'b-2', 'b-3'])

    // Surgical bookmark undo preserves concurrent additions!
    const deletedTarget = structuredClone(result.current.groups[0].bookmarks[1]) // b-2 at index 1
    act(() => {
      result.current.deleteBookmark('g-vps', 'b-2')
      result.current.addBookmark('g-vps', 'VPS 99', 'https://vps99.example.com')
      result.current.restoreBookmark('g-vps', deletedTarget, 1)
    })
    expect(result.current.groups[0].bookmarks.map((b) => ({ name: b.name, order: b.order }))).toEqual([
      { name: 'VPS 01', order: 0 },
      { name: 'VPS 02', order: 1 },
      { name: 'VPS 03', order: 2 },
      { name: 'VPS 99', order: 3 },
    ])

    act(() => {
      result.current.importData(
        {
          groups: [
            {
              id: 'g-ai',
              name: 'AI',
              bookmarks: [
                { id: 'b-ai-1', name: 'Claude', url: 'https://claude.ai' },
                { id: 'b-ai-2', name: 'ChatGPT', url: 'https://chatgpt.com', icon: 'builtin:cloud' },
              ],
            },
          ],
        },
        'merge'
      )
    })

    expect(result.current.groups[1].bookmarks.map((b) => ({ id: b.id, order: b.order }))).toEqual([
      { id: 'b-ai-1', order: 0 },
      { id: 'b-ai-2', order: 1 },
    ])
  })

  it('restores from stored cloud when local storage is corrupt, clears pending flag, and does not overwrite cloud on remount', async () => {
    localStorage.setItem(STORAGE_KEY, '{corrupted-json')
    localStorage.setItem(PENDING_SYNC_KEY, '1')

    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        jsonResponse(
          { groups: sampleGroups, initialized: true, storage: 'blob' },
          { 'X-Nav-Data-Source': 'stored' }
        )
      )
    )
    vi.stubGlobal('fetch', fetchMock)

    const { result, unmount } = renderHook(() => useNavStore())

    await waitFor(() => expect(result.current.syncMode).toBe('cloud'))
    expect(result.current.groups).toEqual(sampleGroups)
    expect(localStorage.getItem(CORRUPT_BACKUP_KEY)).toBe('{corrupted-json')
    expect(localStorage.getItem(PENDING_SYNC_KEY)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    unmount()

    // Second mount with newer cloud data must pull newer cloud data rather than uploading stale recovery
    const newerCloudGroups: Group[] = [
      ...sampleGroups,
      { id: 'g-new', name: 'New Device Group', order: 2, color: '#F59E0B', bookmarks: [] },
    ]
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        jsonResponse(
          { groups: newerCloudGroups, initialized: true, storage: 'blob' },
          { 'X-Nav-Data-Source': 'stored' }
        )
      )
    )

    const second = renderHook(() => useNavStore())
    await waitFor(() => expect(second.result.current.groups).toHaveLength(3))
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('never POSTs DEFAULT_DATA over cloud on a new device when initial GET fails or is slow during clicks/retries', async () => {
    localStorage.clear() // brand new device: status === 'missing'

    let resolveSecondGet!: (res: Response) => void
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'outage' }, {}, 503))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveSecondGet = resolve
          })
      )
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => useNavStore())
    await waitFor(() => expect(result.current.syncError).toBe('连不上云端，暂用本机数据'))

    // Dismissing toast must NOT clear persistent syncError
    act(() => {
      result.current.clearSyncError()
    })
    expect(result.current.syncNotice).toBeNull()
    expect(result.current.syncError).toBe('连不上云端，暂用本机数据')

    // User clicks a default card and clicks Retry -> must re-GET, NEVER POST DEFAULT_DATA!
    const defaultBookmarkId = result.current.groups[0]?.bookmarks[0]?.id
    act(() => {
      if (defaultBookmarkId) result.current.recordClick(defaultBookmarkId)
      result.current.retrySyncToCloud()
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]?.[1]?.method ?? 'GET').toBe('GET')

    await act(async () => {
      resolveSecondGet(
        jsonResponse(
          { groups: sampleGroups, initialized: true, storage: 'blob' },
          { 'X-Nav-Data-Source': 'stored' }
        )
      )
    })

    await waitFor(() => expect(result.current.syncMode).toBe('cloud'))
    expect(result.current.syncError).toBeNull()
    expect(result.current.groups).toEqual(sampleGroups)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('clears stale auth token and reports session expiry on 401 response', async () => {
    localStorage.setItem(TOKEN_KEY, 'expired-token')
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ error: '未授权' }, {}, 401))
    )

    const { result } = renderHook(() => useNavStore())
    await waitFor(() => expect(result.current.syncError).toBe('登录已过期，请刷新重登'))
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull()
    expect(result.current.syncNotice?.retryable).toBe(false)
  })

  it('keeps syncing true across chained cloud writes without premature reset', async () => {
    let resolveFirstPost!: (res: Response) => void
    let resolveSecondPost!: (res: Response) => void

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          { groups: sampleGroups, initialized: true, storage: 'blob' },
          { 'X-Nav-Data-Source': 'stored' }
        )
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveFirstPost = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveSecondPost = resolve
          })
      )
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => useNavStore())
    await waitFor(() => expect(result.current.syncMode).toBe('cloud'))

    act(() => {
      result.current.retrySyncToCloud()
    })
    await waitFor(() => expect(result.current.syncing).toBe(true))

    act(() => {
      result.current.retrySyncToCloud()
    })

    await act(async () => {
      resolveFirstPost(jsonResponse({ success: true }))
      await Promise.resolve()
    })

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    expect(result.current.syncing).toBe(true)

    await act(async () => {
      resolveSecondPost(jsonResponse({ success: true }))
    })
    await waitFor(() => expect(result.current.syncing).toBe(false))
    expect(localStorage.getItem(PENDING_SYNC_KEY)).toBeNull()
  })

  it('buffers early clicks before initial cloud fetch resolves and merges them onto newer cloud data instead of overwriting cloud', async () => {
    let resolveInitialGet!: (res: Response) => void
    const postedPayloads: Array<{ groups: Group[] }> = []

    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        postedPayloads.push(JSON.parse(String(init.body)) as { groups: Group[] })
        return Promise.resolve(jsonResponse({ success: true }))
      }
      return new Promise<Response>((resolve) => {
        resolveInitialGet = resolve
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => useNavStore())

    // User clicks immediately on a stale-but-valid cached PC before cloud GET finishes
    act(() => {
      result.current.recordClick('b-1')
      result.current.recordClick('b-1')
    })

    expect(result.current.groups[0].bookmarks[0].clicks).toBe(2)
    expect(localStorage.getItem(PENDING_SYNC_KEY)).toBeNull()
    expect(postedPayloads).toHaveLength(0)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    // Cloud has newer bookmark added from phone plus existing cloud clicks on b-1
    const cloudGroups: Group[] = [
      {
        ...sampleGroups[0],
        bookmarks: [
          { ...sampleGroups[0].bookmarks[0], clicks: 2 },
          sampleGroups[0].bookmarks[1],
          sampleGroups[0].bookmarks[2],
          {
            id: 'b-phone',
            name: 'Added on phone',
            url: 'https://phone.example.com',
            order: 3,
          },
        ],
      },
      sampleGroups[1],
    ]

    await act(async () => {
      resolveInitialGet(
        jsonResponse(
          { groups: cloudGroups, initialized: true, storage: 'blob' },
          { 'X-Nav-Data-Source': 'stored' }
        )
      )
    })

    await waitFor(() => expect(result.current.syncMode).toBe('cloud'))
    await waitFor(() => expect(postedPayloads).toHaveLength(1))

    // Phone bookmark must survive, and buffered +2 clicks must merge onto cloud's 2 -> 4
    expect(result.current.groups[0].bookmarks.map((b) => b.id)).toEqual([
      'b-1',
      'b-2',
      'b-3',
      'b-phone',
    ])
    expect(result.current.groups[0].bookmarks[0].clicks).toBe(4)

    expect(postedPayloads[0].groups[0].bookmarks.map((b) => b.id)).toEqual([
      'b-1',
      'b-2',
      'b-3',
      'b-phone',
    ])
    expect(postedPayloads[0].groups[0].bookmarks[0].clicks).toBe(4)
  })

  it('reports non-blocking notice and returns false when undo restore fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse(
          { groups: sampleGroups, initialized: false, storage: 'local' },
          { 'X-Nav-Data-Source': 'disabled' }
        )
      )
    )

    const { result } = renderHook(() => useNavStore())
    await waitFor(() => expect(result.current.syncMode).toBe('local'))

    const deletedBookmark = structuredClone(result.current.groups[0].bookmarks[0])
    let restoredBookmark = true
    let restoredGroup = true

    act(() => {
      result.current.deleteBookmark('g-vps', 'b-1')
      result.current.deleteGroup('g-vps')
      restoredBookmark = result.current.restoreBookmark('g-vps', deletedBookmark, 0)
    })

    expect(restoredBookmark).toBe(false)
    expect(result.current.syncNotice).toEqual({
      message: '没能恢复',
      retryable: false,
    })
    expect(result.current.syncError).toBeNull()

    act(() => {
      result.current.clearSyncError()
      restoredGroup = result.current.restoreGroup(sampleGroups[1], 0)
    })

    expect(restoredGroup).toBe(false)
    expect(result.current.syncNotice).toEqual({
      message: '没能恢复',
      retryable: false,
    })
  })

  it('buffers early group collapse and blocks entering admin mode until initial cloud fetch resolves', async () => {
    let resolveInitialGet!: (res: Response) => void
    const postedPayloads: Array<{ groups: Group[] }> = []

    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        postedPayloads.push(JSON.parse(String(init.body)) as { groups: Group[] })
        return Promise.resolve(jsonResponse({ success: true }))
      }
      return new Promise<Response>((resolve) => {
        resolveInitialGet = resolve
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => useNavStore())

    act(() => {
      result.current.toggleGroupCollapsed('g-vps')
      result.current.setAdminMode(true)
    })

    // Collapse updates UI immediately without marking pending upload; admin mode waits for handshake
    expect(result.current.groups[0].collapsed).toBe(true)
    expect(result.current.adminMode).toBe(false)
    expect(result.current.syncNotice).toEqual({
      message: '正在连接云端，请稍后再编辑',
      retryable: false,
    })
    expect(localStorage.getItem(PENDING_SYNC_KEY)).toBeNull()
    expect(postedPayloads).toHaveLength(0)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    const cloudGroups: Group[] = [
      {
        ...sampleGroups[0],
        bookmarks: [
          ...sampleGroups[0].bookmarks,
          {
            id: 'b-phone',
            name: 'Added on phone',
            url: 'https://phone.example.com',
            order: 3,
          },
        ],
      },
      sampleGroups[1],
    ]

    await act(async () => {
      resolveInitialGet(
        jsonResponse(
          { groups: cloudGroups, initialized: true, storage: 'blob' },
          { 'X-Nav-Data-Source': 'stored' }
        )
      )
    })

    await waitFor(() => expect(result.current.syncMode).toBe('cloud'))
    await waitFor(() => expect(postedPayloads).toHaveLength(1))

    // Cloud bookmark survives AND buffered collapse state is merged and persisted
    expect(result.current.groups[0].collapsed).toBe(true)
    expect(result.current.groups[0].bookmarks.map((b) => b.id)).toEqual([
      'b-1',
      'b-2',
      'b-3',
      'b-phone',
    ])
    expect(postedPayloads[0].groups[0].collapsed).toBe(true)
    expect(postedPayloads[0].groups[0].bookmarks.map((b) => b.id)).toEqual([
      'b-1',
      'b-2',
      'b-3',
      'b-phone',
    ])

    // Once handshake completes, admin mode unlocks normally
    act(() => {
      result.current.setAdminMode(true)
    })
    expect(result.current.adminMode).toBe(true)
  })

  it('HDB-001: stale page click or collapse merges onto newer cloud data via conditional ETag write instead of deleting remote bookmarks', async () => {
    localStorage.clear()
    syntheticBlob.etagCounter = 1
    syntheticBlob.etag = 'etag-v1'
    syntheticBlob.raw = JSON.stringify({
      groups: [
        {
          id: 'group',
          name: 'Synthetic group',
          order: 0,
          color: '#123456',
          bookmarks: [
            { id: 'original', name: 'Original', url: 'https://example.test/', order: 0 },
          ],
        },
      ],
    })
    syntheticBlob.writes = []

    vi.stubEnv('NAV_PASSWORD', '')
    vi.stubEnv('BLOB_READ_WRITE_TOKEN', 'synthetic-mock-token-no-network')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit = {}) => {
        const request = new Request('http://review.test/api/data', options)
        return options.method === 'POST'
          ? POST(request as never)
          : GET(request as never)
      })
    )

    const first = renderHook(() => useNavStore())
    await waitFor(() => expect(first.result.current.syncMode).toBe('cloud'))

    const second = renderHook(() => useNavStore())
    await waitFor(() => expect(second.result.current.syncMode).toBe('cloud'))

    act(() => {
      second.result.current.addBookmark(
        'group',
        'Added elsewhere',
        'https://new.example.test/'
      )
    })
    await waitFor(() => expect(syntheticBlob.writes).toHaveLength(1))
    const remoteId = syntheticBlob.writes[0].groups[0].bookmarks[1].id

    // Stale first page triggers recordClick and toggleGroupCollapsed
    act(() => {
      first.result.current.recordClick('original')
      first.result.current.toggleGroupCollapsed('group')
    })

    await waitFor(() => expect(syntheticBlob.writes).toHaveLength(2))

    const latestCloudGroup = (JSON.parse(syntheticBlob.raw!) as { groups: Group[] })
      .groups[0]
    expect(latestCloudGroup.bookmarks).toHaveLength(2)
    expect(latestCloudGroup.bookmarks.some((item) => item.id === remoteId)).toBe(true)
    expect(
      latestCloudGroup.bookmarks.find((item) => item.id === 'original')?.clicks
    ).toBe(1)
    expect(latestCloudGroup.collapsed).toBe(true)

    expect(first.result.current.groups[0].bookmarks).toHaveLength(2)
    expect(first.result.current.syncError).toBeNull()
  })

  it('HDB-001: structural edit conflict refuses to overwrite newer cloud data and notifies the user', async () => {
    localStorage.clear()
    syntheticBlob.etagCounter = 1
    syntheticBlob.etag = 'etag-v1'
    syntheticBlob.raw = JSON.stringify({
      groups: [
        {
          id: 'group',
          name: 'Synthetic group',
          order: 0,
          color: '#123456',
          bookmarks: [
            { id: 'original', name: 'Original', url: 'https://example.test/', order: 0 },
          ],
        },
      ],
    })
    syntheticBlob.writes = []

    vi.stubEnv('NAV_PASSWORD', '')
    vi.stubEnv('BLOB_READ_WRITE_TOKEN', 'synthetic-mock-token-no-network')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit = {}) => {
        const request = new Request('http://review.test/api/data', options)
        return options.method === 'POST'
          ? POST(request as never)
          : GET(request as never)
      })
    )

    const first = renderHook(() => useNavStore())
    await waitFor(() => expect(first.result.current.syncMode).toBe('cloud'))

    const second = renderHook(() => useNavStore())
    await waitFor(() => expect(second.result.current.syncMode).toBe('cloud'))

    act(() => {
      second.result.current.addBookmark(
        'group',
        'Remote bookmark',
        'https://remote.example.test/'
      )
    })
    await waitFor(() => expect(syntheticBlob.writes).toHaveLength(1))
    const remoteBookmarkId = syntheticBlob.writes[0].groups[0].bookmarks[1].id

    // Stale first page performs a structural edit
    act(() => {
      first.result.current.addBookmark(
        'group',
        'Conflicting local bookmark',
        'https://local.example.test/'
      )
    })

    await waitFor(() =>
      expect(first.result.current.syncError).toBe('云端已有新修改，请先导出备份再刷新')
    )
    expect(first.result.current.syncNotice).toEqual({
      message: '云端已有新修改，请先导出备份再刷新',
      retryable: false,
    })

    // Cloud retains second page's bookmark untouched; only 1 write succeeded
    expect(syntheticBlob.writes).toHaveLength(1)
    const cloudBookmarks = (JSON.parse(syntheticBlob.raw!) as { groups: Group[] })
      .groups[0].bookmarks
    expect(cloudBookmarks.map((b) => b.id)).toEqual(['original', remoteBookmarkId])

    // First page still keeps its local edit in memory so the user can export backup
    expect(
      first.result.current.groups[0].bookmarks.some(
        (b) => b.name === 'Conflicting local bookmark'
      )
    ).toBe(true)
  })

  it('automatically rebases structural edits when remote cloud only changed clicks or collapse state', async () => {
    localStorage.clear()
    syntheticBlob.etagCounter = 1
    syntheticBlob.etag = 'etag-v1'
    syntheticBlob.raw = JSON.stringify({
      groups: [
        {
          id: 'group',
          name: 'Tools',
          order: 0,
          color: '#3B82F6',
          bookmarks: [
            { id: 'original', name: 'Original', url: 'https://example.test/', order: 0, clicks: 1 },
          ],
        },
      ],
    })
    syntheticBlob.writes = []

    vi.stubEnv('NAV_PASSWORD', '')
    vi.stubEnv('BLOB_READ_WRITE_TOKEN', 'synthetic-mock-token-no-network')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit = {}) => {
        const request = new Request('http://review.test/api/data', options)
        return options.method === 'POST'
          ? POST(request as never)
          : GET(request as never)
      })
    )

    const pcTab = renderHook(() => useNavStore())
    await waitFor(() => expect(pcTab.result.current.syncMode).toBe('cloud'))

    const phoneTab = renderHook(() => useNavStore())
    await waitFor(() => expect(phoneTab.result.current.syncMode).toBe('cloud'))

    // Phone only clicks an existing bookmark -> cloud ETag advances to etag-v2 with no structural edit
    act(() => {
      phoneTab.result.current.recordClick('original')
      phoneTab.result.current.recordClick('original')
    })
    await waitFor(() => expect(syntheticBlob.writes).toHaveLength(1))

    // Stale PC tab adds two websites consecutively -> must auto-rebase without false 412 conflict
    act(() => {
      pcTab.result.current.addBookmark('group', 'AI模型检测', 'https://modeldial.com')
    })
    await waitFor(() => expect(syntheticBlob.writes).toHaveLength(2))

    act(() => {
      pcTab.result.current.addBookmark('group', '模型指纹检测', 'https://lm.ikale.io')
    })
    await waitFor(() => expect(syntheticBlob.writes).toHaveLength(3))

    expect(pcTab.result.current.syncError).toBeNull()
    expect(pcTab.result.current.syncNotice).toBeNull()

    const cloudBookmarks = (JSON.parse(syntheticBlob.raw!) as { groups: Group[] })
      .groups[0].bookmarks
    expect(cloudBookmarks.map((b) => b.name)).toEqual([
      'Original',
      'AI模型检测',
      '模型指纹检测',
    ])
    // Phone's +2 clicks survived alongside PC's 2 newly added bookmarks
    expect(cloudBookmarks[0].clicks).toBe(3)
  })

  it('allows adding two websites consecutively even when Blob put() omits etag and falls back to sha256', async () => {
    localStorage.clear()
    syntheticBlob.etagCounter = 1
    syntheticBlob.etag = 'etag-v1'
    syntheticBlob.omitPutEtag = true
    syntheticBlob.raw = JSON.stringify({
      groups: [
        {
          id: 'group',
          name: 'Tools',
          order: 0,
          color: '#3B82F6',
          bookmarks: [
            { id: 'original', name: 'Original', url: 'https://example.test/', order: 0 },
          ],
        },
      ],
    })
    syntheticBlob.writes = []

    vi.stubEnv('NAV_PASSWORD', '')
    vi.stubEnv('BLOB_READ_WRITE_TOKEN', 'synthetic-mock-token-no-network')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit = {}) => {
        const request = new Request('http://review.test/api/data', options)
        return options.method === 'POST'
          ? POST(request as never)
          : GET(request as never)
      })
    )

    const { result } = renderHook(() => useNavStore())
    await waitFor(() => expect(result.current.syncMode).toBe('cloud'))

    act(() => {
      result.current.addBookmark('group', 'AI模型检测', 'https://modeldial.com')
    })
    await waitFor(() => expect(syntheticBlob.writes).toHaveLength(1))

    act(() => {
      result.current.addBookmark('group', '模型指纹检测', 'https://lm.ikale.io')
    })
    await waitFor(() => expect(syntheticBlob.writes).toHaveLength(2))

    expect(result.current.syncError).toBeNull()
    const cloudBookmarks = (JSON.parse(syntheticBlob.raw!) as { groups: Group[] })
      .groups[0].bookmarks
    expect(cloudBookmarks.map((b) => b.name)).toEqual([
      'Original',
      'AI模型检测',
      '模型指纹检测',
    ])
  })
})
