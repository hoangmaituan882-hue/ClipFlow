// 数据库数据走 TanStack Query（规格 01 §4.2：服务端状态不放 Zustand）。

import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { useEvent } from './events';
import { clipboard, library, notes, ocr } from './ipc';
import type { ClipQuery, NoteQuery, ShotQuery } from './types';

export function useClipItems(query: Omit<ClipQuery, 'cursor' | 'limit'>, limit = 50) {
  return useInfiniteQuery({
    queryKey: ['clips', query],
    queryFn: ({ pageParam }) => clipboard.query({ ...query, cursor: pageParam, limit }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    // 换筛选 / 搜索词时新结果到之前先留着上一次的，不然中间有一帧是空列表，卡片闪一下
    placeholderData: keepPreviousData,
  });
}

export function useShots(query: Omit<ShotQuery, 'cursor' | 'limit'>, limit = 60) {
  return useInfiniteQuery({
    queryKey: ['shots', query],
    queryFn: ({ pageParam }) => library.query({ ...query, cursor: pageParam, limit }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
  });
}

export function useOcrHistory(keyword: string, limit = 40) {
  return useInfiniteQuery({
    queryKey: ['ocr-history', keyword],
    queryFn: ({ pageParam }) => ocr.history({ keyword, offset: pageParam, limit }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.items.length, 0);
      return loaded < last.total ? loaded : undefined;
    },
  });
}

export function useNotes(query: NoteQuery = {}, enabled = true) {
  return useQuery({
    queryKey: ['notes', query],
    queryFn: () => notes.list(query),
    enabled,
    placeholderData: keepPreviousData,
  });
}

export function useNoteStats() {
  return useQuery({
    queryKey: ['notes-stats'],
    queryFn: () => notes.stats(),
  });
}

export function useNoteFolders(enabled = true) {
  return useQuery({
    queryKey: ['note-folders'],
    queryFn: () => notes.listFolders(),
    enabled,
  });
}

/**
 * 数据变化事件 → 让对应查询失效重拉。
 * `isActive`：这个窗口现在有没有人看。窗口隐藏（`document.hidden`）或非活跃时所有查询只标脏不立即重拉，
 * 避免后台常驻窗口在用户日常复制/截图/改便签时引发跨窗 IPC 风暴；窗口恢复可见时自动补拉全部过期活跃查询。
 */
export function useLiveInvalidation(isActive: () => boolean = () => true) {
  const qc = useQueryClient();
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const refetchType = () => (!document.hidden && isActiveRef.current() ? 'active' : 'none');

  useEvent('clipboard-changed', () => {
    const rt = refetchType();
    void qc.invalidateQueries({ queryKey: ['clips'], refetchType: rt });
    void qc.invalidateQueries({ queryKey: ['clip-stats'], refetchType: rt });
    void qc.invalidateQueries({ queryKey: ['clip-groups'], refetchType: rt });
  });
  useEvent('library-changed', () => {
    void qc.invalidateQueries({ queryKey: ['shots'], refetchType: refetchType() });
  });
  useEvent('ocr-history-changed', () => {
    void qc.invalidateQueries({ queryKey: ['ocr-history'], refetchType: refetchType() });
  });
  useEvent('notes-changed', () => {
    const rt = refetchType();
    void qc.invalidateQueries({ queryKey: ['notes'], refetchType: rt });
    void qc.invalidateQueries({ queryKey: ['notes-stats'], refetchType: rt });
    void qc.invalidateQueries({ queryKey: ['note-folders'], refetchType: rt });
  });

  useEffect(() => {
    const onVis = () => {
      if (!document.hidden && isActiveRef.current()) {
        void qc.refetchQueries({ stale: true, type: 'active' });
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [qc]);
}
