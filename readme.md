# Instruções de uso

Precisa ser usado junto com o serviço [Flow2api](https://github.com/TheSmallHanCat/flow2api).

## 1. Instalação

1.  **Abrir a página de extensões**
    Na barra de endereços do Chrome, acesse:
    `chrome://extensions/`

2.  **Ativar o modo de desenvolvedor**
    Clique no botão **"Modo de desenvolvedor"** no canto superior direito da página.
    ![Ativar o modo de desenvolvedor](image.png)

3.  **Carregar a extensão**
    Arraste a pasta descompactada da extensão diretamente para a página do navegador, ou clique em "Carregar extensão sem compactação" e selecione a pasta.
    ![Instalar a extensão](image-1.png)

Após atualizar os arquivos da extensão, clique em "Recarregar" nela em `chrome://extensions/` ou `edge://extensions/`. Se o navegador pedir novas permissões de acesso ao Google, permita e sincronize o login novamente.

## 2. Guia de configuração

1.  **Configurar a URL e o token**
    Clique no ícone da extensão e, na janela que abrir, configure a **URL de conexão (API URL)**, o **token de conexão** e a **conta Google** atual. O token de conexão fica salvo somente neste navegador e não é sincronizado pelo Chrome. O intervalo de atualização padrão é de 60 minutos.
    ![Tela de configuração](image-2.png)

2.  **Obter as informações de configuração**
    Se não souber o que preencher, acesse o **painel do Flow2api** e veja o endereço da interface e a chave de acesso.
    ![Ver a configuração no painel](image-3.png)

3.  **Navegador com várias contas**
    Informe na extensão o e-mail da conta do Flow em uso, para que a atualização do cookie continue atingindo a mesma conta. Antes de sincronizar, confirme que `https://flow.google.com/projects` abre normalmente neste perfil do navegador. A extensão sincroniza o login com o alcance real dos cookies enviados pelo navegador ao acessar o Flow, preservando domínio, caminho e itens de mesmo nome.

4.  **Permissões de conexão**
    A extensão precisa de permissão de acesso HTTP e HTTPS aos domínios do Google para ler por completo o cookie de login do Flow. A permissão HTTP serve para ler cookies sem a marca Secure, como `SID`, `HSID`, `APISID` e `SIDCC`; a página do Flow continua sendo acessada por HTTPS.

    Ao salvar a configuração pela primeira vez, o navegador também pedirá acesso ao endereço do servidor Flow2API informado. Essa autorização extra vale somente para o endereço preenchido e serve para enviar o login.

    Ao usar um endereço HTTP não-local, a extensão avisa que o cookie de login do Google e o token de conexão serão transmitidos sem criptografia. Para implantações públicas, configure HTTPS antes; se confirmar, a autorização vale somente para a origem informada.

## 3. Estabilidade

- Somente uma sincronização é executada por vez, para evitar envios duplicados entre a tarefa agendada e o teste manual.
- As requisições de rede têm tempo limite de 30 segundos; em caso de erro de rede, limitação ou erro temporário do servidor, há no máximo duas tentativas.
- Os registros guardam no máximo 50 entradas e não registram o conteúdo do token de conexão nem dos cookies.
- A janela da extensão e o ícone mostram o resultado da última sincronização, para perceber rapidamente quando o login expira.
- Somente os cookies que o navegador realmente envia ao acessar `flow.google.com/projects` são enviados; nenhum cookie de outros sites é lido.
