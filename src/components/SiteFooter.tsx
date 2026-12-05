// =============================================================================
// SiteFooter — small persistent footer carrying the legal links
// =============================================================================
// Rendered once in AppShell, so it appears on every page under the four-tab
// navigation. LoginPage sits outside the shell and links to /privacy itself.
//
// The privacy policy has to be reachable from anywhere on the site — both
// stores require a working link, and a policy nobody can find isn't one.
// =============================================================================

import { Link } from "react-router-dom";

export function SiteFooter() {
  return (
    <footer className="mt-12 border-t border-border/60 px-4 py-6 text-center text-[11px] text-muted-foreground">
      <nav className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1">
        <Link to="/privacy" className="underline-offset-2 hover:underline">
          Privacy policy
        </Link>
        <span aria-hidden="true">·</span>
        <Link to="/delete-account" className="underline-offset-2 hover:underline">
          Delete your account
        </Link>
        <span aria-hidden="true">·</span>
        <a
          href="mailto:support@tsarist-communist-russia-1h.co.uk"
          className="underline-offset-2 hover:underline"
        >
          Contact
        </a>
      </nav>
    </footer>
  );
}
