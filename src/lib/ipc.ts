// 所有 Rust command 的类型安全封装（按领域拆分至 ./ipc/*，此文件保持兼容再导出）。

export * from './ipc/transport';
export * from './ipc/capture';
export * from './ipc/clipboard';
export * from './ipc/ocrTranslateAi';
export * from './ipc/workspace';
export * from './ipc/screenRecord';
export * from './ipc/system';
