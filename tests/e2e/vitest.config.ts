import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    testTimeout: 240_000,
    hookTimeout: 30_000,
    // 全链路测试使用真实 socket，串行执行避免端口/计时干扰
    fileParallelism: false,
  },
});
