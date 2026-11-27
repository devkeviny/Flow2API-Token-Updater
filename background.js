// background.js - Script de segundo plano da extensão do Chrome

// Nome do alarme
const ALARM_NAME = 'tokenRefresh';
const DEFAULT_REFRESH_INTERVAL = 60;
const MIN_REFRESH_INTERVAL = 1;
const MAX_REFRESH_INTERVAL = 1440;
// Índice da conta no seletor de contas do Google (authuser). 0 = conta padrão.
const DEFAULT_AUTH_USER = 0;
const MIN_AUTH_USER = 0;
const MAX_AUTH_USER = 8;
const REQUEST_TIMEOUT_MS = 30000;
const RETRY_DELAYS_MS = [1500, 4000];

const FLOW_URL = 'https://flow.google.com/projects';
const MODERN_FLOW_COOKIE_NAMES = new Set(['OSID', '__Secure-OSID']);
const GOOGLE_ACCOUNT_COOKIE_NAMES = new Set([
    'SID',
    'HSID',
    'SSID',
    'APISID',
    'SAPISID',
    '__Secure-1PSID',
    '__Secure-3PSID'
]);

let activeSyncPromise = null;
let logWriteQueue = Promise.resolve();

// Sistema de registros
const Logger = {
    log(level, message, details = null) {
        const timestamp = new Date().toISOString();
        const safeDetails = sanitizeLogDetails(details);
        const logEntry = {
            timestamp,
            level,
            message,
            details: safeDetails
        };

        console.log(`[${level}] ${message}`, safeDetails || '');

        logWriteQueue = logWriteQueue.then(async () => {
            const { logs = [] } = await chrome.storage.local.get(['logs']);
            const updatedLogs = [logEntry, ...logs].slice(0, 50);
            await chrome.storage.local.set({ logs: updatedLogs });
        }).catch((error) => {
            console.error('Failed to persist extension log', error);
        });
        return logWriteQueue;
    },

    info(message, details) {
        return this.log('INFO', message, details);
    },

    error(message, details) {
        return this.log('ERROR', message, details);
    },

    success(message, details) {
        return this.log('SUCCESS', message, details);
    },

    async getLogs() {
        await logWriteQueue;
        const { logs = [] } = await chrome.storage.local.get(['logs']);
        return logs;
    },

    async clearLogs() {
        await logWriteQueue;
        await chrome.storage.local.set({ logs: [] });
    }
};

function sanitizeLogDetails(value, key = '') {
    if (value === null || value === undefined) {
        return value;
    }
    if (/^(authorization|connectionToken|google_cookies|session_token|password|secret)$/i.test(key)) {
        return '[REDACTED]';
    }
    if (Array.isArray(value)) {
        return value.map(item => sanitizeLogDetails(item));
    }
    if (typeof value === 'object') {
        return Object.fromEntries(
            Object.entries(value).map(([entryKey, entryValue]) => [
                entryKey,
                sanitizeLogDetails(entryValue, entryKey)
            ])
        );
    }
    if (typeof value === 'string') {
        return value
            .replace(/Bearer\s+[^\s]+/gi, 'Bearer [REDACTED]')
            .replace(
                /("(?:google_cookies|session_token|connectionToken|password|secret)"\s*:\s*")[^"]*/gi,
                '$1[REDACTED]'
            )
            .replace(
                /((?:^|[;\s])(?:__Secure-)?(?:OSID|SID|HSID|SSID|APISID|SAPISID)=)[^;\s]+/gi,
                '$1[REDACTED]'
            );
    }
    return value;
}

async function initializeExtension() {
    await migrateLegacyConfig();
    await setupAlarm();
    await restoreSyncBadge();
}

chrome.runtime.onInstalled.addListener(() => {
    initializeExtension().then(() => {
        return Logger.info('Extensão inicializada');
    }).catch((error) => {
        Logger.error('Falha ao inicializar a extensão', { error: error.message });
    });
});

chrome.runtime.onStartup.addListener(() => {
    initializeExtension().catch((error) => {
        Logger.error('Falha ao iniciar a extensão', { error: error.message });
    });
});

