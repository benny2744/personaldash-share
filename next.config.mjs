import withSerwist from '@serwist/next';

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  async redirects() {
    return [{ source: '/chat-native', destination: '/chat', permanent: false }];
  },
  serverExternalPackages: ['chokidar', 'gray-matter', '@prisma/client', 'pdfjs-dist'],
  async rewrites() {
    if (process.env.PERSONALDASH_LAB_MODE === 'true') return [];
    return [
      {
        source: '/grafana/:path*',
        destination: 'http://grafana:3000/grafana/:path*',
      },
    ];
  },
  async headers() {
    return [
      {
        source: '/manifest.webmanifest',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'GET' },
        ],
      },
      {
        source: '/sw.js',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'GET' },
        ],
      },
      {
        source: '/icons/:path*',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'GET' },
        ],
      },
    ];
  },
};

// Serwist uses webpack, which conflicts with Turbopack (Next.js 16 default).
// In dev we skip it; in production we build with --webpack.
const isProd = process.env.NODE_ENV === 'production';

export default isProd && process.env.PERSONALDASH_LAB_MODE !== 'true'
  ? withSerwist({
      swSrc: 'sw/service-worker.js',
      swDest: 'public/sw.js',
      cacheOnNavigation: true,
      // Coming back online reconnects the chat; a page reload would drop its state.
      reloadOnOnline: false,
    })(nextConfig)
  : nextConfig;
