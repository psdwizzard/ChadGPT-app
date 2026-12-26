import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import {
  discoverOAuthServerInfo, exchangeAuthorization, refreshAuthorization, registerClient, startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type { AuthorizationServerMetadata, OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { ModuleContext } from '../../core/contract';

export const RELAY = new URL('https://mcp.fal.ai/mcp-relay');
const SCOPE = 'openid profile email offline_access';

// Keep the registration and its issuer with the rotating token, never in the story.
export type Credentials = {
  metadata: AuthorizationServerMetadata;
  clientInformation: OAuthClientInformationMixed;
  tokens: OAuthTokens;
  expiresAt?: number;
};

function oauthFetch(signal: AbortSignal) {
  return (url: string | URL, init?: RequestInit) => {
    const origin = new URL(url).origin;
    if (origin !== RELAY.origin && origin !== 'https://authkit.fal.ai') throw new Error('Unexpected sign-in page.');
    return fetch(url, { ...init, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
  };
}

function expiry(tokens: OAuthTokens) {
  return tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000;
}

export async function refresh(saved: Credentials, refreshToken: string, signal: AbortSignal): Promise<Credentials> {
  const { metadata, clientInformation } = saved;
  const tokens = await refreshAuthorization(metadata.issuer, {
    metadata, clientInformation, refreshToken, resource: RELAY, fetchFn: oauthFetch(signal),
  });
  return { metadata, clientInformation, tokens, expiresAt: expiry(tokens) };
}

export async function signIn(ctx: ModuleContext, lifetime: AbortSignal): Promise<Credentials> {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(5 * 60_000)]);
  const fetchFn = oauthFetch(signal);
  const { authorizationServerUrl, authorizationServerMetadata: metadata } = await discoverOAuthServerInfo(RELAY, { fetchFn });
  if (!metadata || metadata.issuer !== authorizationServerUrl) throw new Error('Could not find fal sign-in.');
  const state = randomBytes(32).toString('base64url');
  const server = createServer();
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Could not start sign-in.');
    const callback = new URL(`http://127.0.0.1:${address.port}/callback`);
    const clientInformation = await registerClient(authorizationServerUrl, {
      metadata, scope: SCOPE, fetchFn,
      clientMetadata: {
        client_name: 'ChadGPT', redirect_uris: [callback.href], token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      },
    });
    const { authorizationUrl, codeVerifier } = await startAuthorization(authorizationServerUrl, {
      metadata, clientInformation, redirectUrl: callback, scope: SCOPE, state, resource: RELAY,
    });
    if (![RELAY.origin, 'https://authkit.fal.ai'].includes(authorizationUrl.origin)) throw new Error('Unexpected sign-in page.');
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    server.on('request', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      const url = URL.parse(req.url ?? '', callback);
      if (req.method !== 'GET' || req.headers.host !== callback.host || url?.origin !== callback.origin ||
          url.pathname !== callback.pathname || url.searchParams.get('state') !== state) {
        res.writeHead(400).end('This is not the sign-in we started.');
        return;
      }
      const code = url.searchParams.get('code');
      if (!code || url.searchParams.has('error')) {
        res.writeHead(400).end('Sign-in cancelled. Go back to ChadGPT.');
        reject(new Error('Sign-in cancelled.'));
        return;
      }
      res.end('Go back to ChadGPT to finish signing in. You can close this tab.');
      resolve(code);
    });
    ctx.openExternal(authorizationUrl.href).catch(reject);
    const authorizationCode = await promise;
    const tokens = await exchangeAuthorization(authorizationServerUrl, {
      metadata, clientInformation, authorizationCode, codeVerifier, redirectUri: callback, resource: RELAY, fetchFn,
    });
    return { metadata, clientInformation, tokens, expiresAt: expiry(tokens) };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