// Escuta mensagens vindas do popup
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'getConfig') {
        Promise.all([
            getConfig(),
            chrome.storage.local.get(['lastSync'])
        ]).then(([config, state]) => {
            sendResponse({ success: true, config, lastSync: state.lastSync || null });
        }).catch((error) => {
            sendResponse({ success: false, error: error.message });
        });
        return true;
    } else if (request.action === 'saveConfig') {
        saveConfig(request.config).then(async (config) => {
            await setupAlarm();
            await Logger.info('Configuração salva. Tarefa agendada atualizada.', {
                apiUrl: config.apiUrl,
                loginAccount: config.loginAccount,
                refreshInterval: config.refreshInterval
            });
            sendResponse({ success: true, config });
        }).catch((error) => {
            sendResponse({ success: false, error: error.message });
        });
        return true;
    } else if (request.action === 'requestApiPermission') {
        // Pedido feito pelo processo de fundo: pedir pelo popup faz o Chrome
        // fechar o popup no meio do teste e matar o fluxo.
        try {
            const url = new URL(request.apiUrl);
            const originPattern = `${url.protocol}//${url.hostname}/*`;
            chrome.permissions.request({ origins: [originPattern] }, (granted) => {
                sendResponse({ success: true, granted: !!granted });
            });
        } catch (error) {
            sendResponse({ success: false, error: error.message });
        }
        return true;
    } else if (request.action === 'testNow') {
        runTokenSync().then((result) => {
            sendResponse(result);
        }).catch((error) => {
            sendResponse({ success: false, error: error.message });
        });
        return true; // Mantém o canal de mensagens aberto
    } else if (request.action === 'getLogs') {
        Logger.getLogs().then((logs) => {
            sendResponse({ success: true, logs });
        }).catch((error) => {
            sendResponse({ success: false, error: error.message });
        });
        return true;
    } else if (request.action === 'clearLogs') {
        Logger.clearLogs().then(() => {
            sendResponse({ success: true });
        }).catch((error) => {
            sendResponse({ success: false, error: error.message });
        });
        return true;
    }
});

// Escuta o disparo do alarme
chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name === ALARM_NAME) {
        await Logger.info('Tarefa de sincronização agendada disparada');
        const result = await runTokenSync();

        // Envia notificação
        if (result.success) {
            const title = result.action === 'updated' ? '✅ Token atualizado' : '✅ Token adicionado';
            const message = result.displayMessage || result.message || 'Token sincronizado com o Flow2API';

            chrome.notifications.create({
                type: 'basic',
                iconUrl: 'icon48.png',
                title: title,
                message: String(message).slice(0, 240)
            });
        } else {
            chrome.notifications.create({
                type: 'basic',
                iconUrl: 'icon48.png',
                title: '❌ Falha ao sincronizar o token',
                message: String(result.error || 'Erro desconhecido').slice(0, 240)
            });
        }
    }
});

// Configura o alarme
async function setupAlarm() {
    await chrome.alarms.clear(ALARM_NAME);
    const config = await getConfig();
    if (!config.apiUrl || !config.connectionToken || !config.loginAccount) {
        await Logger.info('Configuração incompleta. Sincronização agendada não iniciada.');
        return;
    }
    let validatedConfig;
    try {
        validatedConfig = validateConfig(config);
    } catch (error) {
        await Logger.error('A configuração precisa ser confirmada novamente. Sincronização agendada não iniciada.', {
            error: error.message
        });
        return;
    }
    const intervalMinutes = validatedConfig.refreshInterval;
    chrome.alarms.create(ALARM_NAME, {
        delayInMinutes: intervalMinutes,
        periodInMinutes: intervalMinutes
    });
    await Logger.info(`Intervalo de sincronização agendada definido para ${intervalMinutes} minutos`);
}

function normalizeRefreshInterval(value) {
    const interval = Number.parseInt(value, 10);
    if (!Number.isInteger(interval) || interval < MIN_REFRESH_INTERVAL || interval > MAX_REFRESH_INTERVAL) {
        return DEFAULT_REFRESH_INTERVAL;
    }
    return interval;
}

function normalizeAuthUser(value) {
    const authUser = Number.parseInt(value, 10);
    if (!Number.isInteger(authUser) || authUser < MIN_AUTH_USER || authUser > MAX_AUTH_USER) {
        return DEFAULT_AUTH_USER;
    }
    return authUser;
}

