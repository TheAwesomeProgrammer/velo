import { fetch as tauriFetch } from "@tauri-apps/plugin-http";

/**
 * fetch implementation for tsdav (CalDAV).
 *
 * tsdav defaults to the webview fetch, which is subject to the app CSP
 * (connect-src only lists a few known API hosts) and to CORS, so requests to
 * arbitrary CalDAV servers (Radicale, Nextcloud, ...) are blocked and calendar
 * sync silently fails. Route DAV traffic through the Tauri HTTP plugin
 * (native reqwest, allowed for http(s)://* by the capability config).
 */
export const davFetch: typeof fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  tauriFetch(input, init)) as typeof fetch;
