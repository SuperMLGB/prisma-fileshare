// 测试用的共享假数据：假数据库里的文件表、假桶里的对象
export type FakeFile = { id: string; name: string; mime: string; size: number; created_at: string; password: string | null };

export const state = {
  adminPasswordHash: null as string | null,
  files: new Map<string, FakeFile>(),
  inserted: [] as { id: string; name: string; mime: string; size: number }[],
  dbDeleted: [] as string[],
  bucket: new Map<string, Uint8Array>(),
  bucketDeleted: [] as string[],
};
