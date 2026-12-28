import {
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  isRouteErrorResponse,
} from 'react-router';
import { useEffect } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTheme } from 'next-themes';
import type { Route } from './+types/root';
import { Button } from '@/components/ui/button';
import { LogoIcon } from '@/components/ui/logo';
import { isTabUserChanged, isTabWorkspaceUnavailable } from '@/lib/tab-workspace';
import { Toaster } from '@/components/ui/sonner';
import { ThemeProvider } from '@/components/theme-provider';
import { NavigationProgress } from '@/components/ui/navigation-progress';
import { AppLoadingOverlay } from '@/components/app-loading-overlay';
import { MarketingAttributionTracker } from '@/components/marketing-attribution-tracker';
import {
  reportClientError,
  scheduleClientErrorReload,
} from '@/lib/client-error-reporting';

// Import global styles
import './styles/globals.css';

export const links: Route.LinksFunction = () => [
  // Favicons
  { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' },
  { rel: 'icon', href: '/favicon.ico', sizes: '48x48' },
  { rel: 'icon', href: '/favicon-16x16.png', type: 'image/png', sizes: '16x16' },
  { rel: 'icon', href: '/favicon-32x32.png', type: 'image/png', sizes: '32x32' },
  { rel: 'apple-touch-icon', href: '/apple-touch-icon.png', sizes: '180x180' },
  { rel: 'manifest', href: '/site.webmanifest' },
  // Fonts
  { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
  {
    rel: 'preconnect',
    href: 'https://fonts.gstatic.com',
    crossOrigin: 'anonymous',
  },
  {
    rel: 'stylesheet',
    href: 'https://fonts.googleapis.com/css2?family=Figtree:ital,wght@0,300..900;1,300..900&family=Geist+Mono:wght@100..900&family=Source+Serif+4:ital,opsz,wght@0,8..60,200..900;1,8..60,200..900&display=swap',
  },
];

const THEME_COLORS = {
  light: '#ffffff',
  dark: '#09090b',
} as const;
const SUPPORT_EMAIL = 'support@camelai.com';

function ThemeColorSync() {
  const { resolvedTheme } = useTheme();

  useEffect(() => {
    if (resolvedTheme !== 'light' && resolvedTheme !== 'dark') {
      return;
    }

    const color = THEME_COLORS[resolvedTheme];
    const metas = Array.from(
      document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'),
    );

    if (metas.length === 0) {
      const meta = document.createElement('meta');
      meta.name = 'theme-color';
      meta.content = color;
      document.head.appendChild(meta);
      return;
    }

    for (const meta of metas) {
      meta.content = color;
      meta.removeAttribute('media');
    }
  }, [resolvedTheme]);

  return null;
}

export function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, viewport-fit=cover"
        />
        {/* Prevent FOUC in dev: hide body until CSS loads, then CSS reveals it */}
        {import.meta.env.DEV && (
          <style dangerouslySetInnerHTML={{ __html: `body{opacity:0}` }} />
        )}
        <Meta />
        <Links />
      </head>
      <body className="font-sans antialiased">
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
        >
          <ThemeColorSync />
          <MarketingAttributionTracker />
          <NavigationProgress />
          {children}
          <Toaster />
          <AppLoadingOverlay />
        </ThemeProvider>
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function Root() {
  return <Outlet />;
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  let message = 'This page couldn’t load';
  let details = 'Reload the page to try again. If the problem continues, contact support.';
  let stack: string | undefined;
  const statusCode = isRouteErrorResponse(error) ? error.status : undefined;

  // A write from a tab whose workspace was archived or lost access (often in
  // another tab): the server refused it rather than retarget it.
  const tabWorkspaceUnavailable = isTabWorkspaceUnavailable(error);
  const tabUserChanged = isTabUserChanged(error);
  if (tabUserChanged) {
    message = 'Signed in to another account';
    details = 'You signed in to a different account in another tab. Your change wasn’t saved. Reload to continue.';
  } else if (tabWorkspaceUnavailable) {
    message = 'Workspace unavailable';
    details =
      'It may have been archived, or your access changed. Your change wasn’t saved. Reload to continue in a workspace you can use.';
  } else if (isRouteErrorResponse(error)) {
    message = error.status === 404 ? '404' : message;
    details =
      error.status === 404
        ? 'The requested page could not be found.'
        : details;
  } else if (import.meta.env.DEV && error && error instanceof Error) {
    details = error.message;
    stack = error.stack;
  }

  useEffect(() => {
    if (statusCode && statusCode < 500) return;
    reportClientError({
      source: 'react_error_boundary',
      error,
      routeId: 'root',
      statusCode,
    });
    // Only a missing asset can self-heal with a reload. A route or render
    // error says nothing about the outcome of an in-flight message.
    scheduleClientErrorReload({ error, statusCode });
  }, [error, statusCode]);

  return (
    <main className="flex min-h-dvh items-center justify-center p-6">
      <div className="w-full max-w-sm text-center">
        <LogoIcon className="mx-auto mb-4 size-8" />
        <div role="alert">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">{message}</h1>
          <p className="mt-2 text-balance text-sm text-muted-foreground">{details}</p>
        </div>
        {statusCode !== 404 && (
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <Button
              type="button"
              size="lg"
              onClick={() => window.location.reload()}
            >
              <RefreshCw aria-hidden="true" />
              Reload
            </Button>
            {!tabWorkspaceUnavailable && !tabUserChanged && (
              <Button variant="outline" size="lg" asChild>
                <a href={`mailto:${SUPPORT_EMAIL}`}>Email support</a>
              </Button>
            )}
          </div>
        )}
        {stack && (
          <pre className="mt-4 w-full overflow-auto rounded bg-muted p-4 text-left text-sm">
            <code>{stack}</code>
          </pre>
        )}
      </div>
    </main>
  );
}

export function meta(): Route.MetaDescriptors {
  return [
    { title: 'camelAI' },
    { name: 'description', content: 'AI Chat Platform' },
    // PWA / iOS
    { name: 'apple-mobile-web-app-capable', content: 'yes' },
    { name: 'apple-mobile-web-app-title', content: 'camelAI' },
    { name: 'apple-mobile-web-app-status-bar-style', content: 'black-translucent' },
    { name: 'mobile-web-app-capable', content: 'yes' },
    { name: 'theme-color', content: '#ffffff', media: '(prefers-color-scheme: light)' },
    { name: 'theme-color', content: '#09090b', media: '(prefers-color-scheme: dark)' },
  ];
}