function normalizeApiUrl(value) {
    let url;
    try {
        url = new URL(String(value || '').trim());
    } catch (error) {
        throw new Error('Formato da URL de conexão inválido');
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
        throw new Error('A URL de conexão aceita somente HTTP ou HTTPS');
    }
    if (url.username || url.password) {
        throw new Error('A URL de conexão não pode conter usuário ou senha');
    }
    url.hash = '';
    url.search = '';
    if (!url.pathname || url.pathname === '/') {
        url.pathname = '/api/plugin/update-token';
    }
    return url.toString();
}

function insecureRemoteOrigin(value) {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    const loopback = hostname === 'localhost'
        || hostname === '127.0.0.1'
        || hostname === '[::1]';
    return url.protocol === 'http:' && !loopback ? url.origin : '';
}

function normalizeEmail(value) {
    const email = String(value || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
        throw new Error('Informe um e-mail válido da conta Google');
    }
    return email;
}

function validateConfig(config) {
    const connectionToken = String(config && config.connectionToken || '').trim();
    if (!connectionToken || connectionToken.length > 4096) {
        throw new Error('Token de conexão inválido');
    }
    const refreshInterval = Number.parseInt(config && config.refreshInterval, 10);
    if (
        !Number.isInteger(refreshInterval)
        || refreshInterval < MIN_REFRESH_INTERVAL
        || refreshInterval > MAX_REFRESH_INTERVAL
    ) {
        throw new Error(`O intervalo de atualização deve ser de ${MIN_REFRESH_INTERVAL} a ${MAX_REFRESH_INTERVAL} minutos`);
    }
    const authUser = Number.parseInt(config && config.authUser, 10);
    if (
        !Number.isInteger(authUser)
        || authUser < MIN_AUTH_USER
        || authUser > MAX_AUTH_USER
    ) {
        throw new Error(`O authuser deve estar entre ${MIN_AUTH_USER} e ${MAX_AUTH_USER}`);
    }
    const apiUrl = normalizeApiUrl(config && config.apiUrl);
    const requiredApprovalOrigin = insecureRemoteOrigin(apiUrl);
    const insecureHttpOrigin = String(config && config.insecureHttpOrigin || '').trim();
    if (requiredApprovalOrigin && insecureHttpOrigin !== requiredApprovalOrigin) {
        throw new Error('Endereços HTTP não-locais precisam ser confirmados novamente nas configurações da extensão');
    }
    return {
        apiUrl,
        connectionToken,
        loginAccount: normalizeEmail(config && config.loginAccount),
        refreshInterval,
        authUser,
        insecureHttpOrigin: requiredApprovalOrigin
    };
}

async function migrateLegacyConfig() {
    const [synced, local] = await Promise.all([
        chrome.storage.sync.get(['connectionToken']),
        chrome.storage.local.get(['connectionToken'])
    ]);
    if (!local.connectionToken && synced.connectionToken) {
        await chrome.storage.local.set({ connectionToken: synced.connectionToken });
    }
    if (synced.connectionToken) {
        await chrome.storage.sync.remove(['connectionToken']);
    }
}

async function getConfig() {
    await migrateLegacyConfig();
    const [synced, local] = await Promise.all([
        chrome.storage.sync.get(['apiUrl', 'loginAccount', 'refreshInterval', 'authUser']),
        chrome.storage.local.get(['connectionToken', 'insecureHttpOrigin'])
    ]);
    return {
        apiUrl: synced.apiUrl || '',
        connectionToken: local.connectionToken || '',
        loginAccount: synced.loginAccount || '',
        refreshInterval: normalizeRefreshInterval(synced.refreshInterval),
        authUser: normalizeAuthUser(synced.authUser),
        insecureHttpOrigin: local.insecureHttpOrigin || ''
    };
}

async function saveConfig(input) {
    const config = validateConfig(input || {});
    await Promise.all([
        chrome.storage.sync.set({
            apiUrl: config.apiUrl,
            loginAccount: config.loginAccount,
            refreshInterval: config.refreshInterval,
            authUser: config.authUser
        }),
        chrome.storage.local.set({
            connectionToken: config.connectionToken,
            insecureHttpOrigin: config.insecureHttpOrigin
        })
    ]);
    await chrome.storage.sync.remove(['connectionToken']);
    return config;
}

