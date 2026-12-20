// 测试专用 preload：让真实 server.ts 在本地跑起来。
// 运行时插件拦不了 "bun" 内置模块，所以这里在加载阶段把 server.ts 的 SQL 导入换成假的，
// 同时把 service.ts 换成指向本地假数据库/假桶的版本。
import { plugin } from "bun";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const fakeBunUrl = pathToFileURL(resolve(import.meta.dir, "fake-bun.ts")).href;

plugin({
  name: "fileshare-test-mocks",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]server\.ts$/ }, (args) => {
      let src = readFileSync(args.path, "utf8");
      const before = src;
      src = src.replace('import { SQL } from "bun";', `import { SQL } from ${JSON.stringify(fakeBunUrl)};`);
      if (src === before) throw new Error("preload: 没找到 server.ts 里的 bun SQL 导入语句");
      return { contents: src, loader: "ts" };
    });
    build.onLoad({ filter: /[\\/]src[\\/]service\.ts$/ }, () => ({
      contents: `export default {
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
      };`,
      loader: "ts",
    }));
  },
});
