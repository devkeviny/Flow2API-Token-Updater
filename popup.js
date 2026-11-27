// popup.js - Script da tela de configuração da extensão

let statusTimer = null;
let approvedInsecureOrigin = '';

function sendMessage(request) {
    return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(request, (response) => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            resolve(response);
        });
    });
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

function getFormConfig() {
    const apiUrl = normalizeApiUrl(document.getElementById('apiUrl').value);
    const connectionToken = document.getElementById('connectionToken').value.trim();
    const loginAccount = document.getElementById('loginAccount').value.trim().toLowerCase();
    const refreshInterval = Number.parseInt(
        document.getElementById('refreshInterval').value,
        10
    );
    const authUser = Number.parseInt(
        document.getElementById('authUser').value,
        10
    );

    if (!connectionToken) {
        throw new Error('Informe o token de conexão');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(loginAccount)) {
        throw new Error('Informe um e-mail válido da conta Google');
    }
    if (!Number.isInteger(refreshInterval) || refreshInterval < 1 || refreshInterval > 1440) {
        throw new Error('O intervalo de atualização deve ser de 1 a 1440 minutos');
    }
    if (!Number.isInteger(authUser) || authUser < 0 || authUser > 8) {
        throw new Error('authuser deve ser um número inteiro entre 0 e 8');
    }

    return { apiUrl, connectionToken, loginAccount, refreshInterval, authUser };
}

function setBusy(busy) {
    document.getElementById('saveBtn').disabled = busy;
    document.getElementById('testBtn').disabled = busy;
}

function renderLastSync(lastSync) {
    const state = document.getElementById('lastSync');
    if (!lastSync || !lastSync.timestamp) {
        state.textContent = 'Nenhuma sincronização realizada ainda';
        state.className = 'sync-state';
        return;
    }
    const date = new Date(lastSync.timestamp);
    const time = Number.isNaN(date.getTime()) ? 'horário desconhecido' : date.toLocaleString('pt-BR');
    state.textContent = `${lastSync.success ? 'Última sincronização: sucesso' : 'Última sincronização: falha'} · ${time}\n${lastSync.message || ''}`.trim();
    state.className = `sync-state ${lastSync.success ? 'success' : 'error'}`;
}

async function requestApiPermission(apiUrl) {
    const url = new URL(apiUrl);
    const originPattern = `${url.protocol}//${url.hostname}/*`;
    const granted = await chrome.permissions.request({ origins: [originPattern] });
    if (!granted) {
        throw new Error('É necessário autorizar o acesso ao endereço do servidor Flow2API');
    }
}

async function saveCurrentConfig() {
    const config = getFormConfig();
    const insecureOrigin = insecureRemoteOrigin(config.apiUrl);
    if (insecureOrigin && approvedInsecureOrigin !== insecureOrigin) {
        const approved = confirm(
            'Este endereço usa HTTP (não-local): o cookie de login do Google e o token de conexão serão transmitidos sem criptografia. Recomendamos configurar HTTPS no Flow2API antes.\n\nDeseja usar este endereço mesmo assim?'
        );
        if (!approved) {
            throw new Error('Salvamento cancelado. Use um endereço HTTPS.');
        }
    }
    approvedInsecureOrigin = insecureOrigin;
    config.insecureHttpOrigin = insecureOrigin;
    await requestApiPermission(config.apiUrl);
    const response = await sendMessage({ action: 'saveConfig', config });
    if (!response || !response.success) {
        throw new Error(response && response.error || 'Falha ao salvar a configuração');
    }
    document.getElementById('apiUrl').value = response.config.apiUrl;
    document.getElementById('loginAccount').value = response.config.loginAccount;
    document.getElementById('authUser').value = Number.isInteger(response.config.authUser)
        ? response.config.authUser
        : 0;
    return response.config;
}

async function loadConfig() {
    const response = await sendMessage({ action: 'getConfig' });
    if (!response || !response.success) {
        throw new Error(response && response.error || 'Falha ao ler a configuração');
    }
    const config = response.config || {};
    document.getElementById('apiUrl').value = config.apiUrl || '';
    document.getElementById('connectionToken').value = config.connectionToken || '';
    document.getElementById('loginAccount').value = config.loginAccount || '';
    document.getElementById('authUser').value = Number.isInteger(config.authUser)
        ? config.authUser
        : 0;
    document.getElementById('refreshInterval').value = config.refreshInterval || 60;
    approvedInsecureOrigin = response.config.insecureHttpOrigin || '';
    renderLastSync(response.lastSync);
}

document.addEventListener('DOMContentLoaded', async () => {
    try {
        await loadConfig();
    } catch (error) {
        showStatus(`Falha ao ler a configuração: ${error.message}`, 'error', false);
    }

    document.getElementById('saveBtn').addEventListener('click', async () => {
        setBusy(true);
        showStatus('Salvando a configuração...', 'info', false);
        try {
            await saveCurrentConfig();
            showStatus('Configuração salva com sucesso', 'success');
        } catch (error) {
            showStatus(error.message, 'error', false);
        } finally {
            setBusy(false);
        }
    });

    document.getElementById('testBtn').addEventListener('click', async () => {
        setBusy(true);
        showStatus('Salvando a configuração e sincronizando o login...', 'info', false);
        try {
            await saveCurrentConfig();
            const response = await sendMessage({ action: 'testNow' });
            if (!response || !response.success) {
                throw new Error(response && response.error || 'Falha na sincronização');
            }
            const actionText = response.action === 'added' ? 'Conta adicionada' : 'Conta atualizada';
            showStatus(`Sincronização concluída: ${actionText}\n${response.message || ''}`.trim(), 'success', false);
            renderLastSync({
                timestamp: new Date().toISOString(),
                success: true,
                message: response.message || actionText
            });
        } catch (error) {
            showStatus(`Falha na sincronização: ${error.message}`, 'error', false);
            renderLastSync({
                timestamp: new Date().toISOString(),
                success: false,
                message: error.message
            });
        } finally {
            setBusy(false);
        }
    });

    document.getElementById('logsBtn').addEventListener('click', () => {
        window.location.href = 'logs.html';
    });
});

function showStatus(message, type, autoHide = true) {
    const statusEl = document.getElementById('status');
    if (statusTimer) {
        clearTimeout(statusTimer);
        statusTimer = null;
    }
    statusEl.textContent = message;
    statusEl.className = `status ${type}`;
    statusEl.style.display = 'block';

    if (autoHide) {
        statusTimer = setTimeout(() => {
            statusEl.style.display = 'none';
            statusTimer = null;
        }, 5000);
    }
}
