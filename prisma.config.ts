import { defineConfig as composer } from "@prisma/composer/config";
import { nodeBuild } from "@prisma/composer/node/control";
import { prismaCloud, prismaState } from "@prisma/composer-prisma-cloud/control";
import { definePrismaConfig } from "prisma/config";

export default definePrismaConfig({
  composer: composer({
    entry: "./module.ts",
    // 新加坡区域（首次部署创建项目时生效，之后项目固定在创建时的区域）
    extensions: [prismaCloud({ region: "ap-southeast-1" }), nodeBuild()],
    state: prismaState(),
  }),
});
