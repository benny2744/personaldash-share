/**
 * app/layout.js — Root layout with sidebar + header shell.
 * Wraps all pages with the persistent navigation and top bar.
 */

import './globals.css';
import Sidebar from '@/components/layout/Sidebar';
import Header from '@/components/layout/Header';
import AppShell from '@/components/layout/AppShell';
import { MobileNavProvider } from '@/components/layout/MobileNavContext';
import OfflineBanner from '@/components/layout/OfflineBanner';
import PushPermissionPrompt from '@/components/layout/PushPermissionPrompt';
import { LAB_MODE } from '@/lib/labMode';
import { connection } from 'next/server';

export const metadata = {
  title: process.env.APP_NAME || 'WorkDash',
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
  title: process.env.APP_NAME || 'WorkDash',
  },
};

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  interactiveWidget: 'resizes-content',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#0053dc' },
    { media: '(prefers-color-scheme: dark)', color: '#0a0a0a' },
  ],
};

export default async function RootLayout({ children }) {
  if (LAB_MODE) await connection();
  return (
    <html lang="en">
      <head>
        <link rel="apple-touch-icon" href="/icons/icon-192x192.png" />
      </head>
      <body className="bg-[var(--background)] text-[var(--foreground)] min-h-screen">
        <MobileNavProvider>
          <AppShell>
            <Sidebar labMode={LAB_MODE} />
            <div className="app-main">
              <Header labMode={LAB_MODE} />
              <div className="app-content animate-fade-in">
                {children}
              </div>
            </div>
          </AppShell>
        </MobileNavProvider>
        <OfflineBanner />
        {!LAB_MODE && <PushPermissionPrompt />}
      </body>
    </html>
  );
}
