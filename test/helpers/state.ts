// 测试用的共享假数据：假数据库里的文件表、假桶里的对象
export type FakeFile = { id: string; name: string; mime: string; size: number; created_at: string; password: string | null };

export const state = {
  adminPasswordHash: null as string | null,
  config: new Map<string, string>(), // site_config 里除 admin_password 外的键（如 debrid_provider / debrid_token）
  files: new Map<string, FakeFile>(),
  inserted: [] as { id: string; name: string; mime: string; size: number }[],
  dbDeleted: [] as string[],
  bucket: new Map<string, Uint8Array>(),
  bucketDeleted: [] as string[],
  // 模拟数据库异常：接下来 N 次查询卡死不返回 / 直接抛错；已创建的假 SQL 客户端数
  hangNextQuery: 0,
  failNextQuery: 0,
  sqlClients: 0,
};
