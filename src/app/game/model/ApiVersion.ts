// API version of this client, stated with every websocket message (`api`) and REST request (header) to the GHS server.
// A semantic version like the app's own, kept apart from package.json: it changes only when the API does, and then to the
// version of the app release that ships the change, so every API version names a release (and its pinned address,
// like v1-4-0.gloomhaven-secretariat.de). The server compares it.
export const API_VERSION = '1.4.0';

// request header with the client's API version, response header with the server's
export const API_HEADER = 'X-GHS-API';
// response header with the oldest API version the server accepts
export const API_MIN_HEADER = 'X-GHS-Min-API';

// close code of a websocket the server refused as too old
export const UPGRADE_REQUIRED_CLOSE_CODE = 4426;
// error reason of a websocket message or REST body the server refused as too old
export const UPGRADE_REQUIRED_REASON = 'upgrade-required';

// the server refused this client as too old, versions as far as the server sent them
export type UpgradeRequired = {
  apiVersion?: string;
  minApiVersion?: string;
  serverVersion?: string;
  message?: string;
};
