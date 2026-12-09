/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Workspace packages expose TypeScript source (`main: ./src/index.ts`), so Next.js
  // must compile them. This keeps a single source of truth without a build step.
  transpilePackages: [
    '@payrata/shared',
    '@payrata/ui',
    '@payrata/payments',
    '@payrata/provider-adapters',
    '@payrata/security',
    '@payrata/config',
    '@payrata/database',
  ],
};

export default nextConfig;