function sleep(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function waitForTabReady(tabId, timeoutMs = 15000) {
    return new Promise((resolve) => {
        let settled = false;

        const finish = () => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            chrome.tabs.onUpdated.removeListener(onUpdated);
            resolve();
        };

        const onUpdated = (updatedTabId, changeInfo) => {
            if (updatedTabId === tabId && changeInfo.status === 'complete') {
                finish();
            }
        };

        const timer = setTimeout(finish, timeoutMs);
        chrome.tabs.onUpdated.addListener(onUpdated);
        chrome.tabs.get(tabId).then((currentTab) => {
            if (currentTab && currentTab.status === 'complete') {
                finish();
            }
        }).catch(finish);
    });
}

function normalizeCookieDomain(domain) {
    return String(domain || '').replace(/^\./, '').toLowerCase();
}

function cookieKey(cookie) {
    const partitionSite = cookie.partitionKey && cookie.partitionKey.topLevelSite
        ? cookie.partitionKey.topLevelSite
        : '';
    return [cookie.name, cookie.domain, cookie.path, cookie.storeId, partitionSite].join('\u0000');
}

function deduplicateCookies(cookies) {
    return Array.from(new Map(cookies.map(cookie => [cookieKey(cookie), cookie])).values());
}

function isGoogleAccountCookieDomain(domain) {
    const normalizedDomain = normalizeCookieDomain(domain);
    return normalizedDomain === 'google.com';
}

function serializeCookieStorage(cookies) {
    const payload = cookies
        .filter(cookie => cookie && cookie.name && cookie.value)
        .map(cookie => {
            const item = {
                name: cookie.name,
                value: cookie.value,
                domain: cookie.domain || '',
                path: cookie.path || '/',
                secure: Boolean(cookie.secure),
                httpOnly: Boolean(cookie.httpOnly),
                hostOnly: Boolean(cookie.hostOnly),
                session: Boolean(cookie.session)
            };
            if (Number.isFinite(cookie.expirationDate)) {
                item.expirationDate = cookie.expirationDate;
            }
            if (cookie.sameSite) {
                item.sameSite = cookie.sameSite;
            }
            if (cookie.partitionKey && typeof cookie.partitionKey === 'object') {
                item.partitionKey = cookie.partitionKey;
            }
            return item;
        });
    return JSON.stringify(payload);
}

async function collectRelevantCookies() {
    const cookies = await chrome.cookies.getAll({ url: FLOW_URL });
    await Logger.info(`Encontrados ${cookies.length} cookies no alcance da página do Flow`);
    return deduplicateCookies(cookies);
}

async function closeTemporaryTab(tab) {
    if (!tab || typeof tab.id !== 'number') {
        return;
    }

    try {
        await chrome.tabs.remove(tab.id);
        await Logger.info('A guia foi fechada');
    } catch (error) {
        await Logger.info('A guia temporária não existe mais');
    }
}

function parseServerErrorMessage(responseText) {
    const raw = String(responseText || '').trim();
    if (!raw) {
        return '';
    }

    try {
        const payload = JSON.parse(raw);
        const message = payload.detail || payload.message || payload.error;
        if (typeof message === 'string') {
            return message.slice(0, 300);
        }
    } catch (error) {
        // Respostas que não são JSON usam o texto truncado diretamente
    }

    return raw.slice(0, 300);
}

function isRetryableStatus(status) {
    return [408, 425, 429, 500, 502, 503, 504].includes(status);
}

function requestError(message, retryable = false) {
    const error = new Error(message);
    error.retryable = retryable;
    return error;
}

