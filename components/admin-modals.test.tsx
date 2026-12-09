// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_GROUPS } from '@/lib/nav-schema'
import { loadStoredGroups, STORAGE_KEY } from '@/lib/storage'
import { useNavStore } from '@/lib/use-nav-store'
import {
  BackgroundModal,
  BookmarkModal,
  GroupModal,
  ImportModeModal,
} from './admin-modals'
import type { Group } from '@/lib/types'

const groups: Group[] = [
  { id: 'g-1', name: '常用', order: 0, color: '#3B82F6', bookmarks: [] },
]

afterEach(cleanup)

describe('BookmarkModal', () => {
  it('suggests site name from URL on blur, accepts 500-char notes, and submits on Ctrl+Enter', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    const onClose = vi.fn()

    render(
      <BookmarkModal
        state={{ groupId: 'g-1' }}
        groups={groups}
        onSave={onSave}
        onClose={onClose}
      />
    )

    const urlInput = screen.getByLabelText('网址')
    const noteInput = screen.getByLabelText('备注（选填）')

    await user.type(urlInput, 'cloudflare.com')
    fireEvent.blur(urlInput)

    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('Cloudflare')

    const longNote = '内'.repeat(450)
    fireEvent.change(noteInput, { target: { value: longNote } })
    expect(screen.getByText('450/500')).toBeTruthy()

    fireEvent.keyDown(noteInput, { key: 'Enter', ctrlKey: true })

    expect(onSave).toHaveBeenCalledWith(
      'g-1',
      'Cloudflare',
      'https://cloudflare.com/',
      '',
      'g-1',
      longNote
    )
    expect(onClose).toHaveBeenCalled()
  })

  it('rejects whitespace-only names, validates invalid custom icon URLs, and closes on Escape', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    const onClose = vi.fn()

    render(
      <BookmarkModal
        state={{ groupId: 'g-1' }}
        groups={groups}
        onSave={onSave}
        onClose={onClose}
      />
    )

    await user.type(screen.getByLabelText('网址'), 'https://demo.example.com')
    await user.clear(screen.getByLabelText('名称'))
    await user.type(screen.getByLabelText('名称'), '   ')
    await user.click(screen.getByRole('button', { name: '添加' }))
    expect(screen.getByRole('alert').textContent).toContain('请填写名称')

    await user.clear(screen.getByLabelText('名称'))
    await user.type(screen.getByLabelText('名称'), 'Demo')
    await user.type(screen.getByLabelText('图标（选填）'), 'javascript:alert(1)')
    await user.click(screen.getByRole('button', { name: '添加' }))

    expect(screen.getByRole('alert').textContent).toContain('图标网址格式不对')
    expect(onSave).not.toHaveBeenCalled()

    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalled()
  })

  it('HDB-004: rejects Unicode URLs and custom icon URLs whose percent-encoded length exceeds 2048, preserving form state', async () => {
    localStorage.clear()
    localStorage.setItem('mininav_data', JSON.stringify({ groups }))
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ groups, initialized: false, storage: 'local' }),
          { status: 200, headers: { 'X-Nav-Data-Source': 'disabled' } }
        )
      )
    )

    try {
      const hook = renderHook(() => useNavStore())
      await waitFor(() => expect(hook.result.current.syncMode).toBe('local'))

      const rawUnicodeUrl = 'https://example.test/' + '字'.repeat(230)
      expect(rawUnicodeUrl.length).toBeLessThan(2048)

      const onClose = vi.fn()
      const onSave = vi.fn((groupId, name, url, icon, _newGroup, note) => {
        hook.result.current.addBookmark(groupId, name, url, icon, note)
      })

      const view = render(
        <BookmarkModal
          state={{ groupId: 'g-1' }}
          groups={hook.result.current.groups}
          onSave={onSave}
          onClose={onClose}
        />
      )

      const nameInput = screen.getByLabelText('名称') as HTMLInputElement
      const urlInput = screen.getByLabelText('网址') as HTMLInputElement
      const iconInput = screen.getByLabelText('图标（选填）') as HTMLInputElement

      fireEvent.change(nameInput, { target: { value: 'Unicode URL' } })
      fireEvent.change(urlInput, { target: { value: rawUnicodeUrl } })
      fireEvent.submit(view.container.querySelector('form')!)

      expect(onSave).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
      expect(screen.getByRole('alert').textContent).toContain('网址编码后过长')
      expect(urlInput.getAttribute('aria-invalid')).toBe('true')
      expect(nameInput.value).toBe('Unicode URL')
      expect(urlInput.value).toBe(rawUnicodeUrl)

      // Fix main URL, test overlong Unicode custom icon URL as well
      fireEvent.change(urlInput, { target: { value: 'https://example.test/ok' } })
      expect(urlInput.getAttribute('aria-invalid')).toBeNull()

      fireEvent.change(iconInput, { target: { value: rawUnicodeUrl } })
      fireEvent.submit(view.container.querySelector('form')!)

      expect(onSave).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
      expect(screen.getByRole('alert').textContent).toContain('图标网址编码后过长')
      expect(iconInput.getAttribute('aria-invalid')).toBe('true')

      // Clear icon and submit valid bookmark -> persists cleanly across reload
      fireEvent.change(iconInput, { target: { value: '' } })
      act(() => {
        fireEvent.submit(view.container.querySelector('form')!)
      })

      expect(onSave).toHaveBeenCalledTimes(1)
      const reloaded = loadStoredGroups()
      expect(reloaded.status).toBe('valid')
      expect(reloaded.groups[0].bookmarks.map((b) => b.name)).toContain('Unicode URL')
    } finally {
      vi.unstubAllGlobals()
      localStorage.clear()
    }
  })
})

