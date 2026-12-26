import { useOutletContext } from 'react-router-dom';

// An older deployment may not advertise capabilities. Missing properties
// retain that deployment's behavior.
export interface ServerCapabilities {
  self_update?: boolean;
  dynamic_plugins?: boolean;
  workspace_document?: string;
  oauth_browser?: boolean;
  oauth_browser_engines?: string[];
  oauth_export?: boolean;
  oauth_quota?: boolean;
  oauth_json_import?: boolean;
  oauth_service_accounts?: boolean;
  oauth_refresh_engines?: string[];
  log_retention_rows?: number;
  log_raw_payloads?: boolean;
  proxy_key_template?: boolean;
}

export function useServerCapabilities(): ServerCapabilities {
  return useOutletContext<ServerCapabilities | null>() ?? {};
}

const refreshProviders = ['codex', 'claude-code', 'grok', 'gemini-cli', 'antigravity'];

export function canAuthorize(features: ServerCapabilities, engine: string) {
  return features.oauth_browser !== false && (features.oauth_browser_engines?.includes(engine) ?? true);
}

// Existing configuration files can put these values on a channel itself.
// The editor renders the server's text controls under preferences.
export function providerSettings(provider: Record<string, unknown>,
  controls: { key: string; type?: string }[] = []): Record<string, unknown> {
  const settings: Record<string, unknown> = provider.preferences && typeof provider.preferences === 'object'
    ? { ...provider.preferences } : {};
  for (const { key, type } of controls) {
    if (type !== 'text' || !['project_id', 'location', 'aws_region', 'cf_account_id'].includes(key)) continue;
    const fallback = key === 'project_id' ? provider.project : key === 'cf_account_id' ? provider.account_id : undefined;
    const value = provider[key] ?? settings[key] ?? fallback;
    if (typeof value === 'string' && value) settings[key] = value;
  }
  return settings;
}

export function browserHelp(features: ServerCapabilities, engine: string) {
  if (canAuthorize(features, engine) || !features.oauth_browser_engines || !refreshProviders.includes(engine)) return '';
  const prefix = 'OAUTH_' + engine.toUpperCase().replace(/-/g, '_');
  return `浏览器登录需在服务端配置 ${prefix}_CLIENT_ID 和已注册的 ${prefix}_REDIRECT_URI（HTTPS 或本机地址）。`;
}

interface ManualLogin {
  state: string;
  redirectUri?: string;
  issuer?: string;
}

// Native providers can show a code or redirect the browser. A pasted URL
// must match this login's redirect, state and issuer before sending a code.
export function manualCallback(value: string, login: ManualLogin) {
  const input = value.trim();
  if (!input || input.length > 16384) throw new Error('请输入授权码或完整回调 URL。');
  let callback: URL;
  try {
    callback = new URL(input);
  } catch {
    if (input.includes('://') || /\s/.test(input)) throw new Error('回调地址格式无效。');
    if (input.includes('#') && input.slice(input.indexOf('#') + 1) !== login.state) {
      throw new Error('授权码与本次登录的 state 不匹配。');
    }
    return { code: input, state: login.state };
  }
  const query = callback.searchParams;
  if (query.has('error')) throw new Error('授权未完成，请重新登录。');
  if (query.getAll('code').length !== 1 || !query.get('code')) throw new Error('请检查回调中的授权码。');
  if (query.getAll('state').length > 1 || ((login.redirectUri || query.has('state')) && query.get('state') !== login.state)) {
    throw new Error('回调与本次登录的 state 不匹配。');
  }
  if (login.redirectUri) {
    const redirect = new URL(login.redirectUri);
    if (callback.username || callback.password || callback.hash ||
        callback.origin !== redirect.origin || callback.pathname !== redirect.pathname) {
      throw new Error('回调地址与本次登录不匹配。');
    }
    if (query.getAll('iss').length > 1 || (query.has('iss') && query.get('iss') !== login.issuer)) {
      throw new Error('回调中的授权服务器与本次登录不匹配。');
    }
  }
  return {
    code: query.get('code'), state: login.state,
    ...(login.redirectUri && { redirect_uri: login.redirectUri, iss: query.get('iss') ?? undefined }),
  };
}

