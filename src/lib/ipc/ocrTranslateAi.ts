// 离线 OCR、划词/多源翻译与 AI 对话 IPC。

import { Channel } from '@tauri-apps/api/core';

import type { AiContext, ChatEvent, ChatRequest, EngineStatus, OcrJob, OcrPage, ProviderInfo, SiliconFlowProbeResult, TranslateProbeResult, TranslateRequest, TranslateResult } from '../types';
import { call } from './transport';

export const ocr = {
  /** 用 AI 把识字的图识别成表格（HTML）/ 公式（LaTeX + MathML） */
  structure: (jobId: string, kind: 'table' | 'formula', engine: 'local' | 'ai' = 'local') => call<string>('ocr_structure', { jobId, kind, engine }),
  /** 表格导出成 .xlsx（先问存哪），返回存好的路径；取消返回 null */
  exportXlsx: (rows: { text: string; header: boolean; rowSpan: number; colSpan: number }[][]) => call<string | null>('ocr_export_xlsx', { rows }),
  currentJob: () => call<OcrJob | null>('ocr_current_job'),
  rerun: (jobId: string, engine: string | null, upscale: boolean) =>
    call<void>('ocr_rerun', { jobId, engine, upscale }),
  saveText: (recordId: number, text: string) => call<void>('ocr_save_text', { recordId, text }),
  status: () => call<EngineStatus>('ocr_status'),
  /** 实测硅基流动 OCR 模型端到端视觉推理延迟 */
  siliconflowProbe: (model?: string, baseUrl?: string) =>
    call<SiliconFlowProbeResult>('ocr_siliconflow_probe', {
      model: model ?? null,
      baseUrl: baseUrl ?? null,
    }),
  /** 下载安装 PaddleOCR 引擎，进度看 `ocr-engine-download` 事件 */
  paddleInstall: () => call<void>('ocr_paddle_install'),
  paddleRemove: () => call<void>('ocr_paddle_remove'),
  /** 本地公式识别模型：下载（进度走 `ocr-latex-download`）/ 删掉 */
  latexInstall: () => call<void>('ocr_latex_install'),
  latexRemove: () => call<void>('ocr_latex_remove'),
  history: (query: { keyword?: string; offset: number; limit: number }) => call<OcrPage>('ocr_history', { query }),
  openRecord: (id: number) => call<void>('ocr_open_record', { id }),
  deleteRecord: (id: number) => call<void>('ocr_delete_record', { id }),
  /** 多选复制：全文按顺序拼起来 */
  copyMany: (ids: number[]) => call<void>('ocr_copy_many', { ids }),
  /** 拖出窗口松手：粘贴到松手的位置 */
  dropPaste: (ids: number[]) => call<void>('ocr_drop_paste', { ids }),
  fromClip: (id: number, translate = false) => call<void>('ocr_from_clip', { id, translate }),
};

export const translate = {
  text: (request: TranslateRequest) => call<TranslateResult>('translate_text', { request }),
  providers: () => call<ProviderInfo[]>('translate_providers'),
  /** 实测指定翻译源真实往返延迟（跳过限流等待与缓存） */
  probe: (provider: string) => call<TranslateProbeResult>('translate_probe', { provider }),
  /** 存 / 清掉某个翻译源要填的一项（密钥、应用 ID、区域……）；value 为 null = 清掉 */
  setField: (provider: string, field: string, value: string | null) => call<void>('translate_set_field', { provider, field, value }),
  detect: (text: string) => call<string>('translate_detect', { text }),
  popupText: () => call<string | null>('translate_popup_text'),
  /** 面板这会儿是不是输入翻译 */
  popupInput: () => call<boolean>('translate_popup_input'),
  /** 划词圆点的页面自己收到了点击（后端监听没认出来时） */
  buttonPressed: () => call<void>('selection_button_pressed'),
  /** 系统的语言（zh、en、ja……） */
  systemLanguage: () => call<string>('system_language'),
  /** 划词面板上方预留了多高（逻辑像素） */
  popupReserve: () => call<number>('translate_popup_reserve'),
  /** 设置页调面板外观时的预览：在主窗口旁边亮出真的面板 / 收起 */
  popupPreview: (show: boolean) => call<void>('translate_popup_preview', { show }),
};

// ───────────────────────── AI ─────────────────────────

export const ai = {
  /** 用户自己加进对话的图片（PNG / JPEG 的 data URL）放进内存图库，返回图库 id */
  attachImage: (data: string) => call<string>('ai_attach_image', { data }),
  /** 不要了的图从内存图库里放掉 */
  releaseImages: (ids: string[]) => call<void>('ai_release_images', { ids }),
  models: (providerId: string) => call<string[]>('ai_models', { providerId }),
  /** 开始一次回答；onEvent 收到一段段的回答，直到 done / error */
  chat: (request: ChatRequest, onEvent: (e: ChatEvent) => void) => {
    const channel = new Channel<ChatEvent>();
    channel.onmessage = onEvent;
    return call<void>('ai_chat', { request, onEvent: channel });
  },
  cancel: (id: string) => call<void>('ai_cancel', { id }),
  keys: () => call<Record<string, string>>('ai_keys'),
  setKey: (providerId: string, key: string | null) => call<void>('ai_set_key', { providerId, key }),
  open: (context: Omit<AiContext, 'seq'>) => call<void>('ai_open', { context: { ...context, seq: 0 } }),
  context: () => call<AiContext | null>('ai_context'),
};

