import type { NextConfig } from "next";

const isStandalone =
  process.env.BUILD_STANDALONE === "true" ||
  process.env.NEXT_PRIVATE_STANDALONE === "true" ||
  process.platform === "linux" ||
  Boolean(process.env.CF_PAGES);

const nextConfig: NextConfig = {
  ...(isStandalone ? { output: "standalone" } : {}),
  reactStrictMode: true,
  eslint: {
    // Avoid blocking production builds on ESLint when run in isolated CI environments
    ignoreDuringBuilds: true,
  },
};

export default nextConfig;
