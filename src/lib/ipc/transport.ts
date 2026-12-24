// Tauri IPC 底层调用封装与结构化错误转换。

import { invoke } from '@tauri-apps/api/core';

/** Rust 侧 AppError 的结构化形态。 */
export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

function normalize(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err && typeof err === 'object' && 'message' in err) {
    const e = err as { code?: string; message: string };
    return new AppError(e.code ?? 'error', e.message);
  }
  return new AppError('error', String(err));
}

export async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    throw normalize(err);
  }
}

/** 二进制请求：元数据走 x-meta 头（纯 ASCII JSON），正文是原始字节。 */
export async function callRaw<T>(cmd: string, meta: unknown, body: Uint8Array): Promise<T> {
  try {
    return await invoke<T>(cmd, body, { headers: { 'x-meta': JSON.stringify(meta) } });
  } catch (err) {
    throw normalize(err);
  }
}

/** 前端异常写进 Rust 日志（隐藏窗口里的异常界面上看不见）。永不抛出。 */
export function reportError(scope: string, error: unknown): void {
  const message = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  invoke('report_error', { scope, message }).catch(() => undefined);
}

