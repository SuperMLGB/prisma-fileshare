// 假 service.ts：把数据库和桶都指到本地假服务
export default {
  load: () => ({
    db: { url: "postgres://fake" },
    store: {
      url: process.env.FAKE_BUCKET_URL!,
      bucket: "uploads",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
    },
  }),
  port: () => 0,
};
