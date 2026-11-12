# Limites de cor da espera na monitoria

Configuração no grupo **Monitoria** da tela de parâmetros:

| Chave | Padrão | Unidade |
| --- | --- | --- |
| `monitor:wait_warning_minutes` | 30 | minutos |
| `monitor:wait_critical_minutes` | 1440 (24 horas) | minutos |

Os limites são inclusivos. Abaixo do amarelo o indicador é neutro; a partir de 30 minutos é amarelo, e a partir de 1440 minutos é vermelho por padrão. Aplicam-se somente ao cliente aguardando atendente, usando o `waitingSince` existente. Não alteram SLA, resumo, ordenação ou data de mensagens.

O consumidor resolve instância, setor e usuário pela herança já existente. A API nova expõe **somente as duas chaves acima**: `GET /api/whatsapp/parameter-settings`, `PATCH /api/whatsapp/parameter-settings` e `GET /api/whatsapp/parameter-settings/targets`, todas autenticadas e restritas a ADMIN. O tenant sempre vem da sessão. Valores são números inteiros de 1 a 525600; o vermelho deve ser maior que o amarelo efetivo do escopo editado. Restauração remove somente o override desse alvo e volta ao valor herdado/default.

Nesta base de produção, registros de setor com `instance=NULL` não participam da herança nem da edição desses parâmetros, preservando o contrato do consumidor ativo. Setores e usuários são validados no tenant antes da leitura/gravação. Alterações inválidas ou concorrentes não são parcialmente gravadas.

Sem migration ou DDL. Defaults 30/1440 são devolvidos na sessão mesmo sem linhas no banco; a interface também os usa como fallback para valores inválidos. A rota de parâmetros da sessão conserva o contrato `tenantPolicy` das interfaces modernas Odim/Infotec.

Publicação seletiva: seis módulos novos (`parameters/{monitor-wait-thresholds,parameter-settings.catalog,parameter-settings.contract,parameter-settings.target}.js`, `services/{parameter-settings,parameter-settings-targets}.service.js`) e dois existentes (`controllers/parameters.controller.js`, `services/parameters.service.js`). Não publicar `dist` integral dessa branch sobre a produção composta.
