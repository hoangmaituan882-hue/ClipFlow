// 所有 Rust command 的类型安全封装。组件里禁止直接调 invoke（规格 01 §3）。
// 按领域拆分至 ./ipc/*，此文件保持兼容再导出（内部 transport 原语 `call`/`callRaw` 不对外暴露）。

export { AppError, reportError } from './ipc/transport';
export * from './ipc/capture';
export * from './ipc/clipboard';
export * from './ipc/ocrTranslateAi';
export * from './ipc/workspace';
export * from './ipc/screenRecord';
export * from './ipc/system';