describe('BackgroundModal, GroupModal, and ImportModeModal', () => {
  it('blocks unsafe wallpaper schemes and saves valid HTTPS wallpaper URLs', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    const onClose = vi.fn()

    render(
      <BackgroundModal
        current={{ type: 'none' }}
        onSave={onSave}
        onClose={onClose}
      />
    )

    const input = screen.getByLabelText('壁纸网址')
    await user.type(input, 'javascript:evil()')
    await user.click(screen.getByRole('button', { name: '应用' }))

    expect(screen.getByRole('alert').textContent).toContain('图片网址格式不对')
    expect(onSave).not.toHaveBeenCalled()

    await user.clear(input)
    await user.type(input, 'https://images.example.com/wall.jpg')
    await user.click(screen.getByRole('button', { name: '应用' }))

    expect(onSave).toHaveBeenCalledWith({
      type: 'image',
      value: 'https://images.example.com/wall.jpg',
    })
  })

  it('creates a group via Ctrl+Enter and dispatches import modes', async () => {
    const user = userEvent.setup()
    const onSaveGroup = vi.fn()
    const closeImport = vi.fn()
    const onImport = vi.fn().mockReturnValue({
      addedGroups: 1, addedBookmarks: 2, skippedGroups: 0, skippedBookmarks: 0,
    })

    render(<GroupModal state={{}} onSave={onSaveGroup} onClose={vi.fn()} />)
    const groupName = screen.getByLabelText('名称')
    await user.type(groupName, '开发文档')
    fireEvent.keyDown(groupName, { key: 'Enter', metaKey: true })
    expect(onSaveGroup).toHaveBeenCalledWith('开发文档', '#3B82F6')

    cleanup()
    render(<ImportModeModal fileName="mininav-export.json" onImport={onImport} onClose={closeImport} />)
    await user.click(screen.getByRole('button', { name: '合并保留' }))
    expect(onImport).toHaveBeenCalledWith('merge')
    expect(closeImport).toHaveBeenCalledOnce()
  })

  it.each([[1, 0], [0, 2]])('reports a fully skipped merge of %i groups and %i bookmarks', async (skippedGroups, skippedBookmarks) => {
    const user = userEvent.setup()
    const onImport = () => ({ addedGroups: 0, addedBookmarks: 0, skippedGroups, skippedBookmarks })
    render(<ImportModeModal fileName="backup.json" onImport={onImport} onClose={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: '合并保留' }))

    const feedback = screen.getByRole('status').textContent
    expect(feedback).toContain('已新增 0 个分组、0 条书签')
    expect(feedback).toContain(`因达到上限，${skippedGroups} 个分组、${skippedBookmarks} 条书签未导入`)
  })

  it('keeps the actual merge counts visible until dismissed and persists only the items that fit', async () => {
    const user = userEvent.setup()
    const existing = Array.from({ length: MAX_GROUPS - 1 }, (_, order) => ({
      ...groups[0], id: `existing-${order}`, order,
    }))
    const bookmark = {
      id: 'kept', name: 'Kept', url: 'https://example.test/', order: 0,
      pinned: true, clicks: 3, icon: 'builtin:server', note: '测试备注',
    }
    const backup = {
      groups: [
        { id: 'fits', name: 'Fits', collapsed: true, bookmarks: [bookmark] },
        { id: 'over', name: 'Over', bookmarks: [{ ...bookmark, id: 'skip-1' }, { ...bookmark, id: 'skip-2' }] },
      ],
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ groups: existing }))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ groups: [] }), {
      headers: { 'X-Nav-Data-Source': 'disabled' },
    })))

    try {
      const { result } = renderHook(() => useNavStore())
      await waitFor(() => expect(result.current.syncMode).toBe('local'))
      const onClose = vi.fn()
      render(
        <ImportModeModal
          fileName="backup.json"
          onImport={(mode) => result.current.importData(backup, mode)}
          onClose={onClose}
        />
      )

      await user.click(screen.getByRole('button', { name: '合并保留' }))

      const feedback = screen.getByRole('status').textContent
      expect(feedback).toContain('已新增 1 个分组、1 条书签')
      expect(feedback).toContain('因达到上限，1 个分组、2 条书签未导入')
      expect(onClose).not.toHaveBeenCalled()
      expect(screen.queryByRole('button', { name: '合并保留' })).toBeNull()
      const saved = loadStoredGroups()
      expect(saved.status).toBe('valid')
      expect(saved.groups).toHaveLength(MAX_GROUPS)
      expect(saved.groups.at(-1)).toMatchObject({ id: 'fits', collapsed: true, bookmarks: [bookmark] })

      await user.keyboard('{Enter}')
      expect(onClose).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
      localStorage.clear()
    }
  })
})
