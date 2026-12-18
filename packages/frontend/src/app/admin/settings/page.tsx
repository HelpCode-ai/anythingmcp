'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * The old admin settings page. Everything it held (SMTP, footer links, the
 * SSRF allowlist) lives under Settings → Administration, which is in the menu;
 * this route only forwards saved links there, keeping their #anchor.
 */
export default function AdminSettingsRedirect() {
  const router = useRouter();
  useEffect(() => {
    router.replace(`/settings/admin${window.location.hash}`);
  }, [router]);
  return null;
}
