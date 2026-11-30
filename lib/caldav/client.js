/**
 * lib/caldav/client.js — Read-only CalDAV client wrapper.
 *
 * Uses tsdav for calendar discovery. DingTalk's CalDAV server rejects tsdav's
 * default object queries (404), so object fetch uses a raw calendar-query REPORT
 * with an explicit time range — verified against calendar.dingtalk.com.
 *
 * Never writes to the remote calendar. Credentials come from config/env only.
 */

import sax from 'sax';
import { createDAVClient } from 'tsdav';
import config from '@/lib/config';

/**
 * CalDAV connection settings are passed as an explicit snapshot object
 * ({ url, username, password, calendarUrl }) resolved from live settings.
 * The mutable global config is only a legacy fallback for redaction.
 */

/** Default sync window: 1 year back, 1 year forward. */
const DEFAULT_RANGE_DAYS_BACK = 365;
const DEFAULT_RANGE_DAYS_FORWARD = 365;

function redactError(error, caldav = config) {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(caldav.password || '___', '[redacted]')
    .replace(caldav.username || '___', '[redacted]');
}

function authHeader(caldav) {
  const token = Buffer.from(`${caldav.username}:${caldav.password}`).toString(
    'base64',
  );
  return `Basic ${token}`;
}

function toCalDavUtcStamp(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${y}${m}${d}T${hh}${mm}${ss}Z`;
}

function absoluteHref(href, caldavUrl) {
  if (!href) return '';
  if (/^https?:\/\//i.test(href)) return href;
  const base = new URL(caldavUrl);
  return new URL(href, `${base.origin}/`).toString();
}

/**
 * @param {{ url: string, username: string, password: string }} caldav
 * @param {AbortSignal} [signal]
 */
export async function createCaldavClient(caldav, signal) {
  const serverUrl = String(caldav.url || '').replace(/\/?$/, '/');
  const client = await createDAVClient({
    serverUrl,
    credentials: {
      username: caldav.username,
      password: caldav.password,
    },
    authMethod: 'Basic',
    defaultAccountType: 'caldav',
    fetchOptions: {
      signal,
    },
  });
  return client;
}

/**
 * Discover readable calendars, or use the collection URL override.
 * @param {{ url: string, username: string, calendarUrl?: string }} caldav
 * @param {Awaited<ReturnType<typeof createCaldavClient>>} client
 */
export async function listCalendars(caldav, client) {
  const override = String(caldav.calendarUrl || '').trim();
  if (override) {
    return [
      {
        url: override.endsWith('/') ? override : `${override}/`,
        displayName: 'DingTalk',
        ctag: undefined,
        syncToken: undefined,
      },
    ];
  }

  try {
    const calendars = await client.fetchCalendars();
    return (calendars || [])
      .filter((cal) => cal?.url)
      .map((cal) => ({
        url: cal.url,
        displayName: cal.displayName || cal.url,
        ctag: cal.ctag != null ? String(cal.ctag) : undefined,
        syncToken: cal.syncToken != null ? String(cal.syncToken) : undefined,
      }));
  } catch (error) {
    const username = caldav.username;
    if (username) {
      const base = String(caldav.url || '').replace(/\/?$/, '/');
      const fallbackUrl = `${base}${username}/primary/`;
      return [
        {
          url: fallbackUrl,
          displayName: 'DingTalk Primary',
          ctag: undefined,
          syncToken: undefined,
        },
      ];
    }
    throw new Error(`CalDAV discovery failed: ${redactError(error, caldav)}`);
  }
}

/**
 * Parse a CalDAV multistatus REPORT body into { href, etag, data } objects.
 * @param {string} xml
 * @param {string} caldavUrl base URL for resolving relative hrefs
 */
export function parseCalendarQueryResponse(xml, caldavUrl) {
  const parser = sax.parser(true, { xmlns: true, strictEntities: true });
  parser.onerror = (error) => { throw error; };
  const stack = [];
  const objects = [];
  let rootSeen = false;
  let entry;
  let field;
  let value = '';
  parser.onopentag = (tag) => {
    const dav = tag.uri === 'DAV:';
    if (stack.length === 0 && !(dav && tag.local === 'multistatus')) {
      throw new Error('Expected a DAV multistatus response');
    }
    if (stack.length === 0) {
      if (rootSeen) throw new Error('Unexpected second XML root');
      rootSeen = true;
    }
    if (stack.length === 1 && (!dav || !['response', 'responsedescription', 'sync-token'].includes(tag.local))) {
      throw new Error('Unrecognized DAV response element');
    }
    if (stack.length === 1 && tag.local === 'response') {
      entry = {};
    }
    stack.push(tag);
    if (!entry) return;
    const responseStatus = dav && tag.local === 'status' && stack.length === 3;
    if (responseStatus || (dav && ['href', 'getetag'].includes(tag.local)) ||
        (tag.uri === 'urn:ietf:params:xml:ns:caldav' && tag.local === 'calendar-data')) {
      field = tag;
      value = '';
    }
  };
  const append = (text) => { if (field) value += text; };
  parser.ontext = append;
  parser.oncdata = append;
  parser.onclosetag = () => {
    const tag = stack.pop();
    if (field === tag) {
      entry[tag.local] = value.trim();
      field = null;
    }
    if (stack.length === 1 && entry && tag.local === 'response') {
      // DingTalk includes per-resource 404s alongside live calendar objects.
      // Only the status directly on DAV:response describes the whole resource.
      if (entry.href && /^HTTP\/\d+(?:\.\d+)?\s+(?:404|410)\b/i.test(entry.status || '')) {
        entry = null;
        return;
      }
      if (entry.status && !/^HTTP\/\d+(?:\.\d+)?\s+2\d\d\b/i.test(entry.status)) {
        throw new Error('Unsuccessful resource in CalDAV REPORT');
      }
      const data = entry['calendar-data'];
      if (!entry.href || !data?.includes('BEGIN:VCALENDAR')) {
        throw new Error('Incomplete CalDAV object in REPORT');
      }
      objects.push({
        href: absoluteHref(entry.href, caldavUrl),
        etag: entry.getetag?.replace(/^"|"$/g, '') || null,
        data,
      });
      entry = null;
    }
  };
  parser.write(xml).close();
  if (!rootSeen) throw new Error('Missing DAV multistatus');
  return objects;
}

/**
 * Fetch calendar objects via calendar-query REPORT with a time range.
 * DingTalk requires this; unbounded fetchCalendarObjects often 404s or returns [].
 *
 * @param {{ url: string, username: string, password: string }} caldav
 * @param {Awaited<ReturnType<typeof createCaldavClient>>} _client unused (kept for API stability)
 * @param {{ url: string }} calendar
 * @param {{ start?: Date, end?: Date, signal?: AbortSignal }} [options]
 */
export async function fetchAllObjects(caldav, _client, calendar, options = {}) {
  const now = new Date();
  const start =
    options.start ||
    new Date(now.getTime() - DEFAULT_RANGE_DAYS_BACK * 24 * 60 * 60 * 1000);
  const end =
    options.end ||
    new Date(now.getTime() + DEFAULT_RANGE_DAYS_FORWARD * 24 * 60 * 60 * 1000);

  const body = `<?xml version="1.0" encoding="UTF-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${toCalDavUtcStamp(start)}" end="${toCalDavUtcStamp(end)}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;

  const url = calendar.url.endsWith('/') ? calendar.url : `${calendar.url}/`;
  const response = await fetch(url, {
    method: 'REPORT',
    headers: {
      Authorization: authHeader(caldav),
      Depth: '1',
      'Content-Type': 'application/xml; charset=utf-8',
    },
    body,
    signal: options.signal,
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `CalDAV calendar-query failed: ${response.status} ${response.statusText} for ${url}`,
    );
  }

  return parseCalendarQueryResponse(text, caldav.url);
}

/**
 * Incremental sync is unreliable on DingTalk; always return null so callers
 * fall back to time-ranged full fetch.
 */
export async function syncCollectionObjects() {
  return null;
}

export { redactError };