async function fetchWithTimeout(url, options, timeoutMs = REQUEST_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function sendTokenPayload(config, payload) {
    let lastError = null;

    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
        try {
            const response = await fetchWithTimeout(config.apiUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${config.connectionToken}`
                },
                body: JSON.stringify(payload)
            });
            const responseText = await response.text();

            if (response.ok) {
                let result;
                try {
                    result = JSON.parse(responseText);
                } catch (error) {
                    throw requestError('O servidor retornou uma resposta JSON inválida');
                }
                if (!result || typeof result !== 'object') {
                    throw requestError('O servidor retornou um formato inválido');
                }
                if (result.success === false) {
                    throw requestError(
                        String(result.error || result.message || 'O servidor recusou a solicitação de sincronização')
                    );
                }
                return result;
            }

            const serverError = parseServerErrorMessage(responseText);
            if (!isRetryableStatus(response.status) || attempt >= RETRY_DELAYS_MS.length) {
                throw requestError(
                    serverError
                        ? `Erro do servidor ${response.status}: ${serverError}`
                        : `Erro do servidor: ${response.status}`
                );
            }
            lastError = new Error(serverError || `HTTP ${response.status}`);
        } catch (error) {
            lastError = error && error.name === 'AbortError'
                ? new Error('Tempo esgotado ao conectar ao servidor Flow2API')
                : error;
            const retryableNetworkError = error && error.retryable !== false && (
                error.name === 'AbortError'
                || error instanceof TypeError
                || /fetch|network|timeout/i.test(String(error.message || ''))
            );
            if (!retryableNetworkError || attempt >= RETRY_DELAYS_MS.length) {
                throw lastError;
            }
        }

        const delay = RETRY_DELAYS_MS[attempt];
        await Logger.info(`Falha no envio. Tentando novamente em ${delay} ms`, {
            attempt: attempt + 1,
            error: lastError ? lastError.message : 'unknown'
        });
        await sleep(delay);
    }

    throw lastError || new Error('Falha ao enviar o token');
}

function runTokenSync() {
    if (activeSyncPromise) {
        return activeSyncPromise;
    }
    activeSyncPromise = extractAndSendToken()
        .then(async (result) => {
            try {
                await recordSyncResult(result);
            } catch (error) {
                await Logger.error('Falha ao salvar o status da sincronização', { error: error.message });
            }
            return result;
        })
        .finally(() => {
            activeSyncPromise = null;
        });
    return activeSyncPromise;
}

async function recordSyncResult(result) {
    const success = Boolean(result && result.success);
    const lastSync = {
        timestamp: new Date().toISOString(),
        success,
        action: String(result && result.action || ''),
        message: sanitizeLogDetails(String(
            success
                ? result && result.message || 'Sincronização concluída'
                : result && result.error || 'Falha na sincronização'
        )).slice(0, 300)
    };
    await chrome.storage.local.set({ lastSync });
    await updateSyncBadge(lastSync);
}

async function restoreSyncBadge() {
    const { lastSync } = await chrome.storage.local.get(['lastSync']);
    if (lastSync) {
        await updateSyncBadge(lastSync);
    }
}

async function updateSyncBadge(lastSync) {
    const success = Boolean(lastSync && lastSync.success);
    await chrome.action.setBadgeBackgroundColor({ color: success ? '#137333' : '#c5221f' });
    await chrome.action.setBadgeText({ text: success ? '✓' : '!' });
    await chrome.action.setTitle({
        title: success ? 'Flow2API: última sincronização concluída' : 'Flow2API: última sincronização falhou'
    });
}

// Extrai o cookie e o envia ao servidor
async function extractAndSendToken() {
    let tab = null;

    try {
        await Logger.info('Iniciando a extração do token...');

        const config = validateConfig(await getConfig());

        await Logger.info('Configuração carregada', { apiUrl: config.apiUrl });

        // 1. Abre a página nova do Flow (em segundo plano) para o navegador renovar o login
        // authuser > 0: abre com ?authuser=N para o Flow carregar a conta N
        // do perfil (o jar de cookies é compartilhado; a conta se escolhe por URL).
        const syncUrl = config.authUser > 0
            ? `${FLOW_URL}?authuser=${config.authUser}`
            : FLOW_URL;
        await Logger.info('Abrindo a página do Google Flow...', { authUser: config.authUser });
        tab = await chrome.tabs.create({
            url: syncUrl,
            active: false
        });

        await Logger.info('Página criada. Aguardando o carregamento...', { tabId: tab.id });

        await waitForTabReady(tab.id);

        await Logger.info('Página carregada. Aguardando a execução do JavaScript...');

        await sleep(5000);

        const loadedTab = await chrome.tabs.get(tab.id);
        let loadedHost = '';
        try {
            loadedHost = new URL(loadedTab.url || '').hostname.toLowerCase();
        } catch (error) {
            loadedHost = '';
        }
        if (loadedHost !== 'flow.google.com') {
            await closeTemporaryTab(tab);
            tab = null;
            return {
                success: false,
                error: 'O Google Flow não está com login ativo. Faça login no Flow neste navegador e tente novamente.'
            };
        }

        await Logger.info('Iniciando a extração dos cookies...');

        // 2. Extrai a sessão nova do Flow e o cookie da conta Google
        const uniqueCookies = await collectRelevantCookies();

        await Logger.info(`Total de ${uniqueCookies.length} cookies únicos encontrados`);

        const modernFlowCookie = uniqueCookies.find(cookie => (
            MODERN_FLOW_COOKIE_NAMES.has(cookie.name)
            && normalizeCookieDomain(cookie.domain) === 'flow.google.com'
            && cookie.value
        ));
        const googleAccountCookie = uniqueCookies.find(cookie => (
            GOOGLE_ACCOUNT_COOKIE_NAMES.has(cookie.name)
            && isGoogleAccountCookieDomain(cookie.domain)
            && cookie.value
        ));
        const googleCookies = googleAccountCookie ? serializeCookieStorage(uniqueCookies) : '';

        if (modernFlowCookie) {
            await Logger.success('Cookie novo do Flow encontrado', {
                name: modernFlowCookie.name,
                domain: modernFlowCookie.domain,
                path: modernFlowCookie.path,
                length: modernFlowCookie.value.length
            });
        }
        // Fecha a guia
        await closeTemporaryTab(tab);
        tab = null;

        if (!modernFlowCookie) {
            await Logger.error('Cookie de login do Flow não encontrado', {
                foundCookies: uniqueCookies.map(c => ({
                    name: c.name,
                    domain: c.domain
                }))
            });

            return {
                success: false,
                error: 'Cookie de login do Flow não encontrado. Faça login no Google Flow e confirme se a página inicial ou a de projetos abre normalmente.'
            };
        }

        if (!googleAccountCookie) {
            await Logger.error('Cookie da conta Google não encontrado', {
                requiredNames: Array.from(GOOGLE_ACCOUNT_COOKIE_NAMES)
            });
            return {
                success: false,
                error: 'Sessão nova do Flow encontrada, mas o cookie da conta Google não foi lido. Faça login no Google novamente e tente de novo.'
            };
        }

        if (!googleCookies) {
            await Logger.error('Falha ao serializar o cookie');
            return { success: false, error: 'Não foram gerados dados de cookie para sincronizar.' };
        }

        await Logger.info('Cookie do Flow extraído com sucesso', {
            mode: 'structured-cookie',
            cookieCount: uniqueCookies.length
        });

        // 3. Envia ao servidor
        await Logger.info('Enviando ao servidor...');

        const payload = {
            google_cookies: googleCookies,
            protocol_mode: 'protocol',
            authuser: config.authUser
        };
        payload.login_account = String(config.loginAccount).trim();

        const result = await sendTokenPayload(config, payload);

        // Exibe mensagens de registro diferentes conforme a ação
        if (result.action === 'updated') {
            await Logger.success('✅ Token atualizado no servidor', {
                action: 'Atualizar o token existente',
                message: result.message
            });
        } else if (result.action === 'added') {
            await Logger.success('✅ Token adicionado no servidor', {
                action: 'Adicionar um token novo',
                message: result.message
            });
        } else {
            await Logger.success('✅ Token sincronizado com o servidor', result);
        }

        return {
            success: true,
            message: result.message || 'Token atualizado com sucesso',
            action: result.action,
            displayMessage: result.action === 'updated'
                ? `✅ Token atualizado no servidor\n${result.message || 'Token atualizado com sucesso'}`
                : `✅ Token adicionado no servidor\n${result.message || 'Token sincronizado com sucesso'}`
        };

    } catch (error) {
        await Logger.error('Falha durante a sincronização', { error: error.message });

        await closeTemporaryTab(tab);

        return { success: false, error: error.message };
    }
}