export function canImportRefresh(features: ServerCapabilities, engine: string) {
  return !features.oauth_json_import || refreshProviders.includes(engine);
}

export function refreshHelp(features: ServerCapabilities, engine: string) {
  if (!features.oauth_json_import) return '';
  if (features.oauth_refresh_engines?.includes(engine)) return '可直接粘贴 refresh_token，服务已配置自动刷新。';
  if (!refreshProviders.includes(engine)) return '此渠道暂不支持自动刷新，请提供有效的 access_token。';
  const prefix = 'OAUTH_' + engine.toUpperCase().replace(/-/g, '_');
  return `也可直接粘贴 refresh_token。仅导入刷新令牌时，账号会等待配置。请在服务端设置 ${prefix}_CLIENT_ID，按需设置 ${prefix}_CLIENT_SECRET 后重启。`;
}

export function accountStatus(account: { status?: string; expires_at?: number | string }, includeExpiry = true) {
  const status = account.status === 'active' ? '已连接'
    : account.status === 'needs_refresh' ? '待刷新'
    : account.status === 'expired' ? '已过期'
    : account.status === 'disabled' ? '已禁用'
    : account.status === 'error' ? '刷新失败' : '冷却中';
  if (!includeExpiry || !account.expires_at) return status;
  const expiry = new Date(typeof account.expires_at === 'number' ? account.expires_at * 1000 : account.expires_at);
  return Number.isNaN(expiry.getTime()) ? status : `${status} · 到期时间 ${expiry.toLocaleString('zh-CN')}`;
}

// Validate locally before transmission. Never include submitted data or
// parser diagnostics in an error message, as either can contain a token.
export function parseAccountJson(text: string): unknown {
  let hasPrivateKey = false;
  let value: unknown;
  try {
    value = JSON.parse(text, (name, item) => {
      if (name === 'private_key' || name === 'service_account_json') hasPrivateKey = true;
      return item;
    });
  } catch {
    throw new Error('请检查账号 JSON 格式。');
  }
  if (hasPrivateKey) throw new Error('当前服务不接受服务账号私钥，请导入访问令牌。');
  return value;
}

export function accountInput(text: string, features: ServerCapabilities, engine: string): Record<string, unknown> {
  const raw = text.trim();
  if (!features.oauth_json_import) return { refresh_token: raw };
  if (raw.includes('PRIVATE KEY')) throw new Error('当前服务不接受私钥。');
  if (!raw.startsWith('{') && !raw.startsWith('[')) {
    if (!raw || /\s/.test(raw)) throw new Error('请提供一个令牌，或使用批量导入。');
    if (!canImportRefresh(features, engine)) throw new Error('请提供包含 access_token 的账号 JSON。');
    return { refresh_token: raw };
  }
  const value = parseAccountJson(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请导入单个账号，或使用批量导入。');
  const record = value as Record<string, unknown>;
  const nested = record.credentials ?? record.tokens;
  const credentials: Record<string, unknown> = nested && typeof nested === 'object' ? { ...record, ...nested } : record;
  if (!credentials.access_token && !credentials.refresh_token) {
    throw new Error('请提供 access_token 或 refresh_token。');
  }
  if (!credentials.access_token && !canImportRefresh(features, engine)) {
    throw new Error('此渠道需要有效的 access_token。');
  }
  const allowed = ['key_id', 'access_token', 'refresh_token', 'expires_at', 'expiry', 'expires_in',
    'account_id', 'chatgpt_account_id', 'organization_id', 'project_id', 'plan'];
  return Object.fromEntries(allowed.filter(key => credentials[key] != null).map(key => [key, credentials[key]]));
}
